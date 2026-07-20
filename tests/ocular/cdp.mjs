// Minimal CDP client over ws. Attaches to an EXTERNAL renderer started with
// --remote-debugging-port; this module never spawns processes.
import WebSocket from "ws";

export async function listPages(cdpUrl) {
  const res = await fetch(new URL("/json/list", cdpUrl));
  if (!res.ok) throw new Error(`CDP /json/list failed: ${res.status}`);
  return (await res.json()).filter((t) => t.type === "page");
}

export async function connectPage(cdpUrl, { match } = {}) {
  const pages = await listPages(cdpUrl);
  const page = match ? pages.find((p) => match(p)) : pages[0];
  if (!page) throw new Error("no matching CDP page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
  await new Promise((ok, err) => { ws.once("open", ok); ws.once("error", err); });

  let seq = 0;
  const pending = new Map();
  const consoleLog = [];
  // Evidence-only capture (never used to drive actions): timestamp-aligned WS
  // frames and HTTP requests, so mechanism gates (O3/O4/O11/O12) can prove
  // WS-driven paints and assert zero developerEventsSource.since polls.
  const wsFrames = [];
  const requests = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.id != null) {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled") {
      consoleLog.push({
        type: msg.params.type,
        text: msg.params.args.map((a) => a.value ?? a.description ?? "").join(" "),
        ts: Date.now(),
      });
    } else if (
      msg.method === "Network.webSocketFrameReceived" ||
      msg.method === "Network.webSocketFrameSent"
    ) {
      wsFrames.push({
        dir: msg.method.endsWith("Sent") ? "sent" : "recv",
        ts: msg.params.timestamp,
        wallTs: Date.now(),
        opcode: msg.params.response?.opcode,
        payload: (msg.params.response?.payloadData ?? "").slice(0, 4096),
      });
    } else if (msg.method === "Network.requestWillBeSent") {
      requests.push({
        ts: msg.params.timestamp,
        wallTs: Date.now(),
        method: msg.params.request?.method,
        url: msg.params.request?.url,
      });
    } else if (msg.method === "Runtime.exceptionThrown") {
      consoleLog.push({
        type: "error",
        text: msg.params.exceptionDetails?.exception?.description ??
          msg.params.exceptionDetails?.text ?? "uncaught exception",
        ts: Date.now(),
      });
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Network.enable");

  return {
    page,
    consoleLog,
    wsFrames,
    requests,
    send,
    // ---- human-path input drivers (CDP mouse/keyboard only) ----
    async click(x, y) {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await send("Input.dispatchMouseEvent", {
          type, x, y, button: "left", clickCount: 1,
        });
      }
    },
    async clickSelector(selector) {
      const box = await this.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      if (!box) throw new Error(`clickSelector: not visible: ${selector}`);
      await this.click(box.x, box.y);
    },
    async typeText(text) {
      for (const ch of text) {
        await send("Input.dispatchKeyEvent", { type: "keyDown", text: ch });
        await send("Input.dispatchKeyEvent", { type: "keyUp" });
      }
    },
    async hover(x, y) {
      // Real pointer hover — required for hover-gated affordances (the
      // message actions bar is display:none until .nxw-row:hover).
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    },
    async reload() {
      // The human's app reload (View > Reload) — a navigation affordance,
      // not an internals call.
      await send("Page.reload", {});
    },
    async selectAll() {
      // Real keyboard Ctrl+A (modifiers bit 2 = Ctrl) — clearing a prefilled
      // input stays a HUMAN affordance, never an evaluate mutation.
      for (const type of ["keyDown", "keyUp"]) {
        await send("Input.dispatchKeyEvent", {
          type, modifiers: 2, key: "a", code: "KeyA",
          windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
        });
      }
    },
    async pressEnter({ ctrl = false, shift = false } = {}) {
      // CDP modifiers bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. Modified
      // Enter is itself a human affordance (Ctrl+Shift+Enter queues).
      const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0);
      for (const type of ["keyDown", "keyUp"]) {
        await send("Input.dispatchKeyEvent", {
          type, modifiers, key: "Enter", code: "Enter",
          windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
        });
      }
    },
    async evaluate(expression) {
      const r = await send("Runtime.evaluate", {
        expression, awaitPromise: true, returnByValue: true,
      });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description ?? "evaluate failed");
      }
      return r.result?.value;
    },
    async screenshot() {
      const r = await send("Page.captureScreenshot", { format: "jpeg", quality: 70 });
      return Buffer.from(r.data, "base64");
    },
    // Read-only DOM snapshot for the evidence bundle (E2/G1). Inspection only —
    // never a driver (same rule as evaluate()).
    async domSnapshot() {
      return await this.evaluate(
        '"<!DOCTYPE html>\\n" + document.documentElement.outerHTML',
      );
    },
    close() { ws.close(); },
  };
}

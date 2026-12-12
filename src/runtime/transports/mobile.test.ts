import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeListen } from "./nativeEvents";
import { invokeBackend } from "./nativeBackend";
import { pickFilePath, writeImageAttachment } from "./nativeDesktop";
import { createElectronTerminalProvider } from "@/ui/terminal/provider/electronTerminalProvider";

class Socket {
  static instances: Socket[] = [];
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) { Socket.instances.push(this); }
  open(ack = true) {
    this.readyState = 1;
    this.onopen?.();
    if (ack && this.sent[0]?.type === "ping") {
      this.sent.shift();
      this.frame({ type: "pong" });
    }
  }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  frame(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  result(id: unknown, value: unknown) {
    this.frame({ type: "result", id, envelope: { __lensInvokeResult: true, value } });
  }
  close(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
}

let mobile: typeof import("./mobile");
beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  Socket.instances = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", { location: new URL("https://owner.example:1234/lens/?q=ignored#ignored"), open: vi.fn() });
  mobile = await import("./mobile");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function connect() {
  const first = mobile.installMobileTransport();
  const socket = Socket.instances[0]!;
  socket.open();
  await first;
  return socket;
}

describe("mobile transport", () => {
  it("keeps the first Projects Center read through a desktop restart longer than three seconds", async () => {
    const { listProjects } = await import("../implementations/tauriDomains");
    const socket = await connect();
    const error = vi.fn();
    const projects = listProjects().catch(error);
    socket.close(1011);
    await vi.advanceTimersByTimeAsync(3500);
    expect(error).not.toHaveBeenCalled();
    const next = Socket.instances[1];
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.map(f => f.command)).toEqual(["projects.list_projects"]);
    next.result(next.sent[0].id, { projects: [] });
    await expect(projects).resolves.toEqual({ projects: [] });
  });

  it("does not resurrect a lane closed while its first registration was interrupted", async () => {
    const first = await connect();
    const off = await nativeListen("lanes:gone", vi.fn());
    const ack = invokeBackend("lanes.subscribe", { channel_id: "gone", lane: "lens.core/settings", plugin_id: "lens.core" });
    first.close();
    off();
    await expect(ack).rejects.toThrow(/disconnect/i);
    await vi.advanceTimersByTimeAsync(150);
    const next = Socket.instances[1];
    next.open();
    expect(next.sent).toEqual([]);
  });

  it("reports transport loss once via connection status, without masking ordinary plugin errors", async () => {
    const toast = vi.fn();
    vi.doMock("@/stores/toasts", () => ({ toast }));
    vi.doMock("@/lib/interactionLog", () => ({ logInteraction: vi.fn() }));
    try {
      const { surfaceUserActionError } = await import("@/stores/userActions/userActionErrors");
      const report = (error: unknown) => surfaceUserActionError(error, {
        area: "plugins", action: "lens.nexus:status", message: "Nexus request failed",
      });
      const socket = await connect();
      const calls = [invokeBackend("sessions.list", {}), invokeBackend("nexus.members", {})];
      socket.close(1011);
      await Promise.all(calls.map(call => call.catch(report)));
      await invokeBackend("sessions.send_message", {}).catch(report);
      expect(mobile.getMobileConnectionStatus()).toBe("reconnecting");
      expect(toast).not.toHaveBeenCalled();
      report(new Error("Lens disconnected."));
      expect(toast).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("@/stores/toasts");
      vi.doUnmock("@/lib/interactionLog");
    }
  });

  it("waits for the authenticated desktop peer, not just the browser upgrade", async () => {
    const ready = mobile.installMobileTransport();
    const first = Socket.instances[0];
    first.open(false);
    await nativeListen("token", vi.fn());
    expect(first.sent).toEqual([{ type: "ping" }]);
    expect(mobile.getMobileConnectionStatus()).toBe("connecting");
    await expect(invokeBackend("sessions.send_message", {})).rejects.toThrow(/disconnect/i);
    first.close();
    await vi.advanceTimersByTimeAsync(150);
    const next = Socket.instances[1];
    next.open(false);
    first.frame({ type: "pong" });
    expect(next.sent).toEqual([{ type: "ping" }]);
    next.frame({ type: "pong" });
    await ready;
    expect(next.sent.slice(1)).toEqual([{ type: "subscribe", event: "token" }]);
  });

  it("survives a desktop restart during login: resubscribes, refreshes status, never replays sends", async () => {
    const { subscribeLane } = await import("../lanes/laneChannel");
    const first = await connect();
    const event = vi.fn();
    const failed = vi.fn();
    const registration = subscribeLane("lens.nexus/agents", event, {
      pluginId: "lens.nexus", createChannelId: () => "agents",
    }).catch(failed);
    const status = invokeBackend("nexus.status", {}).catch(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.sent.some(f => f.command === "lanes.subscribe")).toBe(true);
    const send = invokeBackend("sessions.send_message", {});
    first.close(1011);
    await expect(send).rejects.toThrow(/unknown/i);
    await vi.advanceTimersByTimeAsync(150);
    expect(failed).not.toHaveBeenCalled();
    const second = Socket.instances[1];
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    for (const request of second.sent.filter(f => f.command === "lanes.subscribe")) {
      second.result(request.id, { ok: true, kind: "now", headSeq: 0 });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(second.sent.map(f => f.command ?? f.event)).toEqual(["lanes:agents", "lanes.subscribe", "nexus.status"]);
    second.result(second.sent[2].id, { configured: true });
    await expect(status).resolves.toEqual({ configured: true });
    await registration;
    second.frame({ type: "event", event: "lanes:agents", payload: {
      type: "CUSTOM", name: "lane", value: { t: "event", event: { seq: 1 } },
    } });
    expect(event).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  });

  it("probes a foregrounded socket, keeping a responsive tab but retiring a silent one", async () => {
    const tab = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", tab);
    const current = await connect();
    tab.dispatchEvent(new Event("visibilitychange"));
    expect(current.sent).toEqual([{ type: "ping" }]);
    current.frame({ type: "pong" });
    await vi.advanceTimersByTimeAsync(6000);
    expect(Socket.instances).toHaveLength(1);
    tab.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(6000);
    expect(Socket.instances).toHaveLength(2);
  });

  it("recovers on network return without waiting for stale close or retrying policy refusal", async () => {
    const events = new EventTarget();
    window.addEventListener = events.addEventListener.bind(events);
    const old = await connect();
    events.dispatchEvent(new Event("offline"));
    events.dispatchEvent(new Event("online"));
    expect(Socket.instances).toHaveLength(2);
    const current = Socket.instances[1];
    current.open();
    old.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(Socket.instances).toHaveLength(2);
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    current.close(4403);
    events.dispatchEvent(new Event("online"));
    expect(Socket.instances).toHaveLength(2);
  });

  it("bounds a flapping connection even when upgrades briefly succeed", async () => {
    await connect();
    for (let i = 0; i < 6; i++) {
      Socket.instances[i].close();
      await vi.advanceTimersByTimeAsync(8000);
      Socket.instances[i + 1]?.open();
    }
    expect(mobile.getMobileConnectionStatus()).toBe("disconnected");
  });

  it("waits for reconnect before the first lazy plugin bootstrap without queuing writes", async () => {
    const first = await connect();
    first.close(4403);
    const bootstrap = window.lensElectron!.invoke("plugins.interop_bootstrap", {});
    await expect(invokeBackend("sessions.send_message", {})).rejects.toThrow(/disconnect/i);
    mobile.retryMobileConnection();
    const next = Socket.instances[1];
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.map(f => f.command)).toEqual(["plugins.interop_bootstrap"]);
    next.result(next.sent[0].id, { ok: true });
    await expect(bootstrap).resolves.toEqual({ ok: true });
  });

  it("installs once on the serving origin without touching native hosts", async () => {
    const socket = await connect();
    await mobile.installMobileTransport();
    expect(Socket.instances).toHaveLength(1);
    expect(String(socket.url)).toBe("wss://owner.example:1234/lens/socket");
    const { createTauriPythonRuntime } = await import("../implementations/tauriPythonRuntime");
    expect(createTauriPythonRuntime()).toMatchObject({
      info: { kind: "remote" },
      capabilities: { supportsBackendBridge: true, supportsFolderPicker: false, supportsNativeWindowControls: false },
    });
  });

  it("keeps a native bridge intact", async () => {
    const bridge = {} as NonNullable<Window["lensElectron"]>;
    window.lensElectron = bridge;
    await mobile.installMobileTransport();
    expect(window.lensElectron).toBe(bridge);
    expect(Socket.instances).toHaveLength(0);
  });

  it("bounds failed handshakes and lets an explicit retry finish the original boot", async () => {
    const ready = mobile.installMobileTransport();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(Socket.instances).toHaveLength(6);
    expect(mobile.getMobileConnectionStatus()).toBe("disconnected");
    mobile.retryMobileConnection();
    Socket.instances[6].open();
    await ready;
    expect(mobile.getMobileConnectionStatus()).toBe("connected");
    Socket.instances[6].close(4403);
    expect(mobile.getMobileConnectionStatus()).toBe("disconnected");
  });

  it("matches replies by id, preserves typed errors and rejects plain errors", async () => {
    const socket = await connect();
    const args = { session_id: "s", task_id: "t" };
    const read = invokeBackend("sessions.list", args);
    const send = invokeBackend("sessions.send_message", args);
    expect(socket.sent[0]).toEqual({ type: "invoke", command: "sessions.list", args, id: expect.any(String) });
    socket.frame({ type: "result", id: socket.sent[1].id, envelope: {
      __lensInvokeResult: false, code: "NOT_ADMITTED", message: "busy",
    } });
    await expect(send).rejects.toMatchObject({ code: "NOT_ADMITTED" });
    socket.result(socket.sent[0].id, args);
    await expect(read).resolves.toEqual(args);
    const plain = invokeBackend("sessions.list", {});
    socket.frame({ type: "result", id: socket.sent[2].id, envelope: {
      __lensInvokeResult: false, message: "ordinary failure",
    } });
    await expect(plain).rejects.toThrow("ordinary failure");
    await expect(window.lensElectron!.invoke("bare")).rejects.toThrow(/wire-naming/);
    await expect(nativeListen("", vi.fn())).rejects.toThrow();
    await expect(window.lensElectron!.invoke("invalid.nested.verb")).rejects.toThrow();
    expect(socket.sent).toHaveLength(3);
  });

  it("shares subscriptions, rejects interrupted mutations, restores only live listeners and ignores stale frames", async () => {
    const changes: string[] = [];
    const stop = mobile.subscribeMobileConnection(() => changes.push(mobile.getMobileConnectionStatus()));
    const socket = await connect();
    const one = vi.fn();
    const two = vi.fn();
    const off1 = await nativeListen("token", one);
    const off2 = await nativeListen("token", two);
    const subscribe = { type: "subscribe", event: "token" };
    expect(socket.sent).toEqual([subscribe]);
    const send = invokeBackend("sessions.send_message", {});
    socket.close();
    await expect(send).rejects.toThrow(/disconnect/i);
    await expect(invokeBackend("sessions.send_message", {})).rejects.toThrow(/disconnect/i);
    off1();
    await vi.advanceTimersByTimeAsync(1000);
    const next = Socket.instances[1];
    next.open();
    expect(next.sent).toEqual([subscribe]);
    const frame = { type: "event", event: "token", payload: { session_id: "x", delta: "text" } };
    socket.frame(frame);
    next.frame(frame);
    expect(one).not.toHaveBeenCalled();
    expect(two).toHaveBeenCalledExactlyOnceWith({ payload: frame.payload });
    off2();
    off2();
    expect(next.sent).toEqual([subscribe, { type: "unsubscribe", event: "token" }]);
    next.close(1008);
    await vi.advanceTimersByTimeAsync(60000);
    expect(Socket.instances).toHaveLength(2);
    expect(changes).toEqual(["connecting", "connected", "reconnecting", "connected", "disconnected"]);
    stop();
    mobile.retryMobileConnection();
    expect(Socket.instances).toHaveLength(3);
  });

  it("limits buffered bytes and times out abandoned requests", async () => {
    const socket = await connect();
    socket.bufferedAmount = 32 * 1024 * 1024;
    await expect(invokeBackend("sessions.list", {})).rejects.toThrow();
    expect(socket.sent).toHaveLength(0);
    socket.bufferedAmount = 0;
    const timed = expect(invokeBackend("sessions.list", {})).rejects.toMatchObject({ code: "BACKEND_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(120000);
    await timed;
  });

  it.each(["bus", "lanes"] as const)("re-registers a live %s channel and forgets it on unsubscribe", async domain => {
    const socket = await connect();
    const args = domain === "lanes"
      ? { channel_id: "test", lane: "lens.core/settings", plugin_id: "lens.core", after_seq: null, epoch: null }
      : { channel_id: "test" };
    const event = domain + ":test";
    const listener = vi.fn();
    const off = await nativeListen(event, listener);
    const opening = invokeBackend(`${domain}.subscribe`, args);
    socket.result(socket.sent[1].id, { ok: true });
    await opening;
    socket.close();
    mobile.retryMobileConnection();
    const next = Socket.instances[1];
    next.open();
    expect(next.sent).toEqual([
      { type: "subscribe", event },
      { type: "invoke", id: expect.any(String), command: domain + ".subscribe", args },
    ]);
    next.result(next.sent[1].id, { ok: true });
    await vi.advanceTimersByTimeAsync(0);
    if (domain === "lanes") expect(listener).toHaveBeenCalledWith({
      payload: { type: "CUSTOM", name: "lane", value: { t: "gap", reason: "reset" } },
    });
    next.close();
    off();
    mobile.retryMobileConnection();
    const last = Socket.instances[2];
    last.open();
    expect(last.sent).toHaveLength(0);
  });

  it("opens web links as independent tabs and uploads selected files and composer images", async () => {
    const socket = await connect();
    await window.lensElectron!.openExternal("https://example.org/");
    expect(window.open).toHaveBeenCalledWith("https://example.org/", "_blank", "noopener,noreferrer");
    await expect(window.lensElectron!.openExternal("javascript:alert(1)")).rejects.toThrow();
    const image = writeImageAttachment({ name: "a.png", mimeType: "image/png", bytes: new Uint8Array([0, 255]).buffer });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent[0]).toMatchObject({
      type: "desktop", command: "writeImageAttachment", args: { name: "a.png", mimeType: "image/png", base64: "AP8=" },
    });
    socket.result(socket.sent[0].id, "/uploads/a.png");
    await expect(image).resolves.toBe("/uploads/a.png");
    const input = {
      files: [new File(["notes"], "note.txt", { type: "text/plain" })],
      onchange: () => {}, oncancel: () => {}, click() { this.onchange(); },
    };
    vi.stubGlobal("document", { createElement: () => input });
    const path = pickFilePath();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent[1]).toMatchObject({
      type: "desktop", command: "writeFileAttachment", args: { name: "note.txt", mimeType: "text/plain", base64: "bm90ZXM=" },
    });
    socket.result(socket.sent[1].id, "/uploads/note.txt");
    await expect(path).resolves.toBe("/uploads/note.txt");
    input.click = () => input.oncancel();
    await expect(pickFilePath()).resolves.toBeNull();
    expect(socket.sent).toHaveLength(2);
  });

  it("isolates a retired lane on reconnect and never retries it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await connect();
      await nativeListen("lanes:gone", vi.fn());
      const ack = invokeBackend("lanes.subscribe", { channel_id: "gone", lane: "lens.core/settings", plugin_id: "lens.core" });
      first.result(first.sent[1].id, { ok: true });
      await ack;
      first.close();
      mobile.retryMobileConnection();
      const next = Socket.instances[1];
      next.open();
      next.result(next.sent[1].id, { ok: false, refused: "unavailable" });
      await vi.advanceTimersByTimeAsync(0);
      expect(mobile.getMobileConnectionStatus()).toBe("connected");
      expect(warn).toHaveBeenCalledOnce();
      next.close();
      mobile.retryMobileConnection();
      const last = Socket.instances[2];
      last.open();
      expect(last.sent.some(frame => frame.command === "lanes.subscribe")).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("streams terminal replay then live output through the existing provider", async () => {
    const socket = await connect();
    const endpointId = "local-shell";
    const connection = createElectronTerminalProvider().connect({
      providerId: "lens.plugins.local.terminal", endpointId, writable: true, resizePty: true,
      metadata: { operatorDrawer: true },
    });
    expect(socket.sent[0]).toEqual({ type: "subscribe", event: "terminal:frame" });
    expect(socket.sent[1]).toMatchObject({ type: "desktop", command: "terminalAttach", args: { endpointId, profile: "user-shell" } });
    const payload = { attachId: "a", endpointId, kind: "output", data: "past" };
    socket.frame({ type: "event", event: "terminal:frame", payload });
    socket.result(socket.sent[1].id, { attachId: "a" });
    const terminal = await connection;
    const output = vi.fn();
    const exit = vi.fn();
    terminal.onExit?.(exit);
    terminal.onOutput(output);
    await terminal.start?.();
    socket.frame({ type: "event", event: "terminal:frame", payload: { ...payload, data: "live" } });
    expect(output.mock.calls).toEqual([["past", { history: true }], ["live", undefined]]);
    const input = terminal.write("x");
    expect(socket.sent[2]).toMatchObject({ type: "desktop", command: "terminalInput", args: { attachId: "a", data: "x" } });
    socket.result(socket.sent[2].id, null);
    await input;
    socket.close();
    expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: null, signal: null });
    mobile.retryMobileConnection();
    const next = Socket.instances[1];
    next.open();
    await expect(window.lensElectron!.terminalInput!("a", "stale")).rejects.toThrow();
    expect(next.sent).toEqual([{ type: "subscribe", event: "terminal:frame" }]);
    await terminal.close();
  });
});

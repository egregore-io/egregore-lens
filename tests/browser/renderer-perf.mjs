// Production fixture. Only the transport and damaged IndexedDB reads are
// simulated. Keep site data, network calls and actual agent sessions isolated.
import assert from "node:assert/strict";

export function reply({ command, args }, replies) {
  const name = args?.sessionId === "s_lake" ? "Lake" : "River";
  if (command === "nexus.session_transcript") {
    const events = Array.from({ length: 320 }, (_, i) => {
      const id = name + "-" + i;
      const row = { id, occurrenceId: id, when: i + 1 };
      return i % 8 === 3 ? { ...row, role: "tool", text: "", tool: {
        id, name: "exec", status: "done", args: '{"command":"fixture"}',
        result: "log ".repeat(8192),
      } } : { ...row, role: i % 8 ? "agent" : "user", text: id + " " + "sample ".repeat(64) };
    });
    return { ...replies[command], events, total: events.length };
  }
  if (command === "nexus.observe_tail") return {
    live: true, turnActive: false, events: [0, 1].map(i => ({
      id: name + "-tail-" + i, role: i ? "user" : "agent", text: name + " tail " + i, when: 321 + i,
    })),
  };
  if (command === "nexus.prompt") {
    const { clientMessageId, sessionId } = args;
    return { disposition: "acknowledged", sessionId, clientMessageId,
      receipt: { commandId: "fixture", sessionId, clientMessageId, state: "queued" } };
  }
  return replies[command] ?? { ok: true };
}

export function burst(emit) {
  for (let i = 0; i < 24; i++) emit({ seq: i + 2, kind: "output",
    chunk: btoa(("log " + "x".repeat(120) + "\r\n").repeat(256) + (i === 23 ? "Burst complete" : "")) });
}

export function evaluateBudget({ inputs, tasks }) {
  assert(inputs.length >= 20 && inputs.every(v => Number.isFinite(v) && v >= 0), "Missing input samples");
  const p95 = [...inputs].sort((a, b) => a - b)[Math.ceil(inputs.length * .95) - 1];
  return { p95, samples: inputs.length, violations: tasks.filter(task => task.duration > 50) };
}

// Correlate timings without changing the Long Tasks API verdict. Animation
// frames can span several tasks, so only report scripts overlapping this task.
export function attributeTask({ start, duration }, frames) {
  const overlap = e => e.start < start + duration && start < e.start + e.duration;
  const matching = frames.filter(overlap);
  const scripts = matching.flatMap(f => f.scripts).filter(overlap)
    .sort((a, b) => b.duration - a.duration).slice(0, 3);
  return { start, duration, scripts, frames: matching.map(({ scripts, ...frame }) => frame) };
}

async function install(page) {
  await page.evaluate(() => {
    const tasks = [], inputs = [];
    const observer = new PerformanceObserver(list => {
      for (const e of list.getEntries()) tasks.push({ start: e.startTime, duration: e.duration });
    });
    if (!PerformanceObserver.supportedEntryTypes.includes("longtask")) throw Error("Long Tasks API required");
    observer.observe({ type: "longtask" });
    const frames = [];
    if (PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")) {
      new PerformanceObserver(list => {
        for (const frame of list.getEntries()) {
          frames.push({
            start: frame.startTime, duration: frame.duration,
            renderStart: frame.renderStart, styleAndLayoutStart: frame.styleAndLayoutStart,
            scripts: frame.scripts.map(script => ({
              start: script.startTime, duration: script.duration,
              kind: script.invokerType, forcedLayout: script.forcedStyleAndLayoutDuration,
              asset: script.sourceURL?.match(/\/assets\/([\w.-]+\.js)(?:[?#]|$)/)?.[1] ?? null,
              offset: script.sourceCharPosition,
            })),
          });
        }
      }).observe({ type: "long-animation-frame" });
    }
    // Capture queued input delay too. The second frame is a conservative
    // upper bound on the preceding frame's presentation time.
    const record = event => {
      if (!event.isTrusted) return;
      const t = event.timeStamp;
      requestAnimationFrame(() => requestAnimationFrame(() => inputs.push(performance.now() - t)));
    };
    for (const type of ["keydown", "pointerdown"]) addEventListener(type, record, true);
    window.fixture = { tasks, inputs, frames, corruptReads: 0 };
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      const request = get.call(this, key);
      if (this.transaction.db.name === "lens-phone-v1" && this.name === "rows") {
        request.addEventListener("success", () => {
          Object.defineProperty(request, "result", { value: { iv: new Uint8Array(12), bytes: new Uint8Array(3) } });
          window.fixture.corruptReads++;
        });
      }
      return request;
    };
  });
}

export async function run({ page, nav, counts }) {
  await page.evaluate(() => document.fonts.ready);
  const reports = [];
  const phone = { width: 390, height: 844 };
  const input = page.locator("textarea.lens-composer-input:visible");
  const checkTail = async name => {
    const main = page.locator(".nx-main:visible");
    await main.getByText(name + " tail 1", { exact: true }).waitFor();
    const body = await main.innerText();
    assert(body.includes(name + " tail 0") && body.indexOf(name + " tail 0") < body.indexOf(name + " tail 1"), "Tail order drift");
    assert(!body.includes((name === "Lake" ? "River" : "Lake") + " tail "), "Stale conversation");
  };
  const select = async name => {
    await page.locator("[data-phone-chats]").getByText(name, { exact: true }).tap();
    await checkTail(name);
  };
  const sample = async (phase, action) => {
    await page.evaluate(() => { window.fixture.start = performance.now(); });
    await action();
    await page.waitForTimeout(250); // Allow pending paints and observer deliveries.
    const report = await page.evaluate(() => {
      const { tasks, inputs, start } = window.fixture;
      return { tasks: tasks.filter(t => t.start >= start), inputs: inputs.splice(0), frames: window.fixture.frames.splice(0) };
    });
    reports.push({ phase, ...evaluateBudget(report) });
    console.log("Measured", phase, JSON.stringify(reports.at(-1)));
    for (const task of reports.at(-1).violations) {
      console.log("Task detail", phase, JSON.stringify(attributeTask(task, report.frames)));
    }
  };
  const type = async () => {
    await input.click();
    await page.keyboard.type("Check incident report", { delay: 22 });
  };
  await install(page);
  await sample("phone switches + hydration + send", async () => {
    await select("River");
    for (const name of ["Lake", "River", "Lake", "River"]) {
      await nav.getByRole("button", { name: "Chats" }).tap();
      await select(name);
    }
    await type();
    await page.locator(".lens-composer-send:enabled:visible").tap();
    await page.locator(".nx-main:visible").getByText("Check incident report", { exact: true }).first().waitFor();
  });
  assert.equal(counts["nexus.prompt"], 1, "Expected exactly one submission");
  assert(counts["nexus.session_transcript"] >= 2, "Hydration was skipped");
  assert(await page.evaluate(() => window.fixture.corruptReads > 0), "Damaged cache was never read");
  await sample("desktop layout + active composer", async () => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator("html:not([data-lens-phone])").waitFor();
    await checkTail("River");
    await type();
  });
  await page.setViewportSize(phone);
  await sample("phone composer + terminal burst", async () => {
    await type();
    await page.getByRole("button", { name: "Switch agent: River", exact: true }).tap();
    await page.getByRole("button", { name: "Agent settings", exact: true }).tap();
    await page.locator(".lens-agent-terminal").tap();
    await page.getByRole("button", { name: "Open terminal", exact: true }).tap();
    await page.getByTestId("nexus-lane-terminal").getByText("Burst complete", { exact: false }).first().waitFor();
  });
  console.log("Lens production performance", JSON.stringify(reports));
  assert(reports.every(r => r.p95 < 100 && !r.violations.length), "Main-thread performance budget exceeded");
}

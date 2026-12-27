// A chat of 300 turns goes exactly as far as the wheel asks, on a slow machine too, while
// older rows come in at the top and an answer grows at the end. Nothing jumps and nothing is
// empty on the way. Run: node tests/browser/chat-scroll.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = await mkdtemp(join(tmpdir(), "lens-scroll-"));
let browser, server;

/** Notes in every frame where the drawn rows stand, and every notch of the wheel. */
function watch() {
  const seen = (window.seen = { on: false, frames: [], wheel: [], held: 0 });
  addEventListener("wheel", (event) => {
    if (!seen.on) return;
    seen.wheel.push([event.timeStamp, event.deltaY]);
    if (event.cancelable && event.defaultPrevented) seen.held += 1;
  }, { passive: true });
  const look = (now) => {
    requestAnimationFrame(look);
    const view = seen.on && document.querySelector("[data-lens-copilot-messages]");
    if (!view) return;
    const box = view.getBoundingClientRect();
    const rows = {};
    let filled = 0;
    for (const row of view.querySelectorAll("[data-reading-row]")) {
      const { top, bottom } = row.getBoundingClientRect();
      if (bottom <= box.top || top >= box.bottom) continue;
      rows[row.dataset.readingRow] = top;
      if (!row.hasAttribute("data-virtual-unmeasured")) filled += Math.min(bottom, box.bottom) - Math.max(top, box.top);
    }
    seen.frames.push({ now, rows, filled: filled / box.height });
  };
  requestAnimationFrame(look);
}

/** How far the content moved in all, and the most it moved in one frame that the wheel had not asked for. */
function movement({ frames, wheel }) {
  let owed = 0, next = 0, travelled = 0, jump = 0;
  for (let n = 1; n < frames.length; n++) {
    while (next < wheel.length && wheel[next][0] <= frames[n].now + 20) owed -= wheel[next++][1];
    const moves = Object.keys(frames[n].rows).filter((id) => id in frames[n - 1].rows)
      .map((id) => frames[n].rows[id] - frames[n - 1].rows[id]).sort((a, b) => a - b);
    if (!moves.length) continue;
    const move = moves[moves.length >> 1];
    travelled += move;
    jump = Math.max(jump, move * owed < 0 ? Math.abs(move) : Math.abs(move) - Math.abs(owed));
    owed -= move;
  }
  return { travelled, jump, emptiest: Math.min(...frames.map((frame) => frame.filled)) };
}

try {
  server = await createServer({ base: "/", cacheDir, logLevel: "error", server: { hmr: false, watch: null, fs: { strict: false } } });
  server.httpServer.listen(0, "127.0.0.1");
  await once(server.httpServer, "listening");
  const origin = process.env.LENS_TEST_ORIGIN ?? `http://127.0.0.1:${server.httpServer.address().port}/tests/browser/fixtures/chat-scroll`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--enable-smooth-scrolling"] });
  for (const writes of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    page.setDefaultTimeout(60_000);
    const failures = [];
    page.on("pageerror", (error) => failures.push(error.message));
    await page.addInitScript(watch);
    await page.goto(`${origin}/`);
    await page.waitForFunction(() => window.fixture?.open);
    await page.evaluate(() => window.fixture.open("river"));
    await page.locator("[data-lens-copilot-messages]").waitFor();
    await page.waitForFunction(() => !document.querySelector(".lens-chat-skeleton-shell"));
    const atEnd = () => page.evaluate(() => { const view = document.querySelector("[data-lens-copilot-messages]"); return view.scrollHeight - view.scrollTop - view.clientHeight; });
    assert(await atEnd() <= 1, "the chat opens at its end");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    if (writes) await page.evaluate(() => { window.fixture.live(true); let n = 0; setInterval(() => window.fixture.write(` word${n++}${n % 30 ? "" : "\n\n"}`), 50); });
    await page.waitForTimeout(500);
    if (writes) {
      assert(await atEnd() < 80, "the end is followed while the answer grows");
      // Lines that come in at once are followed with a glide, not a step.
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      const steps = await page.evaluate(async () => {
        const view = document.querySelector("[data-lens-copilot-messages]"), from = view.scrollTop, tops = [from];
        window.fixture.write("\n\n" + "one\n\n".repeat(8));
        for (let n = 0; n < 40; n++) { await new Promise(requestAnimationFrame); tops.push(view.scrollTop); }
        return { grown: tops.at(-1) - from, largest: Math.max(...tops.slice(1).map((top, n) => top - tops[n])) };
      });
      assert(steps.grown > 150 && steps.largest < steps.grown * 0.7, `followed with a glide: ${JSON.stringify(steps)}`);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    }
    await page.mouse.move(500, 400);
    await page.evaluate(() => { window.seen.on = true; });
    const wheel = async (deltaY, times) => {
      const sent = [];
      for (let n = 0; n < times; n++) {
        sent.push(cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 500, y: 400, deltaX: 0, deltaY }));
        await page.waitForTimeout(45);
      }
      await Promise.all(sent);
      await page.waitForTimeout(700);
    };
    await wheel(-120, 130);
    await wheel(120, 60);
    await wheel(-120, 60);
    const { travelled, jump, emptiest } = movement(await page.evaluate(() => { window.seen.on = false; return window.seen; }));
    const shown = `${writes ? "while an answer grows" : "quiet"}: moved ${Math.round(travelled)} of 15600, largest jump ${Math.round(jump)}, emptiest view ${Math.round(emptiest * 100)}%`;
    assert(Math.abs(travelled - 15_600) < 160, shown);
    assert(jump < 60, shown);
    assert(emptiest > 0.75, shown);
    assert.equal(await page.evaluate(() => window.seen.held), 0, "the wheel is left to the browser");
    // All the way up: every older page comes in. Then the way back to the end.
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await page.evaluate(async () => {
      const view = document.querySelector("[data-lens-copilot-messages]");
      for (let step = 0; step < 1200 && !document.querySelector('[data-reading-row="river-1"]'); step++) { view.scrollTop -= 1500; await new Promise((done) => setTimeout(done, 40)); }
    });
    assert(await page.locator('[data-reading-row="river-1"]').count(), "the first message can be reached");
    await page.locator("[data-lens-jump-to-latest]").click();
    await page.waitForTimeout(1500);
    assert(await atEnd() < 80, "the button leads to the end");
    assert.deepEqual(failures, []);
    console.log("Scrolls", shown);
    await page.close();
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(cacheDir, { recursive: true, force: true });
}

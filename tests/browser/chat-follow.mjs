// Focused real Chromium scrolling against the same component for desktop and phones.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chromium } from "playwright";
import { createServer } from "vite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cacheDir = await mkdtemp(join(tmpdir(), "lens-follow-"));
let browser, server;
const failures = [];
try {
  server = await createServer({ base: "/", cacheDir, logLevel: "error",
    server: { hmr: false, watch: null, fs: { allow: [process.cwd(), cacheDir] } } });
  server.httpServer.listen(0, "127.0.0.1");
  await once(server.httpServer, "listening");
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch();
  for (const width of [1200, 390]) {
    const touch = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: touch, hasTouch: touch });
    page.setDefaultTimeout(6500);
    page.on("pageerror", error => failures.push(error.message));
    try {
      await page.goto(origin + "/tests/browser/fixtures/chat-follow/");
      const chat = page.locator("[data-lens-copilot-messages]");
      await page.waitForFunction(() => document.querySelector("[data-lens-copilot-messages]")?.scrollTop > 200);
      const top = () => chat.evaluate(el => el.scrollTop);
      const pinned = await top();
      const cdp = await page.context().newCDPSession(page);
      const finger = (type, y, timestamp) => cdp.send("Input.dispatchTouchEvent", {
        type, timestamp, touchPoints: y ? [{ x: 170, y }] : [],
      });
      if (touch) {
        await finger("touchStart", 260);
        for (const y of [285, 307, 330]) await finger("touchMove", y);
      } else {
        await page.mouse.move(560, 340);
        await page.mouse.wheel(0, -48);
      }
      await page.waitForFunction(start => document.querySelector("[data-lens-copilot-messages]").scrollTop < start - 12, pinned);
      const reading = await top();
      await page.evaluate(() => {
        let ticks = 0;
        const timer = setInterval(() => {
          dispatchEvent(new Event("stream"));
          if (++ticks === 12) clearInterval(timer);
        }, 40);
      });
      if (touch) {
        // A token lands with the thumb still down, then the list coasts
        // after release. Neither interval may be forced back to the tail.
        await chat.getByText("Another", { exact: true }).first().waitFor({ state: "attached" });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const during = await top();
        await chat.evaluate(el => el.addEventListener("scrollend", () => { el.dataset.settled = "true"; }, { once: true }));
        const t = Date.now() / 1000;
        for (const [i, y] of [350, 378, 416, 464].entries()) await finger("touchMove", y, t + i * .016);
        await finger("touchEnd", null, t + .052);
        assert(during <= reading + 2, "streaming interrupted touch scroll");
        await page.locator("[data-lens-copilot-messages][data-settled]").waitFor({ state: "attached" });
        // Distance beyond the last 134px of finger travel proves a fling.
        assert(during - await top() > 140, "expected momentum after release");
      }
      await chat.getByText("Another", { exact: true }).nth(11).waitFor({ state: "attached" });
      assert(await top() <= reading + 2, "streaming pulled reader down");
      const jump = page.locator("[data-lens-jump-to-latest]");
      if (touch) await jump.tap();
      else await jump.click();
      const atEnd = () => {
        const el = document.querySelector("[data-lens-copilot-messages]");
        return el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
      };
      await page.waitForFunction(atEnd);
      await page.evaluate(() => dispatchEvent(new Event("stream")));
      await chat.getByText("Another", { exact: true }).nth(12).waitFor({ state: "attached" });
      await page.waitForFunction(atEnd);
      console.log("Stream follow passed", width);
    } catch (error) {
      failures.push(width + ": " + error.stack);
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await server?.close();
  await rm(cacheDir, { recursive: true, force: true });
}

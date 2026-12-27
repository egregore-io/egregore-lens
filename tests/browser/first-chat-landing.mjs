// Real Chromium: from Send to the whole first answer, the person's message does not move
// by a pixel, the working line stays until the answer is there, and the picker stays usable.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = await mkdtemp(join(tmpdir(), "lens-landing-"));
let browser, server;
const failures = [];
try {
  server = await createServer({ base: "/", cacheDir, logLevel: "error",
    server: { hmr: false, watch: null, fs: { allow: [process.cwd(), cacheDir] } } });
  server.httpServer.listen(0, "127.0.0.1");
  await once(server.httpServer, "listening");
  const origin = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch(process.env.LENS_CHROMIUM ? { executablePath: process.env.LENS_CHROMIUM } : {});
  for (const [name, width, search, pick, slower] of [
    ["short answer", 1400, "?kind=opencode", false],
    ["answer longer than the window", 1400, "?kind=opencode&long", false],
    ["answer longer than the window, slow computer", 1400, "?kind=opencode&long", false, 12],
    ["another program, narrow, another model and message meanwhile", 390, "?kind=claude", true],
  ]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(60000);
    page.on("pageerror", error => failures.push(`${name}: ${error.message}`));
    try {
      await page.goto(origin + "/tests/browser/fixtures/first-chat-landing/" + search);
      await page.getByRole("button", { name: "Model: First" }).waitFor();
      await page.getByLabel("Message").fill("Hello there");
      await page.evaluate(() => {
        window.frames = [];
        const look = () => {
          const mine = document.querySelector(".nx-session-chat .lens-chat-turn-user");
          if (mine) {
            const { left, top, width, height } = mine.getBoundingClientRect();
            const chip = document.querySelector(".nx-session-chat button.lens-composer-model-chip .lens-composer-chip-model");
            window.frames.push({
              box: [left, top, width, height].join(), chip: chip?.innerText.trim() ?? "no button",
              working: !!document.querySelector(".nx-session-chat .lens-composer-auxbar-working"),
              answer: document.querySelector(".nx-session-chat").innerText.includes("What would you like"),
            });
          }
          requestAnimationFrame(look);
        };
        look();
      });
      if (slower) await (await page.context().newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: slower });
      await page.getByLabel("Send").click();
      if (pick) {
        await page.locator(".nx-session-chat button.lens-composer-model-chip").click();
        await page.getByRole("menuitemcheckbox", { name: "Second" }).click();
        await page.keyboard.press("Escape");
        await page.locator(".nx-session-chat textarea").fill("And this");
        await page.locator(".nx-session-chat textarea").press("Enter");
      }
      await page.waitForFunction(() => window.frames.at(-1)?.answer);
      await page.waitForTimeout(slower ? 5000 : 1200);
      const { frames, sent } = await page.evaluate(() => ({ frames: window.frames, sent: window.sent }));
      const boxes = [...new Set(frames.map(frame => frame.box))];
      assert.equal(boxes.length, 1, `the message moved: ${boxes.join(" -> ")}`);
      assert(frames.some(frame => frame.working), "no working line");
      assert(frames.every(frame => frame.working || frame.answer), "a frame had neither the working line nor the answer");
      // A second message waits for an answer of its own.
      if (!pick) assert(frames.every(frame => !(frame.working && frame.answer)), "the working line outlived the arriving answer");
      assert.deepEqual([...new Set(frames.map(frame => frame.chip))], pick ? ["First", "Second"] : ["First"]);
      if (search.includes("long")) {
        // Held in place, and the way to the end is still open.
        await page.locator("[data-lens-copilot-messages]").evaluate(el => { if (el.scrollTop > 0) throw new Error("scrolled"); });
        await page.getByRole("button", { name: "Jump to latest" }).click();
        await page.waitForFunction(() => {
          const el = document.querySelector("[data-lens-copilot-messages]");
          return el.scrollTop + el.clientHeight > el.scrollHeight - 4;
        });
      }
      if (pick) assert.deepEqual(sent, [["model", "made-up/Second"], ["message", "And this"]]);
      console.log(`ok - ${name}: ${frames.length} frames, message at ${boxes[0]}`);
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(cacheDir, { recursive: true, force: true });
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}

// Under Obsidian Deco nothing that a chat shows sticks out of the text, and the message
// box stands centred under it. Run: node tests/browser/chat-edges.mjs
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const cacheDir = process.env.LENS_TEST_CACHE ?? await mkdtemp(join(tmpdir(), "lens-edges-"));
const pictures = process.env.LENS_TEST_PICTURES;
const failures = [];
let browser, server;

/** Where words, pictures and surfaces are painted, cut by whatever clips them. */
function measure() {
  const near = (a, b) => Math.abs(a - b) < 0.75;
  const edges = (node) => { const { left, right } = node.getBoundingClientRect(); return { left, right }; };
  const column = document.querySelector(".lens-copilot__column");
  const text = edges(column);
  const box = edges(document.querySelector(".lens-composer-frame"));
  const wrong = [];
  const say = (what, at) => wrong.push(`${what} ${Math.round(at.left * 10) / 10} to ${Math.round(at.right * 10) / 10}`);
  if (!near(box.left - text.left, text.right - box.right)) say("box, not centred", box);
  for (const turn of column.querySelectorAll(".lens-copilot__turn")) {
    if (!near(edges(turn).left, text.left) || !near(edges(turn).right, text.right)) say("turn", edges(turn));
  }
  const note = edges(document.querySelector(".nx-banner"));
  if (!near(note.left, text.left) || !near(note.right, text.right)) say("note over the chat", note);
  const bubbles = [...column.querySelectorAll(".lens-chat-user-bubble")];
  for (const bubble of bubbles) if (!near(edges(bubble).right, text.right)) say("bubble", edges(bubble));
  const starts = [...column.querySelectorAll(".lens-chat-turn-assistant p, .lens-chat-work-line, .lens-interactive-frame")]
    .filter((node) => !node.closest(".lens-chat-steps, .lens-chat-event-more, .lens-chat-tag, blockquote, li") && !node.parentElement.closest(".lens-interactive-frame"));
  for (const node of starts) if (!near(edges(node).left, text.left)) say(`start of ${node.className || node.tagName}`, edges(node));
  let seen = 0;
  const check = (node, rect) => {
    let { left, right } = rect;
    for (let up = node; up && up !== column; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (style.overflowX !== "visible") { const clip = edges(up); left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
      if (style.opacity === "0" || style.visibility === "hidden") return;
    }
    if (right - left < 1) return;
    seen += 1;
    if (left < text.left - 0.75 || right > text.right + 0.75) say(`${node.tagName} ${node.getAttribute("class") ?? ""}`.slice(0, 90), { left, right });
  };
  for (const node of column.querySelectorAll("*")) {
    const style = getComputedStyle(node);
    const painted = style.backgroundColor !== "rgba(0, 0, 0, 0)" || style.backgroundImage !== "none" || style.borderLeftWidth !== "0px" || style.borderRightWidth !== "0px" || /^(svg|img|video|canvas)$/i.test(node.tagName);
    if (painted) check(node, node.getBoundingClientRect());
    for (const child of node.childNodes) {
      if (child.nodeType !== 3 || !child.data.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(child);
      for (const rect of range.getClientRects()) check(node, rect);
    }
  }
  return { wrong: [...new Set(wrong)], width: text.right - text.left, seen, bubbles: bubbles.length, starts: starts.length };
}

try {
  server = await createServer({ base: "/", cacheDir, logLevel: "error", server: { hmr: false, watch: null, fs: { strict: false } } });
  server.httpServer.listen(0, "127.0.0.1");
  await once(server.httpServer, "listening");
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const cases = [736, 1280, 2337].flatMap((width) => ["sleek", "detailed"].map((detail) => ({ width, detail })));
  for (const { width, detail, chosen } of [...cases, { width: 1280, detail: "sleek", chosen: 36 }]) {
    const name = `${width} ${detail}${chosen ? ` at a chat width of ${chosen}rem` : ""}`;
    // Tall enough for the whole chat, so that every row is drawn.
    const page = await browser.newPage({ viewport: { width, height: 7000 } });
    page.setDefaultTimeout(60_000);
    page.on("pageerror", (error) => failures.push(`${name}: ${error.message}`));
    await page.route("**/*", (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
    try {
      await page.goto(`${origin}/tests/browser/fixtures/chat-edges/?detail=${detail}${chosen ? `&width=${chosen}` : ""}`);
      await page.getByText("Work that goes on", { exact: true }).waitFor();
      await page.locator(".lens-copilot__column table").waitFor();
      await page.waitForTimeout(700);
      for (const open of [false, true]) {
        if (open) {
          await page.evaluate(() => { for (const line of document.querySelectorAll("button.lens-chat-work-line[aria-expanded=false]")) line.click(); });
          await page.waitForTimeout(500);
        }
        const found = await page.evaluate(measure);
        if (pictures) await page.screenshot({ path: `${pictures}/${width}-${detail}${chosen ? `-${chosen}` : ""}${open ? "-open" : ""}.png` });
        assert(found.seen > 100 && found.bubbles > 8 && found.starts > 20, `little was drawn: ${JSON.stringify(found)}`);
        assert.deepEqual(found.wrong, [], `${open ? "opened" : "closed"}, the text is ${found.width} wide`);
      }
      // Nothing stands under a message by itself; pointed at, its buttons end where it ends.
      const mine = page.locator(".lens-chat-turn-user").first();
      const under = () => mine.evaluate((turn) => {
        const shown = [...turn.querySelectorAll(".lens-chat-action-row *, .lens-chat-user-delivery-status")].filter((node) => {
          for (let up = node; up !== turn; up = up.parentElement) if (getComputedStyle(up).opacity === "0") return false;
          return node.getBoundingClientRect().width > 0;
        }).map((node) => node.getBoundingClientRect());
        const bubble = turn.querySelector(".lens-chat-user-bubble").getBoundingClientRect();
        return { shown: shown.length, below: shown.every((rect) => rect.top >= bubble.bottom - 1), gap: bubble.right - Math.max(...shown.map((rect) => rect.right)) };
      });
      if (detail === "sleek") assert.equal((await under()).shown, 0);
      await mine.locator(".lens-chat-user-bubble").hover();
      await page.waitForTimeout(400);
      const buttons = await under();
      assert(buttons.shown > 1 && buttons.below && Math.abs(buttons.gap) <= 10, JSON.stringify(buttons));
      if (pictures) await page.screenshot({ path: `${pictures}/${width}-${detail}-pointed.png` });
      console.log("Within the text", name);
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await server?.close();
  if (!process.env.LENS_TEST_CACHE) await rm(cacheDir, { recursive: true, force: true });
}

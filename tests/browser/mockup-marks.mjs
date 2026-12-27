// Chromium check of the marks on a mock-up: the frame and number of a comment lie
// on their element while anything inside the page moves, and hide when it is out
// of sight. The real canvas, phone frame and desktop picker over a page that
// scrolls inside itself.
//
// Run: node tests/browser/mockup-marks.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../", import.meta.url));
const built = process.env.LENS_FIXTURE_DIST;
const out = process.argv[2] === "--build" ? process.argv[3] : built ?? await mkdtemp(join(tmpdir(), "lens-mockup-marks-"));
const shots = process.env.LENS_SHOTS;
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

if (process.argv[2] === "--build") {
  const { build } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  await build({
    configFile: false,
    root: join(root, "tests/browser/fixtures/mockup-marks"),
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: {
      alias: {
        "@lens/plugin": join(root, "src/plugin/index.ts"),
        "lucide-react": join(root, "src/ui/design/icons/lensIcons.ts"),
        "lucide-stock": join(root, "node_modules/lucide-react/dist/esm/lucide-react.mjs"),
        "@": join(root, "src"),
      },
      dedupe: ["react", "react-dom"],
    },
    define: { __LENS_VERSION__: '"fixture"', __LENS_EDITOR_PREVIEW__: "false", __LENS_EGREGORE_CHAT__: "false", __LENS_PANE_SPLITTING__: "true" },
    build: {
      outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 1e9,
      commonjsOptions: { include: [/node_modules/, /electron\/mockup/] },
    },
  });
  process.exit(0);
}

const failures = [];
let checks = 0;
let browser;

async function open(query, viewport) {
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(8_000);
  page.on("pageerror", (error) => failures.push(`page error: ${error.message}`));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    try {
      const body = await readFile(join(out, decodeURIComponent(url.pathname)));
      return await route.fulfill({ body, contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  await page.goto(`${ORIGIN}/index.html${query}`);
  const frame = await (await page.locator("iframe").waitFor({ state: "attached" }), page.locator("iframe").elementHandle()).then((el) => el.contentFrame());
  await frame.waitForFunction(() => document.readyState === "complete");
  await page.waitForTimeout(300);
  return { page, frame };
}

/** Marks these elements, as a comment on each would. */
async function mark({ page, frame }, selectors) {
  const targets = await frame.evaluate((list) => list.map((selector) => {
    const el = document.querySelector(selector);
    const parts = [];
    for (let n = el; n !== document.body; n = n.parentNode) parts.unshift([...n.parentNode.childNodes].indexOf(n));
    return { key: "element:" + parts.join("."), quote: (el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 280) };
  }), selectors);
  await page.evaluate(([names, found]) => window.setNotes(names.map((id, i) => ({
    id, number: i + 1, version: 1, entries: [], resolved: false, state: "sent",
    anchor: { page: 1, x: 0.4, y: 0.4, width: 0.1, height: 0.1, ...found[i] },
  }))), [selectors, targets]);
  await settle(page);
}
const settle = (page, ms = 160) => page.waitForTimeout(ms);

/** Where the element can be seen on the screen, or null; and where its mark and number are. */
async function compare({ page, frame }, selector) {
  const seen = await frame.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el?.getClientRects().length || !el.checkVisibility()) return null;
    let { left, top, right, bottom } = el.getBoundingClientRect();
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p !== document.documentElement && p !== document.body && getComputedStyle(p).overflow === "visible") continue;
      const r = p === document.documentElement || p === document.body ? { left: 0, top: 0 } : p.getBoundingClientRect();
      const x = r.left + p.clientLeft, y = r.top + p.clientTop;
      left = Math.max(left, x); top = Math.max(top, y); right = Math.min(right, x + p.clientWidth); bottom = Math.min(bottom, y + p.clientHeight);
    }
    return right - left > 1 && bottom - top > 1 ? [left, top, right - left, bottom - top] : null;
  }, selector);
  const drawn = await page.evaluate((s) => {
    const holder = document.querySelector("iframe"), box = holder.getBoundingClientRect();
    const clip = document.querySelector(".mockups-board-clip")?.getBoundingClientRect();
    const pin = document.querySelector(`[data-review-pin=${JSON.stringify(s)}]`);
    const el = pin?.parentElement.querySelector(".review-page-mark");
    const list = (r) => [r.left, r.top, r.width, r.height];
    return { x: box.left, y: box.top, scale: box.width / holder.offsetWidth, clip: clip && list(clip), mark: el ? list(el.getBoundingClientRect()) : null, pin: pin ? list(pin.getBoundingClientRect()) : null };
  }, selector);
  const want = seen && [drawn.x + seen[0] * drawn.scale, drawn.y + seen[1] * drawn.scale, seen[2] * drawn.scale, seen[3] * drawn.scale];
  return { want, mark: drawn.mark, pin: drawn.pin };
}
async function follows(at, selector, when) {
  const { want, mark, pin } = await compare(at, selector);
  assert.ok(want, `${selector} can be seen ${when}`);
  const near = mark && want.every((n, i) => Math.abs(n - mark[i]) <= 2);
  assert.ok(near, `${selector} ${when}: the frame is at ${mark?.map(Math.round)}, the element at ${want.map(Math.round)}`);
  assert.ok(Math.abs(pin[0] + pin[2] / 2 - want[0]) <= 2 && Math.abs(pin[1] + pin[3] / 2 - want[1]) <= 2, `${selector} ${when}: its number is on its corner`);
}
async function hidden(at, selector, when) {
  const { want, mark, pin } = await compare(at, selector);
  assert.equal(want, null, `${selector} is out of sight ${when}`);
  assert.ok(!mark && !pin, `${selector} ${when}: no frame is drawn, but there is one at ${mark?.map(Math.round)}`);
}
const scroll = async ({ page, frame }, selector, top, left = 0) => { await frame.evaluate(([s, y, x]) => document.querySelector(s).scrollTo(x, y), [selector, top, left]); await settle(page); };

const ALL = ["#tall", "#in1", "#after", "#kept", "#far", "#later", "#row3", "#row30", "#head"];
const CASES = {
  "stays on its element while an area inside the page scrolls": async (at) => {
    await mark(at, ALL);
    await follows(at, "#tall", "at rest");
    await follows(at, "#head", "at rest");
    await scroll(at, "#sheet", 90);
    await follows(at, "#tall", "with its top scrolled away");
    await follows(at, "#head", "beside the area");
    await scroll(at, "#sheet", 460);
    await hidden(at, "#tall", "scrolled away");
    await follows(at, "#in1", "with the outer area scrolled");
    await scroll(at, "#inner", 90);
    await follows(at, "#in1", "half inside the inner area");
    await scroll(at, "#inner", 200);
    await hidden(at, "#in1", "scrolled away in the inner area");
    await hidden(at, "#row30", "below its own list");
    await scroll(at, "#list", 1500);
    await hidden(at, "#row3", "above its own list");
    await follows(at, "#row30", "scrolled into its list");
    await scroll(at, "#sheet", 5000);
    await hidden(at, "#far", "to the right of its area");
    await scroll(at, "#wide", 0, 1100);
    await follows(at, "#far", "scrolled in sideways");
    assert.deepEqual(await at.page.evaluate(() => window.state.missing), [], "what is only out of sight is not called missing");
  },
  "follows folding, also with a movement": async (at) => {
    await mark(at, ALL);
    await scroll(at, "#sheet", 500);
    await follows(at, "#after", "before the fold");
    await at.frame.evaluate(() => document.querySelector("#folds").classList.add("shut"));
    await settle(at.page, 550);
    await follows(at, "#after", "after a fold that moves");
    await scroll(at, "#sheet", 5000);
    await follows(at, "#kept", "in an open fold");
    await at.frame.evaluate(() => { document.querySelector("#more").open = false; });
    await settle(at.page);
    await hidden(at, "#kept", "in a closed fold");
    await at.frame.evaluate(() => { document.querySelector("#more").open = true; });
    await settle(at.page);
    await follows(at, "#kept", "in a fold opened again");
  },
  "finds its element again after the page draws itself anew, and says when it is gone": async (at) => {
    await mark(at, ALL);
    await scroll(at, "#sheet", 90);
    await at.frame.evaluate(() => window.draw());
    await settle(at.page);
    await follows(at, "#tall", "after a new drawing");
    await at.frame.evaluate(() => document.querySelector("#tall").replaceWith("nothing"));
    await settle(at.page);
    const { mark: left } = await compare(at, "#tall");
    assert.equal(left, null, "no frame without an element");
    assert.ok((await at.page.evaluate(() => window.state.missing)).includes("#tall"), "a gone element is called missing");
  },
  "follows zoom and a pane that changes size": async (at, board) => {
    await mark(at, ALL);
    await scroll(at, "#sheet", 90);
    await at.page.evaluate((on) => on ? window.setShown(500) : window.setZoom(1.2), board);
    await settle(at.page, 300);
    await follows(at, "#tall", "zoomed");
    const { height } = at.page.viewportSize();
    await at.page.setViewportSize({ width: 620, height });
    await settle(at.page, 400);
    await follows(at, "#tall", "in a narrower pane");
    await follows(at, "#row3", "in a narrower pane");
  },
  "measures nothing while nothing moves, and keeps up with fifty marks": async (at) => {
    await mark(at, Array.from({ length: 50 }, (_, i) => `#row${i}`));
    await at.frame.evaluate(() => {
      window.asked = 0;
      const ask = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () { window.asked += 1; return ask.call(this); };
      const spin = document.createElement("i");
      document.body.append(spin);
      spin.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 400, iterations: Infinity });
    });
    await settle(at.page, 400);
    await at.frame.evaluate(() => { window.asked = 0; });
    await settle(at.page, 700);
    assert.equal(await at.frame.evaluate(() => window.asked), 0, "no element is measured at rest");
    const slowest = await at.frame.evaluate(async () => {
      let worst = 0, last = performance.now();
      for (let i = 0; i < 60; i += 1) {
        document.querySelector("#list").scrollTop = i * 20;
        await new Promise(requestAnimationFrame);
        worst = Math.max(worst, performance.now() - last); last = performance.now();
      }
      return worst;
    });
    console.log(`fifty marks: the slowest of 60 frames took ${Math.round(slowest)} ms`);
    await settle(at.page);
    await follows(at, "#row22", "after sixty frames of scrolling");
  },
  "keeps the open comment while its element is out of sight": async (at) => {
    await mark(at, ALL);
    await at.page.evaluate(() => window.setActive("#tall"));
    await settle(at.page);
    await at.page.locator("#card textarea").fill("Half an answer");
    await scroll(at, "#sheet", 460);
    await hidden(at, "#tall", "scrolled away");
    assert.equal(await at.page.locator("#card textarea").inputValue(), "Half an answer");
  },
};

try {
  if (!built) execFileSync(process.execPath, ["--max-old-space-size=4096", fileURLToPath(import.meta.url), "--build", out], { stdio: "inherit" });
  if (shots) await mkdir(shots, { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  for (const [where, query, board] of [["desktop", "?on=desktop", false], ["desktop board", "?on=desktop&board=700", true], ["phone", "?on=phone", false], ["phone board", "?on=phone&board=700", true]]) {
    for (const [name, run] of Object.entries(CASES)) {
      if (process.env.LENS_ONLY && !`${where}: ${name}`.includes(process.env.LENS_ONLY)) continue;
      checks += 1;
      const at = await open(query, { width: 900, height: 620 });
      try {
        // A page that hangs is a failure of its own, not the end of the run.
        await Promise.race([run(at, board), new Promise((_, late) => setTimeout(() => late(new Error("took longer than 25 s")), 25_000).unref())]);
      } catch (error) {
        failures.push(`${where}: ${name}: ${error.message.split("\n").slice(0, 3).join(" | ")}`);
        if (shots) await at.page.screenshot({ path: join(shots, `failed-${checks}.png`), timeout: 4_000 }).catch(() => undefined);
      }
      await Promise.race([at.page.close(), new Promise((done) => setTimeout(done, 3_000))]);
    }
  }
} finally {
  await browser?.close();
  if (!built) await rm(out, { recursive: true, force: true });
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`marks on a mock-up: ${checks} checks passed`);

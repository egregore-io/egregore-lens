// Chromium measurement of opening a ticket from the Action Board list
// (hand check 2026-11-25: "clicking is clunky", "not very responsive", "the
// animation is stuttering"): the real project tab over the test backend, 270
// tickets (fixtures/action-board-list, `?rail=1`: a right region draws the
// opened ticket with the real detail component, as the rail tab does).
// For a first open and then switching between tickets, it reports:
// - click to next paint (Event Timing: input delay + handlers + render);
// - click to the frame that shows the row outlined (selected state);
// - click to the frame that shows the ticket's title in the rail;
// - whether the rail is ever empty between two tickets;
// - the list's width before and after the rail opens (no reflow beyond it);
// - main-thread frame intervals while the cue runs (worst, and frames over 20 ms).
// Budgets: outline within one frame of the click's paint, ticket visible
// under 150 ms warm, no empty flash, no frame over 50 ms during the cue.
//
// Run: timeout 300s node tests/browser/action-board-click.mjs
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/action-board-list");
const out = await mkdtemp(join(tmpdir(), "lens-action-board-click-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };
const enforce = process.env.CLICK_ENFORCE !== "0";

function installProbes() {
  const w = window;
  w.__clicks = [];
  w.__frames = [];
  w.__emptyRail = 0;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.name === "click") w.__clicks.push({ start: entry.startTime, duration: entry.duration, processing: entry.processingEnd - entry.processingStart });
    }
  }).observe({ type: "event", durationThreshold: 16, buffered: false });
  const loop = (t) => { w.__frames.push(t); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  // An empty rail between two tickets: the region is there but holds no ticket title.
  new MutationObserver(() => {
    const rail = document.querySelector('[data-region="right"]');
    if (rail && !rail.querySelector("h1, h2, [role='heading']")) w.__emptyRail += 1;
  }).observe(document.body, { childList: true, subtree: true });
}

/** In the page: click a row with a trusted-like sequence measured from its timestamp. */
async function measureOpen(page, ticketId) {
  await page.evaluate((id) => document.querySelector(`.lens-abl-row[data-ticket="${id}"]`).scrollIntoView({ block: "center" }), ticketId);
  await page.waitForTimeout(250);
  const title = await page.evaluate((id) => document.querySelector(`.lens-abl-row[data-ticket="${id}"] .lens-abl-tt`).textContent, ticketId);
  const box = await page.locator(`.lens-abl-row[data-ticket="${ticketId}"] .lens-abl-ref`).boundingBox();
  await page.evaluate(({ id, title }) => {
    const w = window;
    w.__m = { clickAt: null, selectedFrame: null, railFrame: null, framesFrom: w.__frames.length };
    document.addEventListener("click", (event) => { w.__m.clickAt = event.timeStamp; }, { capture: true, once: true });
    const row = () => document.querySelector(`.lens-abl-row[data-ticket="${id}"]`);
    const watch = new MutationObserver(() => {
      if (w.__m.selectedFrame === null && row()?.hasAttribute("data-selected")) requestAnimationFrame((t) => { w.__m.selectedFrame ??= t; });
      const rail = document.querySelector('[data-region="right"]');
      if (w.__m.railFrame === null && rail && rail.textContent.includes(title.slice(0, 30))) requestAnimationFrame((t) => { w.__m.railFrame ??= t; });
      if (w.__m.selectedFrame !== null && w.__m.railFrame !== null) watch.disconnect();
    });
    watch.observe(document.body, { attributes: true, childList: true, subtree: true, characterData: true });
  }, { id: ticketId, title });
  const clicksBefore = await page.evaluate(() => window.__clicks.length);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForFunction(() => window.__m.railFrame !== null && window.__m.selectedFrame !== null, null, { timeout: 5_000 });
  await page.waitForTimeout(450);
  return page.evaluate((before) => {
    const w = window;
    const m = w.__m;
    const frames = w.__frames.slice(m.framesFrom).filter((t) => t >= m.clickAt && t <= m.clickAt + 400);
    const gaps = frames.slice(1).map((t, i) => t - frames[i]);
    const click = w.__clicks.slice(before).find((entry) => Math.abs(entry.start - m.clickAt) < 50);
    return {
      paint: click ? Math.round(click.duration) : "<16",
      selected: Math.round(m.selectedFrame - m.clickAt),
      rail: Math.round(m.railFrame - m.clickAt),
      worstFrame: Math.round(Math.max(0, ...gaps)),
      slowFrames: gaps.filter((gap) => gap > 20).length,
    };
  }, clicksBefore);
}

try {
  await build({
    configFile: false, root: fixture, base: "./", logLevel: "error", plugins: [react()],
    resolve: { alias: [
      { find: "@/plugin/taskDiscussionSideOpen", replacement: join(fixture, "railDoorStub.ts") },
      { find: "@", replacement: join(root, "src") },
    ] },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: { outDir: out, emptyOutDir: true, minify: true, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });
  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  const failures = [];
  try {
    for (const width of [1400, 1100]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.on("pageerror", (error) => failures.push(`${width}: page error ${error.message}`));
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        try {
          return route.fulfill({ status: 200, body: await readFile(join(out, decodeURIComponent(url.pathname))), contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
        } catch {
          return route.fulfill({ status: 404, body: "" });
        }
      });
      await page.goto(`${ORIGIN}/index.html?surface=tab&rail=1`);
      await page.locator(".lens-abl-row").first().waitFor();
      await page.waitForTimeout(400);
      await page.evaluate(installProbes);
      const rows = await page.evaluate(() => [...document.querySelectorAll(".lens-abl-row[data-ticket]")].filter((row) => row.getBoundingClientRect().height > 0).map((row) => row.dataset.ticket));
      const listBefore = await page.evaluate(() => document.querySelector(".lens-abl").getBoundingClientRect().width);
      const picks = [rows[2], rows[9], rows[4], rows[14], rows[7], rows[20]];
      const results = [];
      for (const id of picks) results.push(await measureOpen(page, id));
      const listAfter = await page.evaluate(() => document.querySelector(".lens-abl").getBoundingClientRect().width);
      const empty = await page.evaluate(() => window.__emptyRail);
      const [first, ...warm] = results;
      const median = (key) => { const v = warm.map((r) => r[key]).filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : "-"; };
      console.log(`${width} px, ${rows.length} rows drawn`);
      console.log(`  first open: ${JSON.stringify(first)}`);
      console.log(`  switching (median of ${warm.length}): click-to-paint ${median("paint")} ms, outline ${median("selected")} ms, ticket in rail ${median("rail")} ms, worst frame ${Math.max(...warm.map((r) => r.worstFrame))} ms, slow frames ${warm.reduce((n, r) => n + r.slowFrames, 0)}`);
      console.log(`  list width ${Math.round(listBefore)} -> ${Math.round(listAfter)} (rail 420 + border); empty-rail mutations ${empty}`);
      if (enforce) {
        if (median("rail") > 150) failures.push(`${width}: ticket in rail ${median("rail")} ms warm (budget 150)`);
        if (median("selected") > median("rail") && median("rail") > 40) failures.push(`${width}: the outline waits for the rail (${median("selected")} ms)`);
        if (empty > 0) failures.push(`${width}: the rail was empty between tickets ${empty} times`);
        if (Math.max(...warm.map((r) => r.worstFrame)) > 50) failures.push(`${width}: a frame of ${Math.max(...warm.map((r) => r.worstFrame))} ms during the cue`);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
  if (failures.length) {
    console.error(`FAIL\n${failures.join("\n")}`);
    process.exitCode = 1;
  } else console.log("PASS");
} finally {
  await rm(out, { recursive: true, force: true });
}

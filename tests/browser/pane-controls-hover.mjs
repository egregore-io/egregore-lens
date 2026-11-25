// Standalone CSS regression; no application/runtime or network access.
// Run: timeout 60s node tests/browser/pane-controls-hover.mjs
//
// The pane control row (split right, split down, maximize, float, detach,
// close) is hidden at rest and shown on pane hover, keyboard focus, an open
// menu, or a coarse pointer. Markup mirrors TileFrame -> SurfaceTitleBar ->
// ChromeActionButton (pinned by paneControlsHover.test.tsx); every rule comes
// from shipped CSS. The left rail's own close control must not be affected.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const root = new URL("../../", import.meta.url);
const cssFiles = [
  ...["reset", "tokens", "typography", "space", "radius", "elevation", "motion"]
    .map((name) => `src/ui/design/foundations/${name}.css`),
  "src/ui/workbench/layout/tiling.css",
];
const css = (await Promise.all(cssFiles.map((file) => readFile(new URL(file, root), "utf8")))).join("\n");
const icon = '<svg class="lens-layout-action-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M4 4h16v16H4z"/></svg>';
const labels = ["Split right", "Split down", "Maximize Notes", "Float Notes", "Detach Notes to a window", "Close Notes"];
const frame = (id, active, title) => `
  <section class="lens-tile-frame${active ? " lens-tile-frame-active" : ""}" data-surface-id="${id}" style="flex:1">
    <header class="lens-tile-frame-chrome">
      ${title ? `<span class="lens-tile-frame-title" title="${title}">${title}</span>` : '<span class="lens-tile-frame-title-spacer" aria-hidden="true"></span>'}
      <div class="lens-tile-frame-actions">
        ${labels.map((label, index) => `<button type="button" class="lens-tile-frame-action${index === 5 ? " lens-tile-frame-action-close" : ""}" aria-label="${label}" title="${label}" data-frame="${id}">${icon}</button>`).join("")}
      </div>
    </header>
    <div class="lens-tile-frame-body"><p style="margin:0;padding:8px">Body of ${id}</p><button type="button" class="body-button">Inside ${id}</button></div>
  </section>`;
const markup = `<!doctype html><html><head><style>${css}</style>
  <style>body { margin:0; font-family: var(--lens-font-ui); }</style></head><body>
  <div style="display:flex;height:600px">
    <aside class="lens-rail-tile-frame" data-region="left" style="width:200px">
      <div class="lens-rail-tile-frame-chrome"><span class="lens-rail-tile-frame-title">Rail</span>
        <div class="lens-rail-tile-frame-actions"><button type="button" class="lens-rail-tile-frame-action" aria-label="Close Rail">x</button></div>
      </div>
    </aside>
    <button type="button" id="before">before</button>
    <div style="display:flex;flex:1">${frame("left-pane", true, "A long pane title that needs room to truncate")}${frame("right-pane", false, null)}</div>
  </div></body></html>`;

const browser = await chromium.launch({ headless: true, timeout: 10_000 });
const failures = [];
const check = async (name, fn) => {
  try { await fn(); } catch (error) { failures.push(`${name}: ${error.message}`); }
};
const settle = (page) => page.waitForTimeout(220);
const opacity = (page, id) => page.evaluate((frameId) => Number(getComputedStyle(
  document.querySelector(`[data-surface-id="${frameId}"] .lens-tile-frame-actions`)).opacity), id);
const geometry = (page) => page.evaluate(() => [...document.querySelectorAll(
  ".lens-tile-frame-chrome, .lens-tile-frame-title, .lens-tile-frame-actions, .lens-tile-frame-action, .lens-tile-frame-body")]
  .map((node) => { const r = node.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].join(","); }));
const away = (page) => page.mouse.move(1190, 630);

try {
  const context = await browser.newContext({ viewport: { width: 1200, height: 640 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  await page.route("**/*", (route) => route.abort());
  await page.setContent(markup);
  await page.evaluate(() => {
    document.body.dataset.clicks = "";
    for (const button of document.querySelectorAll(".lens-tile-frame-action")) {
      button.addEventListener("click", () => { document.body.dataset.clicks += `${button.dataset.frame}:${button.getAttribute("aria-label")};`; });
    }
  });
  await away(page);
  await settle(page);
  const rest = await geometry(page);

  await check("hidden at rest, the active pane included", async () => {
    assert.equal(await opacity(page, "left-pane"), 0);
    assert.equal(await opacity(page, "right-pane"), 0);
  });

  await check("pane body hover shows only that pane's row, no layout shift, clickable", async () => {
    await page.hover('[data-surface-id="right-pane"] .lens-tile-frame-body p');
    await settle(page);
    assert.equal(await opacity(page, "right-pane"), 1);
    assert.equal(await opacity(page, "left-pane"), 0);
    assert.deepEqual(await geometry(page), rest, "geometry changed between rest and hover");
    const target = page.locator('[data-surface-id="right-pane"] [aria-label="Split down"]');
    const box = await target.boundingBox();
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label"),
      [box.x + box.width / 2, box.y + box.height / 2]);
    assert.equal(hit, "Split down", "split control is not the hit target");
    await target.click();
    assert.match(await page.evaluate(() => document.body.dataset.clicks), /right-pane:Split down;/);
  });

  await check("a mouse click does not leave the row stuck visible", async () => {
    await away(page);
    await settle(page);
    assert.equal(await opacity(page, "right-pane"), 0);
  });

  await check("header strip hover shows the row", async () => {
    await page.hover('[data-surface-id="left-pane"] .lens-tile-frame-title');
    await settle(page);
    assert.equal(await opacity(page, "left-pane"), 1);
    assert.deepEqual(await geometry(page), rest, "geometry changed on header hover");
    await away(page);
    await settle(page);
  });

  await check("keyboard: tab order unchanged and the focused row is visible", async () => {
    await page.focus("#before");
    await page.keyboard.press("Tab");
    const seen = [];
    for (let index = 0; index < 6; index += 1) {
      seen.push(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")));
      if (index === 0) {
        await settle(page);
        assert.equal(await opacity(page, "left-pane"), 1, "row hidden while its control has keyboard focus");
        assert.equal(await opacity(page, "right-pane"), 0);
      }
      await page.keyboard.press("Tab");
    }
    assert.deepEqual(seen, labels);
    await page.evaluate(() => document.activeElement?.blur());
    await settle(page);
  });

  await check("an open menu keeps the row visible", async () => {
    await page.evaluate(() => document.querySelector('[data-surface-id="right-pane"] [aria-label="Float Notes"]').setAttribute("aria-expanded", "true"));
    await away(page);
    await settle(page);
    assert.equal(await opacity(page, "right-pane"), 1);
    await page.evaluate(() => document.querySelector('[data-surface-id="right-pane"] [aria-label="Float Notes"]').setAttribute("aria-expanded", "false"));
    await settle(page);
    assert.equal(await opacity(page, "right-pane"), 0);
  });

  await check("left rail close control is unaffected", async () => {
    const value = await page.evaluate(() => Number(getComputedStyle(document.querySelector(".lens-rail-tile-frame-actions")).opacity));
    assert.equal(value, 1);
  });

  await check("reduced motion drops the fade", async () => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const duration = await page.evaluate(() => getComputedStyle(document.querySelector(".lens-tile-frame-actions")).transitionDuration);
    assert.equal(duration, "0s");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const normal = await page.evaluate(() => getComputedStyle(document.querySelector(".lens-tile-frame-actions")).transitionDuration);
    assert.equal(normal, "0.12s");
  });
  await context.close();

  await check("coarse pointer keeps the row visible at rest", async () => {
    const touch = await browser.newContext({ viewport: { width: 1200, height: 640 }, hasTouch: true, isMobile: true });
    const touchPage = await touch.newPage();
    await touchPage.route("**/*", (route) => route.abort());
    await touchPage.setContent(markup);
    const coarse = await touchPage.evaluate(() => matchMedia("(pointer: coarse)").matches);
    assert.equal(coarse, true, "emulation did not produce a coarse pointer");
    assert.equal(await opacity(touchPage, "left-pane"), 1);
    assert.equal(await opacity(touchPage, "right-pane"), 1);
    await touch.close();
  });
} finally {
  await browser.close();
}

if (failures.length) {
  console.error(`pane-controls-hover: ${failures.length} failure(s)\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("pane-controls-hover: all checks passed");

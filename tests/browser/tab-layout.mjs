// Standalone CSS regression; no application/runtime or network access.
// Run: timeout 45s node tests/browser/tab-layout.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = new URL("../../", import.meta.url);
const cssFiles = [
  ...["reset", "tokens", "typography", "space", "radius", "elevation", "motion"]
    .map((name) => `src/ui/design/foundations/${name}.css`),
  "src/ui/design/primitives/primitives.css",
  "src/ui/design/patterns/patterns.css",
  "src/ui/features/explorer/ExplorerSurface.css",
  "src/ui/features/browser/browser.css",
];
const css = (await Promise.all(cssFiles.map((file) => readFile(new URL(file, root), "utf8")))).join("\n");
const escape = (value) => value.replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[character]);
const title = "When does the long website title wrap into four lines in the Browser tab?";
const unbroken = "VeryLongUnbrokenWebsiteTitle".repeat(8);

// Mirrors BrowserWebsiteTabs -> TabStrip -> Button/IconButton. Mounted React
// tests separately guard this markup; all layout rules come from shipped CSS.
const markup = (titles) => `<!doctype html><html><head><style>${css}</style>
  <style>body { font-family: var(--lens-font-ui); }</style></head><body>
  <main class="browser-surface" style="height:480px">
    <div></div><div class="browser-website-tabs">
    <div class="lens-tab-strip file-preview-web-tabs" role="tablist" aria-label="Open websites">
      ${titles.map((label, index) => `<div class="lens-tab-strip-item file-preview-tab-shell browser-web-tab-shell" data-active="${index === 0}">
        <button class="lens-button file-preview-web-tab" data-lens-variant="${index === 0 ? "primary" : "ghost"}"
          data-active="${index === 0}" type="button" role="tab" aria-selected="${index === 0}" title="https://example.invalid/${index}">
          <span>${escape(label)}</span>
        </button>
        <button class="lens-button lens-icon-button file-preview-tab-close browser-page-promote"
          data-lens-variant="ghost" type="button" aria-label="Open ${escape(label)} in new pane" title="Open ${escape(label)} in new pane">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M21 14v7H3V3h7"/></svg>
        </button>
      </div>`).join("")}
    </div>
    <button class="lens-button lens-icon-button browser-new-tab" data-lens-variant="ghost"
      type="button" aria-label="New tab" title="New tab">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
    </button></div><div></div><div class="browser-content"></div>
  </main></body></html>`;

const browser = await chromium.launch({ headless: true, timeout: 10_000 });
const failures = [];
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  const requests = [];
  await page.route("**/*", (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  for (const width of [280, 960]) {
    await page.setViewportSize({ width, height: 600 });
    for (const [scenario, titles] of [
      ["long title", [title]],
      ["unbroken title", [unbroken]],
      ["many tabs", Array.from({ length: 12 }, (_, index) => `${index + 1}. ${title}`)],
    ]) {
      await page.setContent(markup(titles));
      await page.evaluate(() => {
        document.querySelector(".browser-new-tab").addEventListener("click", () => {
          document.body.dataset.newTabClicks = String(Number(document.body.dataset.newTabClicks ?? 0) + 1);
        });
      });
      await page.getByRole("button", { name: "New tab", exact: true }).click();
      const result = await page.evaluate(() => {
        const strip = document.querySelector('[role="tablist"]');
        const newTab = document.querySelector(".browser-new-tab");
        const bounds = (node) => {
          const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
          return { left, right, top, bottom, width, height };
        };
        const tabs = [...strip.querySelectorAll(".browser-web-tab-shell")].map((shell) => {
          const button = shell.querySelector('[role="tab"]');
          const label = button.querySelector("span");
          const action = shell.querySelector(".browser-page-promote");
          const style = getComputedStyle(label);
          const range = document.createRange();
          range.selectNodeContents(label);
          return {
            shell: bounds(shell), button: bounds(button), label: bounds(label), action: bounds(action),
            siblings: button.parentElement === action.parentElement && !button.contains(action),
            lines: new Set([...range.getClientRects()].map((rect) => rect.top)).size,
            whiteSpace: style.whiteSpace, textOverflow: style.textOverflow, overflow: style.overflowX,
            clipped: label.scrollWidth > label.clientWidth,
          };
        });
        const newTabBefore = bounds(newTab);
        strip.scrollLeft = strip.scrollWidth;
        const newTabAfter = bounds(newTab);
        const newTabHit = document.elementFromPoint(
          newTabAfter.left + newTabAfter.width / 2,
          newTabAfter.top + newTabAfter.height / 2,
        );
        return {
          tabs, scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth,
          scrollLeft: strip.scrollLeft,
          strip: bounds(strip), newTabBefore, newTabAfter,
          newTabSibling: newTab.parentElement === strip.parentElement && !strip.contains(newTab),
          newTabHit: newTab === newTabHit || newTab.contains(newTabHit),
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      await page.getByRole("button", { name: "New tab", exact: true }).click();
      const newTabClicks = await page.evaluate(() => Number(document.body.dataset.newTabClicks));
      const check = (condition, message) => {
        if (!condition) failures.push(`${width}px ${scenario}: ${message}`);
      };
      check(!result.pageOverflow, "page must not overflow horizontally");
      check(result.newTabSibling, "new-tab button must be outside the scrolling tabstrip");
      check(result.newTabAfter.width >= 24 && result.newTabAfter.height >= 24,
        "new-tab button must have a target of at least 24px");
      check(result.newTabAfter.left >= 0 && result.newTabAfter.right <= width
        && result.newTabAfter.left >= result.strip.right - 0.5,
      "new-tab button must remain within the viewport beside the tabstrip");
      check(result.newTabAfter.top >= result.strip.top - 0.5 && result.newTabAfter.bottom <= result.strip.bottom + 0.5,
        "new-tab button must remain on the same row as the tabstrip");
      check(result.newTabBefore.left === result.newTabAfter.left && result.newTabBefore.top === result.newTabAfter.top,
        "scrolling tabs must not move the new-tab button");
      check(result.newTabHit && newTabClicks === 2, "new-tab button must remain visible and clickable before/after scrolling");
      for (const [index, tab] of result.tabs.entries()) {
        const prefix = `tab ${index + 1}`;
        check(tab.siblings, `${prefix}: title button and action must be siblings in one shell`);
        check(tab.lines === 1, `${prefix}: label wrapped into ${tab.lines} lines`);
        check(tab.whiteSpace === "nowrap" && tab.textOverflow === "ellipsis" && tab.overflow === "hidden",
          `${prefix}: label must use one-line clipped ellipsis`);
        check(tab.clipped, `${prefix}: long title must actually truncate`);
        check(tab.shell.width <= 180.5, `${prefix}: shell exceeds 180px`);
        check(tab.action.width >= 16 && tab.action.height >= 16, `${prefix}: action target is smaller than 16px`);
        check(tab.action.left >= tab.shell.left - 0.5 && tab.action.right <= tab.shell.right + 0.5
          && tab.action.top >= tab.shell.top - 0.5 && tab.action.bottom <= tab.shell.bottom + 0.5,
        `${prefix}: action escapes its shell`);
        check(tab.button.right <= tab.action.left + 0.5, `${prefix}: title button overlaps action`);
      }
      if (titles.length > 1) {
        check(result.scrollWidth > result.clientWidth && result.scrollLeft > 0,
          "many tabs must scroll within the strip instead of crushing controls");
      }
      console.log(`${width}px ${scenario}: ${JSON.stringify({
        firstTabLines: result.tabs[0].lines,
        shellWidth: result.tabs[0].shell.width,
        actionWidth: result.tabs[0].action.width,
        scrollLeft: result.scrollLeft,
        newTabWidth: result.newTabAfter.width,
        newTabClicks,
        pageOverflow: result.pageOverflow,
      })}`);
    }
  }
  assert.deepEqual(requests, [], "fixture must not issue network requests");
  assert.deepEqual(failures, [], "Browser website tabs must remain single-line, contained and scrollable");
  console.log(`PASS ${fileURLToPath(import.meta.url)}: 6 Chromium layout cases`);
} finally {
  await browser.close();
}

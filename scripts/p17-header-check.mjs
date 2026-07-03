import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(2000);
// open a thread
const chan = page.locator('.nx-chan-row', { hasText: "Team Leaders" }).first();
await chan.click({ force: true, timeout: 8000 });
await page.waitForTimeout(4000);
const thread = await page.evaluate(() => {
  const tileTitle = document.querySelector('[data-surface-kind] .lens-tile-frame-title');
  const nxHeader = document.querySelector('.nx-thread-header');
  return {
    tileTitleText: tileTitle?.textContent ?? null,   // should be NULL (suppressed → spacer)
    tileTitleExists: !!tileTitle,
    hasSpacer: !!document.querySelector('.lens-tile-frame-title-spacer'),
    windowControlsKept: !!document.querySelector('.lens-tile-frame-actions'),
    nxThreadHeader: nxHeader?.textContent?.slice(0,40) ?? null,
    nxFontSize: nxHeader ? getComputedStyle(nxHeader).fontSize : null,
  };
});
console.log("THREAD:", JSON.stringify(thread));
await page.screenshot({ path: "docs/ui-screenshots/nexus-SINGLE-HEADER.png" });
process.exit(0);

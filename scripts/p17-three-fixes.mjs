import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(2000);
// FIX 1: open a thread — check ONE header (no nx-thread-header)
const chan = page.locator('.nx-chan-row', { hasText: "Team Leaders" }).first();
await chan.click({ force: true, timeout: 8000 });
await page.waitForTimeout(3500);
const h = await page.evaluate(() => ({
  nxThreadHeader: !!document.querySelector('.nx-thread-header'),  // should be FALSE
  appHeaderTitle: document.querySelector('.lens-header-title-pill, .lens-app-header')?.textContent?.slice(0,30) ?? null,
  panelHeaderEl: !!document.querySelector('.lens-chat-panel-header'),  // should be FALSE
}));
console.log("HEADER:", JSON.stringify(h));
// FIX 3: open the New-channel modal — check centered + portaled to body
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 5000 });
await page.waitForTimeout(1000);
const m = await page.evaluate(() => {
  const overlay = document.querySelector('.nx-modal-overlay');
  const panel = document.querySelector('.nx-modal-panel');
  const r = panel?.getBoundingClientRect();
  return {
    portaledToBody: overlay?.parentElement === document.body,
    overlayFixed: overlay ? getComputedStyle(overlay).position : null,
    panelCenteredX: r ? Math.abs((r.left + r.width/2) - window.innerWidth/2) < 40 : null,
    memberChips: document.querySelectorAll('.nx-member-chip').length,
    primaryBtnBg: getComputedStyle(document.querySelector('.nx-btn-primary'))?.backgroundColor ?? null,
  };
});
console.log("MODAL:", JSON.stringify(m));
await page.screenshot({ path: "docs/ui-screenshots/nexus-THREE-FIXES.png" });
process.exit(0);

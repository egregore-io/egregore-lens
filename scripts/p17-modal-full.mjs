import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 6000 });
await page.waitForTimeout(700);
await page.locator('#nx-new-channel-name').fill("design-review").catch(()=>{});
await page.locator('.nx-input-search input').fill("li").catch(()=>{});  // search "li" -> liv
await page.waitForTimeout(400);
const r = await page.evaluate(() => {
  const panel = document.querySelector('.nx-modal-panel');
  const primary = document.querySelector('.nx-btn-primary');
  return {
    panelBg: getComputedStyle(panel).backgroundColor,
    primaryBg: getComputedStyle(primary).backgroundColor,
    searchBox: !!document.querySelector('.nx-input-search input'),
    visibleChips: [...document.querySelectorAll('.nx-member-chip-name')].map(e=>e.textContent),
  };
});
console.log(JSON.stringify(r));
// clear search to show all for the screenshot
await page.locator('.nx-input-search input').fill("").catch(()=>{});
await page.locator('.nx-member-chip', { hasText: "liv" }).first().click({ force:true }).catch(()=>{});
await page.locator('.nx-member-chip', { hasText: "hugo" }).first().click({ force:true }).catch(()=>{});
await page.waitForTimeout(400);
await page.screenshot({ path: "docs/ui-screenshots/nexus-MODAL-BLACK.png" });
process.exit(0);

import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 6000 });
await page.waitForTimeout(700);
await page.locator('#nx-new-channel-name').fill("design-review").catch(()=>{});
// select two rows
await page.locator('.nx-person-row', { hasText: "liv" }).first().click({ force:true }).catch(()=>{});
await page.locator('.nx-person-row', { hasText: "hugo" }).first().click({ force:true }).catch(()=>{});
// open the search button
await page.locator('.nx-search-btn').first().click({ force:true }).catch(()=>{});
await page.waitForTimeout(300);
await page.locator('.nx-search-input input').fill("be").catch(()=>{});
await page.waitForTimeout(400);
const r = await page.evaluate(() => ({
  searchInputVisible: !!document.querySelector('.nx-search-input input'),
  visibleRows: [...document.querySelectorAll('.nx-person-name')].map(e=>e.textContent),
  checkedRows: document.querySelectorAll('.nx-person-row[data-on="true"]').length,
  checkBg: (() => { const c = document.querySelector('.nx-person-row[data-on="true"] .nx-person-check'); return c ? getComputedStyle(c).backgroundColor : null; })(),
}));
console.log(JSON.stringify(r));
// clear search to show all for screenshot
await page.locator('.nx-search-input input').fill("").catch(()=>{});
await page.waitForTimeout(300);
await page.screenshot({ path: "docs/ui-screenshots/nexus-MODAL-LIST.png" });
process.exit(0);

import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 6000 });
await page.waitForTimeout(700);
await page.locator('#nx-new-channel-name').fill("design-review").catch(()=>{});
await page.locator('.nx-input-search input').fill("").catch(()=>{});
await page.locator('.nx-member-chip', { hasText: "liv" }).first().click({ force:true }).catch(()=>{});
await page.locator('.nx-member-chip', { hasText: "hugo" }).first().click({ force:true }).catch(()=>{});
// focus the name input to check no glow
await page.locator('#nx-new-channel-name').focus().catch(()=>{});
await page.waitForTimeout(400);
const r = await page.evaluate(() => {
  const panel = document.querySelector('.nx-modal-panel');
  const input = document.querySelector('#nx-new-channel-name');
  const cs = getComputedStyle(panel);
  return {
    panelBg: cs.backgroundColor,
    panelBorderColor: cs.borderColor,
    inputFocusShadow: getComputedStyle(input).boxShadow,
  };
});
console.log(JSON.stringify(r));
await page.screenshot({ path: "docs/ui-screenshots/nexus-MODAL-BLACK2.png" });
process.exit(0);

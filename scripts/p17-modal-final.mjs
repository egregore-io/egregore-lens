import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 6000 });
await page.waitForTimeout(800);
await page.locator('#nx-new-channel-name').fill("design-review").catch(()=>{});
await page.locator('.nx-member-chip', { hasText: "liv" }).first().click({ force: true }).catch(()=>{});
await page.locator('.nx-member-chip', { hasText: "beatrice" }).first().click({ force: true }).catch(()=>{});
await page.waitForTimeout(500);
const r = await page.evaluate(() => {
  const sub = document.querySelector('.nx-modal-panel button[type="submit"]');
  const cs = sub ? getComputedStyle(sub) : null;
  return {
    submitBg: cs?.backgroundColor ?? null, submitColor: cs?.color ?? null,
    selectedChips: document.querySelectorAll('.nx-member-chip[data-on="true"]').length,
  };
});
console.log(JSON.stringify(r));
await page.screenshot({ path: "docs/ui-screenshots/nexus-MODAL-FINAL.png" });
process.exit(0);

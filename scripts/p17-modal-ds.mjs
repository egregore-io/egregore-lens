import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 6000 });
await page.waitForTimeout(800);
await page.locator('#nx-new-channel-name').fill("design-review").catch(()=>{});
await page.locator('.nx-member-chip', { hasText: "liv" }).first().click({ force: true }).catch(()=>{});
await page.waitForTimeout(400);
const r = await page.evaluate(() => {
  const p = document.querySelector('.nx-btn-primary');
  const cs = p ? getComputedStyle(p) : null;
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--lens-accent').trim();
  const chip = document.querySelector('.nx-member-chip[data-on="true"]');
  return {
    primaryBg: cs?.backgroundColor, primaryColor: cs?.color, primaryRadius: cs?.borderRadius,
    appAccent: accent,
    chipRadius: chip ? getComputedStyle(chip).borderRadius : null,
  };
});
console.log(JSON.stringify(r, null, 1));
await page.screenshot({ path: "docs/ui-screenshots/nexus-MODAL-DS.png" });
process.exit(0);

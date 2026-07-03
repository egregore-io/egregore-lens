import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
// re-open modal after reload (need base nav)
const add = page.locator('.nx-rail-add').first();
if (await add.count()) {
  await add.click({ force: true }).catch(()=>{});
  await page.waitForTimeout(800);
  await page.locator('#nx-new-channel-name').fill("x").catch(()=>{});
  await page.waitForTimeout(300);
}
const r = await page.evaluate(() => {
  const b = document.querySelector('.nx-btn-primary');
  if (!b) return { noBtn: true };
  const cs = getComputedStyle(b);
  return { bg: cs.backgroundColor, color: cs.color };
});
console.log(JSON.stringify(r));
process.exit(0);

import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.locator('#nx-new-channel-name').fill("felix-test-chan");
await page.waitForTimeout(400);
const r = await page.evaluate(() => {
  const b = document.querySelector('.nx-btn-primary');
  const cs = getComputedStyle(b);
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--lens-accent').trim();
  return { enabledBg: cs.backgroundColor, color: cs.color, appAccent: accent };
});
console.log(JSON.stringify(r));
process.exit(0);

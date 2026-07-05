import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9225");
const page = browser.contexts()[0].pages()[0];
const input = page.locator('textarea.lens-composer-input').first();
const t0 = Date.now();
for (let i = 0; i < 45; i++) {
  await page.waitForTimeout(2000);
  const v = await input.inputValue().catch(() => "gone");
  const toasts = await page.locator(".lens-toast, [role='alert']").allTextContents().catch(() => []);
  if (v === "" || toasts.length) {
    console.log(JSON.stringify({ afterMs: Date.now() - t0, value: v, toasts }));
    process.exit(0);
  }
}
console.log(JSON.stringify({ afterMs: Date.now() - t0, value: await input.inputValue(), toasts: [] }));
process.exit(0);

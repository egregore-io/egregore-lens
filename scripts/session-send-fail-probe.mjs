import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9225");
const page = browser.contexts()[0].pages()[0];
const input = page.locator("textarea.lens-composer-input").first();
await input.click();
await input.fill("probe2: failure should surface");
await page.keyboard.press("Enter");
const t0 = Date.now();
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(1500);
  const toasts = await page.locator(".lens-toast, [role='alert'], [class*=toast]").allTextContents().catch(() => []);
  const real = toasts.filter((t) => t.trim());
  if (real.length) {
    console.log(JSON.stringify({ afterMs: Date.now() - t0, toasts: real, draft: await input.inputValue() }));
    process.exit(0);
  }
}
console.log(JSON.stringify({ afterMs: Date.now() - t0, toasts: [], draft: await input.inputValue() }));
process.exit(0);

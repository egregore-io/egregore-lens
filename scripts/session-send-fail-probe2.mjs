import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9225");
const page = browser.contexts()[0].pages()[0];
// open harbor session lane
await page.locator('.nx-agent-card-row:has-text("hugo")').first().click({ timeout: 8000 });
await page.waitForTimeout(1500);
const input = page.locator("textarea.lens-composer-input").first();
await input.click();
await input.fill("probe3: dead agent should error loudly");
await page.keyboard.press("Enter");
const t0 = Date.now();
for (let i = 0; i < 25; i++) {
  await page.waitForTimeout(1500);
  const toasts = (await page.locator(".lens-toast, [role='alert'], [class*=toast]").allTextContents().catch(() => [])).filter(t => t.trim());
  const draft = await input.inputValue();
  if (toasts.length) {
    console.log(JSON.stringify({ afterMs: Date.now() - t0, toasts, draftKept: draft.length > 0 }));
    process.exit(0);
  }
}
console.log(JSON.stringify({ timedOut: true, draft: await input.inputValue() }));
process.exit(0);

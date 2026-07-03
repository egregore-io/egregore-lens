import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
const result = await page.evaluate(() => ({
  dashboard: !!document.querySelector('[data-testid="nexus-dashboard"]'),
  gateError: document.querySelector('[data-testid="plugin-gate-error"]')?.textContent?.slice(0, 300) ?? null,
  wizard: !!document.querySelector('.nx-wizard'),
  banner: document.querySelector('.nx-banner')?.textContent?.slice(0, 160) ?? null,
  toasts: [...document.querySelectorAll('[class*="toast"]')].map(t => t.textContent?.slice(0, 90)),
}));
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-plugin-backend-live.png" });
process.exit(0);

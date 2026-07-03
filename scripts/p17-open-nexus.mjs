import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const item = page.getByText("Nexus", { exact: true }).first();
await item.click({ force: true, timeout: 15000 });
await page.waitForTimeout(6000);
const result = await page.evaluate(() => ({
  dashboard: !!document.querySelector('[data-testid="nexus-dashboard"]'),
  banner: document.querySelector('.nx-banner')?.textContent?.slice(0, 120) ?? null,
  cards: [...document.querySelectorAll('.nx-card')].map(c => c.textContent),
  gateError: document.querySelector('[data-testid="plugin-gate-error"]')?.textContent?.slice(0, 200) ?? null,
  title: document.title,
}));
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-plugin-LIVE-BUS.png" });
process.exit(0);

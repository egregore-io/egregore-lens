import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const state = await page.evaluate(() => ({
  dashboard: !!document.querySelector('[data-testid="nexus-dashboard"]'),
  cards: [...document.querySelectorAll('.nx-card')].map(c => c.textContent),
  banner: document.querySelector('.nx-banner')?.textContent?.slice(0, 80) ?? null,
}));
console.log(JSON.stringify(state));
await page.screenshot({ path: "docs/ui-screenshots/nexus-plugin-LIVE-BUS.png" });
process.exit(0);

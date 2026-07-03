import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(5000);
const result = await page.evaluate(() => {
  const dash = document.querySelector('[data-testid="nexus-dashboard"]');
  return {
    dashboard: !!dash,
    banner: document.querySelector('.nx-banner')?.textContent?.slice(0, 120) ?? null,
    cards: [...document.querySelectorAll('.nx-card')].map(c => c.textContent),
    railAgents: [...document.querySelectorAll('.nx-sess-title')].map(e => e.textContent?.trim()).slice(0, 8),
    railChannels: [...document.querySelectorAll('.nx-chan-row .nx-name')].map(e => e.textContent).slice(0, 8),
  };
});
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-plugin-LIVE-BUS.png" });
process.exit(0);

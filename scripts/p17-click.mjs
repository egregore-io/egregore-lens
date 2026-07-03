import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.getByText("Nexus", { exact: true }).first().click();
await page.waitForTimeout(4000);
const result = await page.evaluate(() => ({
  dashboard: !!document.querySelector('[data-testid="nexus-dashboard"]'),
  gateError: document.querySelector('[data-testid="plugin-gate-error"]')?.textContent?.slice(0, 400) ?? null,
  wizard: !!document.querySelector('.nx-wizard'),
  banner: document.querySelector('.nx-banner')?.textContent?.slice(0, 200) ?? null,
}));
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-plugin-first-render.png" });

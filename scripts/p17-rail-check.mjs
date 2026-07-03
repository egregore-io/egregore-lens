import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
const s1 = await page.evaluate(() => ({
  conv: !!document.querySelector('[data-testid="nexus-conversation"]'),
  dash: !!document.querySelector('[data-testid="nexus-dashboard"]'),
}));
if (!s1.conv && !s1.dash) {
  await page.getByText("Nexus", { exact: true }).first().click({ force: true });
  await page.waitForTimeout(4000);
}
const result = await page.evaluate(() => ({
  active: document.querySelector('[data-testid="nexus-conversation"]') ? "conversation"
    : document.querySelector('[data-testid="nexus-dashboard"]') ? "dashboard" : "none",
  railSection: !!document.querySelector('[data-testid="nexus-rail"]'),
  railChannels: [...document.querySelectorAll('.nx-chan-row .nx-name')].slice(0, 5).map(e => e.textContent),
  railAgents: document.querySelectorAll('.nx-sess-open').length,
}));
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-rail-section-LIVE.png" });
process.exit(0);

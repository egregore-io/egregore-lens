import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
// nexus rail section (channels/agents rows) — does it render anywhere?
const rail = await page.evaluate(() => ({
  railSection: !!document.querySelector('[data-testid="nexus-rail"]'),
  railChannels: [...document.querySelectorAll('.nx-chan-row .nx-name')].slice(0, 4).map(e => e.textContent),
  railAgents: document.querySelectorAll('.nx-sess-open').length,
}));
console.log("rail:", JSON.stringify(rail));
// open a session lane on hugo via dashboard agents view
await page.evaluate(() => { location.hash = ""; });
process.exit(0);

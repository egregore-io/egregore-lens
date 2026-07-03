import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(4000);
const result = await page.evaluate(() => {
  const railText = document.querySelector('.lens-projects-rail')?.innerText ?? "";
  return {
    baseNavIntact: railText.includes("New chat") && railText.includes("Extensions"),
    inlineSection: !!document.querySelector('[data-rail-inline-section="nexus-section"]'),
    channels: [...document.querySelectorAll('.nx-chan-row .nx-name')].slice(0, 3).map(e => e.textContent),
    agents: document.querySelectorAll('.nx-sess-open').length,
    sessionsSectionStillThere: railText.includes("Running sessions") || railText.includes("Sessions"),
  };
});
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-inline-rail-LIVE.png" });
process.exit(0);

import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(4500);
const result = await page.evaluate(() => {
  const errors = [];
  const railText = document.body.innerText.slice(0, 3000);
  return {
    hasNexusRail: !!document.querySelector('[data-testid="nexus-rail"]'),
    hasGateError: !!document.querySelector('[data-testid="plugin-gate-error"]'),
    bodyHasNexus: railText.includes("Nexus") || railText.includes("nexus"),
  };
});
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "/tmp/claude-1000/-home-earldennison-Projects-egregore-lens/051342a7-6260-48b4-bbf6-b8a67bccf292/scratchpad/p17-boot.png" });

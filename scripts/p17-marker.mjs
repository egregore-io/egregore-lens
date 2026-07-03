import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const result = await page.evaluate(() => {
  const proof = window.__lensPluginProof;
  return {
    seamPresent: !!proof,
    marker: proof?.manifestSourceMarker ?? null,
  };
});
console.log(JSON.stringify(result, null, 2));
process.exit(0);

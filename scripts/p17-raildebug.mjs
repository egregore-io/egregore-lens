import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const result = await page.evaluate(() => {
  const proof = window.__lensPluginProof;
  let rail = null;
  try { rail = proof?.railDebug; } catch (e) { rail = String(e); }
  return { rail };
});
console.log(JSON.stringify(result, null, 2));
process.exit(0);

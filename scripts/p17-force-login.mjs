import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
// nuke the FE nexus identity so the wizard is guaranteed
const keys = await page.evaluate(() => {
  const removed = [];
  for (const k of Object.keys(localStorage)) {
    if (k.includes("lens.plugin:lens.nexus") || k.toLowerCase().includes("nexus")) {
      removed.push(k); localStorage.removeItem(k);
    }
  }
  return removed;
});
console.log("cleared:", JSON.stringify(keys));
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
process.exit(0);

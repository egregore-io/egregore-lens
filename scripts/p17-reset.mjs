import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.evaluate(() => {
  for (const k of Object.keys(localStorage)) {
    if (k.includes("layout") || k.includes("workbench") || k.includes("coding") || k.includes("window")) {
      localStorage.removeItem(k);
    }
  }
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(6000);
const s = await page.evaluate(() => ({
  rail: document.querySelector(".lens-projects-rail")?.innerText?.slice(0,140) ?? null,
  nexusItem: [...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Nexus"),
}));
console.log(JSON.stringify(s, null, 1));
process.exit(0);

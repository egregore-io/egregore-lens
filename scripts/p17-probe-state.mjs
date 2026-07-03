import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const s = await page.evaluate(() => ({
  identityKeys: Object.keys(localStorage).filter(k => k.toLowerCase().includes("nexus") || k.includes("identity")),
  identityVals: Object.keys(localStorage).filter(k => k.includes("identity")).map(k => [k, localStorage.getItem(k)?.slice(0,60)]),
  railText: document.querySelector(".lens-projects-rail")?.innerText?.slice(0, 300) ?? null,
  sessRows: document.querySelectorAll(".nx-sess-open").length,
  chanRows: document.querySelectorAll(".nx-chan-row").length,
}));
console.log(JSON.stringify(s, null, 1));
process.exit(0);

import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
// exit any takeover: Back to chat / Back to app
for (const label of ["Back to chat", "Back to app", "Exit"]) {
  const b = page.getByText(label, { exact: false }).first();
  if (await b.count()) { await b.click({ force: true }).catch(()=>{}); await page.waitForTimeout(1500); break; }
}
await page.waitForTimeout(2000);
const s = await page.evaluate(() => ({
  rail: document.querySelector(".lens-projects-rail")?.innerText?.slice(0,200) ?? null,
  hasNexusItem: [...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Nexus"),
}));
console.log(JSON.stringify(s, null, 1));
process.exit(0);

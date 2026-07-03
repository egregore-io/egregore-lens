import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
// exit project scope: click the projects-home / back affordance, else New chat
const home = page.getByText("Projects home", { exact: false }).first();
if (await home.count()) { await home.click({ force: true }).catch(()=>{}); await page.waitForTimeout(2500); }
let hasNexus = await page.evaluate(() => [...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Nexus"));
if (!hasNexus) {
  await page.getByText("New chat", { exact: true }).first().click({ force: true }).catch(()=>{});
  await page.waitForTimeout(3000);
  hasNexus = await page.evaluate(() => [...document.querySelectorAll("button")].some(b => b.textContent?.trim() === "Nexus"));
}
const s = await page.evaluate(() => ({
  rail: document.querySelector(".lens-projects-rail")?.innerText?.slice(0,160) ?? null,
}));
console.log(JSON.stringify({ hasNexus, ...s }, null, 1));
process.exit(0);

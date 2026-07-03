import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const buttons = await page.evaluate(() =>
  [...document.querySelectorAll("button")].map(b => b.textContent?.trim()?.slice(0,24)).filter(Boolean).slice(0, 40));
console.log(JSON.stringify(buttons, null, 0));
process.exit(0);

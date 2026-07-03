import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const result = await page.evaluate(() => ({
  url: location.href.slice(0, 80),
  railFrame: !!document.querySelector('.lens-rail-frame'),
  projectsRail: !!document.querySelector('.lens-projects-rail'),
  railClasses: [...document.querySelectorAll('[class*="rail-root"], [class*="rail-frame"]')].slice(0, 4).map(e => e.className.slice(0, 60)),
  bodyText: document.body.innerText.slice(0, 150),
}));
console.log(JSON.stringify(result, null, 2));
process.exit(0);

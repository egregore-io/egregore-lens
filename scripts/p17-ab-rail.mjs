import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.getByText("Action Board", { exact: true }).first().click({ force: true });
await page.waitForTimeout(3500);
const ab = await page.evaluate(() => ({
  abSurface: document.querySelector('[data-surface-kind]')?.getAttribute('data-surface-kind') ?? null,
  railHasBack: !!document.querySelector('.lens-rail-slot-back, [data-rail-slot]'),
  bodySnippet: [...document.querySelectorAll('.lens-projects-rail *')].slice(0, 0).length,
  railText: document.querySelector('.lens-projects-rail')?.innerText?.slice(0, 200) ?? null,
}));
console.log(JSON.stringify(ab, null, 2));
process.exit(0);

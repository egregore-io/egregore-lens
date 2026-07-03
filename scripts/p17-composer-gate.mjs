import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(4000);
const result = await page.evaluate(() => {
  const q = (sel) => !!document.querySelector(sel);
  const composerText = document.querySelector('.lens-docked-composer')?.innerText?.slice(0, 200) ?? null;
  return {
    dockedComposer: q('.lens-docked-composer'),
    modelChip: composerText?.includes("haiku") || composerText?.includes("deepseek") || null,
    composerText,
    auxbar: q('.lens-composer-auxbar'),
    scopeBar: !!document.querySelector('[class*="scope"]'),
  };
});
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/step2-composer-live.png" });
process.exit(0);

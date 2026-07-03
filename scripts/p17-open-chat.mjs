import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.getByText("New chat", { exact: true }).first().click({ force: true });
await page.waitForTimeout(4500);
const result = await page.evaluate(() => {
  const composerText = document.querySelector('.lens-docked-composer')?.innerText?.slice(0, 160) ?? null;
  return {
    dockedComposer: !!document.querySelector('.lens-docked-composer'),
    auxbar: !!document.querySelector('.lens-composer-auxbar'),
    composerText,
    textarea: !!document.querySelector('.lens-composer-input'),
  };
});
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/step2-composer-live.png" });
process.exit(0);

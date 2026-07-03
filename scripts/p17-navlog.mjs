import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.getByText("Nexus", { exact: true }).first().click({ force: true });
await page.waitForTimeout(2500);
const result = await page.evaluate(() => {
  const ix = window.__lensInteractions ?? [];
  return {
    lastEvents: ix.slice(-12).map(e => `${e.area ?? e.category ?? "?"} · ${e.action ?? e.event ?? "?"} ${JSON.stringify(e.details ?? {}).slice(0, 140)}`),
  };
});
console.log(JSON.stringify(result, null, 2));
process.exit(0);

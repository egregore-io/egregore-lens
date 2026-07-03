import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.screenshot({ path: "docs/ui-screenshots/nexus-plugin-LIVE-BUS.png" });
// open the first channel via the Channels card
await page.locator('.nx-card').first().click({ force: true });
await page.waitForTimeout(5000);
const conv = await page.evaluate(() => ({
  conversation: !!document.querySelector('[data-testid="nexus-conversation"]'),
  header: document.querySelector('.nx-thread-header')?.textContent?.slice(0, 80) ?? null,
  rows: document.querySelectorAll('.nx-row').length,
  firstAuthors: [...document.querySelectorAll('.nx-author b')].slice(0, 5).map(b => b.textContent),
  composer: document.querySelector('.nx-composer .nx-identity')?.textContent?.slice(0, 60) ?? null,
}));
console.log(JSON.stringify(conv, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-plugin-LIVE-CONVERSATION.png" });
process.exit(0);

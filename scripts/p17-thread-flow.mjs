import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(4000);
// open nexus dashboard from the rail, then the first channel
const state1 = await page.evaluate(() => ({
  dash: !!document.querySelector('[data-testid="nexus-dashboard"]'),
  conv: !!document.querySelector('[data-testid="nexus-conversation"]'),
}));
if (!state1.dash && !state1.conv) {
  await page.getByText("Nexus", { exact: true }).first().click({ force: true });
  await page.waitForTimeout(4000);
}
const state2 = await page.evaluate(() => ({
  conv: !!document.querySelector('[data-testid="nexus-conversation"]'),
}));
if (!state2.conv) {
  await page.locator('.nx-card').first().click({ force: true });
  await page.waitForTimeout(5000);
}
const result = await page.evaluate(() => ({
  conversation: !!document.querySelector('[data-testid="nexus-conversation"]'),
  channelRows: document.querySelectorAll('[data-testid="channel-message"]').length,
  bubbles: document.querySelectorAll('.lens-chat-turn-assistant').length,
  bylines: document.querySelectorAll('.lens-chat-author-byline').length,
  firstAuthor: document.querySelector('.lens-chat-author-name')?.textContent ?? null,
  composerPlaceholder: document.querySelector('.lens-composer-input, textarea')?.getAttribute('placeholder')?.slice(0, 40) ?? null,
}));
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-thread-flow-LIVE.png" });
process.exit(0);

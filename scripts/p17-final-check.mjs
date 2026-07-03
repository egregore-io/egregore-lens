import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const state = await page.evaluate(() => ({
  conv: !!document.querySelector('[data-testid="nexus-conversation"]'),
}));
if (!state.conv) {
  const row = page.locator('.nx-chan-row', { hasText: "Team Leaders" }).first();
  await row.click({ force: true, timeout: 10000 });
  await page.waitForTimeout(5000);
}
const result = await page.evaluate(() => ({
  conversation: !!document.querySelector('[data-testid="nexus-conversation"]'),
  channelRows: document.querySelectorAll('[data-testid="channel-message"]').length,
  accessoryChip: document.querySelector('.lens-copilot__accessory-chip')?.textContent ?? null,
  headerIdentityGone: !document.querySelector('.nx-thread-header .nx-identity'),
  bylineFontSize: getComputedStyle(document.querySelector('.lens-chat-author-name') ?? document.body).fontSize,
  chanRowFontSize: getComputedStyle(document.querySelector('.nx-chan-row') ?? document.body).fontSize,
}));
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-themed-composer-chip.png" });
process.exit(0);

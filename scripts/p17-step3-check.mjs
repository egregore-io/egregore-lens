import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const result = await page.evaluate(() => ({
  conversation: !!document.querySelector('[data-testid="nexus-conversation"]'),
  channelRows: document.querySelectorAll('[data-testid="channel-message"]').length,
  dockedComposer: !!document.querySelector('[data-testid="nexus-conversation"] .lens-docked-composer'),
  auxFrame: !!document.querySelector('[data-testid="nexus-conversation"] .lens-composer-auxbar'),
  identityChip: document.querySelector('.lens-composer-custom-chip')?.textContent ?? null,
  deadModelChip: [...document.querySelectorAll('[data-testid="nexus-conversation"] .lens-composer-chip')].some(c => c.textContent?.includes("deepseek") || c.textContent?.includes("haiku")),
  placeholder: document.querySelector('[data-testid="nexus-conversation"] textarea')?.getAttribute("placeholder") ?? null,
}));
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: "docs/ui-screenshots/nexus-FULL-CHAT-PANEL.png" });
process.exit(0);

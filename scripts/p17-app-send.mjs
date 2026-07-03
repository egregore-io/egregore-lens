import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(4500);

// open the thread-fresh channel from the inline rail (low-traffic thread)
const row = page.locator('.nx-chan-row', { hasText: "thread-fresh" }).first();
await row.click({ force: true, timeout: 10000 });
await page.waitForTimeout(4000);

const before = await page.evaluate(() =>
  document.querySelectorAll('[data-testid="channel-message"]').length);

// type in the REAL docked composer and click the REAL Send button
const textarea = page.locator('[data-testid="nexus-conversation"] textarea').first();
await textarea.click({ force: true });
await textarea.fill("[app send test — felix, please ignore]");
await page.getByRole("button", { name: "Send" }).click({ force: true });
await page.waitForTimeout(5000);

const result = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('[data-testid="channel-message"]')];
  return {
    rowCount: rows.length,
    lastRowText: rows.at(-1)?.textContent?.slice(0, 90) ?? null,
    toastError: document.querySelector(".lens-toast")?.textContent?.slice(0, 80) ?? null,
  };
});
console.log(JSON.stringify({ before, ...result }, null, 1));
await page.screenshot({ path: "docs/ui-screenshots/nexus-SEND-WORKS.png" });
process.exit(0);

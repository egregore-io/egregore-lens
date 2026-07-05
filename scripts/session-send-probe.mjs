// One-off: open an agent session lane and try to send a message; report what happens.
import { chromium } from "playwright";

const port = process.argv[2] ?? "9225";
const agent = process.argv[3] ?? "hugo";
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const page = browser.contexts()[0].pages()[0];
const errors = [];
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text().slice(0, 300));
});

// open the session lane from the rail
const row = page.locator(`.nx-agent-card-row:has-text("${agent}")`).first();
await row.click({ timeout: 5000 });
await page.waitForTimeout(1500);

const convo = page.locator('[data-testid="nexus-conversation"]');
const briefEl = page.locator('[data-testid="nexus-side-chat-brief"], .nx-brief');
const report = {
  conversationMounted: (await convo.count()) > 0,
  briefMounted: (await briefEl.count()) > 0,
  loadError: await page
    .locator(".nx-conversation-error")
    .allTextContents()
    .catch(() => []),
};

// find the composer input
const input = page
  .locator(
    '[data-testid="nexus-conversation"] textarea, [data-testid="nexus-conversation"] [contenteditable="true"]',
  )
  .first();
report.composerFound = (await input.count()) > 0;
if (report.composerFound) {
  report.composerDisabled = await input.isDisabled().catch(() => "n/a");
  await input.click({ timeout: 3000 }).catch((e) => (report.clickErr = String(e).slice(0, 120)));
  await input.fill("probe: live send check from cara").catch((e) => (report.fillErr = String(e).slice(0, 200)));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(2500);
  report.valueAfterEnter = await input.inputValue().catch(() => "n/a");
  report.probeRowVisible =
    (await page.locator('text=probe: live send check from cara').count()) > 0;
}
report.toasts = await page
  .locator(".lens-toast, [role='alert']")
  .allTextContents()
  .catch(() => []);
report.consoleErrors = errors.slice(-8);
console.log(JSON.stringify(report, null, 1));
process.exit(0);

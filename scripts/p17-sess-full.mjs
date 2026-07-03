import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
// open nexus dashboard (rail Nexus label button)
await page.locator("button", { hasText: "Nexus" }).first().click({ force: true }).catch(()=>{});
await page.waitForTimeout(3000);
// login wizard if present
const wiz = await page.locator("#nx-wizard-name").count();
let wizardResult = { sawWizard: !!wiz };
if (wiz) {
  await page.locator("#nx-wizard-name").fill("Earl Tan");
  await page.locator("#nx-wizard-password").fill("felix-test-pw");
  await page.getByText("Continue").click({ force: true });
  await page.waitForTimeout(4500);
  wizardResult = await page.evaluate(() => ({
    sawWizard: true,
    wizardGone: !document.querySelector(".nx-wizard"),
    error: document.querySelector(".nx-wizard-error")?.textContent ?? null,
  }));
}
console.log("wizard:", JSON.stringify(wizardResult));
// open an agent session lane
await page.locator(".nx-sess-open").first().click({ force: true, timeout: 8000 });
await page.waitForTimeout(4500);
const pre = await page.evaluate(() => ({
  conv: !!document.querySelector('[data-testid="nexus-conversation"]'),
  userBubbles: document.querySelectorAll(".lens-chat-item-bubble-end").length,
}));
const ta = page.locator('[data-testid="nexus-conversation"] textarea').first();
await ta.click({ force: true });
await ta.fill("status? [felix session-send test]");
await page.getByRole("button", { name: "Send" }).click({ force: true });
await page.waitForTimeout(6000);
const post = await page.evaluate(() => ({
  toast: document.querySelector(".lens-toast")?.textContent?.slice(0,110) ?? null,
  userBubbles: document.querySelectorAll(".lens-chat-item-bubble-end").length,
  lastComposerEmpty: (document.querySelector('[data-testid="nexus-conversation"] textarea')?.value ?? "x") === "",
}));
console.log("send:", JSON.stringify({ ...pre, ...post }));
await page.screenshot({ path: "docs/ui-screenshots/nexus-SESSION-SEND.png" });
process.exit(0);

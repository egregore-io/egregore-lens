import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(4000);

// reset the FE identity so the login wizard fires fresh
await page.evaluate(() => {
  for (const k of Object.keys(localStorage)) {
    if (k.includes("lens.nexus") || k.includes(":identity")) localStorage.removeItem(k);
  }
});
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(4500);

// open the nexus dashboard
const nexusItem = page.getByText("Nexus", { exact: true }).first();
if (await nexusItem.count()) await nexusItem.click({ force: true }).catch(()=>{});
await page.waitForTimeout(3000);

// wizard: fill name + password, continue
const wizard = page.locator(".nx-wizard");
const sawWizard = await wizard.count();
if (sawWizard) {
  await page.getByLabelText?.("Your name")?.catch?.(()=>{});
  await page.locator("#nx-wizard-name").fill("Earl Tan");
  await page.locator("#nx-wizard-password").fill("felix-test-pw");
  await page.getByText("Continue").click({ force: true });
  await page.waitForTimeout(4000);
}
const afterWizard = await page.evaluate(() => ({
  wizardGone: !document.querySelector(".nx-wizard"),
  error: document.querySelector(".nx-wizard-error")?.textContent ?? null,
}));
console.log("wizard:", JSON.stringify({ sawWizard: !!sawWizard, ...afterWizard }));

// open an agent session lane from the rail agents list
await page.locator(".nx-sess-open").first().click({ force: true });
await page.waitForTimeout(4500);
const beforeSend = await page.evaluate(() => ({
  conv: !!document.querySelector('[data-testid="nexus-conversation"]'),
  bubbles: document.querySelectorAll(".lens-chat-turn-user, .lens-chat-item-bubble-end").length,
}));
const ta = page.locator('[data-testid="nexus-conversation"] textarea').first();
await ta.click({ force: true });
await ta.fill("status? [felix session-send test]");
await page.getByRole("button", { name: "Send" }).click({ force: true });
await page.waitForTimeout(5000);
const result = await page.evaluate(() => ({
  toast: document.querySelector(".lens-toast")?.textContent?.slice(0, 100) ?? null,
  userBubbles: document.querySelectorAll(".lens-chat-item-bubble-end").length,
}));
console.log("send:", JSON.stringify({ ...beforeSend, ...result }));
await page.screenshot({ path: "docs/ui-screenshots/nexus-SESSION-SEND.png" });
process.exit(0);

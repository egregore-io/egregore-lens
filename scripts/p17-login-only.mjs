import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.includes("lens.plugin:lens.nexus:identity")) localStorage.removeItem(k); });
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(5000);
// to base + open nexus
const nx = page.locator("button", { hasText: "Nexus" }).first();
if (await nx.count()) await nx.click({ force: true }).catch(()=>{});
await page.waitForTimeout(2500);
const sawWizard = await page.locator("#nx-wizard-password").count();
if (sawWizard) {
  await page.locator("#nx-wizard-name").fill("Earl Tan");
  await page.locator("#nx-wizard-password").fill("felix-test-pw");
  await page.getByText("Continue").click({ force: true });
  await page.waitForTimeout(6000);
}
const r = await page.evaluate(() => ({
  sawWizard: !!document.querySelector("#nx-wizard-password") || null,
  wizardGone: !document.querySelector(".nx-wizard"),
  error: document.querySelector(".nx-wizard-error")?.textContent ?? null,
  buttonLabel: [...document.querySelectorAll(".nx-wizard button")].map(b=>b.textContent)[0] ?? null,
}));
console.log(JSON.stringify(r));
process.exit(0);

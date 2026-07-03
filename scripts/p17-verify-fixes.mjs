import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
const rail = await page.evaluate(() => ({
  agentRows: document.querySelectorAll(".nx-sess-open").length,
  channels: document.querySelectorAll(".nx-chan-row").length,
  agentNames: [...document.querySelectorAll(".nx-sess-title")].slice(0,4).map(e=>e.textContent?.trim()?.slice(0,20)),
}));
console.log("rail:", JSON.stringify(rail));
// thread send to verify the write path + attribution still work in-app
const chan = page.locator('.nx-chan-row', { hasText: "thread-fresh" }).first();
await chan.click({ force: true, timeout: 8000 });
await page.waitForTimeout(4000);
const ta = page.locator('[data-testid="nexus-conversation"] textarea').first();
await ta.click({ force: true });
await ta.fill("[felix thread-send re-verify]");
await page.getByRole("button", { name: "Send" }).click({ force: true });
await page.waitForTimeout(4500);
const send = await page.evaluate(() => ({
  toast: document.querySelector(".lens-toast")?.textContent?.slice(0,90) ?? null,
  lastRow: [...document.querySelectorAll('[data-testid="channel-message"]')].at(-1)?.textContent?.slice(0,70) ?? null,
  composerCleared: (document.querySelector('[data-testid="nexus-conversation"] textarea')?.value ?? "x")==="",
}));
console.log("threadSend:", JSON.stringify(send));
process.exit(0);

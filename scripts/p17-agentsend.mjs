import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
// ensure an agent lane is reachable: the inline rail agents list
const agent = page.locator(".nx-sess-open").first();
await agent.scrollIntoViewIfNeeded().catch(()=>{});
await agent.click({ force: true, timeout: 10000 });
await page.waitForTimeout(4500);
const pre = await page.evaluate(() => ({
  conv: !!document.querySelector('[data-testid="nexus-conversation"]'),
  header: !!document.querySelector('[data-testid="nexus-conversation"] .nx-thread-header'),
  bubblesBefore: document.querySelectorAll(".lens-chat-item-bubble-end").length,
}));
const ta = page.locator('[data-testid="nexus-conversation"] textarea').first();
await ta.click({ force: true });
await ta.fill("status? [felix agent-session send test]");
await page.getByRole("button", { name: "Send" }).click({ force: true });
await page.waitForTimeout(6000);
const post = await page.evaluate(() => ({
  toast: document.querySelector(".lens-toast")?.textContent?.slice(0,120) ?? null,
  bubblesAfter: document.querySelectorAll(".lens-chat-item-bubble-end").length,
  composerCleared: (document.querySelector('[data-testid="nexus-conversation"] textarea')?.value ?? "x") === "",
}));
console.log(JSON.stringify({ ...pre, ...post }, null, 1));
await page.screenshot({ path: "docs/ui-screenshots/nexus-SESSION-SEND.png" });
process.exit(0);

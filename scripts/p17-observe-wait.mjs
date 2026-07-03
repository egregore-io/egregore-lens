import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
for (let i = 0; i < 6; i++) {
  await page.waitForTimeout(5000);
  const s = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-testid="nexus-conversation"] .lens-chat-item')];
    return {
      totalRows: rows.length,
      operatorRow: rows.some(r => r.textContent?.includes("felix agent-session send test")),
      lastTwo: rows.slice(-2).map(r => r.textContent?.slice(0, 60)),
    };
  });
  console.log(`t+${(i+1)*5}s:`, JSON.stringify(s));
  if (s.operatorRow) break;
}
await page.screenshot({ path: "docs/ui-screenshots/nexus-SESSION-SEND-observe.png" });
process.exit(0);

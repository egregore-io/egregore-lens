import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9225");
const page = browser.contexts()[0].pages()[0];
await page.locator('.nx-agent-card-row:has-text("ellie")').first().click({ timeout: 8000 });
await page.waitForTimeout(1200);
const brief = await page.locator('[data-testid="nexus-conversation-brief"]').count();
await page.locator(".lens-tile-region").first().screenshot({ path: process.argv[2] });
console.log(JSON.stringify({ briefShown: brief > 0 }));
process.exit(0);

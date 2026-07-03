import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.evaluate(() => location.reload(true));
await page.waitForTimeout(6000);
process.exit(0);

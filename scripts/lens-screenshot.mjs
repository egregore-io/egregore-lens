// Screenshot the RUNNING Lens Electron renderer over CDP (same window).
// Usage: node scripts/lens-screenshot.mjs [outputPath]
import { chromium } from "playwright";

const out = process.argv[2] ?? "/tmp/lens-screenshot.png";
const cdpPort = process.env.LENS_CDP_PORT ?? "9222";
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
const page = browser.contexts()[0]?.pages()[0];
if (!page) {
  console.error("NO_PAGE");
  process.exit(2);
}
await page.screenshot({ path: out });
console.log(out);
process.exit(0);

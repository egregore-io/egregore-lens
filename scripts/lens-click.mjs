// Drive the RUNNING Lens renderer with REAL (trusted) input — unlike
// lens-cdp.mjs which dispatches synthetic DOM events (isTrusted=false) that
// Radix/pointer-based menus ignore. Playwright's page.click() injects trusted
// events via the CDP Input domain, so Radix dropdowns/selects actually open.
//
// Usage: node scripts/lens-click.mjs '<selector>' [<<'JS' <read-expr> JS]
//   selector: any Playwright selector (CSS, or text=..., or role=...).
//   stdin (optional): a JS expression evaluated AFTER the click; its JSON is printed.
import { chromium } from "playwright";

const selector = process.argv[2];
let readSrc = "";
if (!process.stdin.isTTY) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) readSrc += chunk;
}

const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts()[0]?.pages()[0];
if (!page) {
  console.error("NO_PAGE");
  process.exit(2);
}
try {
  if (selector) {
    await page.locator(selector).first().click({ timeout: 5000 });
    await page.waitForTimeout(700);
  }
  const result = readSrc.trim()
    ? await page.evaluate((s) => new Function(`return (${s});`)(), readSrc)
    : "clicked";
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
} catch (err) {
  console.error("CLICK_ERROR", err?.message ?? String(err));
  process.exit(3);
}
// Never browser.close() — that would close Electron.
process.exit(0);

// Drive the RUNNING Lens Electron renderer over CDP (no separate browser).
// Reads a JS expression from stdin, evaluates it in the live page, prints result.
// Usage: node scripts/lens-cdp.mjs <<'JS' ... JS
import { chromium } from "playwright";

let src = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) src += chunk;
if (!src.trim()) src = "({})";

const cdpPort = process.env.LENS_CDP_PORT ?? "9222";
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
const ctx = browser.contexts()[0];
const page = ctx?.pages()[0]; // the EXISTING Lens renderer — same window
if (!page) {
  console.error("NO_PAGE");
  process.exit(2);
}
try {
  const result = await page.evaluate(
    (s) => new Function(`return (${s});`)(),
    src,
  );
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
} catch (err) {
  console.error("EVAL_ERROR", err?.message ?? String(err));
  process.exit(3);
}
// Do NOT browser.close() — that would close the Electron app. Just drop the ws.
process.exit(0);

import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const r = await page.evaluate(() => {
  const cs = getComputedStyle(document.documentElement);
  const names = ["--lens-radius-pill","--lens-radius","--lens-radius-full","--lens-accent","--lens-text-on-accent","--lens-space-4","--lens-fs-ui","--lens-surface-inset","--lens-bg-secondary","--lens-border-strong","--lens-focus-halo","--lens-status-danger","--lens-font-ui","--lens-text-readable","--lens-overlay-active","--lens-radius-xs"];
  const out = {};
  for (const n of names) out[n] = cs.getPropertyValue(n).trim() || "(UNDEFINED)";
  return out;
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

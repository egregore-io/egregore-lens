import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
// close modal if open, open a thread
await page.keyboard.press("Escape").catch(()=>{});
await page.waitForTimeout(500);
const chan = page.locator('.nx-chan-row', { hasText: "Team Leaders" }).first();
await chan.click({ force: true, timeout: 8000 });
await page.waitForTimeout(3500);
const bars = await page.evaluate(() => {
  // find every element that looks like a header bar showing the thread name
  const out = [];
  const candidates = document.querySelectorAll('header, [class*="header"], [class*="titlebar"], [class*="tile-frame"], .nx-thread-header');
  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    const txt = el.innerText?.trim().slice(0, 50);
    if (r.height > 8 && r.height < 90 && r.top < 200 && txt) {
      out.push({ cls: el.className?.toString?.().slice(0,50), y: Math.round(r.top), h: Math.round(r.height), text: txt.replace(/\n/g," ") });
    }
  }
  return out;
});
console.log(JSON.stringify(bars, null, 1));
process.exit(0);

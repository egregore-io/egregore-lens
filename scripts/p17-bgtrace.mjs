import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 6000 }).catch(()=>{});
await page.waitForTimeout(700);
await page.locator('#nx-new-channel-name').fill("x").catch(()=>{});
await page.waitForTimeout(300);
const r = await page.evaluate(() => {
  const btn = document.querySelector('.nx-btn-primary');
  if (!btn) return { noBtn: true };
  const hits = [];
  for (const sh of document.styleSheets) {
    let rules; try { rules = sh.cssRules; } catch { continue; }
    for (const rule of rules) {
      if (!rule.selectorText) continue;
      try {
        if (btn.matches(rule.selectorText) && rule.style.backgroundColor) {
          hits.push({ sel: rule.selectorText, bg: rule.style.backgroundColor, imp: rule.style.getPropertyPriority('background-color'), href: (sh.href||"inline").split('/').pop() });
        }
      } catch {}
    }
  }
  return { inlineStyle: btn.getAttribute('style'), bgHits: hits };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

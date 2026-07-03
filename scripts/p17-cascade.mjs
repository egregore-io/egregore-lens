import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const r = await page.evaluate(() => {
  const btn = document.querySelector('.nx-btn-primary');
  if (!btn) return { noBtn: true };
  const parentForm = btn.closest('.nx-modal-panel');
  const matchesMy = btn.matches('.nx-modal-panel button.nx-btn.nx-btn-primary');
  // collect all rules that set background-color for this button
  const hits = [];
  for (const sh of document.styleSheets) {
    let rules; try { rules = sh.cssRules; } catch { continue; }
    for (const rule of rules) {
      if (!rule.selectorText) continue;
      try {
        if (btn.matches(rule.selectorText) && (rule.style.backgroundColor || rule.style.borderRadius)) {
          hits.push({ sel: rule.selectorText.slice(0,70), bg: rule.style.backgroundColor, radius: rule.style.borderRadius, imp: rule.style.getPropertyPriority('background-color') });
        }
      } catch {}
    }
  }
  return {
    hasNxModalPanel: !!parentForm,
    parentClasses: parentForm?.className,
    matchesMySelector: matchesMy,
    bgRules: hits,
  };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

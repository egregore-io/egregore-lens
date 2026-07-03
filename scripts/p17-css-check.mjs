import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const r = await page.evaluate(() => {
  const btn = document.querySelector('.nx-btn-primary');
  // which rules actually match the button?
  const sheets = [...document.styleSheets];
  let nxBtnRuleFound = false, nxInputPrefixFound = false, projectsSubmitFound = false;
  for (const sh of sheets) {
    let rules; try { rules = sh.cssRules; } catch { continue; }
    for (const rule of rules) {
      const t = rule.cssText || "";
      if (t.includes("nx-btn-primary")) nxBtnRuleFound = true;
      if (t.includes("nx-input-prefix")) nxInputPrefixFound = true;
      if (t.includes("lens-modal-panel") && t.includes('button[type="submit"]')) projectsSubmitFound = true;
    }
  }
  return {
    btnClasses: btn?.className,
    nxBtnRuleFound, nxInputPrefixFound, projectsSubmitFound,
    viteUrl: [...document.querySelectorAll('script[src]')].map(s=>s.src).find(s=>s.includes('vite'))?.slice(0,50) ?? "no-vite-script",
  };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
await p.waitForTimeout(1000);
const r = await p.evaluate(() => {
  const fs = (sel) => { const el = document.querySelector(sel); if(!el) return null; const cs = getComputedStyle(el); return { fs: cs.fontSize, fw: cs.fontWeight, lh: cs.lineHeight }; };
  return {
    // OFFICIAL rail
    railNavItem: fs('.lens-rail-nav-item'),
    railLabel: fs('.lens-rail-label'),
    railSectionLabel: fs('.lens-rail-section-label, [class*="section-label"], [class*="rail-section"] '),
    railSessionRow: fs('[class*="rail-session"], .lens-rail-item, [data-session-id]'),
    // NEXUS rail
    nxGlabel: fs('.nx-rail-glabel'),
    nxChanRow: fs('.nx-chan-row'),
    nxName: fs('.nx-chan-row .nx-name'),
    nxSessTitle: fs('.nx-sess-title'),
    nxSessSub: fs('.nx-sess-sub'),
  };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

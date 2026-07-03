import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
await p.waitForTimeout(800);
const r = await p.evaluate(() => {
  const byText = (needle) => [...document.querySelectorAll('.lens-rail-root *')].find(e => e.children.length===0 && e.textContent?.trim()===needle);
  const info = (el, name) => { if(!el) return {name, missing:true}; const cs=getComputedStyle(el); return {name, cls: el.className?.toString?.().slice(0,40), fs: cs.fontSize, fw: cs.fontWeight, lh: cs.lineHeight, ls: cs.letterSpacing, tt: cs.textTransform }; };
  // official section header + a session row + a nav item
  const sectionHead = byText("Running sessions") || byText("Pinned");
  const sessionRow = byText("New session");
  const navItem = byText("Projects") || byText("Action Board");
  return {
    sectionHead: info(sectionHead, "section-header"),
    sessionRow: info(sessionRow, "session-row"),
    navItem: info(navItem, "nav-item"),
  };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

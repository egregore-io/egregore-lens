import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
const errs = [];
p.on("console", m => { const t = m.text(); if (/nexus|gateway|status|python/i.test(t)) errs.push(`[${m.type()}] ${t.slice(0,180)}`); });
// open nexus dashboard to see the banner
await p.locator('.lens-rail-nav-item, .lens-rail-label').filter({ hasText: "Nexus" }).first().click({ force:true }).catch(()=>{});
await p.waitForTimeout(2500);
const r = await p.evaluate(() => {
  const banner = [...document.querySelectorAll('*')].map(e=>e.textContent).find(t=>t&&t.includes("Nexus gateway"))?.slice(0,120) ?? null;
  return { banner };
});
console.log("BANNER:", JSON.stringify(r));
console.log("LOGS:", JSON.stringify(errs.slice(0,10)));
process.exit(0);

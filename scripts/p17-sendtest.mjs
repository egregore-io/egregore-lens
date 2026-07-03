import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
const errs = [];
p.on("console", m => { const t=m.text(); if(/nexus|prompt|send|gateway|principal|401|cookie/i.test(t)) errs.push(`[${m.type()}] ${t.slice(0,160)}`); });
await p.waitForTimeout(1500);
// expand Agents, open an agent session
const agentsHead = p.locator('.nx-rail-fold', { hasText: "Agents" }).first();
if (await agentsHead.count()) { const o = await agentsHead.getAttribute('data-open'); if (o==="false") await agentsHead.locator('.nx-fold-btn').click({force:true}).catch(()=>{}); await p.waitForTimeout(400); }
await p.locator('.nx-sess-open').first().click({ force:true, timeout:6000 }).catch(()=>{});
await p.waitForTimeout(2500);
// find the composer textarea/input and type
const composer = p.locator('textarea, [contenteditable="true"], input[type="text"]').last();
const hasComposer = await composer.count();
let typed=false, sent=false;
if (hasComposer) {
  await composer.click({force:true}).catch(()=>{});
  await composer.fill("[felix diagnostic — ignore] can you see this?").catch(async()=>{ await composer.type("[felix test]").catch(()=>{}); });
  typed=true;
  await p.keyboard.press("Enter").catch(()=>{});
  sent=true;
  await p.waitForTimeout(2000);
}
const state = await p.evaluate(() => ({
  composerFound: !!document.querySelector('textarea, [contenteditable="true"]'),
  banner: [...document.querySelectorAll('*')].map(e=>e.children.length===0?e.textContent:'').find(t=>t&&t.includes("gateway"))?.slice(0,90) ?? null,
}));
console.log("TYPED:", typed, "SENT:", sent, JSON.stringify(state));
console.log("LOGS:", JSON.stringify(errs.slice(0,6)));
process.exit(0);

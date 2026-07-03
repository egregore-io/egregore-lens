import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
await p.waitForTimeout(1500);
// expand any folded sections
for (const label of ["Channels","Agents"]) {
  const head = p.locator('.nx-rail-fold', { hasText: label }).first();
  if (await head.count()) {
    const open = await head.getAttribute('data-open');
    if (open === "false") { await head.locator('.nx-fold-btn').click({force:true}).catch(()=>{}); await p.waitForTimeout(300); }
  }
}
await p.waitForTimeout(1500);
const r = await p.evaluate(() => ({
  channelRows: document.querySelectorAll('.nx-chan-row').length,
  agentRows: document.querySelectorAll('.nx-sess-open').length,
  firstChannels: [...document.querySelectorAll('.nx-chan-row .nx-name')].slice(0,3).map(e=>e.textContent),
  firstAgents: [...document.querySelectorAll('.nx-sess-title')].slice(0,3).map(e=>e.textContent?.trim()),
  emptyMsg: document.querySelector('.nx-rail-empty')?.textContent ?? null,
}));
console.log(JSON.stringify(r));
await p.screenshot({ path: "docs/ui-screenshots/nexus-deep.png" });
process.exit(0);

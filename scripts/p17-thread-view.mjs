import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
await p.waitForTimeout(1500);
// open a channel with messages
const chan = p.locator('.nx-chan-row', { hasText: "egregore-back" }).first();
if (await chan.count()) await chan.click({ force:true, timeout:6000 }).catch(()=>{});
else { const ch = p.locator('.nx-rail-fold', { hasText: "Channels" }).first(); if (await ch.count()){const o=await ch.getAttribute('data-open'); if(o==="false") await ch.locator('.nx-fold-btn').click({force:true}).catch(()=>{});} await p.waitForTimeout(400); await p.locator('.nx-chan-row').first().click({force:true}).catch(()=>{}); }
await p.waitForTimeout(3500);
const r = await p.evaluate(() => ({
  channelMessages: document.querySelectorAll('[data-testid="channel-message"]').length,
  avatars: document.querySelectorAll('.lens-chat-avatar').length,
  initialsAvatars: document.querySelectorAll('.lens-chat-avatar-initials').length,
  operatorAvatars: document.querySelectorAll('.lens-chat-avatar-operator').length,
  timestamps: document.querySelectorAll('.lens-chat-item-when').length,
  firstTs: document.querySelector('.lens-chat-item-when')?.textContent ?? null,
}));
console.log(JSON.stringify(r));
await p.screenshot({ path: "docs/ui-screenshots/nexus-thread-avatars.png" });
process.exit(0);

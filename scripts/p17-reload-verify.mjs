import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
await p.reload({ waitUntil: "domcontentloaded" });
await p.waitForTimeout(6000);
// expand Agents, click a session
const agentsHead = p.locator('.nx-rail-fold', { hasText: "Agents" }).first();
if (await agentsHead.count()) { await agentsHead.locator('.nx-fold-btn').click({force:true}).catch(()=>{}); await p.waitForTimeout(400); }
await p.locator('.nx-sess-open').first().click({ force: true, timeout: 6000 }).catch(()=>{});
await p.waitForTimeout(2500);
const r = await p.evaluate(() => ({
  backToChatPresent: [...document.querySelectorAll('button, .lens-rail-nav-item, .lens-rail-label')].some(e => e.textContent?.trim() === "Back to chat"),
  newChatPresent: [...document.querySelectorAll('*')].some(e => e.children.length===0 && e.textContent?.trim()==="New chat"),
}));
console.log(JSON.stringify(r));
await p.screenshot({ path: "docs/ui-screenshots/nexus-session-noexit.png" });
process.exit(0);

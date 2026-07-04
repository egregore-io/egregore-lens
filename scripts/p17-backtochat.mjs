import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
await p.waitForTimeout(1500);
// expand Agents if folded, click an agent session
const agentsHead = p.locator('.nx-rail-fold', { hasText: "Agents" }).first();
if (await agentsHead.count()) { const btn = agentsHead.locator('.nx-fold-btn'); await btn.click({force:true}).catch(()=>{}); await p.waitForTimeout(400); }
const sess = p.locator('.nx-sess-open').first();
await sess.click({ force: true, timeout: 6000 }).catch(()=>{});
await p.waitForTimeout(2500);
const r = await p.evaluate(() => {
  const backToChat = [...document.querySelectorAll('.lens-rail-nav-item, .lens-rail-label, button')].some(e => e.textContent?.trim() === "Back to chat");
  const runningVisible = [...document.querySelectorAll('*')].some(e => e.children.length===0 && e.textContent?.trim()==="Running sessions");
  const pinnedVisible = [...document.querySelectorAll('*')].some(e => e.children.length===0 && e.textContent?.trim()==="Pinned");
  return { backToChatPresent: backToChat, runningVisible, pinnedVisible };
});
console.log(JSON.stringify(r));
await p.screenshot({ path: "docs/ui-screenshots/nexus-backtochat.png" });
process.exit(0);

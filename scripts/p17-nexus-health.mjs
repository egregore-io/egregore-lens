import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
const errors = [];
p.on("console", m => { if (m.type()==="error") errors.push(m.text().slice(0,160)); });
await p.waitForTimeout(2500);
const r = await p.evaluate(() => {
  const channels = document.querySelectorAll('.nx-chan-row').length;
  const agents = document.querySelectorAll('.nx-sess-open').length;
  const emptyChan = document.querySelector('.nx-rail-empty')?.textContent ?? null;
  const railPresent = !!document.querySelector('[data-testid="nexus-rail"]');
  const foldStates = [...document.querySelectorAll('.nx-rail-fold')].map(f => ({ label: f.querySelector('.nx-fold-label')?.textContent, open: f.getAttribute('data-open') }));
  return { railPresent, channels, agents, emptyChan, foldStates };
});
console.log("STATE:", JSON.stringify(r));
console.log("ERRORS:", JSON.stringify(errors.slice(0,8)));
await p.screenshot({ path: "docs/ui-screenshots/nexus-health.png" });
process.exit(0);

import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
await p.reload({ waitUntil: "domcontentloaded" });
await p.waitForTimeout(6000);
const r = await p.evaluate(() => {
  const txt = (t) => [...document.querySelectorAll('*')].some(e => e.children.length===0 && e.textContent?.trim()===t);
  return {
    // child items visible only when the group is OPEN
    profilesVisible: txt("Profiles"),   // under Agents
    toolsVisible: txt("Tools"),          // under Extensions
    extensionsHeader: txt("Extensions"),
    agentsHeader: txt("Agents"),
  };
});
console.log(JSON.stringify(r));
const rail = p.locator('.lens-rail-root').first();
await rail.screenshot({ path: "docs/ui-screenshots/rail-collapsed.png" }).catch(()=>{});
process.exit(0);

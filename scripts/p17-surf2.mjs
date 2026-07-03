import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
const r = await p.evaluate(() => {
  const dbg = window.__lensWorkspaceDebug;
  if (!dbg) return { noDbg: true };
  let state;
  try { state = typeof dbg === "function" ? dbg() : (dbg.state ?? dbg.getState?.() ?? dbg); } catch(e){ return { err: String(e) }; }
  const main = state?.regions?.main;
  const activeId = main?.activeSurfaceId;
  const surf = activeId ? state?.surfaces?.[activeId] : null;
  return {
    dbgType: typeof dbg,
    dbgKeys: Object.keys(dbg||{}).slice(0,12),
    activeId,
    surface: surf ? { kind: surf.kind, presentation: surf.presentation, exit: surf.exit, extensionSurfaceId: surf.extensionSurfaceId, closePolicy: surf.closePolicy } : null,
  };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

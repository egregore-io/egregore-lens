import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224", { timeout: 15000 });
const ctx = b.contexts()[0];
const p = ctx.pages().find(pg => !pg.url().startsWith("devtools://")) || ctx.pages()[0];
const r = await p.evaluate(() => {
  const w = window;
  // try to reach the layout state via the dev proof seam or a global
  const proof = w.__lensPluginProof;
  // find active main surface
  let out = { hasProof: !!proof };
  try {
    // heuristic: many stores expose via window; try known globals
    out.keys = Object.keys(w).filter(k => k.startsWith("__lens")).slice(0,10);
  } catch {}
  return out;
});
console.log(JSON.stringify(r));
process.exit(0);

import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224");
const p = b.contexts()[0].pages()[0];
await p.waitForTimeout(2000);
const rail = p.locator('.lens-projects-rail, .lens-rail-root').first();
await rail.screenshot({ path: "docs/ui-screenshots/nexus-rail-broken.png" }).catch(async()=>{ await p.screenshot({path:"docs/ui-screenshots/nexus-rail-broken.png"}); });
console.log("shot");
process.exit(0);

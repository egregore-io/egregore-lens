import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(1500);
const r = await page.evaluate(() => {
  const nexusBlock = document.querySelector('[data-testid="nexus-rail"]');
  const scrollAreas = [...document.querySelectorAll('.lens-rail-pane [data-radix-scroll-area-viewport], .lens-projects-rail [data-radix-scroll-area-viewport], [class*="rail"] [style*="overflow"]')];
  const info = (el, name) => { if(!el) return {name, missing:true}; const r=el.getBoundingClientRect(); const cs=getComputedStyle(el); return {name, top:Math.round(r.top), h:Math.round(r.height), scrollH: el.scrollHeight, overflowY: cs.overflowY}; };
  // find the rail column + the scroll viewport that contains the nexus block
  let viewport = nexusBlock;
  const viewports = [];
  while (viewport && viewport !== document.body) {
    const cs = getComputedStyle(viewport);
    if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') viewports.push(info(viewport, viewport.className?.toString?.().slice(0,40)));
    viewport = viewport.parentElement;
  }
  return {
    nexusBlock: info(nexusBlock, 'nexus-rail'),
    ancestorsWithScroll: viewports,
  };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

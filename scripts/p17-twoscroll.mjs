import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(2000);
const r = await page.evaluate(() => {
  const rail = document.querySelector('.lens-rail-root');
  if (!rail) return { noRail: true };
  const inlineScroll = rail.querySelector('.lens-rail-inline-scroll [data-radix-scroll-area-viewport]');
  // the OTHER scroll = the project-sections ScrollArea viewport (not inside inline-scroll)
  const allViewports = [...rail.querySelectorAll('[data-radix-scroll-area-viewport]')];
  const projectScroll = allViewports.find(v => !v.closest('.lens-rail-inline-scroll'));
  const info = (el) => { if(!el) return null; const r=el.getBoundingClientRect(); return {top:Math.round(r.top), h:Math.round(r.height), scrollH: el.scrollHeight, scrollable: el.scrollHeight > el.clientHeight + 2}; };
  return {
    nexusRegion: info(inlineScroll),
    projectRegion: info(projectScroll),
    twoDistinctViewports: inlineScroll && projectScroll && inlineScroll !== projectScroll,
  };
});
console.log(JSON.stringify(r, null, 1));
await page.screenshot({ path: "docs/ui-screenshots/nexus-TWO-SCROLLS.png" });
process.exit(0);

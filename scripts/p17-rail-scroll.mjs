import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
const result = await page.evaluate(() => {
  const viewport = document.querySelector(".lens-projects-rail .lens-scroll-area-viewport, .lens-projects-rail [data-radix-scroll-area-viewport]");
  if (!viewport) return { viewport: false };
  const before = viewport.scrollTop;
  viewport.scrollTop = viewport.scrollHeight;
  const after = viewport.scrollTop;
  const railText = document.querySelector(".lens-projects-rail")?.innerText ?? "";
  return {
    viewport: true,
    scrollable: viewport.scrollHeight > viewport.clientHeight,
    scrolled: after > before,
    scrollHeight: viewport.scrollHeight,
    clientHeight: viewport.clientHeight,
    sessionsVisibleAfterScroll: railText.includes("Sessions"),
  };
});
console.log(JSON.stringify(result, null, 1));
await page.screenshot({ path: "docs/ui-screenshots/rail-scroll-FIXED.png" });
process.exit(0);

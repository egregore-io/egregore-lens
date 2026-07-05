// One-off: measure rail boxes in the live renderer (CDP port = argv[2] or 9230).
import { chromium } from "playwright";

const port = process.argv[2] ?? "9230";
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const page = browser.contexts()[0].pages()[0];
const out = await page.evaluate(() => {
  const pick = (sel) =>
    [...document.querySelectorAll(sel)].map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        sel,
        h: Math.round(r.height),
        top: Math.round(r.top),
        flex: cs.flex,
        maxH: cs.maxHeight,
        scrollH: el.scrollHeight,
      };
    });
  return [
    ...pick(".lens-rail-inline-region"),
    ...pick(".lens-rail-inline-host"),
    ...pick(".nx-rail-block"),
    ...pick(".nx-rail-section-body"),
    ...pick(".nx-rail-scroll"),
    ...pick(".lens-projects-rail"),
  ];
});
console.log(JSON.stringify(out, null, 1));

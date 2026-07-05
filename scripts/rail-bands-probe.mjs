// One-off: measure every direct child of the projects rail + band wrappers.
import { chromium } from "playwright";
const browser = await chromium.connectOverCDP(
  `http://127.0.0.1:${process.argv[2] ?? "9230"}`,
);
const page = browser.contexts()[0].pages()[0];
const out = await page.evaluate(() => {
  const rail = document.querySelector(".lens-projects-rail");
  const info = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      tag: el.tagName,
      cls: el.className?.toString().slice(0, 60),
      band: el.getAttribute?.("data-rail-band"),
      top: Math.round(r.top),
      h: Math.round(r.height),
      flex: cs.flex,
      display: cs.display,
      justify: cs.justifyContent,
      overflow: cs.overflowY,
    };
  };
  const walk = (el, depth) =>
    depth === 0
      ? [info(el)]
      : [info(el), ...[...el.children].flatMap((c) => walk(c, depth - 1))];
  return walk(rail, 3);
});
console.log(JSON.stringify(out, null, 1));
process.exit(0);

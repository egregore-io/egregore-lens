import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9224");
const p = b.contexts()[0].pages()[0];
const r = await p.evaluate(() => {
  const cs = getComputedStyle(document.documentElement);
  const names = ["--lens-radius-full","--lens-radius-lg","--lens-radius-md","--lens-radius-sm","--lens-text-primary","--lens-text-normal","--lens-text-secondary","--lens-text-muted","--lens-danger","--lens-status-danger","--lens-surface-muted","--lens-surface-selected","--lens-bg-hover","--lens-border-subtle","--lens-chrome-bg"];
  const o={}; for(const n of names) o[n]=cs.getPropertyValue(n).trim()||"(UNDEF)"; return o;
});
console.log(JSON.stringify(r,null,1)); process.exit(0);

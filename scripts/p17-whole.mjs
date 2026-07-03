import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const pages = browser.contexts()[0].pages();
for (const p of pages) {
  const info = await p.evaluate(() => ({ url: location.href.slice(0,60), title: document.title, body: document.body?.innerText?.slice(0,120) })).catch(e => ({err: String(e)}));
  console.log(JSON.stringify(info));
}
process.exit(0);

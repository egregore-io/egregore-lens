import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.locator('.nx-rail-add').first().click({ force: true, timeout: 6000 }).catch(()=>{});
await page.waitForTimeout(700);
await page.locator('#nx-new-channel-name').fill("design-review").catch(()=>{});
await page.waitForTimeout(300);
const r = await page.evaluate(() => {
  const rect = (el) => { if(!el) return null; const r=el.getBoundingClientRect(); return {l:Math.round(r.left),r:Math.round(r.right),w:Math.round(r.width)}; };
  const cs = (el,props) => { if(!el) return null; const s=getComputedStyle(el); const o={}; for(const p of props) o[p]=s[p]; return o; };
  const panel = document.querySelector('.nx-modal-panel');
  const nameWrap = document.querySelector('.nx-input');
  const nameInput = document.querySelector('#nx-new-channel-name');
  const search = document.querySelector('.nx-search-field');
  const members = document.querySelector('.nx-modal-members');
  const titlebar = document.querySelector('.nx-modal-titlebar');
  return {
    panel: {box: rect(panel), pad: getComputedStyle(panel).padding},
    nameWrap: {box: rect(nameWrap), ...cs(nameWrap,['background','border','borderRadius','padding'])},
    nameInput_projectsBox: cs(nameInput,['background','border','borderRadius','padding']),
    nameInputBox: rect(nameInput),
    search: {box: rect(search), ...cs(search,['background','border','borderRadius','width'])},
    membersBox: rect(members),
    titlebarBox: rect(titlebar),
  };
});
console.log(JSON.stringify(r, null, 1));
process.exit(0);

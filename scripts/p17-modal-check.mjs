import { chromium } from "playwright";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9224");
const page = browser.contexts()[0].pages()[0];
await page.waitForTimeout(2000);
// click the + New channel button in the rail Channels header
const addBtn = page.locator('.nx-rail-add').first();
await addBtn.click({ force: true, timeout: 8000 });
await page.waitForTimeout(1500);
const modal = await page.evaluate(() => {
  const m = document.querySelector('.nx-modal, .lens-modal-panel');
  return {
    modalOpen: !!m,
    title: document.querySelector('.lens-modal-titlebar h2')?.textContent ?? null,
    nameField: !!document.querySelector('#nx-new-channel-name'),
    memberPills: document.querySelectorAll('.nx-member-pill').length,
    firstPills: [...document.querySelectorAll('.nx-member-pill-name')].slice(0,4).map(e=>e.textContent),
    createBtn: [...document.querySelectorAll('.nx-modal-actions button')].map(b=>b.textContent),
  };
});
console.log(JSON.stringify(modal, null, 1));
await page.screenshot({ path: "docs/ui-screenshots/nexus-NEW-CHANNEL-MODAL.png" });
process.exit(0);

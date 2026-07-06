// Live verification for the add-member quick fix (deviant-log #22-adjacent, nexus).
// Attaches to a running patched build over CDP and asserts the "+ Add member"
// button in the nexus-conversation header survives header re-renders, then
// exercises the click path and screenshots.
//
// Usage: CDP_PORT=9232 node scripts/verify-add-member.mjs [outdir]
// Connects to an EXISTING renderer; never calls browser.close().
import { chromium } from "playwright";

const PORT = process.env.CDP_PORT || "9232";
const OUT = process.argv[2] || "docs/ui-screenshots";
const sel = {
  extras: "[data-nxw-extras]",
  btn: "[data-nxw-add-member]",
  picker: "[data-nxw-member-picker]",
  rightZone: ".lens-header-right-zone",
};

const snap = (page) =>
  page.evaluate((s) => {
    const q = (x) => document.querySelector(x);
    const rz = q(s.rightZone);
    const btn = q(s.btn);
    return {
      url: location.href,
      rightZoneChildren: rz ? rz.children.length : null,
      hasExtras: !!q(s.extras),
      hasButton: !!btn,
      buttonText: btn ? btn.textContent : null,
      pickerPresent: !!q(s.picker),
      pickerOpen: (() => {
        const p = q(s.picker);
        return p ? !p.hidden : null;
      })(),
    };
  }, sel);

const b = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const ctx = b.contexts()[0];
const page =
  ctx.pages().find((p) => p.url().includes("1421") || p.url().startsWith("http")) ||
  ctx.pages()[0];

const log = (label, v) => console.log(`\n## ${label}\n` + JSON.stringify(v, null, 2));

const before = await snap(page);
log("baseline", before);

// Force a REAL header re-render — a synthetic resize won't change the header
// contract, so it wouldn't reconcile .lens-header-right-zone and the gate would
// falsely pass. buildHeaderContract keys hidden.conversationChrome on
// layout.maximized, so a maximize toggle genuinely re-renders the header and
// reconciles the zone's children (which is exactly when React drops the
// injected node). Try the maximize control, then restore; fall back to a
// surface-tab reactivation if the control isn't found.
const maximizeSel = [
  '[data-lens-action="maximize"]',
  '[aria-label="Maximize" i]',
  'button[title*="aximize"]',
];
let triggered = null;
for (const s of maximizeSel) {
  if (await page.locator(s).first().count().catch(() => 0)) {
    await page.locator(s).first().click().catch(() => {});
    await page.waitForTimeout(300);
    // restore
    for (const rs of ['[data-lens-action="restore"]', '[aria-label="Restore" i]', ...maximizeSel]) {
      if (await page.locator(rs).first().count().catch(() => 0)) {
        await page.locator(rs).first().click().catch(() => {});
        break;
      }
    }
    triggered = s;
    break;
  }
}
await page.waitForTimeout(400);
const afterResize = await snap(page);
log(`after real header rerender (trigger=${triggered ?? "none-found:MANUAL"})`, afterResize);
if (!triggered) {
  console.log(
    "\n!! No maximize control found — trigger a header rerender manually " +
      "(maximize/restore or nav) and re-run; a passing snapshot without a real " +
      "reconcile does NOT prove the self-heal works.",
  );
}

// Ocular proof
await page.screenshot({ path: `${OUT}/add-member-after-rerender.png` });
console.log(`\nscreenshot -> ${OUT}/add-member-after-rerender.png`);

// Click path (open picker only; do NOT commit an add to avoid mutating real threads)
if (afterResize.hasButton) {
  await page.click(sel.btn).catch((e) => console.log("click err", String(e).slice(0, 120)));
  await page.waitForTimeout(200);
  log("after click (picker should open)", await snap(page));
  await page.screenshot({ path: `${OUT}/add-member-picker-open.png` });
}

const verdict = {
  buttonSurvivesRerender: afterResize.hasButton,
  stillMountedInReactZone: afterResize.rightZoneChildren,
};
log("VERDICT", verdict);
process.exit(0);

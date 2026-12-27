// Live steer gate for the nexus Queue/Steer core generic (commit 53dad3e8).
//
// Drives the REAL running renderer over CDP (never closes Electron). Opens a
// claude agent's session, sends a long counting task, and while the agent is
// mid-turn (turnActive) types a steer draft and clicks the ⚡ Steer button.
// PASS = the counting aborts well before "sixty" AND the STEERED-OK reply lands.
//
// Usage:  CDP_PORT=9241 AGENT=peter node scripts/nexus-steer-gate.mjs
//   CDP_PORT  CDP endpoint port (default 9222)
//   AGENT     claude agent name to steer (default peter)
//   OUT       screenshot dir (default docs/ui-screenshots)
//
// It writes: <OUT>/steer-fork-state.png (button-present proof)
//            <OUT>/steer-live-gate.png  (final transcript)
// and prints a JSON verdict on stdout.
import { chromium } from "playwright";

const PORT = process.env.CDP_PORT ?? "9222";
const AGENT = process.env.AGENT ?? "peter";
const OUT = process.env.OUT ?? "docs/ui-screenshots";
const TASK = "Write the numbers one to sixty as English words, one per line, no commentary.";
const STEER = "STOP counting immediately. Reply only: STEERED-OK";

const log = (...a) => console.error("[steer-gate]", ...a);

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const page = browser.contexts()[0]?.pages()[0];
if (!page) { console.error("NO_PAGE"); process.exit(2); }

async function dismissWizard() {
  if (await page.locator('[data-testid="nexus-setup"]').count()) {
    log("first-boot wizard present — dismissing");
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(400);
    // Escape may not close it; try a Skip/Done control.
    for (const t of ["Skip", "Done", "Get started", "Close"]) {
      const b = page.locator(`[data-testid="nexus-setup"] button:has-text("${t}")`);
      if (await b.count()) { await b.first().click().catch(() => {}); await page.waitForTimeout(400); break; }
    }
  }
}

try {
  await dismissWizard();
  // Mount the Nexus rail via its spine button.
  const spine = page.locator("button[aria-label='Nexus']").first();
  if (await spine.count()) { await spine.click().catch(() => {}); await page.waitForTimeout(1200); }
  await dismissWizard();

  // Open the agent's session row. Session titles carry .nx-sess-title.
  const row = page.locator(`.nx-sess-title:has-text("${AGENT}")`).first();
  await row.waitFor({ timeout: 15000 });
  await row.click();
  await page.waitForTimeout(2500);

  const composer = page.locator("textarea").last();
  await composer.click();
  await composer.pressSequentially(TASK, { delay: 6 });
  await page.keyboard.press("Enter");
  log("counting task sent; waiting for turnActive ⚡ Steer");

  // Poll for the Steer button; once counting is underway type the steer draft.
  let forkSeen = false;
  for (let i = 0; i < 18; i += 1) {
    await page.waitForTimeout(1800);
    const draft = await composer.inputValue().catch(() => "");
    if (!draft) { await composer.click(); await composer.pressSequentially(STEER, { delay: 4 }).catch(() => {}); }
    if (await page.locator("[aria-label='Steer']").count()) { forkSeen = true; break; }
  }
  await page.screenshot({ path: `${OUT}/steer-fork-state.png` });
  if (!forkSeen) { console.log(JSON.stringify({ pass: false, reason: "Steer button never surfaced (turnActive false?)" })); process.exit(0); }
  log("⚡ Steer surfaced — clicking");
  await page.locator("[aria-label='Steer']").first().click();

  let tail = "";
  for (let i = 0; i < 30; i += 1) {
    await page.waitForTimeout(2500);
    tail = await page.evaluate(() =>
      (document.querySelector(".lens-tile-frame-active, main")?.textContent ?? "").slice(-600));
    if (/STEERED-OK/i.test(tail)) break;
  }
  await page.screenshot({ path: `${OUT}/steer-live-gate.png` });
  const steered = /STEERED-OK/i.test(tail);
  const reachedSixty = /\bsixty\b/i.test(tail);
  console.log(JSON.stringify({
    pass: steered && !reachedSixty,
    steeredReplySeen: steered,
    reachedSixty,
    tail: tail.slice(-280),
  }, null, 1));
} catch (err) {
  console.error("GATE_ERROR", err?.message ?? String(err));
  await page.screenshot({ path: `${OUT}/steer-gate-error.png` }).catch(() => {});
  process.exit(3);
}
process.exit(0);

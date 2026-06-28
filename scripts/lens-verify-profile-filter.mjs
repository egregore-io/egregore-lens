// Verifies the chat header profile dropdown excludes background/system profiles
// (the Action Board assistant, project concierge, per-session `current:` overlays).
// Reloads the live renderer, opens a New chat, opens the profile chip menu, and
// asserts none of the background profiles appear.
//
// Usage: node scripts/lens-verify-profile-filter.mjs
import { chromium } from "playwright";

const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts()[0]?.pages()[0];
if (!page) {
  console.log(JSON.stringify({ err: "no page" }));
  process.exit(1);
}

const trace = {};
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(3800);

// Open a New chat so the chat header (with the ModelChip profile dropdown) mounts.
await page
  .getByText("New chat", { exact: true })
  .first()
  .click()
  .catch((e) => (trace.newChatErr = String(e?.message || e)));
await page.waitForTimeout(1500);

const chip = page.locator("button.lens-header-profile-chip").first();
trace.chipPresent = await chip.count().catch(() => 0);
trace.chipLabel = await chip.textContent().catch(() => null);
await chip
  .click({ timeout: 5000 })
  .catch((e) => (trace.chipClickErr = String(e?.message || e)));
await page.waitForTimeout(700);

trace.items = await page.evaluate(() => {
  const menu =
    document.querySelector(".lens-header-menu-profiles") ||
    document.querySelector('[role="menu"]');
  if (!menu) return null;
  return Array.from(
    menu.querySelectorAll(
      '[role="menuitemcheckbox"],[role="menuitemradio"],[role="menuitem"],button',
    ),
  )
    .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 50))
    .filter(Boolean);
});

const blob = JSON.stringify(trace.items || []).toLowerCase();
trace.LEAK_actionBoardAssistant = blob.includes("action board assistant");
trace.LEAK_concierge = /concierge/.test(blob);
trace.LEAK_currentOverlay = /current:/.test(blob);
trace.PASS =
  Array.isArray(trace.items) &&
  !trace.LEAK_actionBoardAssistant &&
  !trace.LEAK_concierge &&
  !trace.LEAK_currentOverlay;
await page
  .screenshot({ path: "docs/ui-screenshots/profile-filter-verify.png" })
  .catch(() => {});
console.log(JSON.stringify(trace, null, 2));
process.exit(0);

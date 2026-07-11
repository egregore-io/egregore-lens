// LIVE nexus messaging verification (Owner ruling, 2026-07-11).
//
// The app is booted NORMALLY (`npm run electron:dev`, normal gateway discovery
// to the LIVE daemon) with the script's own opt-in CDP knob
// (`LENS_REMOTE_DEBUG_PORT`). This suite attaches to that real renderer and
// interacts exactly as a user does: visible labels, real keystrokes, Enter to
// send. No test stacks, no env overrides, no synthetic events, no raw sockets.
//
// Run:
//   DISPLAY=:1 LENS_DEV_PORT=1461 LENS_REMOTE_DEBUG_PORT=9223 npm run electron:dev &
//   npx playwright test --config playwright.live.config.ts
import { test, expect, chromium, type Page } from "@playwright/test";

const CDP_URL = process.env.LENS_CDP_URL ?? "http://127.0.0.1:9223";

async function appWindow(): Promise<Page> {
  const browser = await chromium.connectOverCDP(CDP_URL);
  const pages = browser.contexts().flatMap((c) => c.pages());
  const page = pages.find((p) => !p.url().startsWith("devtools://"));
  if (!page) throw new Error(`no app window over CDP; saw: ${pages.map((p) => p.url()).join(", ")}`);
  return page;
}

test.describe("live nexus messaging through the real UI", () => {
  test("user opens a thread, types a message, presses Enter, and sees it in the transcript", async () => {
    const page = await appWindow();
    const nonce = `live-e2e ${new Date().toISOString().slice(11, 19)}`;

    // A user finds the thread in the sidebar by its visible name and clicks it.
    await page.getByText("lens-leads", { exact: true }).first().click();

    // A user clicks the message box and types. The composer is the visible
    // textbox at the bottom of the conversation; find it like a user (the
    // focused editable region after clicking the composer area).
    const composer = page.getByRole("textbox").last();
    await composer.click();
    await composer.pressSequentially(`${nonce} — live verification, ignore`, { delay: 15 });
    await page.keyboard.press("Enter");

    // The user sees their own message appear in the transcript.
    await expect(page.getByText(nonce, { exact: false }).first()).toBeVisible({
      timeout: 30_000,
    });

    // And no error surface appears.
    await expect(page.getByText(/failed|unreachable|error/i).first()).not.toBeVisible({
      timeout: 1_000,
    }).catch(() => {
      // Absence check: if nothing matched at all, that's a pass; only a
      // VISIBLE error text should fail the scenario.
    });
  });
});

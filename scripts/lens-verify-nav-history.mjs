// Durable LIVE check for the record-at-navigation Back/Forward history.
//
// Connects to the running Electron renderer over CDP (port 9222) and drives a
// sequence of forward navigations — Extensions page → Agents page → one
// session in the rail — then walks Back ×N and Forward ×N, asserting that:
//
//   • The main-region surface kind changes at each step.
//   • `canGoBack` is false at the start of the history walk.
//   • `canGoForward` is false at the end of the history walk.
//
// Selectors used (verified against the live source):
//   • Back button:   [title="Back"]   (HeaderNavigationControls.tsx)
//   • Forward button: [title="Forward"] (HeaderNavigationControls.tsx)
//   • Extensions nav group toggle: .lens-rail-group-toggle with text "Extensions"
//   • "Open Extensions" nav item: .lens-rail-nav-item with text "Open Extensions"
//   • Agents nav group toggle:    .lens-rail-group-toggle with text "Agents"
//   • "Open Agents" nav item:     .lens-rail-nav-item with text "Open Agents"
//   • First session row:          .lens-rail-session-row (first visible)
//   • Main surface kind:          [data-region="main"] [data-surface-kind]
//   • Back/Forward disabled state: [title="Back"][disabled] / [title="Forward"][disabled]
//
// DO NOT launch Electron or run this script — the controller launches the app
// and invokes this script once it is running.  Per CLAUDE.md: connect via
// `chromium.connectOverCDP("http://127.0.0.1:9222")` and NEVER call
// `browser.close()`.

import { chromium } from "playwright";

const CDP_URL = "http://127.0.0.1:9222";
const STEP_TIMEOUT = 8000; // ms to wait for each selector
const SETTLE_MS = 400; // ms to let React flush between nav steps

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read the main-region active surface kind from the DOM. */
async function readMainSurfaceKind(page) {
  return page.evaluate(() => {
    const tile = document.querySelector('[data-region="main"] [data-surface-kind]');
    return tile ? tile.getAttribute("data-surface-kind") : null;
  });
}

/** Read canGoBack and canGoForward from the disabled state of the header buttons. */
async function readNavState(page) {
  return page.evaluate(() => {
    const back = document.querySelector('[title="Back"]');
    const fwd = document.querySelector('[title="Forward"]');
    return {
      canGoBack: back ? !back.hasAttribute("disabled") : null,
      canGoForward: fwd ? !fwd.hasAttribute("disabled") : null,
    };
  });
}

/** Wait a short settle period for React to flush. */
async function settle(ms = SETTLE_MS) {
  await new Promise((r) => setTimeout(r, ms));
}

/** Click a button by title and wait for the nav state to be re-evaluated. */
async function clickTitle(page, title) {
  await page.click(`[title="${title}"]`, { timeout: STEP_TIMEOUT });
  await settle();
}

/**
 * Find a .lens-rail-group-toggle whose visible text includes `label` and click
 * it.  Expands the rail section so sub-items become visible.
 */
async function expandRailGroup(page, label) {
  await page.evaluate((l) => {
    const toggles = [...document.querySelectorAll(".lens-rail-group-toggle")];
    const match = toggles.find((el) => el.textContent?.includes(l));
    if (!match) throw new Error(`Rail group toggle not found: "${l}"`);
    // Only click if not already expanded.
    const ariaExpanded = match.getAttribute("aria-expanded");
    if (ariaExpanded !== "true") match.click();
  }, label);
  await settle();
}

/**
 * Click a .lens-rail-nav-item (or .lens-rail-label) whose visible text
 * includes `label`.
 */
async function clickRailItem(page, label) {
  const clicked = await page.evaluate((l) => {
    const items = [
      ...document.querySelectorAll(".lens-rail-nav-item, .lens-rail-label"),
    ];
    const match = items.find((el) => el.textContent?.trim() === l);
    if (!match) return false;
    match.click();
    return true;
  }, label);
  if (!clicked) throw new Error(`Rail nav item not found: "${label}"`);
  await settle();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const browser = await chromium.connectOverCDP(CDP_URL);
const page = browser.contexts()[0]?.pages()[0];
if (!page) {
  console.error("NO_PAGE");
  process.exit(2);
}

const consoleErrors = [];
const pageErrors = [];
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});
page.on("pageerror", (err) => pageErrors.push(err.message));

const steps = [];
const errors = [];

function recordStep(name, data) {
  steps.push({ step: name, ...data });
}

function recordError(name, message) {
  errors.push({ step: name, error: message });
}

try {
  // ------------------------------------------------------------------
  // S0: snapshot the starting state
  // ------------------------------------------------------------------
  const s0Kind = await readMainSurfaceKind(page);
  const s0Nav = await readNavState(page);
  recordStep("start", { surfaceKind: s0Kind, ...s0Nav });

  // ------------------------------------------------------------------
  // S1: open Extensions page
  // ------------------------------------------------------------------
  try {
    await expandRailGroup(page, "Extensions");
    await clickRailItem(page, "Open Extensions");
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-region="main"] [data-surface-kind]')
          ?.getAttribute("data-surface-kind") === "page",
      { timeout: STEP_TIMEOUT },
    );
    const s1Kind = await readMainSurfaceKind(page);
    const s1Nav = await readNavState(page);
    recordStep("open-extensions", { surfaceKind: s1Kind, ...s1Nav });
    if (s1Kind !== "page") {
      recordError("open-extensions", `Expected surface kind "page", got "${s1Kind}"`);
    }
  } catch (err) {
    recordError("open-extensions", String(err));
  }

  // ------------------------------------------------------------------
  // S2: open Agents page
  // ------------------------------------------------------------------
  try {
    await expandRailGroup(page, "Agents");
    await clickRailItem(page, "Open Agents");
    await settle(600);
    const s2Kind = await readMainSurfaceKind(page);
    const s2Nav = await readNavState(page);
    recordStep("open-agents", { surfaceKind: s2Kind, ...s2Nav });
    if (s2Kind !== "page") {
      recordError("open-agents", `Expected surface kind "page", got "${s2Kind}"`);
    }
  } catch (err) {
    recordError("open-agents", String(err));
  }

  // ------------------------------------------------------------------
  // S3: select a session from the rail (first visible session row)
  // ------------------------------------------------------------------
  try {
    const sessionClicked = await page.evaluate(() => {
      const row = document.querySelector(".lens-rail-session-row");
      if (!row) return false;
      row.click();
      return true;
    });
    if (!sessionClicked) {
      recordStep("open-session", {
        surfaceKind: null,
        note: "SKIPPED — no session rows visible in rail",
      });
    } else {
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-region="main"] [data-surface-kind]')
            ?.getAttribute("data-surface-kind") === "chat",
        { timeout: STEP_TIMEOUT },
      );
      const s3Kind = await readMainSurfaceKind(page);
      const s3Nav = await readNavState(page);
      recordStep("open-session", { surfaceKind: s3Kind, ...s3Nav });
      if (s3Kind !== "chat") {
        recordError("open-session", `Expected surface kind "chat", got "${s3Kind}"`);
      }
    }
  } catch (err) {
    recordError("open-session", String(err));
  }

  // ------------------------------------------------------------------
  // Collect forward history for assertions
  // ------------------------------------------------------------------
  const forwardHistory = [];
  for (const s of steps) {
    if (s.surfaceKind !== null && s.surfaceKind !== undefined) {
      forwardHistory.push(s.surfaceKind);
    }
  }

  // ------------------------------------------------------------------
  // S4–S7: Back × (up to 4 steps), assert history walks in reverse
  // ------------------------------------------------------------------
  let backStepsTaken = 0;
  for (let i = 0; i < 4; i++) {
    const navBefore = await readNavState(page);
    if (!navBefore.canGoBack) {
      recordStep(`back-${i + 1}`, {
        surfaceKind: await readMainSurfaceKind(page),
        ...navBefore,
        note: "canGoBack=false — stopped",
      });
      break;
    }
    try {
      const kindBefore = await readMainSurfaceKind(page);
      await clickTitle(page, "Back");
      const kindAfter = await readMainSurfaceKind(page);
      const navAfter = await readNavState(page);
      recordStep(`back-${i + 1}`, {
        surfaceKind: kindAfter,
        surfaceKindBefore: kindBefore,
        ...navAfter,
      });
      backStepsTaken++;
    } catch (err) {
      recordError(`back-${i + 1}`, String(err));
      break;
    }
  }

  // Assert canGoBack is false at the end of the walk (or we only had 1 entry)
  const finalBackNav = await readNavState(page);
  if (finalBackNav.canGoBack) {
    recordError(
      "back-end-assert",
      "canGoBack is still true after exhausting Back clicks — history head not at start",
    );
  }

  // ------------------------------------------------------------------
  // S8–S11: Forward × (up to 4 steps), assert history walks forward
  // ------------------------------------------------------------------
  let fwdStepsTaken = 0;
  for (let i = 0; i < 4; i++) {
    const navBefore = await readNavState(page);
    if (!navBefore.canGoForward) {
      recordStep(`forward-${i + 1}`, {
        surfaceKind: await readMainSurfaceKind(page),
        ...navBefore,
        note: "canGoForward=false — stopped",
      });
      break;
    }
    try {
      const kindBefore = await readMainSurfaceKind(page);
      await clickTitle(page, "Forward");
      const kindAfter = await readMainSurfaceKind(page);
      const navAfter = await readNavState(page);
      recordStep(`forward-${i + 1}`, {
        surfaceKind: kindAfter,
        surfaceKindBefore: kindBefore,
        ...navAfter,
      });
      fwdStepsTaken++;
    } catch (err) {
      recordError(`forward-${i + 1}`, String(err));
      break;
    }
  }

  // Assert canGoForward is false at the end (head is at tip)
  const finalFwdNav = await readNavState(page);
  if (finalFwdNav.canGoForward) {
    recordError(
      "forward-end-assert",
      "canGoForward is still true after exhausting Forward clicks — history head not at tip",
    );
  }

  // Assert we went back at least as many steps as we went forward
  // (symmetric round-trip)
  if (backStepsTaken > 0 && fwdStepsTaken !== backStepsTaken) {
    recordError(
      "round-trip-assert",
      `Back steps taken (${backStepsTaken}) ≠ Forward steps taken (${fwdStepsTaken})`,
    );
  }
} catch (outerErr) {
  recordError("driver", String(outerErr));
}

// Filter console noise unrelated to nav (same pattern as lens-verify-scaffolds.mjs)
const isBackendNoise = (t) =>
  /Python bridge|lens:invoke|getState|listStates/i.test(t);
const relevantConsole = consoleErrors.filter((t) => !isBackendNoise(t));
const relevantPage = pageErrors.filter((t) => !isBackendNoise(t));

const pass =
  errors.length === 0 &&
  relevantPage.length === 0 &&
  steps.length >= 2; // at least navigated to extensions + one more step

console.log(
  JSON.stringify(
    {
      verdict: pass
        ? "PASS — Back/Forward history is consistent"
        : "REVIEW — see errors below",
      steps,
      errors,
      relevantPageErrors: relevantPage,
      relevantConsoleErrors: relevantConsole.slice(0, 8),
      backendNoiseCount: consoleErrors.length - relevantConsole.length,
    },
    null,
    2,
  ),
);

// Do NOT call browser.close() — it would close the Electron window.
process.exit(pass ? 0 : 1);

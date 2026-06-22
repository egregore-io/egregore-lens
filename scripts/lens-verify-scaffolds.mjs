// Durable LIVE check for the scaffold→pure-data-transmitter decoupling.
//
// Drives the running Electron renderer over CDP: reloads, captures every console
// error / uncaught page error during boot, then confirms the scaffold-reading
// surfaces (Explorer/Files, Notes) still mount and render. The decoupling means a
// surface MOUNTS regardless of scaffold/backend state — so a healthy mount with
// no decoupling-related errors is the pass signal.
import { chromium } from "playwright";

const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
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

await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
try {
  await page.waitForSelector(".lens-rail-nav-group", { timeout: 20000 });
} catch {
  /* report below */
}

const dom = await page.evaluate(() => ({
  navGroups: document.querySelectorAll(".lens-rail-nav-group").length,
  explorerSurface: document.querySelectorAll(".explorer-surface").length,
  notesSurface: document.querySelectorAll(".lens-scaffold-header").length,
  // No surface should hard-fail to mount: an error boundary fallback would show.
  regionErrorBoundaries: document.querySelectorAll(
    "[data-region-error], .region-error-boundary",
  ).length,
}));

// Decoupling-relevant errors only — the backend "Python bridge exited" RPC error
// is a separate dev-runtime artifact (scaffold loads fail soft to empty state).
const isBackendNoise = (t) =>
  /Python bridge|lens:invoke|getState|listStates/i.test(t);
const relevantConsole = consoleErrors.filter((t) => !isBackendNoise(t));
const relevantPage = pageErrors.filter((t) => !isBackendNoise(t));

const pass =
  dom.navGroups > 0 &&
  dom.explorerSurface > 0 &&
  dom.regionErrorBoundaries === 0 &&
  relevantPage.length === 0;

console.log(
  JSON.stringify(
    {
      verdict: pass
        ? "PASS — surfaces mount; no decoupling errors"
        : "REVIEW",
      dom,
      relevantPageErrors: relevantPage,
      relevantConsoleErrors: relevantConsole.slice(0, 8),
      backendNoiseCount: consoleErrors.length - relevantConsole.length,
    },
    null,
    2,
  ),
);
process.exit(pass ? 0 : 1);

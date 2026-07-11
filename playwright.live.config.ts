import { defineConfig } from "@playwright/test";

// LIVE verification suite (Owner ruling, 2026-07-11): the app boots NORMALLY
// (real Electron entry, normal gateway discovery to the live daemon), and every
// interaction happens the way a user does it — visible labels, real keystrokes,
// clicks. No test stacks, no env overrides, no synthetic events, no raw sockets.
export default defineConfig({
  testDir: "tests/e2e-live",
  fullyParallel: false,
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 30_000 },
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-live" }]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});

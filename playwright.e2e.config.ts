import { defineConfig } from "@playwright/test";

// Electron end-to-end harness for the native AG-UI chat. Unlike playwright.config.ts (browser-only
// tiling smoke), this launches the real Electron app + Python bridge so a turn streams through the
// actual backend. It starts its OWN clean vite on a dedicated port so it never depends on whatever
// (possibly zombie / dead-HMR) vite the dev session has running.
// Run: npx playwright test --config=playwright.e2e.config.ts
const E2E_VITE_PORT = Number(process.env.E2E_VITE_PORT || 1491);

export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
  webServer: {
    command: `npx vite --port ${E2E_VITE_PORT} --strictPort`,
    url: `http://localhost:${E2E_VITE_PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});

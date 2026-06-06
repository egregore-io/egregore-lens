import { defineConfig } from "@playwright/test";

// Browser smoke for the surface tiling multiplexer. Drives the backend-free
// layout harness at /?tiling-smoke=1, so split/close/fill/restore/resize/
// maximize run against a real browser without the Python backend.
export default defineConfig({
  testDir: "tests/smoke",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  use: {
    baseURL: "http://localhost:1421",
    headless: true,
  },
  webServer: {
    command: "npm run dev",
    url: "http://localhost:1421",
    reuseExistingServer: true,
    timeout: 90_000,
  },
});

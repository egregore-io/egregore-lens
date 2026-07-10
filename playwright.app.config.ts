import { defineConfig } from "@playwright/test";

const appTestBaseUrl =
  process.env.LENS_APP_TEST_BASE_URL ?? "http://localhost:1421";

export default defineConfig({
  testDir: "tests/app",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  use: { baseURL: appTestBaseUrl, headless: true },
  webServer: {
    command: "npm run dev",
    url: appTestBaseUrl,
    reuseExistingServer: true,
    timeout: 90_000,
  },
});

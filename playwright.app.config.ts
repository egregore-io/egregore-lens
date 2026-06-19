import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/app",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  use: { baseURL: "http://localhost:1421", headless: true },
  webServer: {
    command: "npm run dev",
    url: "http://localhost:1421",
    reuseExistingServer: true,
    timeout: 90_000,
  },
});

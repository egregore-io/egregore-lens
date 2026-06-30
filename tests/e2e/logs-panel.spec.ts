import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = process.cwd();
const VITE_URL =
  process.env.VITE_DEV_SERVER_URL ||
  `http://localhost:${process.env.E2E_VITE_PORT || 1421}`;
const VENV_PYTHON = path.join(REPO, ".venv", "bin", "python");
const LENS_PYTHON =
  process.env.LENS_PYTHON || (fs.existsSync(VENV_PYTHON) ? VENV_PYTHON : "python3");
const EGREGORE_MARKER = "egregore e2e source marker";
const LENS_MARKER = "lens e2e source marker";

let app: ElectronApplication;
let page: Page;
let dataHome = "";

test.beforeAll(async () => {
  dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "lens-e2e-logs-"));
  const logsRoot = path.join(dataHome, "logs");
  const egregoreLogsRoot = path.join(dataHome, "egregore", "state", "logs");
  fs.mkdirSync(logsRoot, { recursive: true });
  fs.mkdirSync(egregoreLogsRoot, { recursive: true });

  app = await electron.launch({
    args: [path.join(REPO, "electron", "main.cjs")],
    cwd: REPO,
    env: {
      ...process.env,
      LENS_DATA_HOME: dataHome,
      LENS_PYTHON,
      NODE_ENV: "development",
      VITE_DEV_SERVER_URL: VITE_URL,
      XDG_DATA_HOME: dataHome,
    },
  });
  page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  fs.appendFileSync(
    path.join(logsRoot, "lens.log"),
    `2026-06-30 10:00:00,000 INFO lens.runtime: ${LENS_MARKER}\n`,
    "utf8",
  );
  fs.appendFileSync(
    path.join(egregoreLogsRoot, "egregore-debug.log"),
    `10:00:00.000 INFO  egregore.core.agent.base: ${EGREGORE_MARKER}\n`,
    "utf8",
  );
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
});

test("File menu Logs panel renders indexed sqlite logs", async () => {
  await expect(page.getByTestId("titlebar-file-menu")).toBeVisible({
    timeout: 20_000,
  });

  await page.getByTestId("titlebar-file-menu").click();
  await page.getByRole("menuitem", { name: "Logs" }).click();

  await expect(page.locator('[data-surface-kind="logs"]').first()).toBeVisible();
  const logsPanel = page.getByRole("region", { name: "Logs" });
  await expect(logsPanel.getByRole("columnheader", { name: /Source/ })).toBeVisible();
  await expect(logsPanel.getByRole("columnheader", { name: /Time/ })).toBeVisible();
  await expect(logsPanel.getByRole("columnheader", { name: /Component/ })).toBeVisible();
  await expect(logsPanel.getByLabel("Filter message")).toHaveCount(0);
  await logsPanel
    .getByRole("textbox", { name: "Log search" })
    .fill(EGREGORE_MARKER);
  await logsPanel.getByRole("button", { name: "Search" }).click();
  await expect(logsPanel.getByText("egregore.core.agent.base").first()).toBeVisible();
  await expect(logsPanel.getByText(EGREGORE_MARKER).first()).toBeVisible();

  await logsPanel.getByLabel("Log source").selectOption("egregore-lens");
  await expect(logsPanel.getByText(LENS_MARKER)).toBeVisible({
    timeout: 20_000,
  });
  await expect(logsPanel.getByText("lens.runtime").first()).toBeVisible();
  await expect(logsPanel.getByText(EGREGORE_MARKER)).toHaveCount(0);
  await expect(logsPanel.getByText(/pyturso is not installed/i)).toHaveCount(0);
});

test("Logs column filters expose source level and time controls", async () => {
  await expect(page.getByTestId("titlebar-file-menu")).toBeVisible({
    timeout: 20_000,
  });

  await page.getByTestId("titlebar-file-menu").click();
  await page.getByRole("menuitem", { name: "Logs" }).click();

  await expect(page.locator('[data-surface-kind="logs"]').first()).toBeVisible();
  const logsPanel = page.getByRole("region", { name: "Logs" });
  await logsPanel.getByLabel("Log source").selectOption("all");
  await expect(logsPanel.getByText(EGREGORE_MARKER)).toBeVisible({
    timeout: 20_000,
  });
  await expect(logsPanel.getByText(LENS_MARKER)).toBeVisible({
    timeout: 20_000,
  });

  await logsPanel.getByTitle("Filter source").click();
  await expect(logsPanel.getByLabel("Source filter")).toBeVisible();
  await logsPanel.getByLabel("Source filter").selectOption("egregore-lens");
  await logsPanel.getByRole("button", { name: "Apply source filter" }).click();
  await expect(logsPanel.getByText(LENS_MARKER)).toBeVisible();
  await expect(logsPanel.getByText(EGREGORE_MARKER)).toHaveCount(0);

  await logsPanel.getByTitle("Filter level").click();
  await expect(logsPanel.getByLabel("Level filter")).toBeVisible();
  await logsPanel.getByLabel("Level filter").selectOption("INFO");
  await logsPanel.getByRole("button", { name: "Apply level filter" }).click();
  await expect(logsPanel.getByText(LENS_MARKER)).toBeVisible();

  await logsPanel.getByTitle("Filter time").click();
  await expect(logsPanel.getByLabel("Time from")).toBeVisible();
  await expect(logsPanel.getByLabel("Time to")).toBeVisible();
  await logsPanel.getByLabel("Time from").fill("2026-06-30T09:00:00.000");
  await logsPanel.getByLabel("Time to").fill("2026-06-30T11:00:00.000");
  await logsPanel.getByRole("button", { name: "Apply time filter" }).click();
  await expect(logsPanel.getByText(LENS_MARKER)).toBeVisible();
});

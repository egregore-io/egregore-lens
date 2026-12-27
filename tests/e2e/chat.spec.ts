import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import path from "node:path";
import { createInterface } from "node:readline";
import os from "node:os";
import fs from "node:fs";

const REPO = process.cwd();
const VITE_URL =
  process.env.VITE_DEV_SERVER_URL ||
  `http://localhost:${process.env.E2E_VITE_PORT || 1491}`;
const ARTIFACTS = path.join(REPO, "internal", "logs");
const LENS_PYTHON = process.env.LENS_PYTHON || path.join(REPO, ".venv", "bin", "python");

let app: ElectronApplication;
let page: Page;
let seededToolSession = false;
const consoleLines: string[] = [];

test.beforeAll(async () => {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "lens-e2e-"));
  // Seed the isolated data dir with the real active profile (a provider must be configured for
  // a turn to run) WITHOUT touching the user's live store or its 128 sessions.
  const srcData = path.join(os.homedir(), ".local", "share", "egregore-lens");
  for (const sub of ["profiles", "current", "scaffold_profiles"]) {
    const src = path.join(srcData, sub);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(dataHome, sub), { recursive: true });
    }
  }
  // Seed one real tool-heavy session (46 messages + 41 tool calls) so the cold-mount +
  // switch-back test has real tool rows + a final message to assert against. Give it a distinct
  // title so the rail row is unambiguous.
  const toolSessionSrc = path.join(srcData, "sessions", "e3a217c9c1b345a0a27f7dab16081a83");
  if (fs.existsSync(toolSessionSrc)) {
    const dst = path.join(dataHome, "sessions", "e3a217c9c1b345a0a27f7dab16081a83");
    fs.cpSync(toolSessionSrc, dst, { recursive: true });
    seededToolSession = true;
    try {
      const metaPath = path.join(dst, "meta.json");
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      meta.title = "E2E Tool Session";
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    } catch {
      /* best-effort title rename */
    }
  }
  app = await electron.launch({
    args: [path.join(REPO, "electron", "main.cjs")],
    cwd: REPO,
    env: {
      ...process.env,
      NODE_ENV: "development",
      VITE_DEV_SERVER_URL: VITE_URL,
      LENS_DATA_HOME: dataHome,
      LENS_PYTHON,
    },
  });
  const stderr = app.process().stderr;
  if (!stderr) throw new Error("Renderer budget monitor requires Electron stderr");
  createInterface({ input: stderr }).on("line", line => {
    if (line.startsWith("[lens:heap-budget]")) consoleLines.push("[lens:heap-budget]");
  });
  page = await app.firstWindow();
  page.on("console", (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
  page.on("pageerror", (e) => consoleLines.push(`[pageerror] ${e.message}`));
  await page.waitForLoadState("domcontentloaded").catch(() => {});
});

test.afterAll(async () => {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  fs.writeFileSync(path.join(ARTIFACTS, "e2e-console.log"), consoleLines.join("\n"));
  await app?.close().catch(() => {});
  expect(consoleLines, "Renderer exceeded 512 MiB during chat").not.toContain("[lens:heap-budget]");
});

test("boots: window renders without a crash", async () => {
  // Give the app a moment to mount (vite + python bridge + first paint).
  await page.waitForTimeout(8_000);
  await page.screenshot({ path: path.join(ARTIFACTS, "e2e-boot.png"), fullPage: true });
  const bodyText = await page.locator("body").innerText().catch(() => "");
  consoleLines.push(`--- bodyText(0,400) ---\n${bodyText.slice(0, 400)}`);
  // The app shell mounts something; assert no hard crash (body has content).
  expect(bodyText.length).toBeGreaterThan(0);
  // Native chat is the only renderer now: a composer must be present on the empty state.
  await expect(
    page.locator("textarea.lens-composer-input, textarea.lens-input").first(),
  ).toBeVisible({ timeout: 20_000 });
});

test("send a turn: reader observes completion and the composer unsticks", async () => {
  const composer = page
    .locator("textarea.lens-composer-input, textarea.lens-input")
    .first();
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await composer.click();
  await composer.fill("Reply with the single word: hello");
  const before = consoleLines.length;
  await composer.press("Enter");

  // The send mints a session + runs the turn through the REAL backend, which streams AG-UI
  // events on `agui:<id>`. The reader logs `agui:run-terminal` on RUN_FINISHED/RUN_ERROR -
  // the completion bridge that was the user's bug (turn ends -> inFlight clears). Assert it
  // fires even if the model itself errors (RUN_ERROR is terminal too).
  await expect
    .poll(
      () => consoleLines.slice(before).some((l) => l.includes("agui:run-terminal")),
      { timeout: 120_000, intervals: [1000] },
    )
    .toBe(true);

  // After a terminal run the composer must be interactive again (inFlight cleared).
  await expect(composer).toBeEnabled();
  const lastState = [...consoleLines]
    .reverse()
    .find((l) => l.includes("composer · state"));
  consoleLines.push(`--- last composer state: ${lastState ?? "(none)"} ---`);
  expect(lastState ?? "").toContain('"inFlight":false');

  // Best-effort: capture whether assistant text rendered live (only if the model replied).
  const rows = await page
    .locator(".lens-chat-turn")
    .allInnerTexts()
    .catch(() => [] as string[]);
  consoleLines.push(`--- transcript rows: ${rows.length} :: ${rows.join(" | ").slice(0, 300)} ---`);
  await page.screenshot({ path: path.join(ARTIFACTS, "e2e-after-send.png"), fullPage: true });
});

test("rail-click cold re-mount keeps tool rows (bug 2)", async () => {
  test.skip(!seededToolSession, "requires local seed session e3a217c9c1b345a0a27f7dab16081a83");
  // The session may already be active; switch AWAY first so clicking it forces a real load
  // (loadSessionAction -> refreshChatFromPactStream + the background mount that used to wipe tools),
  // not a no-op reuse-active.
  const toolGroups = page.locator(".lens-tool-group");

  await page.getByText("New chat", { exact: false }).first().click();
  await page.waitForTimeout(2_000);
  await expect(page.getByText("E2E Tool Session").first()).toBeVisible({ timeout: 20_000 });
  await page.getByText("E2E Tool Session").first().click();
  await page.waitForTimeout(5_000);
  const toolsBefore = await toolGroups.count();
  consoleLines.push(`--- cold re-mount: toolGroups=${toolsBefore} ---`);
  expect(toolsBefore).toBeGreaterThan(0); // tool rows render on cold mount

  // switch away again, then back - the background snapshot hydration used to clear the tools here
  await page.getByText("New chat", { exact: false }).first().click();
  await page.waitForTimeout(2_000);
  await page.getByText("E2E Tool Session").first().click();
  await page.waitForTimeout(5_000);
  const toolsAfter = await toolGroups.count();
  consoleLines.push(`--- switch-back: toolGroups=${toolsAfter} ---`);
  expect(toolsAfter).toBeGreaterThan(0); // bug 2: tools persist across switch-and-return
  await page.screenshot({ path: path.join(ARTIFACTS, "e2e-mount-switchback.png"), fullPage: true });
});

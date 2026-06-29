import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

// Live verification of the "DS Pro Streaming" profile on a forced multi-step tool prompt.
// Question under test: does the turn COMPLETE with a final assistant message, or does it
// stop mid-exploration (only reasoning + tool rows, no assistant text) - the exact symptom
// of session e3a217c9 (41 tool calls, every assistant row provider_reasoning, no final msg).
//
// This spec runs its OWN isolated Electron + Python on an isolated LENS_DATA_HOME, seeded from
// the user's real store, and pins DS Pro Streaming as the active profile by writing state.json
// (active_profile_id) - the seed in chat.spec.ts copies profiles/current/scaffold_profiles but
// NOT state.json, and active_profile_id is what build_session_agent() consumes. The per-session
// agent config is logged by agent_boot.log_agent_config as "[lens.agent] session config | {...}"
// into <LENS_DATA_HOME>/logs/lens.log.

const REPO = process.cwd();
const VITE_URL =
  process.env.VITE_DEV_SERVER_URL ||
  `http://localhost:${process.env.E2E_VITE_PORT || 1491}`;
const ARTIFACTS = path.join(REPO, "internal", "logs");
const LENS_PYTHON = process.env.LENS_PYTHON || path.join(REPO, ".venv", "bin", "python");

// DS Pro Streaming on disk (provider opencode-go:deepseek-v4-pro, reasoning high+true,
// scaffolds internal_notes/file_manager/task_list/shell, shell tool_management=managed).
const DS_PRO_STREAMING_ID = "2c29034250194dd5840a134fa6096461";

let app: ElectronApplication;
let page: Page;
let dataHome = "";
let hasDsProStreamingProfile = false;
const consoleLines: string[] = [];
// Python bridge stdio (lens.* loggers, incl. "[lens.agent] session config", flow to the bridge
// process's stderr/stdout, which electron/main.cjs forwards to ITS OWN stderr/stdout - NOT to the
// renderer console and NOT to <dataHome>/logs/lens.log (install_file_log_handler is never called
// in this build, so that file is never created). So we capture the electron process's stdio here.
const pythonLines: string[] = [];

// Pull the LAST "[lens.agent] session config | {...}" message out of the captured backend logs.
async function captureAgentConfigLine(): Promise<string | null> {
  const logs = await capturedBackendLogs();
  const hits = logs
    .map((r) => r.message ?? "")
    .filter((m) => m.includes("[lens.agent] session config"));
  return hits.length ? hits[hits.length - 1]! : null;
}

// Backend log messages mentioning a profile build / active profile (for diagnosing WHICH profile
// actually built the agent in Python - the authority over the frontend's "activeProfile" label).
async function profileBuildLines(): Promise<string[]> {
  const logs = await capturedBackendLogs();
  return logs
    .map((r) => `${r.logger ?? "?"}: ${r.message ?? ""}`)
    .filter(
      (m) =>
        m.includes("build(profile=") ||
        m.includes("active_profile_id") ||
        m.includes("[lens.agent]"),
    );
}

test.beforeAll(async () => {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "lens-e2e-dspro-"));
  const srcData = path.join(os.homedir(), ".local", "share", "egregore-lens");
  // Seed profiles (DS Pro Streaming lives here) + scaffold profiles + the current pointer,
  // WITHOUT touching the user's live store / sessions.
  for (const sub of ["profiles", "current", "scaffold_profiles"]) {
    const src = path.join(srcData, sub);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(dataHome, sub), { recursive: true });
    }
  }
  hasDsProStreamingProfile = fs.existsSync(
    path.join(dataHome, "profiles", DS_PRO_STREAMING_ID, "profile.json"),
  );
  // PIN the active profile to DS Pro Streaming. build_session_agent() reads
  // store["active_profile_id"] (= state.json) - this is the deterministic, non-UI way to make
  // it the new-chat default. (state.json is NOT part of the chat.spec seed.)
  fs.writeFileSync(
    path.join(dataHome, "state.json"),
    JSON.stringify({ active_profile_id: DS_PRO_STREAMING_ID }, null, 2),
  );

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
  // Capture the electron process stdio - this carries the forwarded Python bridge logs
  // (including "[lens.agent] session config | {...}"). Buffer by line.
  const proc = app.process();
  const pump = (chunk: Buffer | string) => {
    const text = chunk.toString();
    for (const line of text.split("\n")) {
      if (line.trim()) pythonLines.push(line);
    }
  };
  proc.stdout?.on("data", pump);
  proc.stderr?.on("data", pump);

  page = await app.firstWindow();
  page.on("console", (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
  page.on("pageerror", (e) => consoleLines.push(`[pageerror] ${e.message}`));

  // Reinstall the backend-log tap on EVERY document load (survives any reload/route change) -
  // window.lensElectron is exposed by the preload, so it's available at init.
  await page
    .addInitScript(() => {
      const w = window as unknown as {
        __capturedLogs?: Array<Record<string, unknown>>;
        __logTapInstalled?: boolean;
        lensElectron?: { on?: (e: string, h: (p: unknown) => void) => unknown };
      };
      w.__capturedLogs = w.__capturedLogs || [];
      const tryInstall = () => {
        if (w.__logTapInstalled || !w.lensElectron?.on) return Boolean(w.__logTapInstalled);
        w.lensElectron.on("log", (payload) => {
          try {
            w.__capturedLogs!.push(payload as Record<string, unknown>);
          } catch {
            /* ignore */
          }
        });
        w.__logTapInstalled = true;
        return true;
      };
      if (!tryInstall()) {
        const iv = setInterval(() => {
          if (tryInstall()) clearInterval(iv);
        }, 50);
      }
    })
    .catch(() => {});

  await page.waitForLoadState("domcontentloaded").catch(() => {});

  // Belt-and-suspenders: the page may have ALREADY loaded before addInitScript registered, so
  // install the same guarded tap live too. The __logTapInstalled guard prevents double-capture.
  // The Python lens.* loggers (including "[lens.agent] session config | {...}") are forwarded as
  // structured `log` events via window.lensElectron.on("log", ...) and rendered into the in-app
  // Logs panel - they do NOT hit console or the electron process stdout.
  await page
    .evaluate(() => {
      const w = window as unknown as {
        __capturedLogs?: Array<Record<string, unknown>>;
        __logTapInstalled?: boolean;
        lensElectron?: { on?: (e: string, h: (p: unknown) => void) => unknown };
      };
      w.__capturedLogs = w.__capturedLogs || [];
      if (w.__logTapInstalled || !w.lensElectron?.on) return;
      w.lensElectron.on("log", (payload) => {
        try {
          w.__capturedLogs!.push(payload as Record<string, unknown>);
        } catch {
          /* ignore */
        }
      });
      w.__logTapInstalled = true;
    })
    .catch(() => {});
});

async function capturedBackendLogs(): Promise<
  Array<{ ts?: number; level?: string; logger?: string; message?: string }>
> {
  return page
    .evaluate(
      () =>
        (
          window as unknown as {
            __capturedLogs?: Array<{
              ts?: number;
              level?: string;
              logger?: string;
              message?: string;
            }>;
          }
        ).__capturedLogs || [],
    )
    .catch(() => []);
}

// Invoke a backend command through the SAME IPC the app uses (window.lensElectron.invoke). Returns
// {ok, result|error} so a failed command is reportable rather than throwing the whole test.
async function invokeBackend(
  command: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  return page.evaluate(
    async ({ command, args }) => {
      const w = window as unknown as {
        lensElectron?: { invoke?: (c: string, a: unknown) => Promise<unknown> };
      };
      if (!w.lensElectron?.invoke) return { ok: false, error: "no lensElectron.invoke" };
      try {
        const result = await w.lensElectron.invoke(command, args);
        return { ok: true, result };
      } catch (e) {
        return { ok: false, error: String((e as Error)?.message ?? e) };
      }
    },
    { command, args },
  );
}

// Pull the effective active-profile fields (provider/model/scaffolds/agent_settings) - the live
// agent's config overlaid on the active saved profile. This is the IPC-queryable equivalent of the
// "[lens.agent] session config" log line and is the AUTHORITY on what built the agent.
function describeActiveProfile(res: { ok: boolean; result?: unknown; error?: string }): string {
  if (!res.ok) return `get_active_profile FAILED: ${res.error}`;
  const r = res.result as {
    profile_id?: string;
    matched_profile_id?: string;
    is_saved_match?: boolean;
    bundle?: {
      name?: string;
      provider?: string;
      scaffolds?: unknown;
      agent_settings?: unknown;
    };
  };
  const b = r.bundle ?? {};
  return JSON.stringify({
    profile_id: r.profile_id,
    name: b.name,
    provider: b.provider,
    scaffolds: b.scaffolds,
    agent_settings: b.agent_settings,
    matched_profile_id: r.matched_profile_id,
    is_saved_match: r.is_saved_match,
  });
}

test.afterAll(async () => {
  consoleLines.push(`--- LENS_DATA_HOME: ${dataHome} ---`);
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  fs.writeFileSync(
    path.join(ARTIFACTS, "e2e-dspro-console.log"),
    consoleLines.join("\n"),
  );
  fs.writeFileSync(
    path.join(ARTIFACTS, "e2e-dspro-python.log"),
    pythonLines.join("\n"),
  );
  await app?.close().catch(() => {});
});

test("DS Pro Streaming: multi-step tool prompt reaches terminal state", async () => {
  test.skip(!hasDsProStreamingProfile, "requires local DS Pro Streaming profile seed");
  // A forced multi-tool exploration on a reasoning model legitimately runs several minutes
  // (last runs did 11 tool groups). Give the whole test room beyond the 180s file default.
  test.setTimeout(360_000);

  // 1) App mounts -> composer present on the empty state.
  const composer = page
    .locator("textarea.lens-composer-input, textarea.lens-input")
    .first();
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await page.screenshot({
    path: path.join(ARTIFACTS, "e2e-dspro-boot.png"),
    fullPage: true,
  });

  // 1.5) Make DS Pro Streaming the ACTIVE profile via the real IPC (apply_profile sets
  //      store["active_profile_id"] on egregore's appspace store - the value build_session_agent
  //      consumes. Seeding <dataHome>/state.json is NOT enough: that's lens's ProfileStore state
  //      file, a DIFFERENT store from egregore's appspace.store that the build path reads).
  const applied = await invokeBackend("apply_profile", {
    profile_id: DS_PRO_STREAMING_ID,
    session_id: null,
  });
  consoleLines.push(
    `--- apply_profile(DS Pro Streaming): ${applied.ok ? "ok" : "FAILED " + applied.error} ---`,
  );
  const activeBefore = await invokeBackend("get_active_profile", {});
  consoleLines.push(`--- active profile BEFORE send: ${describeActiveProfile(activeBefore)} ---`);

  // 2) Force a multi-step tool turn through the REAL backend on DS Pro Streaming.
  const PROMPT =
    "Explore this repository's structure with the shell and file tools, then summarize what it does.";
  await composer.click();
  await composer.fill(PROMPT);
  const before = consoleLines.length;
  await composer.press("Enter");

  // 3) Wait for a terminal run (RUN_FINISHED or RUN_ERROR) - the reader logs
  //    "chat / agui:run-terminal {sessionId, terminal}". This fires even if the model errors.
  let terminalSeen = false;
  await expect
    .poll(
      () => {
        terminalSeen = consoleLines
          .slice(before)
          .some((l) => l.includes("agui:run-terminal"));
        return terminalSeen;
      },
      { timeout: 240_000, intervals: [2000] },
    )
    .toBe(true);

  // Give PACT a beat to commit the final turn after the terminal event.
  await page.waitForTimeout(4_000);

  // 4a) AUTHORITATIVE config capture: query the effective active profile (live agent's
  //     provider/model/scaffolds/agent_settings overlaid on the active saved profile). This is the
  //     IPC equivalent of the "[lens.agent] session config" log line and proves WHICH profile built
  //     the agent for this turn.
  const activeAfter = await invokeBackend("get_active_profile", {});
  consoleLines.push(`--- active profile AFTER send (effective config): ${describeActiveProfile(activeAfter)} ---`);

  // 4b) Best-effort: the literal "[lens.agent] session config" log line, IF the frontend log tap
  //     captured it (the lens.* loggers route only through the buffered frontend-log bridge).
  const agentConfig = await captureAgentConfigLine();
  consoleLines.push(`--- [lens.agent] config line: ${agentConfig ?? "(not captured via log tap)"} ---`);
  const buildLines = await profileBuildLines();
  consoleLines.push(
    `--- profile/build backend log lines: ${buildLines.slice(-6).join(" || ") || "(none)"} ---`,
  );
  // The frontend's send:dispatch logs an "activeProfile" LABEL; surface it too for comparison.
  const fePicked = [...consoleLines].reverse().find((l) => l.includes("send:dispatch:start"));
  consoleLines.push(`--- frontend send:dispatch label: ${fePicked ?? "(none)"} ---`);

  // 5) Detect a real final assistant message vs a mid-tool stop.
  //    .lens-chat-turn-assistant = real assistant text; provider-reasoning rows are NOT a
  //    final message (the e3a217c9 symptom was: only reasoning + tools, no assistant text).
  const assistantTexts = await page
    .locator(".lens-chat-turn-assistant .lens-chat-assistant-bounds")
    .allInnerTexts()
    .catch(() => [] as string[]);
  const nonEmptyAssistant = assistantTexts
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  const reasoningRows = await page
    .locator(
      ".lens-chat-turn-provider-reasoning, .lens-chat-turn-provider-reasoning-opaque",
    )
    .count()
    .catch(() => 0);
  const toolGroups = await page.locator(".lens-tool-group").count().catch(() => 0);
  const finalMessagePresent = nonEmptyAssistant.length > 0;

  consoleLines.push(
    `--- transcript: assistantText=${nonEmptyAssistant.length} reasoningRows=${reasoningRows} toolGroups=${toolGroups} finalMessagePresent=${finalMessagePresent} ---`,
  );
  if (finalMessagePresent) {
    consoleLines.push(
      `--- final assistant text (last, 400): ${nonEmptyAssistant[nonEmptyAssistant.length - 1]!.slice(0, 400)} ---`,
    );
  }

  // 6) Capture the composer / inFlight state (the unstick contract).
  const composerEnabled = await composer.isEnabled().catch(() => null);
  const lastComposerState = [...consoleLines]
    .reverse()
    .find((l) => l.includes("composer · state"));
  consoleLines.push(`--- composer enabled: ${composerEnabled} ---`);
  consoleLines.push(
    `--- last composer state: ${lastComposerState ?? "(none)"} ---`,
  );

  // 7) Capture whether the provider was reachable at all (RUN_ERROR vs FINISHED + error logs).
  const terminalLines = consoleLines
    .slice(before)
    .filter((l) => l.includes("agui:run-terminal"));
  consoleLines.push(`--- terminal events: ${terminalLines.join(" || ") || "(none)"} ---`);
  const backendLogs = await capturedBackendLogs();
  const errPredicate = (s: string) =>
    /RUN_ERROR|Traceback|unauthor|refus|connection refused|timeout|429|401|403|quota|rate.?limit|no provider|cannot build/i.test(
      s,
    );
  const errorHints = [
    ...pythonLines.filter(errPredicate),
    ...backendLogs
      .filter((r) => (r.level === "ERROR" || errPredicate(r.message ?? "")))
      .map((r) => `${r.logger ?? "?"}: ${r.message ?? ""}`),
  ].slice(-20);
  consoleLines.push(`--- error hints (last 20): ${errorHints.join(" || ") || "(none)"} ---`);
  // Dump the full captured backend log + a quick stat so the artifact is self-contained.
  consoleLines.push(`--- backend log events captured: ${backendLogs.length} ---`);
  fs.writeFileSync(
    path.join(ARTIFACTS, "e2e-dspro-backend-logs.json"),
    JSON.stringify(backendLogs, null, 2),
  );

  await page.screenshot({
    path: path.join(ARTIFACTS, "e2e-dspro-after-send.png"),
    fullPage: true,
  });

  // The HARD assertion: DS Pro Streaming must be the EFFECTIVE active profile for this turn (the
  // build path ran with it). We assert on the IPC-queried effective config (authoritative), not the
  // log line (which only routes through the buffered frontend-log bridge and may not be tapped).
  // The "final message vs mid-tool stop" + provider reachability are REPORTED via the console
  // artifact, not failed on - a provider being unreachable in the harness is an environment fact,
  // not a regression in the build/unstick path.
  expect(activeAfter.ok, `get_active_profile failed: ${activeAfter.error}`).toBe(true);
  const effProfileId = (activeAfter.result as { profile_id?: string })?.profile_id;
  const effName = (activeAfter.result as { bundle?: { name?: string } })?.bundle?.name;
  expect(
    effProfileId === DS_PRO_STREAMING_ID || effName === "DS Pro Streaming",
    `expected DS Pro Streaming active, got profile_id=${effProfileId} name=${effName}`,
  ).toBe(true);
  // The composer must unstick after a terminal run (inFlight cleared) - only assert if we saw one.
  if (terminalSeen) {
    await expect(composer).toBeEnabled();
  }
});

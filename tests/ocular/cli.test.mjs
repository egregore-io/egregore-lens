// TDD guard for runner CLI hygiene (Maintainer's lab findings, ocular v0.1.5):
//  1. `--help` must print usage and perform ZERO CDP/hook/artifact work.
//  2. Unknown flags must refuse (usage to stderr, exit 2) — never fall
//     through into executing the lab matrix.
//  3. In-lab (OCULAR_LAB=1) evidence must be run-scoped under NEXUS_LAB_ROOT;
//     the runner must never write artifacts into the worktree default.
//  4. O3's completion verdict must require a genuine assistant turn — a user
//     bubble + error row with no live agent must NOT count as PASS.
import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseOcularEnv, genuineTurnVerdict } from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const RUNNERS = ["run.mjs", "webui-run.mjs"].map((f) => path.join(here, f));

// Point CDP/gateway env at unroutable ports so any accidental side effect
// fails fast and loudly instead of touching a real renderer.
const INERT_ENV = {
  PATH: process.env.PATH,
  OCULAR_CDP_URL: "http://127.0.0.1:1",
  OCULAR_WEBUI_CDP_URL: "http://127.0.0.1:1",
  OCULAR_GATEWAY_URL: "http://127.0.0.1:1",
  OCULAR_WEBUI_URL: "http://127.0.0.1:1",
};

function runNode(script, args, { cwd, env }) {
  return new Promise((resolve) => {
    execFile(
      process.execPath, [script, ...args],
      { cwd, env, timeout: 15_000 },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    );
  });
}

describe.each(RUNNERS.map((r) => [path.basename(r), r]))("%s CLI", (name, script) => {
  it("--help prints usage, exits 0, and leaves no artifacts", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocular-help-"));
    const res = await runNode(script, ["--help"], { cwd, env: INERT_ENV });
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/Usage:/);
    expect(res.stdout).toMatch(/--case/);
    // zero side effects: nothing written under cwd, no evidence dir anywhere
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  it("unknown flag refuses with usage on stderr (exit 2), never runs the matrix", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocular-badflag-"));
    const res = await runNode(script, ["--hlep"], { cwd, env: INERT_ENV });
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/unknown (flag|argument)/i);
    expect(res.stderr).toMatch(/Usage:/);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
});

describe("run-scoped lab evidence (OCULAR_LAB=1; audit blocker 3)", () => {
  const SHA = "a".repeat(64);
  const base = {
    OCULAR_CDP_URL: "http://127.0.0.1:1", OCULAR_GATEWAY_URL: "http://127.0.0.1:1",
    OCULAR_LAB: "1", NEXUS_LAB_ROOT: "/lab/run/7",
    NEXUS_V015_RUN_ID: "burn-20260719", NEXUS_V015_READINESS_LEDGER_SHA256: SHA,
  };

  it("derives evidenceDir under $NEXUS_LAB_ROOT/evidence/$NEXUS_V015_RUN_ID", () => {
    const cfg = parseOcularEnv(base);
    expect(cfg.evidenceDir).toBe(path.join("/lab/run/7", "evidence", "burn-20260719"));
  });

  it("exposes the run binding on cfg for evidence identity", () => {
    const cfg = parseOcularEnv(base);
    expect(cfg.runId).toBe("burn-20260719");
    expect(cfg.readinessSha256).toBe(SHA);
  });

  it("refuses in-lab runs without NEXUS_LAB_ROOT (no worktree fallback)", () => {
    const env = { ...base }; delete env.NEXUS_LAB_ROOT;
    expect(() => parseOcularEnv(env)).toThrow(/NEXUS_LAB_ROOT/);
  });

  it("refuses in-lab runs without NEXUS_V015_RUN_ID", () => {
    const env = { ...base }; delete env.NEXUS_V015_RUN_ID;
    expect(() => parseOcularEnv(env)).toThrow(/NEXUS_V015_RUN_ID/);
  });

  it("refuses a readiness sha that is not 64-hex", () => {
    expect(() => parseOcularEnv({ ...base, NEXUS_V015_READINESS_LEDGER_SHA256: "abc" }))
      .toThrow(/READINESS/);
    const env = { ...base }; delete env.NEXUS_V015_READINESS_LEDGER_SHA256;
    expect(() => parseOcularEnv(env)).toThrow(/READINESS/);
  });

  it("refuses an explicit evidence dir that escapes NEXUS_LAB_ROOT", () => {
    expect(() => parseOcularEnv({ ...base, OCULAR_EVIDENCE_DIR: "/tmp/elsewhere" }))
      .toThrow(/NEXUS_LAB_ROOT/);
  });

  it("refuses an explicit evidence dir that is not run-scoped", () => {
    expect(() => parseOcularEnv({ ...base, OCULAR_EVIDENCE_DIR: "/lab/run/7/ev" }))
      .toThrow(/NEXUS_V015_RUN_ID/);
  });

  it("accepts an explicit run-scoped evidence dir inside NEXUS_LAB_ROOT", () => {
    const cfg = parseOcularEnv({ ...base, OCULAR_EVIDENCE_DIR: "/lab/run/7/ev/burn-20260719" });
    expect(cfg.evidenceDir).toBe("/lab/run/7/ev/burn-20260719");
  });

  it("outside the lab keeps the existing default/override behaviour", () => {
    const cfg = parseOcularEnv({
      OCULAR_CDP_URL: "http://127.0.0.1:1", OCULAR_GATEWAY_URL: "http://127.0.0.1:1",
      OCULAR_EVIDENCE_DIR: "/tmp/ev",
    });
    expect(cfg.evidenceDir).toBe("/tmp/ev");
    expect(cfg.runId).toBeNull();
  });
});

// Packed handoff argv pin (Maintainer + Reviewer): the lab calls EXACTLY
// `run.mjs --release` and `webui-run.mjs --release` — both runners must know
// the flag, document it, apply the strict ANY-non-PASS verdict, and refuse the
// nonexistent `--all` spelling loudly instead of running a default matrix.
describe.each([
  ["run.mjs", RUNNERS[0], /O1\t/],
  ["webui-run.mjs", RUNNERS[1], /W1\t/],
])("%s --release argv pin", (name, script, catalogRe) => {
  it("accepts --release: --release --list prints the catalog and exits 0", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocular-cli-"));
    const res = await runNode(script, ["--release", "--list"], { cwd, env: INERT_ENV });
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(catalogRe);
  });
  it("documents --release in --help", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocular-cli-"));
    const res = await runNode(script, ["--help"], { cwd, env: INERT_ENV });
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/--release/);
    expect(res.stdout).toMatch(/non-PASS/i);
  });
  it("refuses --all (exit 2, usage) — the handoff never uses it", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocular-cli-"));
    const res = await runNode(script, ["--all"], { cwd, env: INERT_ENV });
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/unknown (flag|argument)/i);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
});

describe("O3 genuine-turn verdict", () => {
  // Reproduces Maintainer's false positive: no live agent registered, yet O3 passed.
  // A user bubble + error/system row must not satisfy the gate.
  it("rejects user-bubble + error row (no assistant turn)", () => {
    const v = genuineTurnVerdict({ turns: 2, lastRole: "user", assistantTurns: 0, lastLen: 42, grew: false, errorChips: 1, streaming: false });
    expect(v.done).toBe(false);
  });
  it("rejects an assistant row that never grew (static error text)", () => {
    const v = genuineTurnVerdict({ turns: 2, lastRole: "assistant", assistantTurns: 1, lastLen: 30, grew: false, errorChips: 0, streaming: false });
    expect(v.done).toBe(false);
  });
  it("rejects when error chips are present", () => {
    const v = genuineTurnVerdict({ turns: 2, lastRole: "assistant", assistantTurns: 1, lastLen: 120, grew: true, errorChips: 1, streaming: false });
    expect(v.done).toBe(false);
  });
  it("accepts a grown assistant turn with no errors once streaming ends", () => {
    const v = genuineTurnVerdict({ turns: 2, lastRole: "assistant", assistantTurns: 1, lastLen: 120, grew: true, errorChips: 0, streaming: false });
    expect(v.done).toBe(true);
  });
  it("stays pending while streaming", () => {
    const v = genuineTurnVerdict({ turns: 2, lastRole: "assistant", assistantTurns: 1, lastLen: 120, grew: true, errorChips: 0, streaming: true });
    expect(v.done).toBe(false);
  });
});

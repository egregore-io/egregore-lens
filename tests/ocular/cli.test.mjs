// TDD guard for runner CLI hygiene (Paul's lab findings, ocular v0.1.5):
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

describe("lab-scoped evidence (OCULAR_LAB=1)", () => {
  const base = { OCULAR_CDP_URL: "http://127.0.0.1:1", OCULAR_GATEWAY_URL: "http://127.0.0.1:1" };

  it("derives evidenceDir under NEXUS_LAB_ROOT when no explicit override", () => {
    const cfg = parseOcularEnv({ ...base, OCULAR_LAB: "1", NEXUS_LAB_ROOT: "/lab/run/7" });
    expect(cfg.evidenceDir).toBe(path.join("/lab/run/7", "evidence"));
  });

  it("refuses in-lab runs without NEXUS_LAB_ROOT (no worktree fallback)", () => {
    expect(() => parseOcularEnv({ ...base, OCULAR_LAB: "1" })).toThrow(/NEXUS_LAB_ROOT/);
  });

  it("refuses an explicit evidence dir that escapes NEXUS_LAB_ROOT", () => {
    expect(() =>
      parseOcularEnv({ ...base, OCULAR_LAB: "1", NEXUS_LAB_ROOT: "/lab/run/7", OCULAR_EVIDENCE_DIR: "/tmp/elsewhere" }),
    ).toThrow(/NEXUS_LAB_ROOT/);
  });

  it("accepts an explicit evidence dir inside NEXUS_LAB_ROOT", () => {
    const cfg = parseOcularEnv({ ...base, OCULAR_LAB: "1", NEXUS_LAB_ROOT: "/lab/run/7", OCULAR_EVIDENCE_DIR: "/lab/run/7/ev" });
    expect(cfg.evidenceDir).toBe("/lab/run/7/ev");
  });

  it("outside the lab keeps the existing default/override behaviour", () => {
    expect(parseOcularEnv({ ...base, OCULAR_EVIDENCE_DIR: "/tmp/ev" }).evidenceDir).toBe("/tmp/ev");
  });
});

describe("O3 genuine-turn verdict", () => {
  // Reproduces Paul's false positive: no live agent registered, yet O3 passed.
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

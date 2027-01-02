import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertExactNexusVersion,
  correlatePostExitReply,
  expectedRuntimeVersion,
  isRuntimeTurnActive,
  isRuntimeTurnIdle,
  parseJsonUtf8,
  parseNexusHomeArg,
  parseNexusVersion,
  validateBuildStamps,
  validateSeededAgents,
  validateTaskOwnership,
} from "./release-guards.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, name), "utf8");
const guardsPath = join(here, "release-guards.mjs");

const COMMIT_A = "d22b98b39266e9c4fa19b79f042820fae0c6e3b1";
const COMMIT_B = "cd2c1dce8ffcf265972914b57ba54b7c1841aab2";
const HASH_N = "a".repeat(64);
const HASH_T = "b".repeat(64);

test("the upgrade needs the installed runtime even when two builds share a version", () => {
  const bundle = { nexusVersion: "1.2.3", expectedVersion: "1.2.3", sourceCommit: COMMIT_A };
  assert.equal(expectedRuntimeVersion(bundle), "1.2.3-d22b98b39266");
  assert.notEqual(expectedRuntimeVersion(bundle), expectedRuntimeVersion({ ...bundle, sourceCommit: COMMIT_B }));
  assert.throws(() => expectedRuntimeVersion({ ...bundle, nexusVersion: "1.2.2" }));
  assert.throws(() => expectedRuntimeVersion({ ...bundle, sourceCommit: "" }));
});

test("parseNexusVersion and assertExactNexusVersion reject substring matches like 0.3.8 vs 0.3.80", () => {
  assert.equal(parseNexusVersion("nexus 0.3.8\n"), "0.3.8");
  assert.equal(parseNexusVersion(`nexus 0.3.10 (${COMMIT_A})\n`), "0.3.10");
  assert.equal(parseNexusVersion("nexus 0.3.80"), "0.3.80");
  assert.equal(assertExactNexusVersion("nexus 0.3.8", "0.3.8"), "0.3.8");
  assert.equal(assertExactNexusVersion(`nexus 0.3.10 (${COMMIT_A})`, "0.3.10"), "0.3.10");
  assert.throws(() => assertExactNexusVersion("nexus 0.3.80", "0.3.8"), /mismatch/);
  assert.throws(() => assertExactNexusVersion("version unknown", "0.3.8"), /Could not parse/);
});

test("validateBuildStamps requires both stamps, exact SHA, exact version, and matching hashes", () => {
  const valid = {
    binSumsText: `${HASH_N}  bin/nexus.exe\n${HASH_T}  bin/nexus-tray.exe\n`,
    actualNexusHash: HASH_N,
    actualTrayHash: HASH_T,
    builtVersionFile: "0.3.8",
    builtCommitFile: COMMIT_A,
    reportedVersionText: "nexus 0.3.8",
    expectedVersion: "0.3.8",
    expectedCommit: COMMIT_A,
  };
  assert.deepEqual(validateBuildStamps(valid), { version: "0.3.8", commit: COMMIT_A });
  assert.deepEqual(
    validateBuildStamps({ ...valid, reportedVersionText: `nexus 0.3.8 (${COMMIT_A})` }),
    { version: "0.3.8", commit: COMMIT_A },
  );
  assert.throws(
    () => validateBuildStamps({ ...valid, reportedVersionText: `nexus 0.3.8 (${COMMIT_B})` }),
    /commit mismatch/,
  );

  assert.throws(() => validateBuildStamps({ ...valid, builtCommitFile: "" }), /SOURCE-COMMIT/);
  assert.throws(() => validateBuildStamps({ ...valid, builtCommitFile: COMMIT_B }), /SOURCE-COMMIT mismatch/);
  assert.throws(() => validateBuildStamps({ ...valid, builtVersionFile: "" }), /NEXUS-VERSION/);
  assert.throws(() => validateBuildStamps({ ...valid, builtVersionFile: "0.3.80" }), /NEXUS-VERSION mismatch/);
  assert.throws(() => validateBuildStamps({ ...valid, reportedVersionText: "nexus 0.3.80" }), /version mismatch/);
  assert.throws(() => validateBuildStamps({ ...valid, actualNexusHash: "c".repeat(64) }), /Hash mismatch/);
  assert.throws(() => validateBuildStamps({ ...valid, binSumsText: `${HASH_N}  bin/nexus.exe\n` }), /missing entry/);
});

test("validateTaskOwnership rejects wrong .nexus-other home, empty launcher, and wrong user/settings", () => {
  assert.equal(parseNexusHomeArg('--nexus-home "C:\\Users\\demo\\.nexus"'), "C:\\Users\\demo\\.nexus");
  assert.equal(parseNexusHomeArg("--nexus-home=C:\\Users\\demo\\.nexus-other"), "C:\\Users\\demo\\.nexus-other");

  const valid = {
    userId: "HOST\\demo",
    expectedUser: "HOST\\demo",
    expectedSid: "S-1-5-21-1",
    logonType: "InteractiveToken",
    runLevel: "LeastPrivilege",
    hidden: "true",
    disallowBatteries: "false",
    stopBatteries: "false",
    execLimit: "PT0S",
    command: "C:\\Users\\demo\\AppData\\Local\\Egregore\\nexus\\runtime\\versions\\0.3.8\\bin\\nexus-tray.exe",
    expectedLauncher: "C:\\Users\\demo\\AppData\\Local\\Egregore\\nexus\\runtime\\versions\\0.3.8\\bin\\nexus-tray.exe",
    args: '--nexus-home "C:\\Users\\demo\\.nexus"',
    expectedHome: "C:\\Users\\demo\\.nexus",
  };
  assert.equal(validateTaskOwnership(valid), true);
  assert.equal(validateTaskOwnership({ ...valid, userId: "S-1-5-21-1" }), true);

  assert.throws(() => validateTaskOwnership({ ...valid, args: '--nexus-home "C:\\Users\\demo\\.nexus-other"' }), /--nexus-home mismatch/);
  assert.throws(() => validateTaskOwnership({ ...valid, args: "" }), /missing --nexus-home/);
  assert.throws(() => validateTaskOwnership({ ...valid, expectedLauncher: "" }), /non-empty/);
  assert.throws(() => validateTaskOwnership({ ...valid, userId: "HOST\\other" }), /UserId mismatch/);
  assert.throws(() => validateTaskOwnership({ ...valid, hidden: "false" }), /Hidden/);
  assert.throws(() => validateTaskOwnership({ ...valid, execLimit: "PT1H" }), /ExecutionTimeLimit/);
});

test("validateSeededAgents requires both exact seeded names with distinct durable IDs", () => {
  assert.equal(
    validateSeededAgents(
      [
        { agent_id: "a_1", name: "alpha-worker" },
        { agent_id: "a_2", name: "beta-worker" },
      ],
      ["alpha-worker", "beta-worker"],
    ),
    true,
  );
  assert.throws(
    () =>
      validateSeededAgents(
        [
          { agent_id: "a_1", name: "alpha-worker" },
          { agent_id: "a_2", name: "other-agent" },
        ],
        ["alpha-worker", "beta-worker"],
      ),
    /beta-worker/,
  );
  assert.throws(
    () =>
      validateSeededAgents(
        [
          { agent_id: "a_same", name: "alpha-worker" },
          { agent_id: "a_same", name: "beta-worker" },
        ],
        ["alpha-worker", "beta-worker"],
      ),
    /Duplicate durable agent_id/,
  );
});

test("isRuntimeTurnActive and isRuntimeTurnIdle match exact AgentShowResponse wire shape", () => {
  const opts = { expectedAgentName: "gamma-worker", expectedRuntimeId: "s_launch", harness: "opencode" };
  const makeShow = (rt) => ({ agent: { agentId: "a_g", name: "gamma-worker" }, runtimes: [rt] });

  // Active foreground turn passes turn-active and rejects turn-idle.
  const activeForeground = makeShow({ runtimeId: "s_launch", harness: "opencode", presence: "busy", active: true, turnActive: true });
  assert.equal(isRuntimeTurnActive(activeForeground, opts), true);
  assert.equal(isRuntimeTurnIdle(activeForeground, opts), false);

  // Busy with turnActive: false (background work / subagent) MUST NOT pass turn-active.
  const busyBackground = makeShow({ runtimeId: "s_launch", harness: "opencode", presence: "busy", active: true, turnActive: false });
  assert.equal(isRuntimeTurnActive(busyBackground, opts), false);
  assert.equal(isRuntimeTurnIdle(busyBackground, opts), true);

  // Busy with missing turnActive MUST NOT pass turn-active.
  const busyMissing = makeShow({ runtimeId: "s_launch", harness: "opencode", presence: "busy", active: true });
  assert.equal(isRuntimeTurnActive(busyMissing, opts), false);

  // Inactive runtime or wrong runtimeId MUST NOT pass even with turnActive: true.
  const stoppedRt = makeShow({ runtimeId: "s_launch", harness: "opencode", presence: "busy", active: false, turnActive: true });
  assert.equal(isRuntimeTurnActive(stoppedRt, opts), false);
  const wrongRt = makeShow({ runtimeId: "s_other", harness: "opencode", presence: "busy", active: true, turnActive: true });
  assert.equal(isRuntimeTurnActive(wrongRt, opts), false);
});

test("correlatePostExitReply matches exact HistoryResponse wire shape { entries: [{ from, when, body }] }", () => {
  const exitTs = 1_700_000_000_500;
  const baseArgs = { expectedSender: "gamma-worker", expectedAnswer: "323", exitConfirmedTs: exitTs };

  assert.equal(
    correlatePostExitReply({ ...baseArgs, history: { entries: [{ from: "gamma-worker", when: exitTs - 10, body: "323" }] } }),
    null,
  );
  assert.equal(
    correlatePostExitReply({ ...baseArgs, history: { entries: [{ from: "gamma-worker", when: exitTs, body: "323" }] } }),
    null,
  );
  assert.equal(
    correlatePostExitReply({ ...baseArgs, history: { entries: [{ from: "other-agent", when: exitTs + 10, body: "323" }] } }),
    null,
  );
  assert.equal(
    correlatePostExitReply({ ...baseArgs, history: { entries: [{ from: "gamma-worker", when: exitTs + 10, body: "3230" }] } }),
    null,
  );
  assert.deepEqual(
    correlatePostExitReply({ ...baseArgs, history: { entries: [{ from: "gamma-worker", when: exitTs + 50, body: " 323 " }] } }),
    { from: "gamma-worker", body: "323", when: exitTs + 50 },
  );
});

test("release-guards CLI accepts UTF-8 BOM-prefixed JSON files and rejects invalid fixtures", () => {
  assert.deepEqual(parseJsonUtf8('\uFEFF{"ok":true}'), { ok: true });
  const dir = mkdtempSync(join(tmpdir(), "release-guards-test-"));
  try {
    const exitTs = 1_700_000_000_500;
    const bomReply = join(dir, "reply-bom.json");
    writeFileSync(
      bomReply,
      "\uFEFF" +
        JSON.stringify({
          history: { entries: [{ from: "gamma-worker", when: exitTs + 25, body: "323" }] },
          expectedSender: "gamma-worker",
          expectedAnswer: "323",
          exitConfirmedTs: exitTs,
        }),
      "utf8",
    );
    const out = execFileSync(process.execPath, [guardsPath, "reply", bomReply], { encoding: "utf8" }).trim();
    assert.deepEqual(JSON.parse(out), { from: "gamma-worker", body: "323", when: exitTs + 25 });

    const preExitReply = join(dir, "reply-pre.json");
    writeFileSync(
      preExitReply,
      "\uFEFF" +
        JSON.stringify({
          history: { entries: [{ from: "gamma-worker", when: exitTs - 5, body: "323" }] },
          expectedSender: "gamma-worker",
          expectedAnswer: "323",
          exitConfirmedTs: exitTs,
        }),
      "utf8",
    );
    assert.throws(() => execFileSync(process.execPath, [guardsPath, "reply", preExitReply], { stdio: "pipe" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PowerShell scripts use BOM-free UTF-8 writes, wire guard helpers, and block unsafe shortcuts", () => {
  for (const name of ["build-nexus-binaries.ps1", "stage-nexus-runtime.ps1", "verify-upgrade-proof.ps1"]) {
    assert.doesNotMatch(read(name), /Set-Content\s+-Encoding\s+UTF8/, `${name} must not write UTF-8 BOM`);
  }
  const stage = read("stage-nexus-runtime.ps1");
  const build = read("build-lens-installer.ps1");
  const proof = read("verify-upgrade-proof.ps1");
  assert.match(stage, /Refusing to delete or overwrite existing OutRuntimeDir/);
  assert.match(stage, /release-guards\.mjs/);
  assert.match(build, /LENS_TRIAL_BUILD/);
  assert.doesNotMatch(build, /\*\$lensVersion\*setup\.exe/);
  assert.match(proof, /Refusing to overwrite pre-existing scheduled task/);
  assert.match(proof, /LensProof-\$runId-/);
  assert.match(proof, /\$env:NEXUS_HOME = \$state\.nexusHome/);
  assert.match(proof, /--json msg history --with gamma-worker/);
  assert.match(proof, /never reported active with turnActive === true before closing Lens/);
  assert.match(proof, /Get-ExactSessionProcesses/);
});

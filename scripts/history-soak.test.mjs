import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cases, passedCases, cleanSource, receiptPath, requireHistorySoak, requireSoakedPayload } from "./history-soak.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "history-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trial = process.env.LENS_TRIAL_BUILD;
  delete process.env.LENS_TRIAL_BUILD;
  t.after(() => {
    if (trial === undefined) delete process.env.LENS_TRIAL_BUILD;
    else process.env.LENS_TRIAL_BUILD = trial;
  });
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "dist-electron"));
  writeFileSync(join(root, "scripts/archive-commit.txt"), "a".repeat(40));
  return root;
}

test("requires all forced cases within five minutes on this source and native target", t => {
  const root = fixture(t);
  const source = cleanSource(root);
  const result = { ...source, platform: process.platform, arch: process.arch,
    gate: "forced-history", passed: Object.values(cases).flat(), durationMs: 300000, differences: 0, turns: 141 };
  const save = changes => writeFileSync(receiptPath(root, source.commit), JSON.stringify({ ...result, ...changes }));
  assert.throws(() => requireHistorySoak(root), /history gate/);
  for (const invalid of [{ commit: "other" }, { platform: "other" }, { arch: "other" },
    { durationMs: 300001 }, { durationMs: 0 }, { durationMs: "1000" },
    { gate: undefined, durationSeconds: 3600 }, { passed: result.passed.slice(1) }, { differences: 1 },
    { differences: undefined }, { turns: 0 }, { archiveDigest: undefined }]) {
    save(invalid);
    assert.throws(() => requireHistorySoak(root), /history gate/);
  }
  save({});
  const soak = requireHistorySoak(root);
  assert.equal(soak.trial, false);
  const dir = join(root, "dist-electron");
  const stamp = changes => writeFileSync(join(dir, "build-manifest.json"), JSON.stringify({
    lensCommit: source.commit, archiveDigest: source.archiveDigest, platform: process.platform, arch: process.arch, ...changes,
  }));
  for (const invalid of [{ lensCommit: null }, { lensCommit: "other" }, { platform: "other" }, { arch: "other" }]) {
    stamp(invalid);
    assert.throws(() => requireSoakedPayload(dir, soak), /payload/);
  }
  stamp({});
  requireSoakedPayload(dir, soak);
  writeFileSync(join(root, "source.js"), "changed");
  assert.throws(() => requireHistorySoak(root), /history gate/);
  process.env.LENS_TRIAL_BUILD = "1";
  assert.equal(requireHistorySoak(root).trial, true);
});

test("dirty checkouts cannot receive the clean commit stamp", t => {
  const root = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  git("add", "scripts");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  assert.equal(cleanSource(root).commit, git("rev-parse", "HEAD").toString().trim());
  writeFileSync(join(root, "new.js"), "changed");
  assert.throws(() => cleanSource(root), /clean/);
  git("add", "new.js");
  assert.throws(() => cleanSource(root), /clean/);
});

test("a skipped or missing regression cannot earn a receipt", () => {
  const assertionResults = Object.values(cases).flat().map(title => ({ title, status: "passed" }));
  const report = { success: true, testResults: [{ assertionResults }] };
  assert.equal(passedCases(report).length, 6);
  assertionResults[0].status = "pending";
  assert.throws(() => passedCases(report), /Missing/);
  assertionResults.shift();
  assert.throws(() => passedCases(report), /Missing/);
});

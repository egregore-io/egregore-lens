import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { selectChecks } from "./select-checks.mjs";
import {
  assertBaselineSubset,
  evaluateBaselineGate,
  extractPytestResults,
  extractVitestResults,
  parseArgs,
} from "./test-baseline-gate.mjs";

test("allows known baseline failures and blocks any new Vitest failure", () => {
  const report = {
    numTotalTests: 3,
    testResults: [
      {
        name: "/repo/src/a.test.ts",
        status: "failed",
        assertionResults: [
          { fullName: "suite passes", status: "passed" },
          { fullName: "suite known red", status: "failed" },
          { fullName: "suite brand new red", status: "failed" },
        ],
      },
    ],
  };

  const results = extractVitestResults(report, "/repo");
  const blocked = evaluateBaselineGate({
    suite: "vitest",
    results,
    baselineEntries: ["src/a.test.ts::suite known red"],
    runnerExitCode: 1,
  });
  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.knownFailures, ["src/a.test.ts::suite known red"]);
  assert.deepEqual(blocked.unexpectedFailures, ["src/a.test.ts::suite brand new red"]);

  const allowed = evaluateBaselineGate({
    suite: "vitest",
    results,
    baselineEntries: ["src/a.test.ts::suite known red", "src/a.test.ts::suite brand new red"],
    runnerExitCode: 1,
  });
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.unexpectedFailures, []);
});

test("captures file-level Vitest suite errors and pytest collection errors", () => {
  const vitestResults = extractVitestResults(
    {
      numTotalTests: 1,
      testResults: [
        { name: "/repo/src/broken.test.ts", status: "failed", assertionResults: [] },
        {
          name: "/repo/src/ok.test.ts",
          status: "passed",
          assertionResults: [{ fullName: "ok", status: "passed" }],
        },
      ],
    },
    "/repo",
  );
  assert.deepEqual(vitestResults.failed, ["src/broken.test.ts::<suite-error>"]);

  const pytestResults = extractPytestResults({
    collected: 1,
    passed: ["tests/test_ok.py::test_pass"],
    skipped: [],
    failed: [],
    collectionErrors: ["collect::tests/test_bad_import.py"],
    internalErrors: [],
  });
  const verdict = evaluateBaselineGate({
    suite: "pytest",
    results: pytestResults,
    baselineEntries: [],
    runnerExitCode: 2,
  });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.unexpectedFailures, ["collect::tests/test_bad_import.py"]);
});

test("rejects empty test runs and unrecorded runner crashes", () => {
  const emptyVerdict = evaluateBaselineGate({
    suite: "pytest",
    results: { total: 0, passed: [], failed: [], skipped: [], internalErrors: [] },
    baselineEntries: [],
    runnerExitCode: 0,
  });
  assert.equal(emptyVerdict.ok, false);

  const crashVerdict = evaluateBaselineGate({
    suite: "vitest",
    results: { total: 5, passed: ["src/a.test.ts::ok"], failed: [], skipped: [], internalErrors: [] },
    baselineEntries: [],
    runnerExitCode: 137,
  });
  assert.equal(crashVerdict.ok, false);
});

test("reports newly passing baseline entries for ratcheting", () => {
  const verdict = evaluateBaselineGate({
    suite: "pytest",
    results: {
      total: 2,
      collected: 2,
      executed: 2,
      passed: ["tests/test_a.py::test_fixed", "tests/test_a.py::test_ok"],
      failed: [],
      skipped: [],
      collectionErrors: [],
      internalErrors: [],
    },
    baselineEntries: ["tests/test_a.py::test_fixed"],
    runnerExitCode: 0,
  });
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.newlyPassing, ["tests/test_a.py::test_fixed"]);
});

test("rejects abnormal exit codes and truncated pytest runs even when known failures exist", () => {
  const vitestOom = evaluateBaselineGate({
    suite: "vitest",
    results: extractVitestResults(
      {
        numTotalTests: 1,
        testResults: [
          {
            name: "/repo/src/a.test.ts",
            status: "failed",
            assertionResults: [{ fullName: "known red", status: "failed" }],
          },
        ],
      },
      "/repo",
    ),
    baselineEntries: ["src/a.test.ts::known red"],
    runnerExitCode: 134,
  });
  assert.equal(vitestOom.ok, false);
  assert.match(vitestOom.errors.join("\n"), /abnormal code 134/);

  const pytestTruncated = evaluateBaselineGate({
    suite: "pytest",
    results: extractPytestResults({
      collected: 10,
      passed: ["tests/test_a.py::test_1"],
      skipped: [],
      failed: ["tests/test_a.py::test_known"],
      collectionErrors: [],
      internalErrors: [],
    }),
    baselineEntries: ["tests/test_a.py::test_known"],
    runnerExitCode: 2,
  });
  assert.equal(pytestTruncated.ok, false);
  assert.match(pytestTruncated.errors.join("\n"), /executed 2 of 10/);
  assert.match(pytestTruncated.errors.join("\n"), /abnormal code 2/);

  const pytestCollectionOnly = evaluateBaselineGate({
    suite: "pytest",
    results: extractPytestResults({
      collected: 1,
      passed: ["tests/test_ok.py::test_pass"],
      skipped: [],
      failed: [],
      collectionErrors: ["collect::tests/test_missing_dep.py"],
      internalErrors: [],
    }),
    baselineEntries: ["collect::tests/test_missing_dep.py"],
    runnerExitCode: 1,
  });
  assert.equal(pytestCollectionOnly.ok, true);
});

test("rejects truncated or incomplete Vitest reports and counts raw assertions before deduplication", () => {
  // Exact truncation repro: numTotalTests=10 with only 1 recorded assertion (a known failure), exit 1.
  const truncatedVitest = evaluateBaselineGate({
    suite: "vitest",
    results: extractVitestResults(
      {
        numTotalTests: 10,
        testResults: [
          {
            name: "/repo/src/a.test.ts",
            status: "failed",
            assertionResults: [{ fullName: "known red", status: "failed" }],
          },
        ],
      },
      "/repo",
    ),
    baselineEntries: ["src/a.test.ts::known red"],
    runnerExitCode: 1,
  });
  assert.equal(truncatedVitest.ok, false);
  assert.match(truncatedVitest.errors.join("\n"), /recorded 1 of 10/);

  // Missing numTotalTests or missing assertionResults array is rejected.
  const missingTotal = evaluateBaselineGate({
    suite: "vitest",
    results: extractVitestResults(
      {
        testResults: [
          {
            name: "/repo/src/a.test.ts",
            status: "passed",
            assertionResults: [{ fullName: "ok", status: "passed" }],
          },
        ],
      },
      "/repo",
    ),
    baselineEntries: [],
    runnerExitCode: 0,
  });
  assert.equal(missingTotal.ok, false);

  const missingAssertions = evaluateBaselineGate({
    suite: "vitest",
    results: extractVitestResults(
      {
        numTotalTests: 1,
        testResults: [{ name: "/repo/src/a.test.ts", status: "passed" }],
      },
      "/repo",
    ),
    baselineEntries: [],
    runnerExitCode: 0,
  });
  assert.equal(missingAssertions.ok, false);

  // Duplicate assertion titles in one file still match numTotalTests via raw count before deduplication.
  const duplicateNames = evaluateBaselineGate({
    suite: "vitest",
    results: extractVitestResults(
      {
        numTotalTests: 2,
        numPassedTests: 2,
        numFailedTests: 0,
        numPendingTests: 0,
        numTodoTests: 0,
        testResults: [
          {
            name: "/repo/src/dup.test.ts",
            status: "passed",
            assertionResults: [
              { fullName: "same name", status: "passed" },
              { fullName: "same name", status: "passed" },
            ],
          },
        ],
      },
      "/repo",
    ),
    baselineEntries: [],
    runnerExitCode: 0,
  });
  assert.equal(duplicateNames.ok, true);
});

test("rejects missing or malformed CLI flag values", () => {
  assert.throws(() => parseArgs(["--suite", "--report", "r.json"]), /Missing value for --suite/);
  assert.throws(() => parseArgs(["--baseline"]), /Missing value for --baseline/);
  assert.throws(() => parseArgs(["--exit-code", "abc"]), /Invalid integer for --exit-code/);
});

test("each pytest shard reports every collection failure it observes", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "shard-report-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "test_import.py"), "raise ModuleNotFoundError(\"No module named 'pactree'\")\n");
  writeFileSync(join(cwd, "test_alpha.py"), "def test_pass(): pass\n");
  writeFileSync(join(cwd, "test_beta.py"), "def test_pass(): pass\n");
  for (const index of [1, 2]) {
    const report = join(cwd, `report-${index}.json`);
    const run = spawnSync(process.env.LENS_TEST_PYTHON || "python3", [
      "-m", "pytest", "-p", "pytest_ci_shard", "--continue-on-collection-errors",
      "--ci-shard-index", String(index), "--ci-shard-total", "2", "--ci-json-report", report,
    ], {
      cwd, encoding: "utf8",
      env: { ...process.env, PYTHONPATH: import.meta.dirname, PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1" },
    });
    assert.equal(run.status, 1, run.stderr + run.stdout);
    const results = extractPytestResults(JSON.parse(readFileSync(report, "utf8")));
    assert.equal(results.executed, 1);
    assert.deepEqual(results.collectionErrors, ["collect::test_import.py"]);
    assert.equal(results.missingImports["collect::test_import.py"], "pactree");
  }
});

test("rejects interrupted and empty pytest shards even with known collection errors", () => {
  for (const [collected, runnerExitCode] of [[1, 2], [0, 1], [undefined, 1]]) {
    const results = extractPytestResults({
      collected, passed: collected ? ["test_ok.py::test_ok"] : [],
      skipped: [], failed: [], collectionErrors: ["collect::test_import.py"], internalErrors: [],
    });
    const verdict = evaluateBaselineGate({
      suite: "pytest", results, baselineEntries: ["collect::test_import.py"], runnerExitCode,
    });
    assert.equal(verdict.ok, false);
  }
});

test("baseline changes may remove failures but cannot swap or add IDs", () => {
  const original = { vitest: ["a", "b"], pytest: ["c"] };
  assertBaselineSubset(original, { vitest: ["b"], pytest: [] });
  assert.throws(() => assertBaselineSubset(original, { vitest: ["d"], pytest: [] }), /vitest.*d/);
  assert.throws(() => assertBaselineSubset(original, { vitest: [], pytest: ["a"] }), /pytest.*a/);
});

test("private package accounting requires the listed test and the right missing dependency", () => {
  const id = "test_reader.py::test_open";
  const report = {
    collected: 1, failed: [id], passed: [], skipped: [], collectionErrors: [], internalErrors: [],
  };
  const check = (missing, packages) => evaluateBaselineGate({
    suite: "pytest", results: extractPytestResults({ ...report, missingImports: { [id]: missing } }),
    baselineEntries: [], runnerExitCode: 1, privatePackages: packages,
  });
  const allowed = { pactree: [id] };
  const result = check("pactree", allowed);
  assert.equal(result.ok, true);
  assert.deepEqual(result.needsPrivatePackages, [id]);
  assert.deepEqual(result.knownFailures, []);
  assert.equal(check(undefined, allowed).ok, false);
  assert.equal(check("egregore", allowed).ok, false);
  assert.equal(check("pactree", {}).ok, false);
  assert.equal(check("pactree", undefined).ok, false);
});

test("real Vitest unhandled errors block even a fully known assertion failure", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "vitest-report-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const baseline = join(cwd, "known.json");
  writeFileSync(baseline, JSON.stringify({ vitest: ["sample.test.mjs::known"] }));
  for (const mixed of [false, true]) {
    const report = join(cwd, mixed ? "mixed.json" : "known-only.json");
    const errors = report + ".errors.json";
    writeFileSync(join(cwd, "sample.test.mjs"), `
      test("known", () => expect(1).toBe(2));
      test("passes", async () => {
        if (${mixed}) Promise.reject(new Error("unhandled"));
        await new Promise(resolve => setTimeout(resolve, 20));
      });
    `);
    const reporter = join(import.meta.dirname, "vitest-errors.mjs");
    const run = spawnSync(process.execPath, [
      join(import.meta.dirname, "../node_modules/vitest/vitest.mjs"), "run", "--globals",
      "--reporter=json", "--outputFile=" + report,
      "--reporter=" + reporter,
    ], { cwd, encoding: "utf8", env: { ...process.env, LENS_VITEST_ERRORS: errors } });
    assert.equal(run.status, 1, run.stderr + run.stdout);
    const gate = spawnSync(process.execPath, [
      join(import.meta.dirname, "test-baseline-gate.mjs"),
      "--suite", "vitest", "--report", report, "--baseline", baseline, "--exit-code", "1",
    ], { cwd, encoding: "utf8", env: { ...process.env, LENS_VITEST_ERRORS: errors } });
    assert.match(gate.stdout, /known=1 new=0/);
    assert.equal(gate.status, mixed ? 1 : 0, gate.stderr + gate.stdout);
    if (mixed) assert.match(gate.stderr, /unhandled/i);
  }
});

test("suite selection includes every affected domain and runs all checks on pushes or setup changes", () => {
  const pr = (...paths) => selectChecks("pull_request", paths);
  const all = ["ui", "python", "rust", "recorder"];
  for (const path of ["src/ui/view.tsx", "electron/main.cjs", "plugins/lens.nexus/ui/runtime.ts"]) {
    assert.deepEqual(pr(path), ["ui"]);
  }
  assert.deepEqual(pr("plugins/lens.activity/lens_activity/backend.py"), ["python"]);
  for (const path of [
    "src-tauri/src-python/lens/plugin/generated_schema.py",
    "src-tauri/src-python/lens/schemas/workspace.py",
    "src-tauri/src-python/lens/schemas/projects.py",
    "src-tauri/src-python/lens/domains/projects/__init__.py",
    "plugins/lens.nexus/lens_nexus_plugin/backend.py",
    "plugins/lens.nexus/lens_nexus/client.py",
    "plugins/lens.nexus/lens_nexus/models/threads.py",
    "src/plugin/__tests__/fixtures/interop_host.py",
    "src/plugin/schema/fixtures/invalid-interop-negative-zero.json",
    "scripts/stage-nexus-sdk.py",
  ]) assert.deepEqual(pr(path), ["ui", "python"], path);
  assert.deepEqual(pr("plugins/lens.activity/lens-plugin.json"), ["ui", "python", "rust"]);
  assert.deepEqual(pr("plugins/nexus-lens/src/lib.rs"), ["rust"]);
  assert.deepEqual(pr("nexus-pact-recorder/integrations/pact-recorder/src/reader.py"), ["recorder"]);
  assert.deepEqual(pr("docs/guide.md"), []);
  assert.deepEqual(pr("src/old.ts", "src-tauri/src-python/lens/new.py"), ["ui", "python"]);
  assert.deepEqual(pr("plugins/lens.nexus/lens-plugin.json"), ["ui", "python"]);
  for (const path of [
    "package-lock.json", "uv.lock", "plugins/nexus-lens/Cargo.lock", "nexus-version-lock.json",
    "scripts/test-python", "plugins/lens.nexus/tests/conftest.py", ".github/workflows/required-checks.yml",
    "vitest.config.ts", "src/tests/setup.ts", "scripts/pytest_ci_shard.py", ".github/ci-known-failures.json",
  ]) assert.deepEqual(pr("src/main.ts", path), all, path);
  assert.deepEqual(selectChecks("push", ["docs/guide.md"]), all);
  assert.deepEqual(pr(), all);
});

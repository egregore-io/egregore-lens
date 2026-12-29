#!/usr/bin/env node
/**
 * CI test baseline ratchet gate for Vitest and Pytest JSON reports.
 *
 * Known pre-existing failures listed in the baseline file are reported as
 * informational so the full suite can run on every PR and nightly build.
 * Any NEW failing test, unhandled suite/collection error, runner crash, or
 * empty shard fails immediately with exit code 1.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function normalizeFilePath(rawPath, repoRoot) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "<unknown>";
  const trimmed = rawPath.trim();
  const rel = path.isAbsolute(trimmed) ? path.relative(repoRoot, trimmed) : trimmed;
  return rel.split(path.sep).join("/").replace(/^\.\//, "");
}

export function extractVitestResults(report, repoRoot = process.cwd()) {
  if (!report || typeof report !== "object" || !Array.isArray(report.testResults)) {
    throw new Error("Invalid Vitest JSON report: missing testResults array");
  }
  const passed = new Set();
  const failed = new Set();
  const skipped = new Set();
  const integrityErrors = [];
  let rawAssertions = 0;
  let rawPassed = 0;
  let rawFailed = 0;
  let rawSkipped = 0;
  let rawOther = 0;

  for (const fileEntry of report.testResults) {
    const filePath = normalizeFilePath(fileEntry?.name, repoRoot);
    if (!Array.isArray(fileEntry?.assertionResults)) {
      integrityErrors.push(`Vitest file entry "${filePath}" is missing assertionResults array.`);
      continue;
    }
    const assertions = fileEntry.assertionResults;
    let fileHasFailedAssertion = false;

    for (const assertion of assertions) {
      rawAssertions += 1;
      const fullName =
        typeof assertion?.fullName === "string" && assertion.fullName.trim()
          ? assertion.fullName.trim()
          : typeof assertion?.title === "string" && assertion.title.trim()
            ? assertion.title.trim()
            : "<unnamed>";
      const id = `${filePath}::${fullName}`;
      if (assertion?.status === "failed") {
        rawFailed += 1;
        failed.add(id);
        passed.delete(id);
        fileHasFailedAssertion = true;
      } else if (assertion?.status === "passed") {
        rawPassed += 1;
        if (!failed.has(id)) passed.add(id);
      } else if (assertion?.status === "pending" || assertion?.status === "skipped" || assertion?.status === "todo") {
        rawSkipped += 1;
        skipped.add(id);
      } else {
        rawOther += 1;
      }
    }

    if (fileEntry?.status === "failed" && !fileHasFailedAssertion) {
      failed.add(`${filePath}::<suite-error>`);
    }
  }

  const reportedTotal =
    typeof report.numTotalTests === "number" &&
    Number.isInteger(report.numTotalTests) &&
    report.numTotalTests >= 0
      ? report.numTotalTests
      : null;
  if (reportedTotal === null) {
    integrityErrors.push("Vitest report is missing a valid integer numTotalTests.");
  }
  if (rawOther > 0) {
    integrityErrors.push(`Vitest recorded ${rawOther} assertion(s) with missing or unknown status.`);
  }
  if (
    typeof report.numPassedTests === "number" &&
    Number.isInteger(report.numPassedTests) &&
    rawPassed !== report.numPassedTests
  ) {
    integrityErrors.push(
      `Vitest recorded ${rawPassed} passed assertion(s) but reported numPassedTests=${report.numPassedTests}.`,
    );
  }
  if (
    typeof report.numFailedTests === "number" &&
    Number.isInteger(report.numFailedTests) &&
    rawFailed !== report.numFailedTests
  ) {
    integrityErrors.push(
      `Vitest recorded ${rawFailed} failed assertion(s) but reported numFailedTests=${report.numFailedTests}.`,
    );
  }
  if (
    typeof report.numPendingTests === "number" &&
    Number.isInteger(report.numPendingTests) &&
    typeof report.numTodoTests === "number" &&
    Number.isInteger(report.numTodoTests) &&
    rawSkipped !== report.numPendingTests + report.numTodoTests
  ) {
    integrityErrors.push(
      `Vitest recorded ${rawSkipped} skipped/todo assertion(s) but reported numPendingTests+numTodoTests=${report.numPendingTests + report.numTodoTests}.`,
    );
  }
  if (typeof report.numRuntimeErrorTestSuites === "number" && report.numRuntimeErrorTestSuites > 0) {
    integrityErrors.push(
      `Vitest reported ${report.numRuntimeErrorTestSuites} runtime error test suite(s).`,
    );
  }

  return {
    total: reportedTotal !== null ? reportedTotal : rawAssertions,
    reportedTotal,
    rawRecorded: rawAssertions,
    collected: null,
    executed: passed.size + failed.size + skipped.size,
    passed: [...passed].sort(),
    failed: [...failed].sort(),
    skipped: [...skipped].sort(),
    collectionErrors: [],
    internalErrors: integrityErrors,
  };
}

export function extractPytestResults(report) {
  if (!report || typeof report !== "object") {
    throw new Error("Invalid Pytest JSON report: expected JSON object");
  }
  const passed = [...new Set(Array.isArray(report.passed) ? report.passed.map(String) : [])].sort();
  const skipped = [...new Set(Array.isArray(report.skipped) ? report.skipped.map(String) : [])].sort();
  const failedTests = [...new Set(Array.isArray(report.failed) ? report.failed.map(String) : [])].sort();
  const collectionErrors = [
    ...new Set(Array.isArray(report.collectionErrors) ? report.collectionErrors.map(String) : []),
  ].sort();
  const internalErrors = Array.isArray(report.internalErrors)
    ? report.internalErrors.map(String)
    : [];

  const failed = [...new Set([...failedTests, ...collectionErrors])].sort();
  const collected = typeof report.collected === "number" ? report.collected : null;
  const executed = new Set([...passed, ...skipped, ...failedTests]).size;
  const total =
    collected !== null ? collected + collectionErrors.length : executed + collectionErrors.length;

  return {
    total,
    collected,
    executed,
    passed,
    failed,
    skipped,
    collectionErrors,
    missingImports: report.missingImports ?? {},
    internalErrors,
  };
}

export function assertBaselineSubset(previous, current) {
  for (const suite of ["vitest", "pytest"]) {
    const permitted = new Set(previous[suite]);
    for (const id of current[suite]) {
      if (!permitted.has(id)) throw new Error(`${suite} baseline addition: ${id}`);
    }
  }
  for (const [name, ids] of Object.entries(current.needsPrivatePackages ?? {})) {
    const permitted = new Set(previous.needsPrivatePackages?.[name]);
    for (const id of ids) {
      if (!permitted.has(id)) throw new Error(`New private dependency exception for ${name}: ${id}`);
    }
  }
}

export function evaluateBaselineGate({
  suite,
  results,
  baselineEntries,
  runnerExitCode,
  privatePackages = {},
}) {
  const baselineSet = new Set(Array.isArray(baselineEntries) ? baselineEntries : []);
  const needsPrivatePackages = results.failed.filter((id) => {
    const dependency = results.missingImports?.[id];
    return suite === "pytest" && ["pactree", "egregore"].includes(dependency)
      && privatePackages[dependency]?.includes(id);
  });
  const unexpectedFailures = results.failed.filter((id) => !baselineSet.has(id) && !needsPrivatePackages.includes(id));
  const knownFailures = results.failed.filter((id) => baselineSet.has(id));
  const newlyPassing = results.passed.filter((id) => baselineSet.has(id));

  const errors = [];
  if (results.internalErrors.length > 0) {
    errors.push(`Runner reported ${results.internalErrors.length} internal error(s).`);
  }
  if (results.total === 0) {
    errors.push(`Suite "${suite}" ran 0 tests; refusing to pass an empty test run.`);
  }
  if (suite === "vitest") {
    if (
      typeof results.reportedTotal !== "number" ||
      typeof results.rawRecorded !== "number"
    ) {
      errors.push("Vitest report is missing required total or raw assertion counts.");
    } else if (results.rawRecorded !== results.reportedTotal) {
      errors.push(
        `Vitest recorded ${results.rawRecorded} of ${results.reportedTotal} reported test(s) (truncated or incomplete results).`,
      );
    }
  }
  if (suite === "pytest") {
    if (!Number.isSafeInteger(results.collected) || results.collected < 1) {
      errors.push("Pytest must report a positive collected test count.");
    } else if (results.executed !== results.collected) {
      errors.push(
        `Pytest executed ${results.executed} of ${results.collected} collected test(s) (incomplete or inconsistent report).`,
      );
    }
  }
  if (unexpectedFailures.length > 0) {
    errors.push(
      `Found ${unexpectedFailures.length} new failing test(s) outside the known baseline.`,
    );
  }
  if (runnerExitCode !== 0) {
    // With --continue-on-collection-errors, ordinary failures return 1.
    // Exit 2 signals interruption even when a collection error was recorded.
    if (runnerExitCode !== 1) {
      errors.push(
        `Runner exited with abnormal code ${runnerExitCode} (crash, OOM, interrupt, or usage error).`,
      );
    } else if (results.failed.length === 0) {
      errors.push(
        `Runner exited with code ${runnerExitCode} without recording failing test IDs (possible crash/OOM).`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    unexpectedFailures,
    knownFailures,
    needsPrivatePackages,
    newlyPassing,
  };
}

export function parseArgs(argv) {
  const out = {
    suite: "",
    report: "",
    baseline: "",
    exitCode: 0,
    shard: "",
    printFailedJson: false,
  };
  const takeValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val === "" || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--public-runner") {
      out.publicRunner = true;
    } else if (arg === "--suite") {
      out.suite = takeValue(arg, i);
      i += 1;
    } else if (arg === "--report") {
      out.report = takeValue(arg, i);
      i += 1;
    } else if (arg === "--baseline") {
      out.baseline = takeValue(arg, i);
      i += 1;
    } else if (arg === "--exit-code") {
      const raw = takeValue(arg, i);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed)) {
        throw new Error(`Invalid integer for --exit-code: ${raw}`);
      }
      out.exitCode = parsed;
      i += 1;
    } else if (arg === "--shard") {
      out.shard = takeValue(arg, i);
      i += 1;
    } else if (arg === "--print-failed-json") {
      out.printFailedJson = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.suite !== "vitest" && args.suite !== "pytest") {
    console.error(`test-baseline-gate: --suite must be "vitest" or "pytest", got "${args.suite}"`);
    process.exit(2);
  }
  if (!args.report || !fs.existsSync(args.report)) {
    console.error(
      `test-baseline-gate: missing report file "${args.report}" (runner exit=${args.exitCode})`,
    );
    process.exit(1);
  }
  if (!args.baseline || !fs.existsSync(args.baseline)) {
    console.error(`test-baseline-gate: missing baseline file "${args.baseline}"`);
    process.exit(2);
  }

  const rawReport = JSON.parse(fs.readFileSync(args.report, "utf8"));
  const rawBaseline = JSON.parse(fs.readFileSync(args.baseline, "utf8"));
  const baselineEntries = rawBaseline?.[args.suite];
  if (!Array.isArray(baselineEntries)) {
    console.error(`test-baseline-gate: baseline file missing "${args.suite}" array`);
    process.exit(2);
  }

  const results =
    args.suite === "vitest"
      ? extractVitestResults(rawReport, process.cwd())
      : extractPytestResults(rawReport);

  if (args.suite === "vitest") {
    const completion = JSON.parse(fs.readFileSync(args.report + ".errors.json", "utf8"));
    if (completion.count !== 0 || !["passed", "failed"].includes(completion.reason)) {
      results.internalErrors.push(
        `Vitest ended with ${completion.count} unhandled error(s), reason: ${completion.reason}.`,
      );
    }
  }

  const verdict = evaluateBaselineGate({
    suite: args.suite,
    results,
    baselineEntries,
    privatePackages: args.publicRunner ? rawBaseline.needsPrivatePackages : undefined,
    runnerExitCode: Number.isFinite(args.exitCode) ? args.exitCode : 1,
  });

  const label = args.shard ? `${args.suite} (${args.shard})` : args.suite;
  console.log(
    `[test-baseline-gate] ${label}: total=${results.total} passed=${results.passed.length} skipped=${results.skipped.length} failed=${results.failed.length - verdict.needsPrivatePackages.length} needsPrivatePackages=${verdict.needsPrivatePackages.length} known=${verdict.knownFailures.length} new=${verdict.unexpectedFailures.length} runnerExit=${args.exitCode}`,
  );

  if (args.publicRunner && args.suite === "pytest") {
    const heading = `${label} — needs private packages (${verdict.needsPrivatePackages.length})`;
    const lines = verdict.needsPrivatePackages.map((id) => `  - ${results.missingImports[id]}: ${id}`);
    console.log([heading, ...lines].join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`### ${heading}`, "", ...lines, ""].join("\n"));
    }
  }

  if (verdict.knownFailures.length > 0) {
    console.log(`\nKnown baseline failures (${verdict.knownFailures.length}):`);
    for (const id of verdict.knownFailures) console.log(`  - ${id}`);
  }

  if (verdict.newlyPassing.length > 0) {
    console.log(
      `\nBaseline ratchet notice (${verdict.newlyPassing.length} known failure(s) now PASS — remove them from ${args.baseline}):`,
    );
    for (const id of verdict.newlyPassing) console.log(`  + ${id}`);
  }

  if (args.printFailedJson) {
    console.log("\nFAILED_IDS_JSON_START");
    console.log(JSON.stringify(results.failed, null, 2));
    console.log("FAILED_IDS_JSON_END");
  }

  if (!verdict.ok) {
    console.error("\nFAIL: test baseline gate rejected this run:");
    for (const err of verdict.errors) console.error(`  * ${err}`);
    if (verdict.unexpectedFailures.length > 0) {
      console.error("\nNew failing tests (not in baseline):");
      for (const id of verdict.unexpectedFailures) console.error(`  x ${id}`);
    }
    if (results.internalErrors.length > 0) {
      console.error("\nInternal runner errors:");
      for (const err of results.internalErrors) console.error(`  ! ${err}`);
    }
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}

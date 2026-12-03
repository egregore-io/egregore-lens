import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

function releaseFiles() {
  const files = git("ls-files", "-z", "--", "src").split("\0")
    .filter(file => /\.test\.[^/]+$/.test(file))
    .filter(file => file.startsWith("src/ui/features/references/") ||
      /security|safety|reference|chip|path/i.test(basename(file)))
    .sort();
  if (files.length === 0) throw new Error("No core Lens security suites were selected.");
  return files;
}

function sourceIdentity() {
  if (git("status", "--porcelain")) {
    throw new Error("The Lens release security gate requires a clean checkout.");
  }
  return { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
}

function verifyReceipt(receipt, source, files) {
  if (receipt?.commit !== source.commit || receipt.tree !== source.tree ||
      !Array.isArray(receipt.suites) || receipt.suites.length !== files.length ||
      receipt.suites.some((suite, index) => suite?.file !== files[index] ||
        !Number.isInteger(suite.passed) || suite.passed < 1)) {
    throw new Error("The receipt does not cover all mandatory suites on this exact Lens source.");
  }
  const tests = receipt.suites.reduce((sum, suite) => sum + suite.passed, 0);
  console.log("Lens release security gate passed (" + files.length + " suites, " + tests + " tests).");
}

function runGate(before, files) {
  const scratch = mkdtempSync(join(tmpdir(), "lens-security-gate-"));
  try {
    const reportPath = join(scratch, "vitest.json");
    const result = spawnSync(process.execPath, [
      join(root, "node_modules/vitest/vitest.mjs"),
      "run", "--maxWorkers=1", "--reporter=default", "--reporter=json",
      "--outputFile.json=" + reportPath, ...files,
    ], { cwd: root, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("The Lens release security suites failed.");
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    if (report.success !== true) throw new Error("Vitest did not report a successful run.");
    const results = new Map(report.testResults.map(suite => [
      (isAbsolute(suite.name) ? relative(root, suite.name) : suite.name).split(sep).join("/"),
      suite,
    ]));
    const suites = files.map(file => {
      const suite = results.get(file);
      const passed = suite?.assertionResults?.filter(test => test.status === "passed").length ?? 0;
      if (suite?.status !== "passed" || passed === 0) {
        throw new Error("Security suite missing or unexecuted: " + file);
      }
      return { file, passed };
    });
    const receipt = { ...before, suites };
    verifyReceipt(receipt, sourceIdentity(), releaseFiles());
    return receipt;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const [option, receiptPath] = args;
try {
  if (args.length === 1 && option === "--help") {
    console.log("Usage: node scripts/check-release-security.mjs [--list | --receipt PATH | --verify-receipt PATH]");
  } else if (args.length === 1 && option === "--list") {
    console.log(releaseFiles().join("\n"));
  } else if (args.length === 2 && option === "--verify-receipt") {
    verifyReceipt(JSON.parse(readFileSync(receiptPath, "utf8")), sourceIdentity(), releaseFiles());
  } else if (args.length === 0 || (args.length === 2 && option === "--receipt")) {
    const receipt = runGate(sourceIdentity(), releaseFiles());
    if (receiptPath) writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } else {
    throw new Error("Use --help for the Lens release security gate options.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

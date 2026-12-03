import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const workspaceSuite = "src-tauri/src-python/lens/domains/workspace/tests/test_file_edit_admission.py";
const requiredFiles = [
  "src/referenceChipsBehavior.test.tsx",
  "src/plugin/__tests__/editorPlaneBoundary.test.ts",
  "src/plugin/__tests__/interopRuntimeFencing.test.ts",
  "src/runtime/implementations/workspaceFileEditRefusals.test.ts",
  "src/runtime/transports/electronArtifactServer.test.ts",
  "src/runtime/transports/electronBrowserGuestHost.test.ts",
  "src/runtime/transports/electronBrowserGuestSecurity.test.ts",
  "src/runtime/transports/electronImageAttachmentTemp.test.ts",
  "src/runtime/transports/electronImageDataUrl.test.ts",
  "src/ui/extensions/action-board/ownerWitness.test.tsx",
  "src/ui/features/browser/BrowserSurface.test.tsx",
  "src/ui/features/browser/browserUrl.test.ts",
  "src/ui/features/chat/ChatPanel.ticketLinks.test.tsx",
  "src/ui/features/chat/composer/ComposerInput.submit-boundary.test.tsx",
  "src/ui/features/chat/iteration3.test.tsx",
  "src/ui/features/chat/lens-copilot/boundary.test.ts",
  "src/ui/features/chat/rendering/ChatCodeBlock.test.tsx",
  "src/ui/features/chat/rendering/MarkdownPathLink.weblink.test.tsx",
  "src/ui/features/chat/rendering/StreamdownMarkdown.pathLink.test.tsx",
  "src/ui/features/chat/rendering/localFileLink.test.ts",
  "src/ui/features/comments/commentsBoundary.test.ts",
  "src/ui/features/references/chips/fileProbe.security.test.tsx",
  "src/ui/features/references/chips/fileRoots.security.test.tsx",
  "src/ui/features/references/chips/referenceChips.test.tsx",
  "src/ui/features/references/chips/referenceClicks.test.tsx",
  "src/ui/workbench/protocol/contextScopeBindingCompatibility.test.ts",
  "src/ui/workbench/routing/paneActivation.reveal.test.tsx",
];

function releaseFiles() {
  const tracked = git("ls-files", "-z", "--", "src", workspaceSuite).split("\0");
  for (const file of [...requiredFiles, workspaceSuite]) {
    if (!tracked.includes(file)) throw new Error("Required release security suite is missing: " + file);
  }
  const discovered = tracked.filter(file => /\.test\.[^/]+$/.test(file))
    .filter(file => file.startsWith("src/ui/features/references/") ||
      /security|safety|reference|chip|path|link|peek|retarget/i.test(basename(file)));
  return [...new Set([...requiredFiles, ...discovered])].sort();
}

function sourceIdentity() {
  if (git("status", "--porcelain")) {
    throw new Error("The Lens release security gate requires a clean checkout.");
  }
  return { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") };
}

function verifyReceipt(receipt, source, files) {
  if (receipt?.commit !== source.commit || receipt.tree !== source.tree ||
      receipt.exitCode !== 0 || receipt.workspace?.file !== workspaceSuite ||
      !Number.isInteger(receipt.workspace.passed) || receipt.workspace.passed < 1 ||
      !Array.isArray(receipt.suites) || receipt.suites.length !== files.length ||
      receipt.suites.some((suite, index) => suite?.file !== files[index] ||
        !Number.isInteger(suite.passed) || suite.passed < 1)) {
    throw new Error("The receipt does not cover all mandatory suites on this exact Lens source.");
  }
  const tests = receipt.suites.reduce((sum, suite) => sum + suite.passed, 0);
  console.log(`Lens release security gate passed (${files.length} Vitest suites, ${tests} Vitest tests, ${receipt.workspace.passed} workspace Python tests).`);
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Lens release security command failed: " + basename(command));
}

function runWorkspaceGate(scratch) {
  const reportPath = join(scratch, "workspace.xml");
  run(join(root, "scripts/test-python"), ["-q", "--junitxml=" + reportPath, workspaceSuite]);
  const report = readFileSync(reportPath, "utf8");
  const passed = [...report.matchAll(/<testcase[\s>]/g)].length;
  if (passed === 0 || /<(?:failure|error|skipped)[\s/>]/.test(report)) {
    throw new Error("The workspace security suite did not execute all its cases successfully.");
  }
  return { file: workspaceSuite, passed };
}

function runGate(before, files) {
  const scratch = mkdtempSync(join(tmpdir(), "lens-security-gate-"));
  try {
    const reportPath = join(scratch, "vitest.json");
    run(process.execPath, [
      join(root, "node_modules/vitest/vitest.mjs"),
      "run", "--maxWorkers=1", "--reporter=default", "--reporter=json",
      "--outputFile.json=" + reportPath, ...files,
    ]);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    if (report.success !== true) throw new Error("Vitest did not report a successful run.");
    const results = new Map(report.testResults.map(suite => [
      (isAbsolute(suite.name) ? relative(root, suite.name) : suite.name).split(sep).join("/"),
      suite,
    ]));
    const suites = files.map(file => {
      const suite = results.get(file);
      const assertions = suite?.assertionResults ?? [];
      if (suite?.status !== "passed" || assertions.length === 0 ||
          assertions.some(test => test.status !== "passed")) {
        throw new Error("Security suite missing, skipped, or failed: " + file);
      }
      return { file, passed: assertions.length };
    });
    const workspace = runWorkspaceGate(scratch);
    const receipt = { ...before, exitCode: 0, suites, workspace };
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
    console.log([...releaseFiles(), workspaceSuite].join("\n"));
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

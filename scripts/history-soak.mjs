import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const { platform, arch } = process;
const budgetMs = 300_000;
export const cases = {
  "plugins/lens.nexus/ui/gatewayRecording.test.tsx": [
    "keeps evicted earlier evidence reachable and visible through bounded before traversal",
  ],
  "plugins/lens.nexus/ui/gatewayPushWiring.test.ts": [
    "reads a new head within two seconds even if an earlier observation never settles",
    "publishes slow saved pages in order under sustained pushes without overlapping reads",
  ],
  "plugins/lens.nexus/ui/historySoak.test.tsx": [
    "keeps the rendered conversation at the latest saved turn beyond the history window",
  ],
  "src/stores/workbench/layout/__tests__/paneHandoff.test.tsx": [
    "hands off chat tabs without a render of a disposed surface",
    "remounts only the failed pane when Open again is pressed",
  ],
};
const required = Object.values(cases).flat();

export function passedCases(report) {
  const passed = report.testResults.flatMap(suite => suite.assertionResults)
    .filter(test => test.status === "passed").map(test => test.title);
  if (!report.success || passed.length !== required.length || required.some(title => !passed.includes(title))) {
    throw new Error("Missing or failed history regression case");
  }
  return required;
}
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

// Windows builders unpack a fresh git archive. Bind its exported commit to
// the same source files throughout the test and subsequent packaging.
function archiveDigest(root) {
  const hash = createHash("sha256");
  function visit(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a,b) => a.name < b.name ? -1 : 1)) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (["node_modules", "__pycache__", ".venv", "target"].includes(entry.name) ||
            ["dist", "dist-electron"].includes(file)) continue;
        visit(file);
      } else if (!(dir === "electron" && entry.name.includes(".bundle."))) { // Built by the packaging, like dist.
        hash.update(JSON.stringify(file)).update(createHash("sha256").update(readFileSync(join(root, file))).digest());
      }
    }
  }
  visit("");
  return hash.digest("hex");
}

export function cleanSource(root) {
  const archive = join(root, "scripts/archive-commit.txt");
  if (!existsSync(join(root, ".git")) && existsSync(archive)) {
    const commit = readFileSync(archive, "utf8").trim();
    if (/^[a-f0-9]{40}$/.test(commit)) return { commit, archiveDigest: archiveDigest(root) };
  }
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=normal", "--", ".")) {
    throw new Error("The history test and release require a clean Lens checkout.");
  }
  return { commit };
}

function matches(result, source) {
  return result?.commit === source.commit && result.archiveDigest === source.archiveDigest &&
    result.platform === platform && result.arch === arch &&
    result.gate === "forced-history" && JSON.stringify(result.passed) === JSON.stringify(required) &&
    Number.isSafeInteger(result.durationMs) && result.durationMs > 0 && result.durationMs <= budgetMs &&
    Number.isSafeInteger(result.turns) && result.turns === 141 && result.differences === 0;
}

export function receiptPath(root, commit) {
  return join(root, "dist-electron", `history-gate-${commit}-${platform}-${arch}.json`);
}

export function requireHistorySoak(root) {
  if (process.env.LENS_TRIAL_BUILD === "1") {
    console.warn("TRIAL ONLY — NOT FOR DISTRIBUTION. History release check skipped.");
    return { trial: true, commit: null };
  }
  const source = cleanSource(root);
  const file = receiptPath(root, source.commit);
  if (!existsSync(file) || !matches(readJson(file), source)) {
    throw new Error(`No passing history gate for ${source.commit} on ${platform}-${arch}. Run npm run test:history-gate.`);
  }
  return { ...source, trial: false };
}

export function requireSoakedPayload(dir, soak) {
  if (soak.trial) return;
  const manifest = readJson(join(dir, "build-manifest.json"));
  if (manifest.lensCommit !== soak.commit || manifest.archiveDigest !== soak.archiveDigest ||
      manifest.platform !== platform || manifest.arch !== arch) {
    throw new Error("Rebuild the Electron payload from the tested Lens commit on this platform.");
  }
}

function runGate(root) {
  const source = cleanSource(root);
  const file = receiptPath(root, source.commit);
  const temp = mkdtempSync(join(tmpdir(), "lens-history-"));
  const report = join(temp, "result.json");
  try {
    rmSync(file, { force: true });
    const start = performance.now();
    const suite = join(temp, "cases.json");
    execFileSync(process.execPath, [
      "node_modules/vitest/vitest.mjs", "run", ...Object.keys(cases),
      "--maxWorkers=1", "--testNamePattern", required.join("|"),
      "--reporter=default", "--reporter=json", "--outputFile.json=" + suite,
    ], { cwd: root, stdio: "inherit", timeout: budgetMs, killSignal: "SIGKILL",
      env: { ...process.env, LENS_HISTORY_SOAK_SECONDS: "0", LENS_HISTORY_REPORT: report } });
    const { turns, differences } = readJson(report);
    const result = { gate: "forced-history", passed: passedCases(readJson(suite)),
      durationMs: Math.ceil(performance.now() - start), turns, differences, ...source, platform, arch };
    if (!matches(result, cleanSource(root))) {
      throw new Error("History gate incomplete or source changed.");
    }
    mkdirSync(dirname(file), { recursive: true });
    const pending = file + "." + process.pid;
    writeFileSync(pending, JSON.stringify(result) + "\n");
    renameSync(pending, file);
    console.log(file, result);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) runGate(resolve(dirname(script), ".."));

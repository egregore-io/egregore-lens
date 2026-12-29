import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

const suites = {
  ui: "Lens build and contracts, Vitest (6 shards)",
  python: "Lens Python (4 shards) and loopback",
  rust: "Nexus Lens Rust",
  recorder: "Standalone PACT recorder",
};

function sharedSetup(path) {
  const name = basename(path);
  return path.startsWith(".github/") || path.startsWith("tests/fixtures/") ||
    /^scripts\/(test-python|pytest_|vitest-|test-baseline-gate|select-checks|setup-dev)/.test(path) ||
    /(?:\.lock|[-.]lock\.(?:json|ya?ml)|\.lockb)$/.test(name) ||
    /^(?:package\.json|pyproject\.toml|requirements.*\.txt|conftest\.py|pytest\.ini|setup\.cfg|tox\.ini)$/.test(name) ||
    /^(?:\.npmrc|\.node-version|\.python-version|tsconfig.*\.json|(?:playwright|vitest|vite).*\.config\..*)$/.test(name) ||
    /(?:^|\.)setup\.[cm]?[jt]sx?$/.test(name);
}

export function selectChecks(event, paths) {
  const all = Object.keys(suites);
  if (event !== "pull_request" || paths.length === 0) return all;
  const selected = new Set();
  for (const path of paths) {
    if (sharedSetup(path)) return all;
    // Add consumers independently of the suite that owns the file.
    // Vitest scans Projects and the portable client, and runs Python hosts.
    // The build also verifies the generated Python manifest schema.
    if (/^src-tauri\/src-python\/lens\/(plugin|schemas|domains\/projects)\//.test(path) ||
        /^plugins\/lens\.nexus\/lens_nexus(_plugin)?\//.test(path) ||
        (path.startsWith("src/") && path.endsWith(".py")) || path === "scripts/stage-nexus-sdk.py") selected.add("ui");
    if (path.startsWith("src/plugin/schema/")) selected.add("python");
    // Embedded by the Rust registry and SQL passthrough tests.
    if (path === "plugins/lens.activity/lens-plugin.json") selected.add("rust");

    if (path.startsWith("nexus-pact-recorder/")) selected.add("recorder");
    else if (path.startsWith("plugins/nexus-lens/") || path.endsWith(".rs") || basename(path) === "Cargo.toml") selected.add("rust");
    else if (/\.pyi?$/.test(path) || path.startsWith("src-tauri/src-python/") ||
      /^plugins\/[^/]+\/(?:backend|lens_[^/]+)\//.test(path)) selected.add("python");
    else if (/^(src|ui|electron|public|vite|vendor|mobile|branding)\//.test(path) ||
      /^plugins\/[^/]+\/ui\//.test(path) || /\.(?:[cm]?[jt]sx?|css|html)$/.test(path)) selected.add("ui");
    else if (path.startsWith("plugins/")) {
      // Manifests and shared fixtures are consumed on both sides.
      selected.add("python");
      selected.add("ui");
    } else if (!/\.(md|mdx|rst)$/.test(path) && !path.startsWith("docs/")) return all;
  }
  return all.filter((suite) => selected.has(suite));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_EVENT_NAME: event, BASE_SHA: base, HEAD_SHA: head } = process.env;
  // No API file-count cap. A rename affects both the old and new suites.
  const paths = event === "pull_request"
    ? execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", `${base}...${head}`, "--"],
        { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).split("\0").filter(Boolean)
    : [];
  const selected = selectChecks(event, paths);
  for (const [suite, label] of Object.entries(suites)) {
    const needed = selected.includes(suite);
    appendFileSync(process.env.GITHUB_OUTPUT, `${suite}=${needed}\n`);
    const line = `- ${label} — ${needed ? "scheduled" : "not needed"}\n`;
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, line);
    process.stdout.write(line);
  }
}

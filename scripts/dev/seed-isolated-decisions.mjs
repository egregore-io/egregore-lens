#!/usr/bin/env node
// DEV ONLY. Seed sample OPEN decisions into an ISOLATED, disposable Lens data
// home so the project page's Decisions tab can be seen working. Nothing in
// the product calls this; it is not reachable from the UI.
//
//   SCRATCH=$(mktemp -d "${TMPDIR:-/tmp}/lens-decisions.XXXXXX")
//   node scripts/dev/seed-isolated-decisions.mjs --data-home "$SCRATCH"
//   LENS_DATA_HOME="$SCRATCH" npm run electron:dev
//
// It refuses unless --data-home is an existing directory strictly inside the
// system temp dir that is empty or was marked by an earlier run of this tool
// (so it never writes into a real profile). It starts the same stdio bridge
// the Electron shell uses (`python -m lens.electron_bridge`) with an
// environment built from scratch, every root inside the scratch directory,
// and calls only `projects.list_projects`, `projects.create_project` (only
// when fewer than two projects exist) and the existing S1 create verb
// `projects.action_decision_create`. Decisions have no delete verb (C43):
// throw the scratch directory away when done. Run it while the isolated Lens
// is CLOSED; a window that is already open shows new seeds when it re-reads
// (a change event, or reopening the project).
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SCRATCH_MARKER = ".lens-scratch-data-home";

class Refusal extends Error {}

function inside(child, parent) {
  return child !== parent && child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * The real path of an explicit scratch data home, or a thrown refusal.
 * Explicit scratch: an existing directory strictly inside the real system
 * temp dir, not the default Lens data home, and empty or marked by this tool.
 */
export function scratchDataHome(raw, { temp = tmpdir(), env = process.env } = {}) {
  if (typeof raw !== "string" || raw === "") throw new Refusal("pass --data-home <scratch directory>");
  if (!isAbsolute(raw)) throw new Refusal(`--data-home must be an absolute path, got ${raw}`);
  if (!existsSync(raw)) throw new Refusal(`--data-home ${raw} does not exist (create it with mktemp -d)`);
  const real = realpathSync(raw);
  if (!statSync(real).isDirectory()) throw new Refusal(`--data-home ${raw} is not a directory`);
  const tempRoot = realpathSync(temp);
  const rawHome = homedir();
  const userHome = rawHome && existsSync(rawHome) ? realpathSync(rawHome) : resolve(rawHome);
  if (real === userHome) {
    throw new Refusal(`--data-home must be inside the system temp dir ${tempRoot}, not the home directory ${real}`);
  }
  if (!inside(real, tempRoot)) {
    throw new Refusal(`--data-home must be inside the system temp dir ${tempRoot}, got ${real}`);
  }
  const defaults = [
    env.XDG_DATA_HOME ? resolve(env.XDG_DATA_HOME, "egregore-lens") : null,
    join(homedir(), ".local", "share", "egregore-lens"),
  ].filter(Boolean);
  for (const home of defaults) {
    if (real === home || inside(real, home)) throw new Refusal(`--data-home ${real} is a real Lens data home`);
  }
  const entries = readdirSync(real);
  if (entries.length > 0 && !entries.includes(SCRATCH_MARKER)) {
    throw new Refusal(
      `--data-home ${real} is not empty and was not created by this tool; use a new mktemp -d directory`,
    );
  }
  return real;
}

/** The bridge's environment, built from scratch: nothing is inherited, every root is in the data home. */
export function bridgeEnvironment({ dataHome, tree, python }) {
  const roots = join(dataHome, ".seed-roots");
  return {
    HOME: join(roots, "home"),
    TMPDIR: join(roots, "tmp"),
    PATH: `${dirname(python)}:/usr/local/bin:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    PYTHON_DOTENV_DISABLED: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONPATH: join(tree, "src-tauri", "src-python"),
    LENS_DATA_HOME: dataHome,
    EGREGORE_LENS_DATA_HOME: dataHome,
    XDG_DATA_HOME: join(roots, "xdg", "data"),
    XDG_STATE_HOME: join(roots, "xdg", "state"),
    XDG_CONFIG_HOME: join(roots, "xdg", "config"),
    XDG_CACHE_HOME: join(roots, "xdg", "cache"),
    EGREGORE_CONFIG_HOME: join(dataHome, "egregore", "config"),
    EGREGORE_DATA_HOME: join(dataHome, "egregore", "data"),
    EGREGORE_STATE_HOME: join(dataHome, "egregore", "state"),
    EGREGORE_EVENTS_ROOT: join(dataHome, "egregore", "events"),
    EGREGORE_SESSIONS_ROOT: join(dataHome, "sessions"),
    EGREGORE_DEBUG_LOG: join(dataHome, "egregore", "state", "logs", "egregore-debug.log"),
    EGREGORE_MODELS_URL: "http://127.0.0.1:9",
    LENS_CONFIG_DIR: join(roots, "lens-config"),
    NEXUS_HOME: join(roots, "nexus-home"),
  };
}

const LONG_CONTEXT = [
  "The rail fix touches the project list, the side chat and the pane titles.",
  "",
  ...Array.from({ length: 24 }, (_, index) => `Note ${index + 1}: the context is plain text, kept verbatim, and scrolls inside the details.`),
].join("\n");

/** Sample decisions for the first project (more than one page), the second and none. */
function samplePlan(first, second) {
  return [
    {
      project_id: first,
      title: "Ship the rail fix before the editor work?",
      context: "Both touch the project rail.",
      options: [
        { label: "Ship now", description: "Smaller change, lands today." },
        { label: "Wait for the editor", description: "One review instead of two." },
        { label: "Split it", description: "Rail now, titles later." },
      ],
      recommended_key: "a",
      recommendation: "The rail fix is small and already reviewed.",
    },
    {
      project_id: first,
      title: "Which name for the Decisions tab?",
      options: [{ label: "Decisions" }, { label: "Needs you" }],
    },
    {
      project_id: first,
      title: "Keep the long-context sample readable?",
      context: LONG_CONTEXT,
      options: [{ label: "Yes" }, { label: "No" }],
      recommended_key: "a",
    },
    { project_id: first, title: "Move the PM copy to Nexus?", options: [{ label: "Yes" }, { label: "No" }], recommended_key: "b" },
    { project_id: first, title: "Turn on the comment pairing gate?", options: [{ label: "Now" }, { label: "After review" }], recommended_key: "b" },
    { project_id: first, title: "A sixth decision (shows '+1 more')", options: [{ label: "A" }, { label: "B" }] },
    {
      project_id: second,
      title: "Publish the docs site this week?",
      options: [{ label: "Yes" }, { label: "Next week" }],
      recommended_key: "a",
      recommendation: "The release notes are ready.",
    },
    { title: "A decision with no project (not shown in any project tab)", options: [{ label: "Fine" }] },
  ];
}

/** Seed through the given bridge invoke; returns `[{ref, title, project_id}]`. */
export async function seedSampleDecisions(invoke) {
  let { projects } = await invoke("projects.list_projects", {});
  projects = Array.isArray(projects) ? projects : [];
  for (const name of ["Sample: Lens", "Sample: Nexus"].slice(0, Math.max(0, 2 - projects.length))) {
    projects = [...projects, await invoke("projects.create_project", { name })];
  }
  const [first, second] = projects;
  const created = [];
  for (const input of samplePlan(first.id, second.id)) {
    const decision = await invoke("projects.action_decision_create", input);
    created.push({ ref: decision.ref, title: input.title, project_id: input.project_id ?? null });
  }
  return created.map((entry) => ({
    ...entry,
    project: projects.find((project) => project.id === entry.project_id)?.name ?? null,
  }));
}

function repositoryTree() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function defaultPython(tree) {
  if (process.env.LENS_PYTHON) return process.env.LENS_PYTHON;
  const common = execFileSync("git", ["-C", tree, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  return join(dirname(common), ".venv", "bin", "python");
}

/** The Electron shell's stdio bridge, started in the scratch environment. */
export function spawnElectronBridge({ dataHome, tree = repositoryTree(), python = defaultPython(tree) }) {
  if (!isAbsolute(python) || !existsSync(python)) throw new Refusal(`Python interpreter not found: ${python} (set LENS_PYTHON)`);
  const env = bridgeEnvironment({ dataHome, tree, python });
  for (const key of ["HOME", "TMPDIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LENS_CONFIG_DIR", "NEXUS_HOME"]) {
    mkdirSync(env[key], { recursive: true });
  }
  const child = spawn(python, ["-P", "-B", "-m", "lens.electron_bridge"], {
    cwd: tree,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message?.type !== "response" || !pending.has(message.id)) return;
    const { resolve: done, reject, timer } = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(timer);
    if (message.ok) done(message.result);
    else reject(new Error(String(message.error)));
  });
  child.on("exit", (code, signal) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(`bridge exited (${code ?? signal}): ${stderr.trim()}`));
    }
    pending.clear();
  });
  return {
    invoke(command, args) {
      const id = nextId++;
      return new Promise((done, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${command}: no answer in 60 s`));
        }, 60_000);
        pending.set(id, { resolve: done, reject, timer });
        child.stdin.write(`${JSON.stringify({ type: "invoke", id, command, args })}\n`);
      });
    },
    close() {
      return new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        const kill = setTimeout(() => child.kill("SIGTERM"), 5_000);
        child.once("exit", () => {
          clearTimeout(kill);
          done();
        });
        child.stdin.end();
      });
    },
  };
}

export async function main(argv, { spawnBridge = spawnElectronBridge, log = console.log, error = console.error } = {}) {
  const index = argv.indexOf("--data-home");
  const raw = index === -1 ? undefined : argv[index + 1];
  let dataHome;
  try {
    dataHome = scratchDataHome(raw);
  } catch (refusal) {
    error(`seed-isolated-decisions: refusing to run: ${refusal.message}`);
    return 3;
  }
  writeFileSync(join(dataHome, SCRATCH_MARKER), "Disposable Lens data home seeded by scripts/dev/seed-isolated-decisions.mjs\n");
  let bridge;
  try {
    bridge = spawnBridge({ dataHome });
  } catch (failure) {
    error(`seed-isolated-decisions: refusing to run: ${failure.message}`);
    return 3;
  }
  try {
    const created = await seedSampleDecisions((command, args) => bridge.invoke(command, args));
    for (const entry of created) log(`${entry.ref}  ${entry.project ?? "(no project)"}  ${entry.title}`);
    log("");
    log("Start the isolated Lens on this data home, open a sample project, then its Decisions tab:");
    log(`  LENS_DATA_HOME="${dataHome}" npm run electron:dev`);
    return 0;
  } catch (failure) {
    error(`seed-isolated-decisions: ${failure.message}`);
    return 1;
  } finally {
    await bridge.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}

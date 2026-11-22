// Dev-only seeding of sample decisions into an ISOLATED, disposable Lens
// data home, through the existing S1 create verb
// (projects.action_decision_create) on the same stdio bridge the Electron
// shell uses. It is never reachable from the product UI and refuses any data
// home that is not an explicit scratch directory. These tests never spawn
// Python: the bridge is injected, and the seed plan runs against the shared
// fake backend, which validates create arguments as the backend does.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeActionItemsBackend } from "../../src/runtime/agui/__tests__/fakeActionItemsBackend.ts";
import {
  SCRATCH_MARKER,
  bridgeEnvironment,
  main,
  scratchDataHome,
  seedSampleDecisions,
} from "./seed-isolated-decisions.mjs";

const made = [];
function scratch(prefix = "lens-seed-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scratchDataHome", () => {
  it("accepts an empty directory under the system temp dir, or one this tool marked", () => {
    const empty = scratch();
    expect(scratchDataHome(empty)).toBe(empty);
    const marked = scratch();
    writeFileSync(join(marked, SCRATCH_MARKER), "seeded\n");
    mkdirSync(join(marked, "cache"));
    expect(scratchDataHome(marked)).toBe(marked);
  });

  it.each([
    ["no path", () => undefined, /--data-home/],
    ["a relative path", () => "tmp/lens", /absolute/],
    ["a path that does not exist", () => join(tmpdir(), "lens-seed-missing-0000"), /does not exist/],
    ["the temp dir itself", () => tmpdir(), /inside/],
    ["the home directory", () => homedir(), /inside/],
    ["the default Lens data home", () => join(homedir(), ".local", "share", "egregore-lens"), /inside|does not exist/],
  ])("refuses %s", (_name, build, message) => {
    expect(() => scratchDataHome(build())).toThrow(message);
  });

  it("refuses a file and a used directory this tool did not mark", () => {
    const dir = scratch();
    const file = join(dir, "file");
    writeFileSync(file, "x");
    expect(() => scratchDataHome(file)).toThrow(/directory/);
    expect(() => scratchDataHome(dir)).toThrow(/not empty/);
  });

  it("refuses a scratch path whose real location is outside the temp dir", () => {
    expect(() => scratchDataHome(join(tmpdir(), "..", "home"))).toThrow(/inside|does not exist/);
  });
});

describe("bridgeEnvironment", () => {
  it("builds the bridge environment from scratch, every root inside the data home", () => {
    const dataHome = scratch();
    const env = bridgeEnvironment({ dataHome, tree: "/repo", python: "/venv/bin/python" });
    expect(env.LENS_DATA_HOME).toBe(dataHome);
    expect(env.EGREGORE_LENS_DATA_HOME).toBe(dataHome);
    for (const key of [
      "HOME",
      "TMPDIR",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "EGREGORE_CONFIG_HOME",
      "EGREGORE_DATA_HOME",
      "EGREGORE_STATE_HOME",
      "EGREGORE_EVENTS_ROOT",
      "EGREGORE_SESSIONS_ROOT",
      "EGREGORE_DEBUG_LOG",
      "LENS_CONFIG_DIR",
      "NEXUS_HOME",
    ]) {
      expect(env[key], key).toMatch(new RegExp(`^${dataHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`));
    }
    expect(env.PYTHONPATH).toBe("/repo/src-tauri/src-python");
    expect(env.PYTHON_DOTENV_DISABLED).toBe("1");
    expect(env.EGREGORE_MODELS_URL).toBe("http://127.0.0.1:9");
    // Nothing is inherited from the caller.
    expect(Object.keys(env).sort()).toEqual(
      [
        "EGREGORE_CONFIG_HOME",
        "EGREGORE_DATA_HOME",
        "EGREGORE_DEBUG_LOG",
        "EGREGORE_EVENTS_ROOT",
        "EGREGORE_LENS_DATA_HOME",
        "EGREGORE_MODELS_URL",
        "EGREGORE_SESSIONS_ROOT",
        "EGREGORE_STATE_HOME",
        "HOME",
        "LANG",
        "LENS_CONFIG_DIR",
        "LENS_DATA_HOME",
        "NEXUS_HOME",
        "PATH",
        "PYTHONDONTWRITEBYTECODE",
        "PYTHONPATH",
        "PYTHON_DOTENV_DISABLED",
        "TMPDIR",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
      ].sort(),
    );
  });
});

describe("seedSampleDecisions", () => {
  it("creates open decisions through the S1 create verb only, with arguments the backend accepts", async () => {
    const backend = createFakeActionItemsBackend();
    const invoke = vi.fn((command, args) => backend.invoke(command, args));
    const created = await seedSampleDecisions(invoke);
    const commands = invoke.mock.calls.map(([command]) => command);
    expect(new Set(commands)).toEqual(new Set(["projects.list_projects", "projects.action_decision_create"]));
    expect(created.length).toBeGreaterThanOrEqual(8);
    const stored = [...backend.decisions.values()];
    expect(stored.every((decision) => decision.state === "open")).toBe(true);
    const first = stored.filter((decision) => decision.project_id === "p1");
    // More than one page in the first project, so "+N more" shows.
    expect(first.length).toBeGreaterThan(5);
    expect(first.some((decision) => decision.recommended_key === null)).toBe(true);
    expect(first.some((decision) => decision.context.length > 1000)).toBe(true);
    expect(stored.some((decision) => decision.project_id === "p2")).toBe(true);
    expect(stored.some((decision) => decision.project_id === null)).toBe(true);
  });

  it("creates two sample projects first when the data home has fewer than two", async () => {
    const calls = [];
    let projects = [];
    const invoke = async (command, args) => {
      calls.push(command);
      if (command === "projects.list_projects") return { projects };
      if (command === "projects.create_project") {
        const project = { id: `sample-${projects.length + 1}`, name: args.name };
        projects = [...projects, project];
        return project;
      }
      return { id: "d", ref: `D-${calls.length}` };
    };
    await seedSampleDecisions(invoke);
    expect(calls.filter((command) => command === "projects.create_project")).toHaveLength(2);
  });
});

describe("main", () => {
  it("refuses with exit code 3 and starts no bridge for a path that is not scratch", async () => {
    const spawnBridge = vi.fn();
    const errors = [];
    const code = await main(["--data-home", homedir()], {
      spawnBridge,
      log: () => undefined,
      error: (line) => errors.push(line),
    });
    expect(code).toBe(3);
    expect(spawnBridge).not.toHaveBeenCalled();
    expect(errors.join("\n")).toMatch(/refusing/);
  });

  it("seeds through the bridge it started, marks the data home and closes the bridge", async () => {
    const dataHome = scratch();
    const backend = createFakeActionItemsBackend();
    const close = vi.fn(async () => undefined);
    const spawnBridge = vi.fn(() => ({ invoke: (command, args) => backend.invoke(command, args), close }));
    const lines = [];
    const code = await main(["--data-home", dataHome], {
      spawnBridge,
      log: (line) => lines.push(line),
      error: () => undefined,
    });
    expect(code).toBe(0);
    expect(spawnBridge).toHaveBeenCalledWith(expect.objectContaining({ dataHome }));
    expect(close).toHaveBeenCalledTimes(1);
    expect(backend.decisions.size).toBeGreaterThanOrEqual(8);
    expect(scratchDataHome(dataHome)).toBe(dataHome);
    expect(lines.join("\n")).toContain(`LENS_DATA_HOME="${dataHome}"`);
  });
});

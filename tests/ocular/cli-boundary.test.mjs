// CLI import boundary (Maintainer m_2e7871d7): live-plugin.mjs's --help/--list
// branches sat OUTSIDE its import.meta main guard, so importing it (as
// aggregate.mjs does) with a caller --help hijacked the caller's CLI —
// `node tests/ocular/aggregate.mjs --help` printed live-plugin usage.
// Every check spawns a real node process; nothing here touches a lab.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const AGGREGATE = path.join(DIR, "aggregate.mjs");
const LIVE_PLUGIN = path.join(DIR, "live-plugin.mjs");
const AGG_USAGE =
  "Usage: OCULAR_LAB=1 node tests/ocular/aggregate.mjs --release|--nexus-release";
const LP_USAGE =
  "Usage: OCULAR_LAB=1 node tests/ocular/live-plugin.mjs [--list|--release]";

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, OCULAR_LAB: "" },
  });
}

describe("aggregate/live-plugin CLI import boundary", () => {
  it("aggregate --help prints its OWN exact usage, exit 0, stdout only", () => {
    const r = run(AGGREGATE, ["--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(AGG_USAGE);
    expect(r.stdout).not.toContain("live-plugin.mjs");
    expect(r.stderr).toBe("");
  });

  it("imported live-plugin never answers the caller's --list", () => {
    const r = run(AGGREGATE, ["--list"]);
    // aggregate has no --list: its own usage refusal, NOT the surface table.
    expect(r.stdout).not.toMatch(/LP\d+\t/);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(AGG_USAGE);
  });

  it("importing live-plugin with --help in argv has zero output and no exit", () => {
    // A bare importer (argv[1] is NOT live-plugin.mjs) passing --help must
    // get the module's exports silently — no usage print, no process.exit.
    const probe = [
      `await import(${JSON.stringify(LIVE_PLUGIN)});`,
      'process.stdout.write("IMPORT_SURVIVED");',
    ].join("\n");
    const r = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", probe, "--", "--help", "--list"],
      { encoding: "utf8", timeout: 30_000, env: { ...process.env, OCULAR_LAB: "" } },
    );
    expect(r.stdout).toBe("IMPORT_SURVIVED");
    expect(r.status).toBe(0);
  });

  it("direct live-plugin --help/--list are unchanged", () => {
    const help = run(LIVE_PLUGIN, ["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout.trim()).toBe(LP_USAGE);
    const list = run(LIVE_PLUGIN, ["--list"]);
    expect(list.status).toBe(0);
    expect(list.stdout).toMatch(/LP11\t/);
  });
});

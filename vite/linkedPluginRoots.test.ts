import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { linkedPluginRoots } from "./linkedPluginRoots";

const made: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-linked-"));
  made.push(dir);
  return dir;
}
function writePlugin(dir: string, id: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "lens-plugin.json"), JSON.stringify({ id }));
}
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("linkedPluginRoots", () => {
  it("allows the realpath of a symlinked plugin whose manifest id matches the link name", () => {
    const root = tmp();
    const plugins = path.join(root, "plugins");
    const target = path.join(root, "elsewhere", "realm-forge-lens");
    fs.mkdirSync(plugins);
    writePlugin(target, "personal.realmforge");
    fs.symlinkSync(target, path.join(plugins, "personal.realmforge"));
    expect(linkedPluginRoots(plugins)).toEqual([fs.realpathSync(target)]);
  });

  it("refuses a symlink whose target has no lens-plugin.json", () => {
    const root = tmp();
    const plugins = path.join(root, "plugins");
    const target = path.join(root, "home-dir");
    fs.mkdirSync(plugins);
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(plugins, "personal.realmforge"));
    expect(linkedPluginRoots(plugins)).toEqual([]);
  });

  it("refuses a symlink whose manifest id differs from the link name", () => {
    const root = tmp();
    const plugins = path.join(root, "plugins");
    const target = path.join(root, "other");
    fs.mkdirSync(plugins);
    writePlugin(target, "someone.else");
    fs.symlinkSync(target, path.join(plugins, "personal.realmforge"));
    expect(linkedPluginRoots(plugins)).toEqual([]);
  });

  it("ignores regular plugin folders, broken links and a missing plugins dir", () => {
    const root = tmp();
    const plugins = path.join(root, "plugins");
    writePlugin(path.join(plugins, "lens.nexus"), "lens.nexus");
    fs.symlinkSync(path.join(root, "nope"), path.join(plugins, "broken.link"));
    expect(linkedPluginRoots(plugins)).toEqual([]);
    expect(linkedPluginRoots(path.join(root, "missing"))).toEqual([]);
  });
});

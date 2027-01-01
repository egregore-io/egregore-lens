import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./fixtureTree";

// A fixture checkout with stale earlier output, and fake npm/curl on PATH that
// leave a marker if anything is spawned.
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "lens-electron-reuse-"));
  mkdirSync(path.join(root, "scripts"));
  mkdirSync(path.join(root, "electron"));
  cpSync(path.join(REPO, "electron", "logMode.cjs"), path.join(root, "electron", "logMode.cjs"));
  // Include static imports so each entry point reaches its own refusal check.
  for (const name of [
    "build-electron-prealpha.mjs",
    "verify-nexus-package.mjs",
    "bundle-officecli.mjs",
    "bundle-electron-nexus.mjs",
    "build-electron-appimage.mjs",
    "build-electron-deb.mjs",
    "history-soak.mjs",
  ]) {
    cpSync(path.join(REPO, "scripts", name), path.join(root, "scripts", name));
  }
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.0.0" }));
  mkdirSync(path.join(root, "dist"));
  writeFileSync(path.join(root, "dist", "index.html"), "stale build\n");
  const prealpha = path.join(root, "dist-electron", `egregore-lens-electron-prealpha-linux-${process.arch}`);
  mkdirSync(prealpha, { recursive: true });
  writeFileSync(path.join(prealpha, "stale.txt"), "stale prealpha\n");
  const bin = path.join(root, "fake-bin");
  mkdirSync(bin);
  for (const tool of ["npm", "curl", "mksquashfs"]) {
    const file = path.join(bin, tool);
    writeFileSync(file, `#!/bin/sh\necho ${tool} >> "${path.join(root, "spawned.log")}"\n`);
    chmodSync(file, 0o755);
  }
  return { root, bin };
}
function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      if (statSync(full).isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else {
        out.push(`${rel}:${readFileSync(full, "utf8")}`);
      }
    }
  };
  walk(root);
  return out;
}

const cases: Array<[string, string, string[], Record<string, string>]> = [
  ["prealpha --skip-build", "build-electron-prealpha.mjs", ["--skip-build"], {}],
  ["prealpha LENS_ELECTRON_PREALPHA_SKIP_BUILD=1", "build-electron-prealpha.mjs", [], { LENS_ELECTRON_PREALPHA_SKIP_BUILD: "1" }],
  ["appimage --skip-prealpha", "build-electron-appimage.mjs", ["--skip-prealpha"], {}],
  ["appimage LENS_ELECTRON_APPIMAGE_SKIP_PREALPHA=1", "build-electron-appimage.mjs", [], { LENS_ELECTRON_APPIMAGE_SKIP_PREALPHA: "1" }],
];

describe.skipIf(process.platform !== "linux")("Electron packaging refuses to reuse unverified output", () => {
  for (const [label, script, args, env] of cases) {
    it(`${label}: refused before anything is copied, deleted, spawned or downloaded`, () => {
      const { root, bin } = fixture();
      const before = tree(root);
      const result = spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` },
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/^Refused: /m);
      expect(existsSync(path.join(root, "spawned.log"))).toBe(false);
      expect(tree(root)).toEqual(before);
    });
  }
});

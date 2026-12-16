import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const gateScript = path.join(repoRoot, "scripts", "check-plugin-data-boundary.mjs");

function runBoundaryGate(root: string) {
  return spawnSync(process.execPath, [gateScript, "--root", root], {
    encoding: "utf8",
  });
}

describe("C24 plugin data SQLite boundary gate", () => {
  it("passes on the repository with zero unauthorized raw SQLite files", () => {
    const res = runBoundaryGate(repoRoot);
    expect(res.status, res.stderr || res.stdout).toBe(0);
    expect(res.stdout).toContain("[c24-boundary] OK");
  });

  it("rejects new raw sqlite3 imports outside engine.py and flags stale allowlist entries", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "c24-boundary-"));
    try {
      const engineDir = path.join(tmp, "src-tauri/src-python/lens/plugin/data");
      fs.mkdirSync(engineDir, { recursive: true });
      fs.writeFileSync(path.join(engineDir, "engine.py"), "import sqlite3\n");
      fs.writeFileSync(path.join(engineDir, "api.py"), "import sqlite3\n");

      const pluginDir = path.join(tmp, "plugins/lens.rogue");
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(path.join(pluginDir, "store.py"), "from sqlite3 import connect\n");

      const scriptsDir = path.join(tmp, "scripts");
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.writeFileSync(
        path.join(scriptsDir, "plugin-data-boundary-legacy.json"),
        JSON.stringify({ allowedLegacyFiles: ["plugins/lens.gone/old.py"] }),
      );

      const res = runBoundaryGate(tmp);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("- plugins/lens.rogue/store.py");
      expect(res.stderr).toContain("- src-tauri/src-python/lens/plugin/data/api.py");
      expect(res.stderr).toContain("- plugins/lens.gone/old.py");
      expect(res.stderr).not.toContain("- src-tauri/src-python/lens/plugin/data/engine.py");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

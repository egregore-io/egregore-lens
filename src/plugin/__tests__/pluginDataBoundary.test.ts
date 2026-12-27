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
  it("passes on the repository with zero unauthorized raw SQLite files and categorized ownership", () => {
    const res = runBoundaryGate(repoRoot);
    expect(res.status, res.stderr || res.stdout).toBe(0);
    expect(res.stdout).toContain("[c24-boundary] OK");
    expect(res.stdout).toContain("exception/type:");
    expect(res.stdout).toContain("read-only sources:");
    expect(res.stdout).toContain("host-owned stores:");
    expect(res.stdout).toContain("legacy ratchet:");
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

  it("enforces category invariants for exception imports, read-only external sources, and host-owned stores", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "data-boundary-"));
    try {
      const write = (rel: string, content: string) => {
        const full = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };

      // Valid examples across all 3 non-legacy categories:
      write(
        "src-tauri/src-python/lens/bus/ok_exc.py",
        "import sqlite3\ntry:\n    pass\nexcept sqlite3.OperationalError:\n    pass\n",
      );
      write(
        "src-tauri/src-python/lens/domains/analytics/ok_ro.py",
        'import sqlite3\nconn = sqlite3.connect(\n    f"file:{p}?mode=ro",\n    uri=True,\n)\n',
      );
      write(
        "src-tauri/src-python/lens/domains/analytics/ok_host.py",
        'import sqlite3\nconn = sqlite3.connect(str(p))\nconn.execute("INSERT INTO t VALUES (1)")\n',
      );

      // Invalid examples:
      write(
        "src-tauri/src-python/lens/bus/bad_exc.py",
        'import sqlite3\nconn = sqlite3.connect(str(p))\n',
      );
      write(
        "src-tauri/src-python/lens/domains/analytics/bad_ro_rw.py",
        'import sqlite3\nconn = sqlite3.connect(str(p))\nconn.execute("UPDATE t SET a = 1")\n',
      );
      write(
        "plugins/lens.rogue/plugin_store.py",
        'import sqlite3\nconn = sqlite3.connect(str(p))\n',
      );

      write(
        "scripts/plugin-data-boundary-legacy.json",
        JSON.stringify({
          exceptionAndTypeImports: [
            { file: "src-tauri/src-python/lens/bus/ok_exc.py", reason: "error only" },
            { file: "src-tauri/src-python/lens/bus/bad_exc.py", reason: "claims error only" },
          ],
          readOnlyExternalSources: [
            { file: "src-tauri/src-python/lens/domains/analytics/ok_ro.py", contract: "ro" },
            { file: "src-tauri/src-python/lens/domains/analytics/bad_ro_rw.py", contract: "claims ro" },
          ],
          hostOwnedSqliteStores: [
            {
              file: "src-tauri/src-python/lens/domains/analytics/ok_host.py",
              contract: "core analytics",
              store: "analytics.sqlite3",
            },
            {
              file: "plugins/lens.rogue/plugin_store.py",
              contract: "invalid plugin claim",
              store: "rogue.sqlite3",
            },
          ],
          allowedLegacyFiles: [],
        }),
      );

      const res = runBoundaryGate(tmp);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("bad_exc.py (exceptionAndTypeImports): opens or imports sqlite3.connect");
      expect(res.stderr).toContain("bad_ro_rw.py (readOnlyExternalSources): sqlite3.connect() must open with mode=ro and uri=True");
      expect(res.stderr).toContain("bad_ro_rw.py (readOnlyExternalSources): contains SQL write/DDL statements");
      expect(res.stderr).toContain("plugin_store.py (hostOwnedSqliteStores): plugin or non-host paths cannot be classified");
      expect(res.stderr).not.toContain("ok_exc.py");
      expect(res.stderr).not.toContain("ok_ro.py");
      expect(res.stderr).not.toContain("ok_host.py");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

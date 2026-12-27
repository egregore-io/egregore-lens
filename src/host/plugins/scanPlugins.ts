import fs from "node:fs";
import path from "node:path";
import type { ManifestSource } from "@/plugin/loadManifests";

export const MANIFEST_FILENAME = "lens-plugin.json";

/**
 * Node/Electron filesystem ManifestSource: scans each subdirectory under
 * `pluginsDir` for a `lens-plugin.json` without requiring Python.
 * Invalid JSON fails alone and loud in the manifest gate.
 */
export function filesystemManifestSource(pluginsDir: string): ManifestSource {
  return () => {
    if (!fs.existsSync(pluginsDir)) return [];
    const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    const discovered: Array<{ folder: string; raw: unknown }> = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(path.join(pluginsDir, entry.name)).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      const manifestPath = path.join(pluginsDir, entry.name, MANIFEST_FILENAME);
      if (!fs.existsSync(manifestPath)) continue;
      const text = fs.readFileSync(manifestPath, "utf8");
      try {
        discovered.push({ folder: entry.name, raw: JSON.parse(text) });
      } catch (error) {
        discovered.push({
          folder: entry.name,
          raw: {
            __parseError: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    return discovered;
  };
}

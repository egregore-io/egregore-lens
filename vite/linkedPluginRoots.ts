import fs from "node:fs";
import path from "node:path";

/**
 * Dev-only: realpaths of plugins linked into `plugins/` by symlink, for the
 * Vite `server.fs.allow` list. A link is honoured only when its target holds a
 * lens-plugin.json whose id equals the link name (Lens keys plugin entries by
 * folder name). Regular folders are already inside the repo and are skipped;
 * anything else — broken links, unrelated directories, mismatched ids — is
 * refused so the allowance never widens beyond linked plugin roots. The list is
 * computed when the dev server starts, so a plugin linked later needs a
 * dev-server restart.
 */
export function linkedPluginRoots(pluginsDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const roots: string[] = [];
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    let target: string;
    try {
      target = fs.realpathSync(path.join(pluginsDir, entry.name));
    } catch {
      continue;
    }
    let id: unknown;
    try {
      const raw = fs.readFileSync(path.join(target, "lens-plugin.json"), "utf8");
      id = (JSON.parse(raw) as { id?: unknown }).id;
    } catch {
      continue;
    }
    if (id !== entry.name) continue;
    roots.push(target);
  }
  return roots;
}

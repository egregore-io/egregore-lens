import type { FileBlock, FileManagerState } from "@/lib/types";

export function collectFileManagerOpenPaths(
  files: FileManagerState["files"],
): Set<string> {
  const paths = new Set<string>();
  if (!files) return paths;

  if (Array.isArray(files)) {
    for (const file of files) addOpenPath(paths, file.path);
    return paths;
  }

  for (const [path, file] of Object.entries(files)) {
    addOpenPath(paths, path);
    addOpenPath(paths, (file as FileBlock | undefined)?.path);
  }
  return paths;
}

export function hasFileManagerOpenPath(paths: Set<string>, path: string) {
  return paths.has(path) || paths.has(normalizeFileManagerPath(path));
}

export function addFileManagerPath(paths: Set<string>, path: string) {
  addOpenPath(paths, path);
}

export function normalizeFileManagerPath(path: string) {
  const normalized = path.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function addOpenPath(paths: Set<string>, path: unknown) {
  if (typeof path !== "string" || path.length === 0) return;
  paths.add(path);
  paths.add(normalizeFileManagerPath(path));
}

import { useEffect, useMemo, useRef, useState } from "react";
import type { FileTreeNode } from "@/lib/types";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { readProjectDetailCached, readProjectsListCached } from "@/stores/projects/projectReadCache";
import { isLinkedWorkspace } from "./linkedFolders";
import { baseName } from "./fileListContext";
import { useFolderChanges } from "./folderChanges";
import { isInside, placeKey, trimFolder } from "@/files/paths";

const SHOWN = 100;
const AT_ONCE = 3;
/** The bridge carries a tree of this depth whole. */
const DEPTH = 9;
const PER_FOLDER = 3000;
const FRESH_MS = 30_000;

type Runtime = Pick<LensRuntimeContract, "projects" | "workspace">;
type Folder = { path: string; paths: string[]; cut: boolean };

export type FileSearch = Readonly<{ paths: readonly string[]; more: number; reading: boolean; cut: boolean }>;

/** The folders the projects link, which are the ones the list shows. */
export async function foldersOfProjects(runtime: Runtime): Promise<string[]> {
  const { projects } = await readProjectsListCached(runtime.projects);
  const details = await Promise.all(projects.map((project) =>
    readProjectDetailCached(runtime.projects, project.id).catch(() => null)));
  return details.flatMap((detail) => detail
    ? (detail.resources ?? []).filter((resource) => isLinkedWorkspace(resource, detail.project.id)).map((resource) => resource.path!)
    : []);
}

/** Without folders that stand inside another one of them. */
export function outermost(folders: readonly string[]): string[] {
  const plain = folders.map(trimFolder).filter((folder, at, all) =>
    all.findIndex((other) => placeKey(other) === placeKey(folder)) === at);
  return plain.filter((folder) => !plain.some((other) => other !== folder && isInside(folder, other)));
}

function listFiles(folder: string, root: FileTreeNode): Folder {
  const paths: string[] = [];
  let cut = false;
  const visit = (node: FileTreeNode) => {
    if (node.overflow || node.synthetic || (node.truncated && !node.name.startsWith("."))) cut = true;
    if (node.synthetic || node.overflow || !node.path) return;
    if (!node.is_dir) paths.push(node.path);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return { path: folder, paths, cut };
}

/** Names first, then folders on the way; shorter paths before longer ones. */
export function findFiles(paths: Iterable<string>, query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found: { path: string; rank: number }[] = [];
  for (const path of new Set(paths)) {
    const whole = path.toLowerCase();
    if (!words.every((word) => whole.includes(word))) continue;
    const name = baseName(path).toLowerCase();
    const rank = name.startsWith(words[0]!) ? 0 : words.every((word) => name.includes(word)) ? 1 : 2;
    found.push({ path, rank });
  }
  return found
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .map((entry) => entry.path);
}

/** Files of every linked folder and of the working folder. They are read once somebody searches. */
export function useFileSearch(query: string, openPaths: readonly string[], workingFolder: string | null): FileSearch {
  const runtime = useLensRuntimeOptional();
  const [folders, setFolders] = useState<readonly Folder[]>([]);
  const [reading, setReading] = useState(false);
  const changes = useFolderChanges();
  // What was read stays good for a while, for this working folder and until a file is made or renamed.
  const last = useRef({ at: 0, workingFolder, changes });
  const searching = query.trim() !== "";

  useEffect(() => {
    if (!searching || !runtime?.workspace?.readTree) return;
    const same = last.current.workingFolder === workingFolder && last.current.changes === changes;
    if (same && Date.now() - last.current.at < FRESH_MS) return;
    let live = true;
    let done = false;
    last.current = { at: Date.now(), workingFolder, changes };
    setReading(true);
    void (async () => {
      const linked = await foldersOfProjects(runtime).catch(() => []);
      const waiting = outermost(workingFolder ? [...linked, workingFolder] : linked);
      const next: Folder[] = [];
      const readOne = async (): Promise<void> => {
        const folder = waiting.shift();
        if (!live || folder === undefined) return;
        try {
          const { root } = await runtime.workspace.readTree(folder, { maxDepth: DEPTH, maxItems: PER_FOLDER });
          if (live && root) {
            next.push(listFiles(folder, root));
            setFolders([...next]);
          }
        } catch {
          // One unreadable folder must not hide the files of the others.
        }
        return readOne();
      };
      await Promise.all(Array.from({ length: AT_ONCE }, readOne));
      if (!live) return;
      done = true;
      setFolders(next);
      setReading(false);
    })();
    return () => {
      live = false;
      if (!done) last.current = { ...last.current, at: 0 };
    };
  }, [changes, runtime, searching, workingFolder]);

  return useMemo(() => {
    if (!searching) return { paths: [], more: 0, reading: false, cut: false };
    const found = findFiles([...openPaths, ...folders.flatMap((folder) => folder.paths)], query);
    return {
      paths: found.slice(0, SHOWN),
      more: Math.max(0, found.length - SHOWN),
      reading,
      cut: folders.some((folder) => folder.cut),
    };
  }, [folders, openPaths, query, reading, searching]);
}

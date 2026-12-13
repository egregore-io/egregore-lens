import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import type { WorkspaceTreeResult } from "@/runtime/types/workspace";
import { mockupName } from "./mockupHeader";
import "./mockupPageMenu.css";

const isIndex = (name: string) => /^(index|menu)\.html?$/i.test(name);

export function mockupPages(tree: WorkspaceTreeResult): string[] {
  // Workspace returns resolved paths, including for the Downloads alias. Do not
  // offer dot files, directory entries or symlinks that escape this folder.
  if (tree.root.error) throw new Error("Could not list mock-up pages");
  const root = tree.root.path.replaceAll("\\", "/").replace(/\/$/, "");
  return (tree.root.children ?? [])
    .filter(({ name, path, is_dir }) => !is_dir && !isIndex(name) &&
      /^[^./\\][^/\\]*\.html?$/i.test(name) && path.replaceAll("\\", "/") === root + "/" + name)
    .map((entry) => entry.path)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export function useMockupPages(path: string | undefined, visit: number | null) {
  const read = useLensRuntimeOptional()?.workspace?.readTree;
  const folder = path?.match(/^(.*)[\\/][^\\/]+$/)?.[1];
  const [result, setResult] = useState<{ folder: string; visit: number; pages: string[] | null }>();
  const [attempt, setAttempt] = useState(0);
  const enabled = Boolean(read && folder && visit !== null);
  useEffect(() => {
    if (!folder || !read || visit === null) return;
    let stale = false;
    const done = (pages: string[] | null) => {
      if (!stale) setResult({ folder, visit, pages });
    };
    void Promise.resolve().then(() => read(folder, { maxDepth: 1 })).then(mockupPages).then(done, () => done(null));
    return () => { stale = true; };
  }, [read, folder, visit, attempt]);
  const current = enabled && result?.folder === folder && result?.visit === visit ? result : undefined;
  return {
    pages: current?.pages ?? [],
    index: Boolean(path && isIndex(path.split(/[\\/]/).pop()!)),
    pending: enabled && !current,
    failed: current?.pages === null,
    retry: () => { setResult(undefined); setAttempt(n => n + 1); },
  };
}

export function MockupPageMenu({ pages, onOpen }: {
  pages: readonly string[];
  onOpen: (path: string) => void;
}) {
  return (
    <nav className="mockups-page-menu" aria-label="Mock-up pages">
      {pages.map((page) => (
        <button type="button" key={page} onClick={() => onOpen(page)}>
          <span>{mockupName(page)}</span>
          <ChevronRight aria-hidden size={16} />
        </button>
      ))}
    </nav>
  );
}

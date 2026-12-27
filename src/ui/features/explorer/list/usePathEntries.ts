import { useEffect, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { isAbsoluteLocalPath, isPlainHomePath } from "@/files/paths";

const READ = 200;
const SHOWN = 50;

export type PathEntry = Readonly<{ path: string; name: string; folder: boolean }>;
type Folder = Readonly<{ asked: string; entries: readonly PathEntry[] }>;

/** What a path typed so far could go on to: the entries of its folder that begin like its last name. */
export function usePathEntries(typed: string | null): readonly PathEntry[] {
  const readTree = useLensRuntimeOptional()?.workspace?.readTree;
  const cut = typed === null ? -1 : Math.max(typed.lastIndexOf("/"), typed.lastIndexOf("\\"));
  const asked = cut < 0 ? null : typed!.slice(0, cut + 1);
  const safe = asked !== null && (isPlainHomePath(asked) || isAbsoluteLocalPath(asked));
  const [folder, setFolder] = useState<Folder | null>(null);
  useEffect(() => {
    if (!safe || !readTree) return;
    let live = true;
    void readTree(asked!, { maxDepth: 1, maxItems: READ }).then(({ root }) => {
      if (!live || !root?.is_dir) return;
      setFolder({ asked: asked!, entries: (root.children ?? [])
        .filter((node) => node.path && !node.synthetic && !node.overflow)
        .map((node) => ({ path: node.path, name: node.name, folder: node.is_dir })) });
    }, () => { /* Not a folder that can be read: only the typed path itself is offered. */ });
    return () => { live = false; };
  }, [asked, readTree, safe]);
  if (!folder || folder.asked !== asked) return [];
  const begins = typed!.slice(cut + 1).toLowerCase();
  return folder.entries
    .filter((entry) => entry.name.toLowerCase().startsWith(begins))
    .sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name))
    .slice(0, SHOWN);
}

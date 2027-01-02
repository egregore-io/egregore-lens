import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowLeft, Folder } from "lucide-react";
import type { FileTreeNode } from "@/lib/types";
import { useLensRuntimeOptional } from "@/runtime";
import { FileKindIcon } from "./FileKindIcon";
import { baseName, folderOf } from "./fileListContext";

type Shown = { folder: string; entries: readonly FileTreeNode[] | null; problem: boolean };

/** What else is in the file's folder, and in the folders around it. */
export function FolderMenu({ folder: start, activePath, onOpen }: {
  folder: string;
  activePath: string | null;
  onOpen: (path: string) => void;
}) {
  const readTree = useLensRuntimeOptional()?.workspace?.readTree;
  const [folder, setFolder] = useState(start);
  const [shown, setShown] = useState<Shown | null>(null);
  useEffect(() => {
    if (!readTree) return;
    let live = true;
    void readTree(folder, { maxDepth: 1, maxItems: 110 }).then(
      ({ root }) => {
        if (live) setShown({ folder, entries: (root?.children ?? []).filter((node) => node.path && !node.synthetic), problem: !root?.is_dir });
      },
      () => { if (live) setShown({ folder, entries: null, problem: true }); },
    );
    return () => { live = false; };
  }, [folder, readTree]);
  const up = folderOf(folder);
  const here = shown?.folder === folder ? shown : null;
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-files-menu-row]:not(:disabled)"),
    );
    if (rows.length === 0) return;
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      rows[(current + 1 + rows.length) % rows.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      rows[(current - 1 + rows.length) % rows.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      rows[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      rows[rows.length - 1]?.focus();
    }
  };
  return (
    <div onKeyDown={onKeyDown}>
      {up && up !== folder ? (
        <>
          <button type="button" data-files-menu-row="" onClick={() => setFolder(up)}>
            <ArrowLeft aria-hidden="true" /><span>{baseName(up) || up}</span>
          </button>
          <hr />
        </>
      ) : null}
      {!here ? <p role="status">Loading files…</p> : here.problem ? <p role="status">Could not read this folder.</p>
        : here.entries?.length ? here.entries.map((node) => (
          <button key={node.path} type="button" data-files-menu-row="" title={node.path}
            aria-current={node.path === activePath ? "true" : undefined}
            onClick={() => node.is_dir ? setFolder(node.path) : onOpen(node.path)}>
            {node.is_dir ? <Folder aria-hidden="true" /> : <FileKindIcon path={node.path} />}
            <span>{node.name}</span>
          </button>
        )) : <p>No files to show in this folder.</p>}
    </div>
  );
}

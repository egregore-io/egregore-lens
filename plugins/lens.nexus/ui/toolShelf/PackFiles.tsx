// The files of a pack, as they lie on this computer. A folder is read when it is opened.
import { useEffect, useState } from "react";
import { BookOpen, ChevronRight } from "lucide-react";
import { RowButton, RowTabs } from "@/ui/design/patterns/settingRows";
import { AuthoredMarkdown } from "@/ui/features/chat/rendering/AuthoredMarkdown";
import { CodeMirrorViewer } from "@/ui/features/editor";
import { FileKindIcon } from "@/ui/features/explorer/list/FileKindIcon";
import { ListRow } from "@/ui/workbench/listPane/ListRow";
import type { Pack, PackEntry, PackFile, PackFolder, PackShelf } from "./packShelf";
import { readSkill } from "./skillShelf";

const foldersAbove = (path: string) => path.split("/").slice(0, -1).map((_, index, steps) => steps.slice(0, index + 1).join("/"));
/** What one reads first: what the pack says about itself, or else its first file. */
const firstOf = (entries: readonly PackEntry[]) => (entries.find(({ folder, name }) => !folder && /^readme\.(md|markdown)$/i.test(name)) ?? entries.find(({ folder }) => !folder))?.path ?? null;

type Tree = Readonly<{ open: ReadonlySet<string>; shown: string | null; read: (path: string) => Promise<PackFolder>; turn: (path: string) => void; show: (path: string) => void }>;

function Folder({ path, depth, tree, onRead }: { path: string; depth: number; tree: Tree; onRead?: (entries: readonly PackEntry[]) => void }) {
  const [found, setFound] = useState<PackFolder | "failed" | null>(null);
  const { read } = tree;
  useEffect(() => {
    let live = true;
    read(path).then((folder) => { if (live) { setFound(folder); onRead?.(folder.entries); } }, () => { if (live) setFound("failed"); });
    return () => { live = false; };
  }, [read, path, onRead]);
  if (!found) return null;
  if (found === "failed") return <p className="nx-pack-tree-note">Lens can’t read this folder.</p>;
  return <>
    {found.entries.map((entry) => entry.folder ? <div key={entry.path}>
      <ListRow group icon={<ChevronRight aria-hidden="true" />} name={entry.name} depth={depth} button={{ "aria-expanded": tree.open.has(entry.path), title: entry.path, onClick: () => tree.turn(entry.path) }} />
      {tree.open.has(entry.path) ? <Folder path={entry.path} depth={depth + 1} tree={tree} /> : null}
    </div> : <ListRow key={entry.path} icon={<FileKindIcon path={entry.name} />} name={entry.name} depth={depth} current={entry.path === tree.shown} button={{ title: entry.path, onClick: () => tree.show(entry.path) }} />)}
    {found.more ? <p className="nx-pack-tree-note">And {found.more} more.</p> : null}
  </>;
}

export function PackFiles({ pack, shelf, path, onPath, aboutSkill }: {
  pack: Pack;
  shelf: PackShelf;
  path: string | null;
  onPath: (path: string) => void;
  /** Leads to the skill this file is the page of. */
  aboutSkill: (path: string) => (() => void) | undefined;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(foldersAbove(path ?? "")));
  const [first, setFirst] = useState<string | null>(null);
  const [read] = useState(() => (folder: string) => shelf.folder(pack.id, folder));
  const [onRead] = useState(() => (entries: readonly PackEntry[]) => setFirst(firstOf(entries)));
  const shown = path ?? first;
  const turn = (folder: string) => setOpen((now) => { const next = new Set(now); if (!next.delete(folder)) next.add(folder); return next; });
  return (
    <div className="nx-pack-files">
      <nav className="nx-pack-tree" aria-label="Files"><Folder path="" depth={0} onRead={onRead} tree={{ open, shown, read, turn, show: onPath }} /></nav>
      {shown ? <OneFile key={shown} pack={pack} shelf={shelf} path={shown} about={aboutSkill(shown)} /> : <section className="nx-pack-file" />}
    </div>
  );
}

function OneFile({ pack, shelf, path, about }: { pack: Pack; shelf: PackShelf; path: string; about?: () => void }) {
  const [file, setFile] = useState<PackFile | "failed" | null>(null);
  const [how, setHow] = useState<"read" | "source">("read");
  const { file: read } = shelf;
  useEffect(() => {
    let live = true;
    read(pack.id, path).then((found) => { if (live) setFile(found); }, () => { if (live) setFile("failed"); });
    return () => { live = false; };
  }, [read, pack.id, path]);
  const words = file && file !== "failed" ? file.text : null;
  const page = /\.(md|markdown)$/i.test(path);
  return (
    <section className="nx-pack-file" aria-label={path}>
      <header>
        <span title={path}>{path}</span>
        {about ? <RowButton kind="quiet" onClick={about}><BookOpen aria-hidden="true" />About this skill</RowButton> : null}
        {page && words !== null ? <RowTabs small label="Show it as" value={how} onChange={setHow} items={[{ id: "read", label: "Read" }, { id: "source", label: "Source" }]} /> : null}
      </header>
      {!file ? <div className="nx-pack-words" data-lens-opening-pending="" />
        : words === null ? <p className="nx-pack-words lens-rows-none">{file === "failed" ? "Lens can’t read this file right now." : file.why === "too long" ? "This file is too long to show here." : "There are no words in this file."}</p>
          : page && how === "read" ? <div className="nx-pack-words nx-skill-text"><AuthoredMarkdown content={readSkill(words).body} relativeLinksAsText referencesAsText /></div>
            : <div className="nx-pack-code"><CodeMirrorViewer contents={words} path={path} /></div>}
    </section>
  );
}

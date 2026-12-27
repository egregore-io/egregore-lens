import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ChevronRight, FolderOpen, Plus, Upload } from "lucide-react";
import { paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import { ListRow } from "@/ui/workbench/listPane/ListRow";
import { PaneList } from "@/ui/workbench/listPane/PaneList";
import type { PaneListHandle } from "@/ui/workbench/listPane/useListPane";
import { FileKindIcon } from "./FileKindIcon";
import { FileNameField } from "./FileNameField";
import { FileRow } from "./FileRow";
import { baseName, FileRowContext, folderOf, useOpenFiles, type FileRowActions, type OpenFiles } from "./fileListContext";
import { insideOf, isInside, placeKey, typedPath } from "@/files/paths";
import { usePathEntries } from "./usePathEntries";
import { useRecentFiles, whenOpened } from "./recentFiles";
import { useFileSearch } from "./useFileSearch";
import "./FilesList.css";

const RECENT_IN_LIST = 5;

/** One list: the open files, then the projects and their folders. */
export function FilesList({ handle, actionsFor, workingFolder, projects, onOpenPath, onGoTo, lookIn, onNew, upload }: {
  handle?: Ref<PaneListHandle>;
  actionsFor: (files: OpenFiles) => FileRowActions;
  workingFolder: string | null;
  /** The projects and folders; they stay as they are while something is searched. */
  projects: ReactNode;
  onOpenPath: (path: string) => void;
  /** Goes to a full path as it was typed, which can also be a folder. */
  onGoTo: (path: string) => void;
  /** Shows what is in this folder. A new nonce asks again. */
  lookIn?: Readonly<{ path: string; nonce: number }> | null;
  onNew?: (elsewhere?: () => void) => void;
  upload?: ReactNode;
}) {
  const inner = useRef<PaneListHandle>(null);
  const [query, setQuery] = useState("");
  const files = useOpenFiles();
  const recent = useRecentFiles();
  const found = useFileSearch(query, files.paths, workingFolder);
  const searching = query.trim() !== "";
  const typed = typedPath(query);
  const entries = usePathEntries(typed);
  useEffect(() => {
    if (!lookIn) return;
    setQuery(insideOf(lookIn.path));
    inner.current?.find(true);
  }, [lookIn]);
  const goTo = (path: string) => {
    setQuery("");
    onGoTo(path);
  };
  const goInto = (folder: string) => {
    setQuery(insideOf(folder));
    inner.current?.find(true);
  };
  useImperativeHandle(handle, () => ({ find: (goOn) => inner.current?.find(goOn), focus: () => inner.current?.focus() }), []);
  const open = (path: string) => {
    setQuery("");
    onOpenPath(path);
  };
  const actions = actionsFor(files);
  const naming = actions.naming;
  // Only a file that was found is renamed among the results. Every other name is
  // typed in a row that a search hides.
  const leavesSearch = naming !== null && (naming.kind === "new" || naming.place !== "folder");
  useLayoutEffect(() => {
    if (leavesSearch) setQuery("");
  }, [leavesSearch]);
  // The field that had the cursor is gone: the list keeps it, and with it the keys.
  const named = naming !== null;
  useLayoutEffect(() => {
    if (!named) return;
    return () => {
      if (document.activeElement === document.body) inner.current?.focus();
    };
  }, [named]);

  return (
    <FileRowContext.Provider value={actions}>
      <PaneList
        handle={inner}
        label="File tree"
        searchLabel="Find or paste a path"
        query={query}
        onQuery={setQuery}
        onEnter={() => {
          if (typed) {
            goTo(typed);
            return true;
          }
          if (!found.paths[0]) return false;
          open(found.paths[0]);
          return true;
        }}
        foot={onNew || files.choose || upload ? (
          <>
            {onNew ? (
              <button type="button" onClick={() => onNew(files.createElsewhere)} disabled={files.busy} title="New file">
                <Plus aria-hidden="true" />New
              </button>
            ) : null}
            {files.choose ? (
              <button type="button" onClick={files.choose} disabled={files.busy} title="Open a file from anywhere on this computer">
                <FolderOpen aria-hidden="true" />Open
              </button>
            ) : null}
            {upload}
          </>
        ) : null}
      >
          {naming?.kind === "new" && naming.place === "top" ? (
            <div className="files-list-new">
              <h2>New file in {baseName(naming.folder) || naming.folder}</h2>
              <FileNameField name="new file.md" fresh actions={actions} />
            </div>
          ) : null}
          {typed ? (
            <section aria-label="Path">
              <h2>Path</h2>
              <ListRow icon={<FileKindIcon path={typed} />} name={baseName(typed)} notes={<small>Open</small>}
                button={{ title: typed, onClick: () => goTo(typed) }} />
              <p className="files-list-path">{typed}</p>
              {entries.map(({ path, name, folder }) => folder ? (
                <ListRow key={path} group icon={<ChevronRight aria-hidden="true" />} name={name}
                  button={{ title: path, onClick: () => goInto(path) }} />
              ) : (
                <ListRow key={path} icon={<FileKindIcon path={path} />} name={name}
                  button={{ title: path, onClick: () => goTo(path) }} />
              ))}
              {found.paths.filter((path) => isInside(path, typed) && !entries.some((entry) => placeKey(entry.path) === placeKey(path))).map((path) => (
                <FileRow key={path} path={path} place="folder" note={baseName(folderOf(path))} onOpen={() => open(path)} />
              ))}
            </section>
          ) : searching ? (
            <section aria-label="Found files">
              <h2 role="status">
                {found.paths.length ? "Found" : found.reading ? "Looking…" : "Nothing found"}
              </h2>
              {found.paths.map((path) => (
                <FileRow key={path} path={path} place="folder" current={path === files.activePath}
                  note={baseName(folderOf(path))} onOpen={() => open(path)} />
              ))}
              {found.more ? <p>{found.more} more. Type a little more of the name.</p> : null}
              {found.cut && !found.reading ? <p>Very large folders are searched only in part.</p> : null}
            </section>
          ) : files.paths.length ? (
            <section aria-label="Open files" {...paneTabStripShortcuts(null, files.close)}>
              <h2>Open</h2>
              {files.paths.map((path) => (
                <FileRow key={path} path={path} place="open" current={path === files.activePath}
                  note={files.pinned && path === files.activePath ? "Pinned" : null}
                  onOpen={() => files.select(path)} onClose={() => files.close(path)} />
              ))}
            </section>
          ) : recent.length ? (
            <section aria-label="Last used files">
              <h2>Last used</h2>
              {recent.slice(0, RECENT_IN_LIST).map(({ path, at }) => (
                <FileRow key={path} path={path} place="folder" note={whenOpened(at)} onOpen={() => open(path)} />
              ))}
            </section>
          ) : null}
          <div className="files-list-projects" hidden={searching}>{projects}</div>
      </PaneList>
    </FileRowContext.Provider>
  );
}

/** A picked file goes to the computer Lens runs on, then opens like any other. */
export function UploadButton({ pending, failed, onUpload }: {
  pending: boolean;
  failed: boolean;
  onUpload: () => void;
}) {
  return (
    <>
      <button type="button" onClick={onUpload} disabled={pending} title="Upload a file">
        <Upload aria-hidden="true" />{pending ? "Uploading…" : "Upload"}
      </button>
      {failed ? <span role="alert">Upload failed. Choose a file up to 20 MiB and try again.</span> : null}
    </>
  );
}

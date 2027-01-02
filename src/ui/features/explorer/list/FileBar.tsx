import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { ChevronDown, Ellipsis, Link, Lock, MessageSquare, PanelLeft, Pencil, Plus, Search, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import { FileKindIcon } from "./FileKindIcon";
import { FolderMenu } from "./FolderMenu";
import { baseName, folderOf, useOpenFiles } from "./fileListContext";
import { WalkButtons, type PaneWalk } from "@/ui/workbench/listPane/PaneWalk";
import "./FileBar.css";
import "./FileCode.css";

/** The one button for editing: Edit, then Done, then Save once something changed. */
export type EditStep = Readonly<{
  editing: boolean;
  dirty: boolean;
  opening: boolean;
  saving: boolean;
  /** The save waits for an answer in the strip below. */
  asking: boolean;
  /** Edit cannot start now. */
  disabled: boolean;
  /** The title of Edit: which writer saves, or why it cannot start. */
  title: string;
  /** This file cannot be edited at all, and why. */
  readOnly: string | null;
  /** One writes in the text at once: there is only Save, and it waits quietly. */
  direct?: boolean;
  /** The ways to see the file stand in the bar, and one of them is to write in it. */
  chosenBeside?: boolean;
  onEdit(): void;
  onDone(): void;
  onSave(): void;
  onDiscard(): void;
}>;

export type BarComments = Readonly<{ label: string; count: number; shown: boolean; toggle(): void }>;

function walkMenu(event: KeyboardEvent<HTMLElement>) {
  if (
    event.defaultPrevented ||
    (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End")
  ) return;
  if ((event.target as HTMLElement).closest("input, textarea")) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-files-menu-row]:not(:disabled)")];
  if (!rows.length) return;
  event.preventDefault();
  if (event.key === "Home") {
    rows[0]?.focus();
    return;
  }
  if (event.key === "End") {
    rows[rows.length - 1]?.focus();
    return;
  }
  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
  rows[(at + (event.key === "ArrowDown" ? 1 : rows.length - (at < 0 ? 0 : 1))) % rows.length]?.focus();
}

export function Menu({ label, align, trigger, open, onOpenChange, children }: {
  label: string;
  align: "start" | "end";
  trigger: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="files-menu" align={align} aria-label={label} sideOffset={6} collisionPadding={8} onKeyDown={walkMenu}
        onCloseAutoFocus={(event) => {
          // What was chosen may already hold the cursor: a name, a path, the search.
          if (document.activeElement && document.activeElement !== document.body) event.preventDefault();
        }}>
        {children}
      </PopoverContent>
    </Popover>
  );
}

export function MenuRow({ onSelect, disabled, title, pressed, note, children }: {
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  pressed?: boolean;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <button type="button" data-files-menu-row="" disabled={disabled} title={title} aria-pressed={pressed} onClick={onSelect}>
      <span>{children}</span>
      {note != null && note !== "" ? <small>{note}</small> : null}
    </button>
  );
}

function PathField({ path, onSubmit, onLeave }: {
  path: string;
  /** Returns why this path is not taken, or null. */
  onSubmit: (path: string) => string | null;
  /** Whether the keys left it, and need another place to be. */
  onLeave: (byKey: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(path);
  const [problem, setProblem] = useState<string | null>(null);
  const problemId = useId();
  useLayoutEffect(() => {
    const field = input.current;
    field?.focus();
    field?.select();
    // The end of a long path says which file it is.
    if (field) field.scrollLeft = field.scrollWidth;
  }, []);
  return (
    <form className="files-bar-path" onSubmit={(event) => {
      event.preventDefault();
      const next = value.trim();
      const reason = next === path ? null : onSubmit(next);
      if (reason) setProblem(reason);
      else onLeave(true);
    }}>
      <input
        ref={input}
        aria-label="Full path"
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? problemId : undefined}
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(event) => { setValue(event.target.value); setProblem(null); }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onLeave(true);
        }}
        onBlur={() => {
          // Another window came in front: what was typed waits.
          if (document.hasFocus()) onLeave(false);
        }}
      />
      {problem ? <span id={problemId} role="alert">{problem}</span> : null}
    </form>
  );
}

export function FileBar({
  path, wide, listShown, listIsPage, blocked, onToggleList, onFind, onNew, onOpenPath, onSubmitPath, walk,
  editingPath, onEditingPath, ways, edit, editButton, comments, toolsSeat, menu, menuOpen, onMenuOpen, hideListToggle = false,
}: {
  /** The shown file, or null with nothing open. */
  path: string | null;
  wide: boolean;
  listShown: boolean;
  /** The list is the page itself: there is nothing to hide it from. */
  listIsPage: boolean;
  /** True when the file tree is hosted in the workbench left rail. */
  hideListToggle?: boolean;
  /** A question about the shown file waits for its answer. */
  blocked: boolean;
  onToggleList: () => void;
  walk: PaneWalk;
  onFind: () => void;
  onNew?: () => void;
  onOpenPath: (path: string) => void;
  onSubmitPath: (path: string) => string | null;
  editingPath: boolean;
  onEditingPath: (editing: boolean) => void;
  /** The ways to see this file, where it has more than one. */
  ways?: ReactNode;
  edit: EditStep | null;
  editButton: Ref<HTMLButtonElement>;
  comments: BarComments | null;
  /** Where an editor puts the button of its own tools. */
  toolsSeat: Ref<HTMLDivElement>;
  menu: ReactNode;
  menuOpen: boolean;
  onMenuOpen: (open: boolean) => void;
}) {
  const files = useOpenFiles();
  const [folderOpen, setFolderOpen] = useState(false);
  const [namesOpen, setNamesOpen] = useState(false);
  useEffect(() => {
    setFolderOpen(false);
    setNamesOpen(false);
  }, [path]);
  const link = useRef<HTMLButtonElement>(null);
  const [backToLink, setBackToLink] = useState(false);
  useLayoutEffect(() => {
    if (!backToLink || editingPath) return;
    setBackToLink(false);
    link.current?.focus({ preventScroll: true });
  }, [backToLink, editingPath]);
  const name = path ? baseName(path) : "Files";
  const folder = path ? folderOf(path) : "";
  return (
    <div className="files-bar" data-wide={wide ? "" : undefined} data-open={path ? "" : undefined} role="toolbar" aria-label="File">
      {listIsPage || hideListToggle ? null : (
        <button type="button" className="files-bar-icon" data-list-toggle="" aria-label="All files"
          aria-expanded={listShown} disabled={blocked} title={listShown ? "Hide the files" : "Files, Ctrl+P"} onClick={onToggleList}>
          <PanelLeft aria-hidden="true" />
        </button>
      )}
      <WalkButtons walk={walk} blocked={blocked} className="files-bar-icon files-bar-walk" />
      {editingPath ? (
        <PathField path={path ?? ""} onSubmit={onSubmitPath} onLeave={(byKey) => { setBackToLink(byKey); onEditingPath(false); }} />
      ) : (
        <div className="files-bar-where" onClick={(event) => {
          if (path && event.target === event.currentTarget) onEditingPath(true);
        }}>
          {wide && folder ? (
            <>
              <Menu label={`In ${baseName(folder) || folder}`} align="start" open={folderOpen} onOpenChange={setFolderOpen} trigger={
                <button type="button" className="files-bar-folder" title={`What else is in ${folder}`}>{baseName(folder) || folder}</button>
              }>
                <FolderMenu folder={folder} activePath={path} onOpen={(next) => { setFolderOpen(false); onOpenPath(next); }} />
              </Menu>
              <i aria-hidden="true">/</i>
            </>
          ) : null}
          {path ? (
            <Menu label="Open files" align="start" open={namesOpen} onOpenChange={setNamesOpen} trigger={
              <button type="button" className="files-bar-name" title={path}>
                <span>{name}</span><ChevronDown aria-hidden="true" />
              </button>
            }>
              <div {...paneTabStripShortcuts(null, files.close)}>
                {files.paths.map((open) => (
                  <div key={open} className="files-menu-file" {...paneTabShortcutTarget(open)}>
                    <button type="button" data-files-menu-row="" title={open}
                      aria-current={open === files.activePath ? "true" : undefined}
                      onClick={() => { setNamesOpen(false); files.select(open); }}>
                      <FileKindIcon path={open} />
                      <span>{baseName(open)}</span>
                      {files.unsaved.has(open) ? <i role="img" aria-label="Not saved" title="Not saved" /> : null}
                    </button>
                    <button type="button" className="files-menu-close" aria-label={`Close ${baseName(open)}`}
                      title={`Close ${baseName(open)}`} onClick={() => files.close(open)}>
                      <X aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
              <hr />
              <button type="button" data-files-menu-row="" onClick={() => { setNamesOpen(false); onFind(); }}>
                <Search aria-hidden="true" /><span>Find another file</span><small>Ctrl P</small>
              </button>
              {onNew ? (
                <button type="button" data-files-menu-row="" disabled={files.busy} onClick={() => { setNamesOpen(false); onNew(); }}>
                  <Plus aria-hidden="true" /><span>New file</span>
                </button>
              ) : null}
            </Menu>
          ) : <strong className="files-bar-name">Files</strong>}
          {path ? (
            <button ref={link} type="button" className="files-bar-link" aria-label="Full path" title="Full path, Ctrl+L"
              aria-keyshortcuts="Control+L Meta+L" onClick={() => onEditingPath(true)}>
              <Link aria-hidden="true" />
            </button>
          ) : null}
        </div>
      )}
      <div className="files-bar-tools" ref={toolsSeat} />
      {editingPath ? null : ways}
      {edit && !editingPath ? <EditButton edit={edit} wide={wide} button={editButton} /> : null}
      {comments && wide && !editingPath ? (
        <button type="button" className="files-bar-icon" aria-pressed={comments.shown} onClick={comments.toggle}
          aria-label={comments.count ? `${comments.label} (${comments.count})` : comments.label}
          title={comments.shown ? `Hide ${comments.label.toLowerCase()}` : comments.label}>
          <MessageSquare aria-hidden="true" />{comments.count ? <small>{comments.count}</small> : null}
        </button>
      ) : null}
      <Menu label="More" align="end" open={menuOpen} onOpenChange={onMenuOpen} trigger={
        <button type="button" className="files-bar-icon" aria-label="More" title="More">
          <Ellipsis aria-hidden="true" />
        </button>
      }>{menu}</Menu>
    </div>
  );
}

function EditButton({ edit, wide, button }: { edit: EditStep; wide: boolean; button: Ref<HTMLButtonElement> }) {
  if (edit.readOnly && !edit.editing && !edit.dirty) {
    return (
      <span className="files-bar-lock" role="note" aria-label={`Read-only. ${edit.readOnly}`} title={edit.readOnly} tabIndex={0}>
        <Lock aria-hidden="true" />{wide ? "Read-only" : null}
      </span>
    );
  }
  const step = edit.dirty || edit.direct ? "save" : edit.editing ? "done" : "edit";
  // The way to write is chosen beside it.
  if (step === "edit" && edit.chosenBeside) return null;
  // One element through all three steps, so the focus stays where it was pressed.
  return (
    <>
      {step === "save" && edit.dirty && wide ? (
        <button key="discard" type="button" className="files-bar-word" disabled={edit.saving || edit.asking} onClick={edit.onDiscard}>Discard</button>
      ) : null}
      <button
        key="step"
        ref={button}
        type="button"
        className={step === "edit" ? "files-bar-icon files-bar-edit" : edit.direct && !edit.dirty ? "files-bar-word" : "files-bar-key"}
        aria-label={step === "edit" ? "Edit file" : undefined}
        aria-busy={edit.opening || edit.saving || undefined}
        aria-keyshortcuts={step === "save" ? "Control+S Meta+S" : undefined}
        // While it opens the button keeps the focus, for the editor to take over.
        disabled={step === "edit" ? edit.disabled && !edit.opening : edit.saving || edit.asking || (step === "save" && !edit.dirty)}
        title={step === "save" ? "Save, Ctrl+S" : step === "done" ? "Stop editing" : edit.title}
        onClick={step === "save" ? edit.onSave : step === "done" ? edit.onDone : edit.opening ? undefined : edit.onEdit}
      >
        {step === "save" ? (edit.saving ? "Saving…" : "Save") : step === "done" ? "Done" : (
          <><Pencil aria-hidden="true" />{edit.opening ? <span>Opening…</span> : wide ? <span>Edit</span> : null}</>
        )}
      </button>
    </>
  );
}

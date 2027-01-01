import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import type { ReactElement, ReactNode, Ref } from "react";
import { ChevronRight, Ellipsis, Eye, X } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  OpenMenuItems,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import { paneTabShortcutTarget } from "@/ui/design/patterns/navigation/tabShortcuts";
import { ListRow, openRowMenu, RowEnd } from "@/ui/workbench/listPane/ListRow";
import { fileOpenActions } from "../fileOpenActions";
import { FileKindIcon } from "./FileKindIcon";
import { FileNameField } from "./FileNameField";
import { baseName, useFileRow, type FileRowActions } from "./fileListContext";

const copy = (path: string) => void navigator.clipboard?.writeText(path).catch(() => undefined);

/** The row's own menu, opened by the right button or by the dots at its end. */
function RowMenu({ onOpenChange, items, children }: {
  onOpenChange?: (open: boolean) => void;
  items: ReactNode;
  children: ReactElement;
}) {
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent onCloseAutoFocus={(event) => {
        // Rename puts the cursor in the row; the menu must not take it back.
        if (document.activeElement?.closest("[data-list-field]")) event.preventDefault();
      }}>{items}</ContextMenuContent>
    </ContextMenu>
  );
}

function MenuButton({ name }: { name: string }) {
  return (
    <RowEnd label={`${name}: rename and more`} title="Rename and more" aria-haspopup="menu" onClick={openRowMenu}>
      <Ellipsis aria-hidden="true" />
    </RowEnd>
  );
}

export function FileMenuItems({ path, place, actions, onOpen, onClose }: {
  path: string;
  place: "open" | "folder";
  actions: FileRowActions;
  onOpen: () => void;
  onClose?: () => void;
}) {
  const inAgentFiles = actions.inAgentFiles?.has(path) && actions.leaveAgentFiles;
  const versions = actions.hasVersions?.(path) && actions.showVersions;
  return (
    <>
      <OpenMenuItems {...fileOpenActions(path, onOpen).menu} />
      {actions.rename ? <ContextMenuItem onSelect={() => actions.rename?.(path, place)}>Rename</ContextMenuItem> : null}
      <ContextMenuItem onSelect={() => copy(path)}>Copy path</ContextMenuItem>
      {actions.openElsewhere ? (
        <ContextMenuItem onSelect={() => actions.openElsewhere?.(path)}>Open in another program</ContextMenuItem>
      ) : null}
      {versions || inAgentFiles ? <ContextMenuSeparator /> : null}
      {versions ? <ContextMenuItem onSelect={() => actions.showVersions?.(path)}>Earlier versions</ContextMenuItem> : null}
      {inAgentFiles ? (
        <ContextMenuItem variant="destructive" onSelect={() => actions.leaveAgentFiles?.(path)}>
          Remove from the agent's files
        </ContextMenuItem>
      ) : null}
      {onClose ? <><ContextMenuSeparator /><ContextMenuItem onSelect={onClose}>Close</ContextMenuItem></> : null}
    </>
  );
}

export function FileRow({ path, place, depth = 0, current = false, note, status, rowRef, onOpen, onClose }: {
  path: string;
  /** "open": one of the open files. "folder": where it stands on disk, or was found. */
  place: "open" | "folder";
  depth?: number;
  current?: boolean;
  note?: ReactNode;
  /** What version control says of the file. */
  status?: string | null;
  rowRef?: Ref<HTMLButtonElement>;
  onOpen: () => void;
  onClose?: () => void;
}) {
  const phone = usePhoneLayout();
  const actions = useFileRow();
  if (!actions) return null;
  const name = baseName(path);
  const naming = actions.naming;
  if (naming?.kind === "rename" && naming.path === path && naming.place === place) {
    return <FileNameField name={name} fresh={false} depth={depth} actions={actions}
      warning={actions.leftBehind ? () => actions.leftBehind!(path) : undefined} />;
  }
  const unsaved = actions.unsaved.has(path);
  const reading = actions.beingRead?.has(path);
  const watched = reading || actions.inAgentFiles?.has(path);
  return (
    <RowMenu
      onOpenChange={(shown) => { if (shown) actions.prepareVersions?.(path); }}
      items={<FileMenuItems path={path} place={place} actions={actions} onOpen={onOpen} onClose={onClose} />}
    >
      <ListRow
        {...(place === "open" ? paneTabShortcutTarget(path) : {})}
        rowRef={rowRef}
        icon={<FileKindIcon path={path} />}
        name={name}
        depth={depth}
        current={current}
        shown={current && place === "open"}
        notes={
          <>
            {watched ? (
              <span className={reading ? "file-context-eye file-context-eye--reading" : "file-context-eye"}
                role="img" aria-label={reading ? "An agent is reading it" : "In the agent's files"}
                title={reading ? "An agent is reading it" : "In the agent's files"}>
                <Eye aria-hidden="true" />
              </span>
            ) : null}
            {note ? <small>{note}</small> : null}
            {status ? <em title="Version control">{status}</em> : null}
          </>
        }
        marks={unsaved ? <i className="files-unsaved" role="img" aria-label="Not saved" title="Not saved" /> : null}
        end={onClose ? (
          <RowEnd label={`Close ${name}`} always onClick={onClose}><X aria-hidden="true" /></RowEnd>
        ) : <MenuButton name={name} />}
        button={{
          title: path,
          draggable: true,
          onDragStart: (event) => {
            event.dataTransfer.setData("application/x-lens-file-path", path);
            event.dataTransfer.effectAllowed = "link";
          },
          ...fileOpenActions(path, onOpen, phone).button,
          onKeyDown: (event) => {
            if (event.key !== "F2" || !actions.rename) return;
            event.preventDefault();
            event.stopPropagation();
            actions.rename(path, place);
          },
        }}
      />
    </RowMenu>
  );
}

/** A folder or a project: opens and closes in place. */
export function FolderRow({ name, path, depth, open, onToggle }: {
  name: string;
  /** Null for a project, which is not itself a place on disk. */
  path: string | null;
  depth: number;
  open: boolean;
  onToggle: () => void;
}) {
  const actions = useFileRow();
  const row = (
    <ListRow group icon={<ChevronRight aria-hidden="true" />} name={name} depth={depth}
      button={{ "data-folder-path": path ?? undefined, "aria-expanded": open, title: path ?? name, onClick: onToggle }}
      end={path && actions?.createIn ? (
        <RowEnd label={`${name}: new file and more`} title="New file and more" aria-haspopup="menu" onClick={openRowMenu}>
          <Ellipsis aria-hidden="true" />
        </RowEnd>
      ) : null} />
  );
  if (!path || !actions) return row;
  return (
    <RowMenu items={
      <>
        {actions.createIn ? <ContextMenuItem onSelect={() => actions.createIn?.(path)}>New file here</ContextMenuItem> : null}
        <ContextMenuItem onSelect={() => copy(path)}>Copy path</ContextMenuItem>
      </>
    }>{row}</RowMenu>
  );
}

import { fileNameOf, folderOf as parentFolder, isAbsolutePath } from "@/files/paths";
import { createContext, useContext } from "react";

/** What the open file's viewer lends the list: its guards stand between a row and unsaved text. */
export type OpenFiles = Readonly<{
  paths: readonly string[];
  activePath: string | null;
  /** Files with text that is not saved. */
  unsaved: ReadonlySet<string>;
  pinned: boolean;
  select(path: string): void;
  close(path: string): void;
  /** Runs once the shown file holds nothing unsaved, or is not this one. */
  release(path: string, action: "rename", run: () => void): void;
  /** Shows a file that was just made, ready to type in. */
  openCreated(path: string): void;
  /** The desktop's own dialogs; absent where there are none. */
  choose?(): void;
  createElsewhere?(): void;
  busy: boolean;
}>;

const NOTHING_OPEN: OpenFiles = {
  paths: [], activePath: null, unsaved: new Set(), pinned: false, busy: false,
  select() {}, close() {}, release(_path, _action, run) { run(); }, openCreated() {},
};

export const OpenFilesContext = createContext<OpenFiles>(NOTHING_OPEN);
export const useOpenFiles = () => useContext(OpenFilesContext);

export type Naming =
  | Readonly<{ kind: "new"; folder: string; place: "folder" | "top" }>
  | Readonly<{ kind: "rename"; path: string; place: "open" | "folder" }>;

/** What a row of the Files list can do. Null outside that list (a phone, the left rail). */
export type FileRowActions = Readonly<{
  unsaved: ReadonlySet<string>;
  inAgentFiles?: ReadonlySet<string>;
  beingRead?: ReadonlySet<string>;
  naming: Naming | null;
  /** Resolves with the reason the name was not taken, or null when it was. */
  commitName(name: string): Promise<string | null>;
  cancelNaming(): void;
  /** One sentence on what a new name would leave behind, or null. */
  leftBehind?(path: string): Promise<string | null>;
  rename?(path: string, place: "open" | "folder"): void;
  createIn?(folder: string): void;
  openElsewhere?(path: string): void;
  leaveAgentFiles?(path: string): void;
  hasVersions?(path: string): boolean;
  prepareVersions?(path: string): void;
  showVersions?(path: string): void;
}>;

export const FileRowContext = createContext<FileRowActions | null>(null);
export const useFileRow = () => useContext(FileRowContext);

export const baseName = fileNameOf;
/** Of the root of a disk itself, of a bare name nothing. */
export const folderOf = (path: string): string => parentFolder(path) ?? (isAbsolutePath(path) ? path : "");

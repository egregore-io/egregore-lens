import { useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { registeredExtensionIsDisabled, registeredExtensionsRevision, subscribeRegisteredExtensions } from "@/stores/extensions/extensionHost";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { PluginFileEditorWholeScreenDeclaration } from "@/plugin/manifest";

export type BinaryEditSession = Readonly<{
  grantId: string;
  stagedPath: string;
  sha256: string | null;
  sizeBytes: number | null;
}>;

export type SeatedFileEditorStatus = Readonly<{
  left?: string;
  right?: string;
}>;

export type SeatedFileEditorValidationError = Readonly<{
  title?: string;
  message: string;
  errors?: readonly string[];
}>;

export type SeatedFileEditorCapability = Readonly<{
  editable: boolean;
  disabledReason?: string | null;
}>;

export type SeatedFileEditorValidationResult = Readonly<{
  valid: boolean;
  errors: string[];
}>;

export type SeatedFileEditorProps = {
  /** Optional host seat for a compact tools trigger. Keep a local fallback. */
  EditorTools?: ComponentType<{ children: ReactNode }>;
  file: WorkspaceFileReadResult;
  cwd?: string;
  visitId: string;
  mode: "read" | "edit";
  dirty: boolean;
  saving: boolean;
  binarySession: BinaryEditSession | null;
  onDirtyChange: (dirty: boolean, editCount?: number) => void;
  onValidationErrorChange: (error: SeatedFileEditorValidationError | null) => void;
  onEditCapabilityChange: (cap: SeatedFileEditorCapability) => void;
  onStatusChange: (status: SeatedFileEditorStatus | null) => void;
  registerBeforeSaveValidate: (
    fn: (() => Promise<SeatedFileEditorValidationResult>) | null,
  ) => void;
  registerDiscardHandler: (fn: (() => Promise<void> | void) | null) => void;
  registerExportPdfHandler: (fn: (() => Promise<void> | void) | null) => void;
  onOpenDefault: () => void;
  onRequestModeChange: (mode: "read" | "edit") => void;
};

export type SeatedFileEditorComponent = ComponentType<SeatedFileEditorProps>;

export type SeatedFileEditorRegistration = Readonly<{
  id: string;
  pluginId?: string;
  title: string;
  extensions: readonly string[];
  binaryCapable: boolean;
  maxEditBytes: number;
  wholeScreen?: PluginFileEditorWholeScreenDeclaration;
  Component: SeatedFileEditorComponent;
}>;

/** An editor in a surface of its own. The file is only shown; this one is opened by a button beside it. */
export type FileOpener = Readonly<{
  id: string;
  pluginId: string;
  title: string;
  extensions: readonly string[];
  /** The largest file it takes, in bytes, if it says one. */
  largest?: number;
  /** Opens the surface and hands it the file, which is read when the surface takes it. */
  open(name: string, read: () => Promise<File>): boolean;
}>;

const openers = new Map<string, FileOpener>();
const registrationsById = new Map<string, SeatedFileEditorRegistration>();
const extensionIndex = new Map<string, string>();
const listeners = new Set<() => void>();
let registryVersion = 0;

function notify(): void {
  registryVersion += 1;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function normalizeFileEditorExtension(ext: string): string {
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

export function fileExtensionForPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const segments = path.split(/[\\/]/);
  const name = segments[segments.length - 1] ?? "";
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === name.length - 1) return null;
  return name.slice(dotIndex).toLowerCase();
}

function rebuildExtensionIndex(): void {
  extensionIndex.clear();
  for (const reg of registrationsById.values()) {
    for (const ext of reg.extensions) {
      if (ext) extensionIndex.set(ext, reg.id);
    }
  }
}

export function registerFileEditor(
  registration: SeatedFileEditorRegistration,
): () => void {
  const id = registration.id.trim();
  if (!id) {
    throw new Error("File editor registration requires a non-empty id.");
  }
  const normalizedExtensions = [
    ...new Set(
      registration.extensions
        .map(normalizeFileEditorExtension)
        .filter((ext) => ext.length > 1),
    ),
  ];
  if (normalizedExtensions.length === 0) {
    throw new Error(
      `File editor "${id}" must declare at least one file extension.`,
    );
  }
  const normalized: SeatedFileEditorRegistration = Object.freeze({
    ...registration,
    id,
    extensions: Object.freeze(normalizedExtensions),
  });
  registrationsById.set(id, normalized);
  rebuildExtensionIndex();
  notify();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (registrationsById.get(id) !== normalized) return;
    registrationsById.delete(id);
    rebuildExtensionIndex();
    notify();
  };
}

export function registerFileOpener(opener: FileOpener): () => void {
  openers.set(opener.id, opener);
  notify();
  return () => {
    if (openers.get(opener.id) !== opener) return;
    openers.delete(opener.id);
    notify();
  };
}

export function getFileOpenersForPath(path: string): readonly FileOpener[] {
  const extension = fileExtensionForPath(path);
  return extension ? [...openers.values()].filter((opener) => opener.extensions.includes(extension)) : [];
}

export function unregisterFileEditor(id: string): boolean {
  if (!registrationsById.delete(id)) return false;
  rebuildExtensionIndex();
  notify();
  return true;
}

export function listFileEditors(): readonly SeatedFileEditorRegistration[] {
  return [...registrationsById.values()];
}

export function getFileEditorForPath(
  path: string | null | undefined,
): SeatedFileEditorRegistration | null {
  const ext = fileExtensionForPath(path);
  if (!ext) return null;
  const id = extensionIndex.get(ext);
  if (!id) return null;
  const editor = registrationsById.get(id);
  if (editor?.pluginId && registeredExtensionIsDisabled(editor.pluginId)) return null;
  return editor ?? null;
}

export function subscribeFileEditors(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getFileEditorsVersion(): number {
  return registryVersion;
}

export function useFileEditorForPath(
  path: string | null | undefined,
): SeatedFileEditorRegistration | null {
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  useSyncExternalStore(
    subscribeFileEditors,
    getFileEditorsVersion,
    getFileEditorsVersion,
  );
  return getFileEditorForPath(path);
}

/** Tests only. */
export function resetFileEditorsForTest(): void {
  registrationsById.clear();
  extensionIndex.clear();
  openers.clear();
  notify();
}

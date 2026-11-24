import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import {
  createUserActionId,
  emitUserAction,
  runTrackedUserAction,
  surfaceUserActionError,
} from "@/stores/userActions";
import { toast as showToast } from "@/stores/toasts";
import { fileEditOpenFailureMessage, fileSaveFailureMessage } from "./fileSaveFailure";

/**
 * Which writer saves an edit. Chosen once, when the edit begins, and never
 * switched afterwards (not on a refusal, a timeout or a rebind):
 * - `session`: the bound native session's live file_manager, `edit_exact`
 *   with the action id as its PACT operation id;
 * - `workspace`: the session-independent workspace door, bound to the host,
 *   the selected file and the exact bytes opened in this visit.
 */
export type FileEditWriter = "session" | "workspace";

export type FileEditBinding =
  | {
      writer: "session";
      path: string;
      sessionId: string;
      baseContents: string;
      /** The pane visit (pane mount and bound session) this edit belongs to. */
      owner?: string | null;
    }
  | {
      writer: "workspace";
      path: string;
      grantId: string;
      /** The exact opened text, without any byte-order mark. */
      baseContents: string;
      /** The file starts with a UTF-8 BOM, kept by the door outside the text. */
      bom?: boolean;
      /** The Files visit the host admitted this edit in. */
      visitId?: string | null;
      /** The pane visit (pane mount and bound session) this edit belongs to. */
      owner?: string | null;
    };

export type OpenFileEdit = (file: WorkspaceFileReadResult) => Promise<FileEditBinding>;

/**
 * A save's result. `durability: "unknown"` means the text was published but
 * the system could not confirm it reached the disk: the edit ends, the
 * warning stays, and nothing retries it.
 */
export type SavedFileEdit = WorkspaceFileReadResult & { durability?: "unknown" };

export type SaveFileEdit = (
  binding: FileEditBinding,
  contents: string,
  actionId: string,
) => Promise<SavedFileEdit>;

/** Thrown by an opener when it cannot tell whether a native file_manager is bound. */
export const NATIVE_AUTHORITY_UNKNOWN = "native_unknown";

function factSessionId(binding: FileEditBinding): string | null {
  return binding.writer === "session" ? binding.sessionId : null;
}

function isNativeAuthorityUnknown(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error as Error & { code?: unknown }).code === NATIVE_AUTHORITY_UNKNOWN
  );
}

function withoutBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function useFileEditing({
  canEdit,
  file,
  openEdit,
  openWorkspaceEdit,
  saveFile,
  visit,
  owner,
}: {
  canEdit: boolean;
  file: WorkspaceFileReadResult | null;
  openEdit?: OpenFileEdit;
  /** Opens the workspace route only: used solely by an explicit user choice. */
  openWorkspaceEdit?: OpenFileEdit;
  saveFile?: SaveFileEdit;
  /** Changes on every new visit of a file, even of the same path. */
  visit?: number | string;
  /**
   * The current pane visit (pane mount and bound session). A binding made under
   * another owner is stale: its text is kept, but it is neither shown as the
   * editor, nor editable, nor sendable from here.
   */
  owner?: string | null;
}) {
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [binding, setBinding] = useState<FileEditBinding | null>(null);
  const [draft, setDraftState] = useState("");
  const [confirmingSave, setConfirmingSave] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openFailure, setOpenFailure] = useState<{ path: string; message: string } | null>(null);
  const [diskOffer, setDiskOffer] = useState<{ path: string; message: string } | null>(null);
  const actionIdRef = useRef<string | null>(null);
  const savePendingRef = useRef(false);
  const openingRef = useRef(false);
  // Every begin, reset and discard moves the edit generation; an async result
  // from an older generation or visit never publishes into the current edit.
  const editGenRef = useRef(0);
  const visitRef = useRef(visit);
  visitRef.current = visit;
  const filePath = file?.path ?? null;
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const baseContents = binding?.baseContents ?? "";
  // While editing is unavailable (a historical version is shown) the edit is
  // suspended, not discarded: its draft and error return with Current.
  const stale = Boolean(owner && binding?.owner && binding.owner !== owner);
  const staleRef = useRef(stale);
  staleRef.current = stale;
  const editing = Boolean(editingPath && editingPath === filePath && binding && canEdit && !stale);
  const staleDraft = Boolean(editingPath && editingPath === filePath && binding && stale);
  const dirty = editing && draft !== baseContents;

  // Unmounting retires every pending open, save outcome and writer choice.
  useEffect(() => {
    return () => {
      editGenRef.current += 1;
    };
  }, []);

  // Locked from Save file until the save settles: the confirmed text is the text.
  const setDraft = useCallback((next: string) => {
    if (savePendingRef.current) return;
    setDraftState(next);
  }, []);

  const reset = useCallback(() => {
    editGenRef.current += 1;
    actionIdRef.current = null;
    setEditingPath(null);
    setBinding(null);
    setDraftState("");
    setConfirmingSave(false);
    savePendingRef.current = false;
    setSavePending(false);
    setError(null);
  }, []);

  const emit = useCallback(
    (phase: "intent" | "cancelled", details?: Record<string, unknown>) => {
      if (!editingPath || !binding || !actionIdRef.current) return;
      emitUserAction({
        actionId: actionIdRef.current,
        action: "file.edit",
        area: "files",
        phase,
        sessionId: factSessionId(binding),
        target: { kind: "file", id: editingPath },
        details: { mode: binding.writer, ...details },
      });
    },
    [binding, editingPath],
  );

  const startEdit = useCallback(
    async (opener: OpenFileEdit | undefined, origin: "edit" | "disk-choice") => {
      if (
        !canEdit ||
        !file ||
        file.binary ||
        file.truncated ||
        !saveFile ||
        !opener ||
        openingRef.current ||
        savePendingRef.current ||
        editingPath
      ) {
        return;
      }
      const target = file;
      const gen = ++editGenRef.current;
      const visitAtStart = visitRef.current;
      openingRef.current = true;
      setOpening(true);
      setOpenFailure(null);
      setDiskOffer(null);
      let opened: FileEditBinding;
      try {
        opened = await opener(target);
      } catch (caught) {
        if (
          editGenRef.current !== gen ||
          visitRef.current !== visitAtStart ||
          filePathRef.current !== target.path
        ) {
          return;
        }
        if (isNativeAuthorityUnknown(caught) && origin === "edit" && openWorkspaceEdit) {
          // No writer is chosen silently: the user may choose the disk writer.
          setDiskOffer({ path: target.path, message: caught.message });
          return;
        }
        const message = fileEditOpenFailureMessage(target.path, caught);
        surfaceUserActionError(caught, {
          action: "file.edit.open",
          area: "files",
          details: { source: "file-viewer" },
          message: () => message,
          target: { kind: "file", id: target.path },
        });
        setOpenFailure({ path: target.path, message });
        return;
      } finally {
        openingRef.current = false;
        setOpening(false);
      }
      // Another edit, discard or visit happened while the door opened this one.
      if (
        editGenRef.current !== gen ||
        visitRef.current !== visitAtStart ||
        filePathRef.current !== target.path
      ) {
        return;
      }
      const actionId = createUserActionId();
      actionIdRef.current = actionId;
      setBinding(opened);
      setEditingPath(target.path);
      setDraftState(opened.baseContents);
      setConfirmingSave(false);
      setSavePending(false);
      setError(null);
      emitUserAction({
        actionId,
        action: "file.edit",
        area: "files",
        phase: "intent",
        sessionId: factSessionId(opened),
        target: { kind: "file", id: target.path },
        details: {
          source: "file-viewer",
          mode: opened.writer,
          ...(origin === "disk-choice" ? { trigger: "writer-choice" } : {}),
        },
      });
    },
    [canEdit, editingPath, file, openWorkspaceEdit, saveFile],
  );

  const begin = useCallback(() => startEdit(openEdit, "edit"), [openEdit, startEdit]);
  const editOnDisk = useCallback(
    () => startEdit(openWorkspaceEdit, "disk-choice"),
    [openWorkspaceEdit, startEdit],
  );

  const cancel = useCallback(
    (reason = "discarded") => {
      if (!editingPath || savePendingRef.current) return;
      emit("cancelled", { reason });
      reset();
    },
    [editingPath, emit, reset],
  );

  const requestSave = useCallback(
    (nextDraft?: string) => {
      if (!editing || !binding || savePendingRef.current) return;
      const contents = nextDraft ?? draft;
      if (nextDraft !== undefined) setDraftState(nextDraft);
      if (contents === baseContents) return;
      if (openingRef.current) {
        // A writer choice is in flight: it decides the attempt. Show the
        // confirmation only; "Save file" stays disabled until the choice settles.
        setConfirmingSave(true);
        return;
      }
      if (!actionIdRef.current) {
        const actionId = createUserActionId();
        actionIdRef.current = actionId;
        emitUserAction({
          actionId,
          action: "file.edit",
          area: "files",
          phase: "intent",
          sessionId: factSessionId(binding),
          target: { kind: "file", id: editingPath ?? "" },
          details: { source: "file-viewer", trigger: "retry", mode: binding.writer },
        });
      }
      setError(null);
      setConfirmingSave(true);
    },
    [baseContents, binding, draft, editing, editingPath],
  );

  const confirmSave = useCallback(async () => {
    if (
      !editingPath ||
      !binding ||
      !saveFile ||
      staleRef.current || // a binding from another pane owner is never dispatched
      savePendingRef.current ||
      openingRef.current || // a writer choice is in flight: one attempt at a time
      !actionIdRef.current ||
      draft === baseContents
    ) {
      return;
    }
    savePendingRef.current = true;
    setSavePending(true);
    setError(null);
    const gen = editGenRef.current;
    const visitAtStart = visitRef.current;
    const ownsUi = () => editGenRef.current === gen && visitRef.current === visitAtStart;
    const actionId = actionIdRef.current;
    // The succeeded fact reads these details after the save resolves, so a
    // published-but-unconfirmed outcome is recorded on the fact itself.
    const details: Record<string, unknown> = { source: "file-viewer", mode: binding.writer };
    // Always the binding chosen at begin: a failure keeps it, never switches it.
    const saved = await runTrackedUserAction(
      async () => {
        const result = await saveFile(binding, draft, actionId);
        if (result.durability === "unknown") details.status = "durability-unknown";
        return result;
      },
      {
        actionId,
        action: "file.edit",
        area: "files",
        details,
        message: fileSaveFailureMessage,
        sessionId: factSessionId(binding),
        // A late outcome never publishes into another edit or visit: neither
        // the inline error nor the global toast. Its fact still completes.
        toast: false,
        setError: (message) => {
          if (!ownsUi()) return;
          setError(message);
          showToast({ kind: "error", message });
        },
        target: { kind: "file", id: editingPath },
      },
    );
    if (editGenRef.current !== gen) return; // this save belongs to an edit that is gone
    if (saved) {
      reset();
      return;
    }
    actionIdRef.current = null;
    savePendingRef.current = false;
    setSavePending(false);
    setConfirmingSave(false);
  }, [baseContents, binding, draft, editingPath, reset, saveFile]);

  // A session draft whose save failed may move to the workspace writer only by
  // this explicit user choice: it opens the named file afresh, requires its
  // exact text (BOM apart) to still be the draft's baseline, starts a new
  // attempt and asks for a new confirmation. Nothing calls it on a refusal,
  // timeout or rebind, and a discard or a new visit drops its late result.
  const canChooseWorkspaceSave = Boolean(
    editing && binding?.writer === "session" && error && openWorkspaceEdit && !savePending,
  );
  const chooseWorkspaceSave = useCallback(async () => {
    if (
      !canChooseWorkspaceSave ||
      !binding ||
      !file ||
      !openWorkspaceEdit ||
      openingRef.current ||
      savePendingRef.current
    ) {
      return;
    }
    const target = file;
    const name = target.path.split(/[\\/]/).filter(Boolean).pop() ?? target.path;
    const gen = editGenRef.current;
    const visitAtStart = visitRef.current;
    const current = () =>
      editGenRef.current === gen &&
      visitRef.current === visitAtStart &&
      filePathRef.current === target.path;
    openingRef.current = true;
    setOpening(true);
    setError(null);
    let opened: FileEditBinding;
    try {
      opened = await openWorkspaceEdit(target);
    } catch (caught) {
      if (current()) {
        setConfirmingSave(false);
        setError(fileEditOpenFailureMessage(target.path, caught));
      }
      return;
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
    if (!current() || opened.writer !== "workspace") return;
    const sessionBase = opened.bom ? withoutBom(binding.baseContents) : binding.baseContents;
    if (opened.baseContents !== sessionBase) {
      setConfirmingSave(false);
      setError(
        `Could not switch to saving on disk: ${name} changed on disk since you started editing. Your text is still here.`,
      );
      return;
    }
    const actionId = createUserActionId();
    actionIdRef.current = actionId;
    setBinding(opened);
    if (opened.bom) setDraftState((text) => withoutBom(text));
    emitUserAction({
      actionId,
      action: "file.edit",
      area: "files",
      phase: "intent",
      sessionId: null,
      target: { kind: "file", id: target.path },
      details: { source: "file-viewer", trigger: "writer-choice", mode: opened.writer },
    });
    setConfirmingSave(true);
  }, [binding, canChooseWorkspaceSave, file, openWorkspaceEdit]);

  // Discard only when the file itself can no longer be edited here. A
  // historical version (canEdit false) suspends the edit instead.
  useEffect(() => {
    if (
      savePending ||
      !editingPath ||
      editingPath !== filePath ||
      (file && !file.binary && !file.truncated && saveFile && openEdit)
    ) {
      return;
    }
    emit("cancelled", { reason: "editing-unavailable" });
    reset();
  }, [editingPath, emit, file, filePath, openEdit, reset, saveFile, savePending]);

  const openError =
    openFailure && openFailure.path === filePath && !editingPath ? openFailure.message : null;
  const diskChoice =
    diskOffer && diskOffer.path === filePath && !editingPath ? diskOffer.message : null;

  return useMemo(
    () => ({
      begin,
      cancel,
      cancelSaveConfirmation: () => setConfirmingSave(false),
      canChooseWorkspaceSave,
      chooseWorkspaceSave,
      confirmSave,
      confirmingSave,
      diskChoice,
      dismissDiskChoice: () => setDiskOffer(null),
      dirty,
      draft,
      editOnDisk,
      editing,
      error,
      hasPendingEdit: Boolean(editingPath),
      openError,
      staleDraft,
      opening,
      pendingPath: editingPath,
      requestSave,
      savePending,
      setDraft,
      writer: binding?.writer ?? null,
    }),
    [
      begin,
      binding,
      cancel,
      canChooseWorkspaceSave,
      chooseWorkspaceSave,
      confirmSave,
      confirmingSave,
      diskChoice,
      dirty,
      draft,
      editOnDisk,
      editing,
      error,
      editingPath,
      openError,
      opening,
      requestSave,
      savePending,
      setDraft,
      staleDraft,
    ],
  );
}

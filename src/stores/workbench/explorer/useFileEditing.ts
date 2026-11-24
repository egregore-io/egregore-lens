import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import {
  createUserActionId,
  emitUserAction,
  runTrackedUserAction,
  surfaceUserActionError,
} from "@/stores/userActions";
import { fileEditOpenFailureMessage, fileSaveFailureMessage } from "./fileSaveFailure";

/**
 * Which writer saves an edit. Chosen once, when the edit begins, and never
 * switched afterwards (not on a refusal, a timeout or a rebind):
 * - `session`: the bound native session's live file_manager, `edit_exact`
 *   with the action id as its PACT operation id;
 * - `workspace`: the session-independent workspace door, bound to the host,
 *   the canonical file and the exact bytes opened.
 */
export type FileEditWriter = "session" | "workspace";

export type FileEditBinding =
  | { writer: "session"; path: string; sessionId: string; baseContents: string }
  | { writer: "workspace"; path: string; grantId: string; baseContents: string };

export type OpenFileEdit = (file: WorkspaceFileReadResult) => Promise<FileEditBinding>;

export type SaveFileEdit = (
  binding: FileEditBinding,
  contents: string,
  actionId: string,
) => Promise<WorkspaceFileReadResult>;

function factSessionId(binding: FileEditBinding): string | null {
  return binding.writer === "session" ? binding.sessionId : null;
}

export function useFileEditing({
  canEdit,
  file,
  openEdit,
  openWorkspaceEdit,
  saveFile,
}: {
  canEdit: boolean;
  file: WorkspaceFileReadResult | null;
  openEdit?: OpenFileEdit;
  /** Opens the workspace route only; used solely by the explicit user choice. */
  openWorkspaceEdit?: OpenFileEdit;
  saveFile?: SaveFileEdit;
}) {
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [binding, setBinding] = useState<FileEditBinding | null>(null);
  const [draft, setDraft] = useState("");
  const [confirmingSave, setConfirmingSave] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openFailure, setOpenFailure] = useState<{ path: string; message: string } | null>(null);
  const actionIdRef = useRef<string | null>(null);
  const savePendingRef = useRef(false);
  const openingRef = useRef(false);
  const filePath = file?.path ?? null;
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const baseContents = binding?.baseContents ?? "";
  const editing = Boolean(editingPath && editingPath === filePath && binding);
  const dirty = editing && draft !== baseContents;

  const reset = useCallback(() => {
    actionIdRef.current = null;
    setEditingPath(null);
    setBinding(null);
    setDraft("");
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

  const begin = useCallback(async () => {
    if (
      !canEdit ||
      !file ||
      file.binary ||
      file.truncated ||
      !saveFile ||
      !openEdit ||
      openingRef.current
    ) {
      return;
    }
    const target = file;
    openingRef.current = true;
    setOpening(true);
    setOpenFailure(null);
    let opened: FileEditBinding;
    try {
      opened = await openEdit(target);
    } catch (caught) {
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
    // The user moved to another file while the door opened this one.
    if (filePathRef.current !== target.path) return;
    const actionId = createUserActionId();
    actionIdRef.current = actionId;
    setBinding(opened);
    setEditingPath(target.path);
    setDraft(opened.baseContents);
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
      details: { source: "file-viewer", mode: opened.writer },
    });
  }, [canEdit, file, openEdit, saveFile]);

  const cancel = useCallback(
    (reason = "discarded") => {
      if (!editingPath) return;
      emit("cancelled", { reason });
      reset();
    },
    [editingPath, emit, reset],
  );

  const requestSave = useCallback(
    (nextDraft?: string) => {
      if (!editing || !binding) return;
      const contents = nextDraft ?? draft;
      if (nextDraft !== undefined) setDraft(nextDraft);
      if (contents === baseContents) return;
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
      savePendingRef.current ||
      draft === baseContents
    ) {
      return;
    }
    savePendingRef.current = true;
    setSavePending(true);
    setError(null);
    const actionId = actionIdRef.current ?? createUserActionId();
    actionIdRef.current = actionId;
    // Always the binding chosen at begin: a failure keeps it, never switches it.
    const saved = await runTrackedUserAction(
      () => saveFile(binding, draft, actionId),
      {
        actionId,
        action: "file.edit",
        area: "files",
        details: { source: "file-viewer", mode: binding.writer },
        message: fileSaveFailureMessage,
        sessionId: factSessionId(binding),
        setError,
        target: { kind: "file", id: editingPath },
      },
    );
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
  // exact text to still be the draft's baseline, starts a new attempt and asks
  // for a new confirmation. Nothing calls it on a refusal, timeout or rebind.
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
    openingRef.current = true;
    setOpening(true);
    setError(null);
    let opened: FileEditBinding;
    try {
      opened = await openWorkspaceEdit(target);
    } catch (caught) {
      setError(fileEditOpenFailureMessage(target.path, caught));
      return;
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
    if (opened.writer !== "workspace" || filePathRef.current !== target.path) return;
    if (opened.baseContents !== binding.baseContents) {
      setError(
        `Could not switch to saving on disk: ${name} changed on disk since you started editing. Your text is still here.`,
      );
      return;
    }
    const actionId = createUserActionId();
    actionIdRef.current = actionId;
    setBinding(opened);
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

  useEffect(() => {
    if (
      !editingPath ||
      editingPath !== filePath ||
      (canEdit && file && !file.binary && !file.truncated && saveFile && openEdit)
    ) {
      return;
    }
    emit("cancelled", { reason: "editing-unavailable" });
    reset();
  }, [canEdit, editingPath, emit, file, filePath, openEdit, reset, saveFile]);

  const openError =
    openFailure && openFailure.path === filePath && !editingPath ? openFailure.message : null;

  return useMemo(
    () => ({
      begin,
      cancel,
      cancelSaveConfirmation: () => setConfirmingSave(false),
      canChooseWorkspaceSave,
      chooseWorkspaceSave,
      confirmSave,
      confirmingSave,
      dirty,
      draft,
      editing,
      error,
      hasPendingEdit: Boolean(editingPath),
      openError,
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
      dirty,
      draft,
      editing,
      error,
      editingPath,
      openError,
      opening,
      requestSave,
      savePending,
    ],
  );
}

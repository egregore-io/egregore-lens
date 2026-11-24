import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import {
  createUserActionId,
  emitUserAction,
  runTrackedUserAction,
} from "@/stores/userActions";
import { fileSaveFailureMessage } from "./fileSaveFailure";

export type SaveWorkspaceFile = (
  path: string,
  contents: string,
  expectedContents: string,
  actionId: string,
) => Promise<WorkspaceFileReadResult>;

export function useFileEditing({
  canEdit,
  file,
  saveFile,
  sessionId,
}: {
  canEdit: boolean;
  file: WorkspaceFileReadResult | null;
  saveFile?: SaveWorkspaceFile;
  sessionId?: string | null;
}) {
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [baseContents, setBaseContents] = useState("");
  const [draft, setDraft] = useState("");
  const [confirmingSave, setConfirmingSave] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actionIdRef = useRef<string | null>(null);
  const savePendingRef = useRef(false);
  const filePath = file?.path ?? null;
  const editing = Boolean(editingPath && editingPath === filePath);
  const dirty = editing && draft !== baseContents;

  const reset = useCallback(() => {
    actionIdRef.current = null;
    setEditingPath(null);
    setBaseContents("");
    setDraft("");
    setConfirmingSave(false);
    savePendingRef.current = false;
    setSavePending(false);
    setError(null);
  }, []);

  const emit = useCallback(
    (phase: "intent" | "cancelled", details?: Record<string, unknown>) => {
      if (!editingPath || !actionIdRef.current) return;
      emitUserAction({
        actionId: actionIdRef.current,
        action: "file.edit",
        area: "files",
        phase,
        sessionId,
        target: { kind: "file", id: editingPath },
        details,
      });
    },
    [editingPath, sessionId],
  );

  const begin = useCallback(() => {
    if (!canEdit || !file || file.binary || file.truncated || !saveFile) return;
    const actionId = createUserActionId();
    actionIdRef.current = actionId;
    setEditingPath(file.path);
    setBaseContents(file.contents);
    setDraft(file.contents);
    setConfirmingSave(false);
    setSavePending(false);
    setError(null);
    emitUserAction({
      actionId,
      action: "file.edit",
      area: "files",
      phase: "intent",
      sessionId,
      target: { kind: "file", id: file.path },
      details: { source: "file-viewer" },
    });
  }, [canEdit, file, saveFile, sessionId]);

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
      if (!editing) return;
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
          sessionId,
          target: { kind: "file", id: editingPath ?? "" },
          details: { source: "file-viewer", trigger: "retry" },
        });
      }
      setError(null);
      setConfirmingSave(true);
    },
    [baseContents, draft, editing, editingPath, sessionId],
  );

  const confirmSave = useCallback(async () => {
    if (
      !editingPath ||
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
    const saved = await runTrackedUserAction(
      () => saveFile(editingPath, draft, baseContents, actionId),
      {
        actionId,
        action: "file.edit",
        area: "files",
        details: { source: "file-viewer" },
        message: fileSaveFailureMessage,
        sessionId,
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
  }, [baseContents, draft, editingPath, reset, saveFile, sessionId]);

  useEffect(() => {
    if (
      !editingPath ||
      editingPath !== filePath ||
      (canEdit && file && !file.binary && !file.truncated && saveFile)
    ) {
      return;
    }
    emit("cancelled", { reason: "editing-unavailable" });
    reset();
  }, [canEdit, editingPath, emit, file, reset, saveFile]);

  return useMemo(
    () => ({
      begin,
      cancel,
      cancelSaveConfirmation: () => setConfirmingSave(false),
      confirmSave,
      confirmingSave,
      dirty,
      draft,
      editing,
      error,
      hasPendingEdit: Boolean(editingPath),
      pendingPath: editingPath,
      requestSave,
      savePending,
      setDraft,
    }),
    [
      begin,
      cancel,
      confirmSave,
      confirmingSave,
      dirty,
      draft,
      editing,
      error,
      editingPath,
      requestSave,
      savePending,
    ],
  );
}

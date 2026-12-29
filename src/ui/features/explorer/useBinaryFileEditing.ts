import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type {
  WorkspaceStagedBinaryFileEditBeginResult,
  WorkspaceBinaryFileEditDiscardResult,
  WorkspaceFileEditSaveResult,
} from "@/runtime/types/workspace";
import { createUserActionId, surfaceUserActionError } from "@/stores/userActions";
import { toast as showToast } from "@/stores/toasts";
import {
  clearRelocatedBinaryEditSnapshot,
  isRelocatedSnapshotValidForSession,
  isSurfacePreserving,
  peekRelocatedBinaryEditSnapshot,
  saveRelocatedBinaryEditSnapshot,
} from "@/stores/workbench/explorer/previewPlacement";
import type {
  BinaryEditSession,
  SeatedFileEditorRegistration,
  SeatedFileEditorValidationError,
  SeatedFileEditorValidationResult,
} from "./fileEditorRegistry";

export type BeginBinaryFileEdit = (
  path: string,
  visitId: string | null,
) => Promise<WorkspaceStagedBinaryFileEditBeginResult>;

export type SaveBinaryFileEdit = (input: {
  grantId: string;
  path: string;
  stagedPath: string;
  actionId: string;
  visitId: string | null;
}) => Promise<WorkspaceFileEditSaveResult>;

export type DiscardBinaryFileEdit = (
  grantId: string,
  visitId?: string | null,
) => Promise<WorkspaceBinaryFileEditDiscardResult>;

export type BinarySaveOutcome = "saved" | "uncertain" | "failed" | "invalid" | "skipped";

function basenameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message.trim();
  if (typeof cause === "string" && cause.trim()) return cause.trim();
  return fallback;
}

export function useBinaryFileEditing({
  surfaceId,
  sessionId,
  file,
  seatedEditor,
  canEdit,
  visitId,
  fileVisit,
  onBeginBinaryFileEdit,
  onSaveBinaryFileEdit,
  onDiscardBinaryFileEdit,
  onBinaryFileSaved,
}: {
  surfaceId?: string | null;
  sessionId?: string | null;
  file: WorkspaceFileReadResult | null;
  seatedEditor: SeatedFileEditorRegistration | null;
  canEdit: boolean;
  visitId: string;
  fileVisit?: number;
  onBeginBinaryFileEdit?: BeginBinaryFileEdit;
  onSaveBinaryFileEdit?: SaveBinaryFileEdit;
  onDiscardBinaryFileEdit?: DiscardBinaryFileEdit;
  onBinaryFileSaved?: (path: string) => Promise<WorkspaceFileReadResult | void>;
}) {
  const initialRelocatedRef = useRef(
    (() => {
      if (!surfaceId || !isSurfacePreserving(surfaceId)) return null;
      const candidate = peekRelocatedBinaryEditSnapshot(surfaceId);
      if (!candidate) return null;
      if (!isRelocatedSnapshotValidForSession(candidate.sessionId, sessionId)) {
        clearRelocatedBinaryEditSnapshot(surfaceId);
        return null;
      }
      return candidate;
    })(),
  );
  const initial = initialRelocatedRef.current;

  const [editingPath, setEditingPath] = useState<string | null>(() => initial?.path ?? null);
  const [binarySession, setBinarySession] = useState<BinaryEditSession | null>(() =>
    initial
      ? {
          grantId: initial.grantId,
          stagedPath: initial.stagedPath,
          sha256: initial.sha256,
          sizeBytes: initial.sizeBytes,
        }
      : null,
  );
  const [sessionVisitId, setSessionVisitId] = useState<string | null>(
    () => initial?.visitId ?? null,
  );
  const [dirty, setDirty] = useState(() => initial?.dirty ?? false);
  const [editCount, setEditCount] = useState(() => initial?.editCount ?? 0);
  const [opening, setOpening] = useState(false);
  const [validating, setValidating] = useState(false);
  const [confirmingSave, setConfirmingSave] = useState(
    () => initial?.confirmingSave ?? false,
  );
  const [savePending, setSavePending] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(() => initial?.saveError ?? null);
  const [validationError, setValidationError] =
    useState<SeatedFileEditorValidationError | null>(
      () => initial?.validationError ?? null,
    );
  const [validatedClean, setValidatedClean] = useState(false);
  const [attemptId, setAttemptId] = useState(0);

  const beforeSaveValidateRef = useRef<
    (() => Promise<SeatedFileEditorValidationResult>) | null
  >(null);
  const discardHandlerRef = useRef<(() => Promise<void> | void) | null>(null);

  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const dirtyRevisionRef = useRef(0);
  const validatedRevisionRef = useRef<number | null>(null);
  const surfaceIdRef = useRef(surfaceId ?? null);
  surfaceIdRef.current = surfaceId ?? null;
  const filePathRef = useRef(file?.path ?? null);
  filePathRef.current = file?.path ?? null;
  const visitIdRef = useRef(visitId);
  visitIdRef.current = visitId;
  const fileVisitRef = useRef(fileVisit);
  fileVisitRef.current = fileVisit;
  const onDiscardRef = useRef(onDiscardBinaryFileEdit);
  onDiscardRef.current = onDiscardBinaryFileEdit;
  const discardedGrantIdsRef = useRef<Set<string>>(new Set());

  const stateRef = useRef({
    editingPath,
    binarySession,
    sessionVisitId,
    dirty,
    editCount,
    confirmingSave,
    validationError,
    saveError,
    opening,
    validating,
    savePending,
    validatedClean,
  });
  stateRef.current = {
    editingPath,
    binarySession,
    sessionVisitId,
    dirty,
    editCount,
    confirmingSave,
    validationError,
    saveError,
    opening,
    validating,
    savePending,
    validatedClean,
  };

  const filePath = file?.path ?? null;
  const isBinarySeat = Boolean(seatedEditor?.binaryCapable);
  const editing = Boolean(
    isBinarySeat &&
      canEdit &&
      filePath &&
      editingPath === filePath &&
      binarySession !== null,
  );

  const discardGrantBestEffort = useCallback(
    (grantId: string, grantVisitId: string | null) => {
      const discarder = onDiscardRef.current;
      if (!discarder || !grantId || discardedGrantIdsRef.current.has(grantId)) return;
      discardedGrantIdsRef.current.add(grantId);
      try {
        void Promise.resolve(discarder(grantId, grantVisitId)).catch(() => undefined);
      } catch {
        // Ignore synchronous discard failures during cleanup.
      }
    },
    [],
  );

  const clearLocalEditState = useCallback(() => {
    validatedRevisionRef.current = null;
    dirtyRevisionRef.current += 1;
    stateRef.current = {
      ...stateRef.current,
      editingPath: null,
      binarySession: null,
      sessionVisitId: null,
      dirty: false,
      editCount: 0,
      confirmingSave: false,
      validating: false,
      savePending: false,
      saveError: null,
      validationError: null,
      validatedClean: false,
    };
    setEditingPath(null);
    setBinarySession(null);
    setSessionVisitId(null);
    setDirty(false);
    setEditCount(0);
    setConfirmingSave(false);
    setValidating(false);
    setSavePending(false);
    setSaveError(null);
    setValidationError(null);
    setValidatedClean(false);
  }, []);

  // Keep the host-owned relocation snapshot continuously up to date for this
  // surfaceId so a sibling-tree remount (e.g. right -> main where the new mount
  // renders BEFORE the old mount's unmount cleanup runs) immediately reads the
  // exact live binary session, dirty state, and edit count on first render.
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  useEffect(() => {
    if (!surfaceId) return;
    if (editingPath && binarySession) {
      const activeGrantId = binarySession.grantId;
      const activeVisitId = sessionVisitId ?? visitId;
      saveRelocatedBinaryEditSnapshot(surfaceId, {
        path: editingPath,
        visitId: activeVisitId,
        grantId: activeGrantId,
        stagedPath: binarySession.stagedPath,
        sha256: binarySession.sha256,
        sizeBytes: binarySession.sizeBytes,
        dirty,
        editCount,
        confirmingSave,
        validationError,
        saveError,
        sessionId,
        onDiscard: () => {
          discardGrantBestEffort(activeGrantId, activeVisitId);
          if (mountedRef.current && stateRef.current.binarySession?.grantId === activeGrantId) {
            clearLocalEditState();
          }
        },
      });
    } else if (!isSurfacePreserving(surfaceId)) {
      clearRelocatedBinaryEditSnapshot(surfaceId);
    }
  }, [
    binarySession,
    confirmingSave,
    dirty,
    discardGrantBestEffort,
    editCount,
    editingPath,
    saveError,
    sessionId,
    sessionVisitId,
    surfaceId,
    validationError,
    visitId,
  ]);

  // On unmount: preserve state intact if relocating across layout regions or
  // suspended in a background tab; otherwise deterministically discard the
  // active binary grant so zero staging files leak.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      const current = stateRef.current;
      const sid = surfaceIdRef.current;
      if (sid && isSurfacePreserving(sid)) {
        if (current.editingPath && current.binarySession) {
          const activeGrantId = current.binarySession.grantId;
          const activeVisitId = current.sessionVisitId ?? visitIdRef.current;
          saveRelocatedBinaryEditSnapshot(sid, {
            path: current.editingPath,
            visitId: activeVisitId,
            grantId: activeGrantId,
            stagedPath: current.binarySession.stagedPath,
            sha256: current.binarySession.sha256,
            sizeBytes: current.binarySession.sizeBytes,
            dirty: current.dirty,
            editCount: current.editCount,
            confirmingSave: current.confirmingSave,
            validationError: current.validationError,
            saveError: current.saveError,
            sessionId: sessionIdRef.current,
            onDiscard: () => discardGrantBestEffort(activeGrantId, activeVisitId),
          });
        }
        return;
      }
      if (sid) clearRelocatedBinaryEditSnapshot(sid);
      if (current.binarySession) {
        discardGrantBestEffort(
          current.binarySession.grantId,
          current.sessionVisitId ?? visitIdRef.current,
        );
      }
    };
  }, [discardGrantBestEffort]);

  // If the shown file or fileVisit changes away from the active binary edit
  // (e.g., tab switch, file close, or visit reset), retire in-flight opens and
  // discard any active grant cleanly.
  const prevTargetRef = useRef<{ path: string | null; fileVisit: number | undefined }>({
    path: filePath,
    fileVisit,
  });
  useEffect(() => {
    const prev = prevTargetRef.current;
    const pathChanged = prev.path !== filePath;
    const visitChanged =
      prev.fileVisit !== undefined &&
      fileVisit !== undefined &&
      prev.fileVisit !== fileVisit;
    prevTargetRef.current = { path: filePath, fileVisit };
    if (!pathChanged && !visitChanged) return;

    epochRef.current += 1;
    setOpening(false);
    setOpenError(null);
    const current = stateRef.current;
    if (
      current.binarySession &&
      (pathChanged || (visitChanged && current.editingPath === prev.path))
    ) {
      discardGrantBestEffort(
        current.binarySession.grantId,
        current.sessionVisitId ?? visitIdRef.current,
      );
      clearLocalEditState();
    }
  }, [clearLocalEditState, discardGrantBestEffort, filePath, fileVisit]);

  const registerBeforeSaveValidate = useCallback(
    (fn: (() => Promise<SeatedFileEditorValidationResult>) | null) => {
      beforeSaveValidateRef.current = fn;
    },
    [],
  );

  const registerDiscardHandler = useCallback(
    (fn: (() => Promise<void> | void) | null) => {
      discardHandlerRef.current = fn;
    },
    [],
  );

  const handleDirtyChange = useCallback((nextDirty: boolean, nextCount?: number) => {
    const normalizedCount =
      typeof nextCount === "number" && Number.isFinite(nextCount)
        ? Math.max(0, Math.floor(nextCount))
        : nextDirty
          ? stateRef.current.editCount > 0
            ? stateRef.current.editCount
            : 1
          : 0;
    const countChanged = normalizedCount !== stateRef.current.editCount;
    if (nextDirty || countChanged) {
      dirtyRevisionRef.current += 1;
    }
    stateRef.current.dirty = nextDirty;
    stateRef.current.editCount = normalizedCount;
    setDirty(nextDirty);
    setEditCount(normalizedCount);
    if (nextDirty) {
      validatedRevisionRef.current = null;
      stateRef.current.validatedClean = false;
      stateRef.current.confirmingSave = false;
      stateRef.current.validationError = null;
      stateRef.current.saveError = null;
      setValidationError(null);
      setSaveError(null);
      setValidatedClean(false);
      setConfirmingSave(false);
    } else if (countChanged) {
      validatedRevisionRef.current = null;
      stateRef.current.validatedClean = false;
      stateRef.current.confirmingSave = false;
      setValidatedClean(false);
      setConfirmingSave(false);
    }
  }, []);

  const handleValidationErrorChange = useCallback(
    (err: SeatedFileEditorValidationError | null) => {
      stateRef.current.validationError = err;
      setValidationError(err);
      if (err) {
        validatedRevisionRef.current = null;
        stateRef.current.confirmingSave = false;
        stateRef.current.validatedClean = false;
        setConfirmingSave(false);
        setValidatedClean(false);
      }
    },
    [],
  );

  const begin = useCallback(async (): Promise<boolean> => {
    if (
      !canEdit ||
      !file ||
      !seatedEditor?.binaryCapable ||
      !onBeginBinaryFileEdit ||
      stateRef.current.opening ||
      stateRef.current.savePending ||
      stateRef.current.validating ||
      (stateRef.current.editingPath === file.path && stateRef.current.binarySession !== null)
    ) {
      return false;
    }
    if (
      typeof file.size_bytes === "number" &&
      seatedEditor.maxEditBytes > 0 &&
      file.size_bytes > seatedEditor.maxEditBytes
    ) {
      const limitMiB = Math.round(seatedEditor.maxEditBytes / (1024 * 1024));
      setOpenError(`File exceeds the ${limitMiB} MiB binary edit limit.`);
      return false;
    }

    const epoch = ++epochRef.current;
    const targetPath = file.path;
    const capturedVisitId = visitIdRef.current;
    const capturedFileVisit = fileVisitRef.current;

    validatedRevisionRef.current = null;
    dirtyRevisionRef.current += 1;
    stateRef.current.opening = true;
    stateRef.current.saveError = null;
    stateRef.current.validationError = null;
    stateRef.current.validatedClean = false;
    stateRef.current.confirmingSave = false;
    setOpening(true);
    setOpenError(null);
    setSaveError(null);
    setValidationError(null);
    setValidatedClean(false);
    setConfirmingSave(false);

    let result: WorkspaceStagedBinaryFileEditBeginResult;
    try {
      result = await onBeginBinaryFileEdit(targetPath, capturedVisitId);
    } catch (cause) {
      const stillCurrent =
        mountedRef.current &&
        epochRef.current === epoch &&
        filePathRef.current === targetPath &&
        fileVisitRef.current === capturedFileVisit;
      if (stillCurrent) {
        stateRef.current.opening = false;
        setOpening(false);
        setOpenError(errorMessage(cause, "Could not open file for editing."));
      }
      return false;
    }

    const stillCurrent =
      mountedRef.current &&
      epochRef.current === epoch &&
      filePathRef.current === targetPath &&
      visitIdRef.current === capturedVisitId &&
      fileVisitRef.current === capturedFileVisit;

    if (!stillCurrent) {
      // Stale open result (tab switched, toggled back to Read, or unmounted):
      // deterministically discard the orphaned grant so staging never leaks.
      if (result.editable && result.grant_id) {
        discardGrantBestEffort(result.grant_id, capturedVisitId);
      }
      return false;
    }

    stateRef.current.opening = false;
    setOpening(false);
    if (!result.editable || !result.grant_id || !result.staged_path) {
      setOpenError(result.reason ?? "This file cannot be edited here.");
      return false;
    }

    const session: BinaryEditSession = Object.freeze({
      grantId: result.grant_id,
      stagedPath: result.staged_path,
      sha256: result.sha256 ?? null,
      sizeBytes: result.size_bytes ?? null,
    });
    validatedRevisionRef.current = null;
    dirtyRevisionRef.current += 1;
    stateRef.current = {
      ...stateRef.current,
      editingPath: targetPath,
      binarySession: session,
      sessionVisitId: capturedVisitId,
      dirty: false,
      editCount: 0,
      confirmingSave: false,
      savePending: false,
      saveError: null,
      validationError: null,
      validatedClean: false,
    };
    setAttemptId(epoch);
    setEditingPath(targetPath);
    setBinarySession(session);
    setSessionVisitId(capturedVisitId);
    setDirty(false);
    setEditCount(0);
    setConfirmingSave(false);
    setSavePending(false);
    setSaveError(null);
    setValidationError(null);
    setValidatedClean(false);
    return true;
  }, [
    canEdit,
    discardGrantBestEffort,
    file,
    onBeginBinaryFileEdit,
    seatedEditor,
  ]);

  const discard = useCallback(async () => {
    if (stateRef.current.savePending) return;
    epochRef.current += 1;
    validatedRevisionRef.current = null;
    dirtyRevisionRef.current += 1;
    const current = stateRef.current;
    const wasDirty = current.dirty;
    try {
      await discardHandlerRef.current?.();
    } catch {
      // Best-effort plugin cleanup; always discard host grant below.
    }
    if (current.binarySession) {
      discardGrantBestEffort(
        current.binarySession.grantId,
        current.sessionVisitId ?? visitIdRef.current,
      );
    }
    if (!mountedRef.current) return;
    stateRef.current.opening = false;
    setOpening(false);
    clearLocalEditState();
    if (wasDirty) {
      showToast({ kind: "info", message: "Restored last saved version" });
    }
  }, [clearLocalEditState, discardGrantBestEffort]);

  const runBeforeSaveValidation = useCallback(async (): Promise<boolean> => {
    const validator = beforeSaveValidateRef.current;
    if (!validator) {
      validatedRevisionRef.current = dirtyRevisionRef.current;
      stateRef.current.validationError = null;
      stateRef.current.validatedClean = false;
      setValidationError(null);
      setValidatedClean(false);
      return true;
    }
    const epoch = epochRef.current;
    const targetPath = stateRef.current.editingPath;
    const revBefore = dirtyRevisionRef.current;
    stateRef.current.validating = true;
    stateRef.current.validationError = null;
    stateRef.current.saveError = null;
    setValidating(true);
    setValidationError(null);
    setSaveError(null);
    try {
      const outcome = await validator();
      if (
        !mountedRef.current ||
        epochRef.current !== epoch ||
        stateRef.current.editingPath !== targetPath
      ) {
        return false;
      }
      stateRef.current.validating = false;
      setValidating(false);
      if (!outcome.valid) {
        const errors = Array.isArray(outcome.errors) ? outcome.errors : [];
        const detail =
          errors.length > 0
            ? errors.join(" · ")
            : "Validation failed — original file untouched";
        const nextErr = {
          title: "officecli validate failed",
          message: detail,
          errors,
        };
        validatedRevisionRef.current = null;
        stateRef.current.validationError = nextErr;
        stateRef.current.confirmingSave = false;
        stateRef.current.validatedClean = false;
        setValidationError(nextErr);
        setConfirmingSave(false);
        setValidatedClean(false);
        return false;
      }
      if (dirtyRevisionRef.current !== revBefore) {
        validatedRevisionRef.current = null;
        stateRef.current.confirmingSave = false;
        stateRef.current.validatedClean = false;
        setConfirmingSave(false);
        setValidatedClean(false);
        return false;
      }
      validatedRevisionRef.current = revBefore;
      stateRef.current.validationError = null;
      stateRef.current.validatedClean = true;
      setValidationError(null);
      setValidatedClean(true);
      return true;
    } catch (cause) {
      if (
        !mountedRef.current ||
        epochRef.current !== epoch ||
        stateRef.current.editingPath !== targetPath
      ) {
        return false;
      }
      stateRef.current.validating = false;
      setValidating(false);
      const nextErr = {
        title: "officecli validate failed",
        message: errorMessage(cause, "Validation error — original file untouched"),
      };
      validatedRevisionRef.current = null;
      stateRef.current.validationError = nextErr;
      stateRef.current.confirmingSave = false;
      stateRef.current.validatedClean = false;
      setValidationError(nextErr);
      setConfirmingSave(false);
      setValidatedClean(false);
      return false;
    }
  }, []);

  const requestSave = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (
      !current.editingPath ||
      !current.binarySession ||
      !current.dirty ||
      current.savePending ||
      current.opening ||
      current.validating
    ) {
      return false;
    }
    const valid = await runBeforeSaveValidation();
    if (!valid || !mountedRef.current) return false;
    if (
      beforeSaveValidateRef.current &&
      (validatedRevisionRef.current === null ||
        validatedRevisionRef.current !== dirtyRevisionRef.current)
    ) {
      stateRef.current.confirmingSave = false;
      setConfirmingSave(false);
      return false;
    }
    stateRef.current.confirmingSave = true;
    setConfirmingSave(true);
    return true;
  }, [runBeforeSaveValidation]);

  const retryValidate = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (
      !current.editingPath ||
      !current.binarySession ||
      current.savePending ||
      current.opening ||
      current.validating
    ) {
      return false;
    }
    const valid = await runBeforeSaveValidation();
    if (!valid || !mountedRef.current) return false;
    if (
      beforeSaveValidateRef.current &&
      (validatedRevisionRef.current === null ||
        validatedRevisionRef.current !== dirtyRevisionRef.current)
    ) {
      stateRef.current.confirmingSave = false;
      setConfirmingSave(false);
      return false;
    }
    stateRef.current.confirmingSave = true;
    setConfirmingSave(true);
    return true;
  }, [runBeforeSaveValidation]);

  const cancelSaveConfirmation = useCallback(() => {
    stateRef.current.confirmingSave = false;
    setConfirmingSave(false);
  }, []);

  const commitBinarySave = useCallback(
    async ({
      keepEditing,
      validateFirst,
    }: {
      keepEditing: boolean;
      validateFirst: boolean;
    }): Promise<BinarySaveOutcome> => {
      const current = stateRef.current;
      if (
        !current.editingPath ||
        !current.binarySession ||
        !onSaveBinaryFileEdit ||
        current.savePending ||
        current.opening ||
        current.validating
      ) {
        return "skipped";
      }
      const validationStale =
        validatedRevisionRef.current === null ||
        validatedRevisionRef.current !== dirtyRevisionRef.current ||
        !stateRef.current.validatedClean;
      if (validateFirst || validationStale) {
        const valid = await runBeforeSaveValidation();
        if (!valid) {
          stateRef.current.confirmingSave = false;
          setConfirmingSave(false);
          return "invalid";
        }
      }

      if (
        validatedRevisionRef.current === null ||
        validatedRevisionRef.current !== dirtyRevisionRef.current
      ) {
        validatedRevisionRef.current = null;
        stateRef.current.confirmingSave = false;
        stateRef.current.validatedClean = false;
        setConfirmingSave(false);
        setValidatedClean(false);
        return "invalid";
      }

      const latest = stateRef.current;
      if (!latest.editingPath || !latest.binarySession) {
        return "skipped";
      }

      const targetPath = latest.editingPath;
      const session = latest.binarySession;
      const grantVisitId = latest.sessionVisitId ?? visitIdRef.current;
      const epoch = epochRef.current;
      const actionId = createUserActionId();

      stateRef.current.savePending = true;
      stateRef.current.saveError = null;
      setSavePending(true);
      setSaveError(null);

      let result: WorkspaceFileEditSaveResult;
      try {
        result = await onSaveBinaryFileEdit({
          grantId: session.grantId,
          path: targetPath,
          stagedPath: session.stagedPath,
          actionId,
          visitId: grantVisitId,
        });
      } catch (cause) {
        if (!mountedRef.current || epochRef.current !== epoch) return "skipped";
        const message = errorMessage(
          cause,
          `Could not save ${basenameOf(targetPath)}. Your edits are still staged.`,
        );
        validatedRevisionRef.current = null;
        stateRef.current.savePending = false;
        stateRef.current.confirmingSave = false;
        stateRef.current.validatedClean = false;
        stateRef.current.saveError = message;
        setSavePending(false);
        setConfirmingSave(false);
        setValidatedClean(false);
        setSaveError(message);
        showToast({ kind: "error", message });
        return "failed";
      }

      if (!mountedRef.current || epochRef.current !== epoch) return "skipped";

      if (result.status === "refused" || result.status === "failed") {
        const message =
          result.message ??
          `Could not save ${basenameOf(targetPath)}. Your edits are still staged.`;
        validatedRevisionRef.current = null;
        stateRef.current.savePending = false;
        stateRef.current.confirmingSave = false;
        stateRef.current.validatedClean = false;
        stateRef.current.saveError = message;
        setSavePending(false);
        setConfirmingSave(false);
        setValidatedClean(false);
        setSaveError(message);
        showToast({ kind: "error", message });
        return "failed";
      }

      if (result.status === "uncertain") {
        const message =
          result.message ??
          "The file was replaced, but the system could not confirm it reached the disk.";
        surfaceUserActionError(new Error(message), {
          action: "file.edit.durability",
          area: "files",
          details: { source: "file-viewer", mode: "binary-workspace" },
          message: () => message,
          target: { kind: "file", id: targetPath },
          toast: true,
        });
        void onBinaryFileSaved?.(targetPath).catch(() => undefined);
        clearLocalEditState();
        return "uncertain";
      }

      // status === "saved"
      validatedRevisionRef.current = null;
      dirtyRevisionRef.current += 1;
      stateRef.current.dirty = false;
      stateRef.current.editCount = 0;
      stateRef.current.confirmingSave = false;
      stateRef.current.validationError = null;
      stateRef.current.saveError = null;
      stateRef.current.validatedClean = false;
      setDirty(false);
      setEditCount(0);
      setConfirmingSave(false);
      setValidationError(null);
      setSaveError(null);
      setValidatedClean(false);
      showToast({ kind: "success", message: `Saved ${basenameOf(targetPath)}` });

      try {
        await onBinaryFileSaved?.(targetPath);
      } catch {
        // Non-fatal: save already succeeded on disk.
      }

      if (!mountedRef.current || epochRef.current !== epoch) return "skipped";

      if (!keepEditing) {
        clearLocalEditState();
        return "saved";
      }

      // Rotate cleanly to a fresh binary edit session so subsequent edits use
      // a fresh grant matching the newly saved bytes.
      if (!onBeginBinaryFileEdit) {
        clearLocalEditState();
        return "saved";
      }
      const rotateEpoch = ++epochRef.current;
      try {
        const renewed = await onBeginBinaryFileEdit(targetPath, grantVisitId);
        const stillSame =
          mountedRef.current &&
          epochRef.current === rotateEpoch &&
          filePathRef.current === targetPath;
        if (!stillSame) {
          if (renewed.editable && renewed.grant_id) {
            discardGrantBestEffort(renewed.grant_id, grantVisitId);
          }
          return "saved";
        }
        if (renewed.editable && renewed.grant_id && renewed.staged_path) {
          const nextSession = Object.freeze({
            grantId: renewed.grant_id,
            stagedPath: renewed.staged_path,
            sha256: renewed.sha256 ?? null,
            sizeBytes: renewed.size_bytes ?? null,
          });
          validatedRevisionRef.current = null;
          dirtyRevisionRef.current += 1;
          stateRef.current.binarySession = nextSession;
          stateRef.current.savePending = false;
          setAttemptId(rotateEpoch);
          setBinarySession(nextSession);
          setSavePending(false);
          return "saved";
        }
        clearLocalEditState();
        setOpenError(
          `Saved. ${renewed.reason ?? "Press Edit to continue editing."}`,
        );
        return "saved";
      } catch (cause) {
        if (!mountedRef.current || epochRef.current !== rotateEpoch) return "saved";
        clearLocalEditState();
        setOpenError(
          `Saved. ${errorMessage(cause, "Press Edit to continue editing.")}`,
        );
        return "saved";
      }
    },
    [
      clearLocalEditState,
      discardGrantBestEffort,
      onBeginBinaryFileEdit,
      onBinaryFileSaved,
      onSaveBinaryFileEdit,
      runBeforeSaveValidation,
    ],
  );

  const confirmSave = useCallback(
    () => commitBinarySave({ keepEditing: true, validateFirst: false }),
    [commitBinarySave],
  );

  /** Save, pressed beside the file's name: checked first, then written; the edit goes on. */
  const savePressed = useCallback(
    () => commitBinarySave({ keepEditing: true, validateFirst: true }),
    [commitBinarySave],
  );

  const saveAndLeave = useCallback(
    () => commitBinarySave({ keepEditing: false, validateFirst: true }),
    [commitBinarySave],
  );

  const dismissOpenError = useCallback(() => setOpenError(null), []);

  return useMemo(
    () => ({
      attemptId,
      begin,
      binarySession: editing ? binarySession : null,
      cancelSaveConfirmation,
      confirmSave,
      confirmSubtitle: validatedClean
        ? "officecli validate: no new errors · atomic rename (Esc to cancel)"
        : "Atomic rename on disk (Esc to cancel)",
      confirmingSave: editing && confirmingSave,
      dirty: editing && dirty,
      discard,
      dismissOpenError,
      editCount: editing ? editCount : 0,
      editing,
      handleDirtyChange,
      handleValidationErrorChange,
      openError,
      opening,
      registerBeforeSaveValidate,
      registerDiscardHandler,
      requestSave,
      retryValidate,
      saveAndLeave,
      savePressed,
      saveError: editing ? saveError : null,
      savePending: editing && savePending,
      validating: editing && validating,
      validationError: editing ? validationError : null,
    }),
    [
      attemptId,
      begin,
      binarySession,
      cancelSaveConfirmation,
      confirmSave,
      confirmingSave,
      dirty,
      discard,
      dismissOpenError,
      editCount,
      editing,
      handleDirtyChange,
      handleValidationErrorChange,
      openError,
      opening,
      registerBeforeSaveValidate,
      registerDiscardHandler,
      requestSave,
      retryValidate,
      saveAndLeave,
      savePressed,
      saveError,
      savePending,
      validatedClean,
      validating,
      validationError,
    ],
  );
}

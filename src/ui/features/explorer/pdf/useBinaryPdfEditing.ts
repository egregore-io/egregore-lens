import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useLensRuntimeOptional } from "@/runtime";
import { createUserActionId } from "@/stores/userActions";
import { toast as showToast } from "@/stores/toasts";
import type { FileSaveOutcome } from "@/stores/workbench/explorer";

export interface PdfEditorBridge {
  serializeForSave: () => Promise<{ bytes: Uint8Array; usedStructuralPass: boolean } | null>;
  commitSavedBaseline: (savedBytes: Uint8Array) => void;
  discardToBaseline: () => void;
}

export function useBinaryPdfEditing({
  enabled,
  file,
  visit,
  onOpenPath,
  onAfterSave,
}: {
  enabled: boolean;
  file: WorkspaceFileReadResult | null;
  visit?: number | string;
  onOpenPath?: (path: string) => void;
  onAfterSave?: () => void;
}) {
  const runtime = useLensRuntimeOptional();
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [grantId, setGrantId] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [structuralDirty, setStructuralDirty] = useState(false);
  const [confirmingSave, setConfirmingSave] = useState(false);
  const [savePending, setSavePending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [hasDigitalSignature, setHasDigitalSignature] = useState(false);
  const [sigWarningDismissed, setSigWarningDismissed] = useState(false);
  const [attemptId, setAttemptId] = useState(0);

  const bridgeRef = useRef<PdfEditorBridge | null>(null);
  const actionIdRef = useRef<string | null>(null);
  const savePendingRef = useRef(false);
  const openingRef = useRef(false);
  const genRef = useRef(0);

  const filePath = file?.path ?? null;
  const editing = Boolean(enabled && filePath && editingPath === filePath && grantId);

  // Reset edit session whenever the active file path changes.
  useEffect(() => {
    genRef.current += 1;
    setAttemptId(genRef.current);
    setEditingPath(null);
    setGrantId(null);
    setDirty(false);
    setStructuralDirty(false);
    setConfirmingSave(false);
    setSavePending(false);
    savePendingRef.current = false;
    setError(null);
    setOpenError(null);
    setHasDigitalSignature(false);
    setSigWarningDismissed(false);
    actionIdRef.current = null;
  }, [filePath]);

  const registerBridge = useCallback((bridge: PdfEditorBridge | null) => {
    bridgeRef.current = bridge;
  }, []);

  const reportDirty = useCallback((nextDirty: boolean, nextStructural: boolean) => {
    setDirty(nextDirty);
    setStructuralDirty(nextStructural);
  }, []);

  const reportDigitalSignature = useCallback((signed: boolean) => {
    setHasDigitalSignature(signed);
  }, []);

  const begin = useCallback(async () => {
    if (!enabled || !filePath || openingRef.current || savePendingRef.current) return;
    if (!runtime?.workspace?.beginBinaryFileEdit) {
      setOpenError("Binary PDF editing is not available in this host.");
      return;
    }
    openingRef.current = true;
    setOpening(true);
    setOpenError(null);
    setError(null);
    const myGen = genRef.current;
    try {
      const opened = await runtime.workspace.beginBinaryFileEdit(
        filePath,
        visit != null ? String(visit) : null,
      );
      if (genRef.current !== myGen) return;
      if (!opened.editable || !opened.grant_id) {
        setOpenError(opened.reason || "This PDF cannot be edited here.");
        return;
      }
      setGrantId(opened.grant_id);
      setEditingPath(filePath);
      setSigWarningDismissed(false);
      actionIdRef.current = createUserActionId();
      genRef.current += 1;
      setAttemptId(genRef.current);
    } catch (err) {
      if (genRef.current !== myGen) return;
      setOpenError(err instanceof Error ? err.message : "Could not open PDF for editing.");
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  }, [enabled, filePath, runtime, visit]);

  const cancel = useCallback(() => {
    if (savePendingRef.current) return;
    bridgeRef.current?.discardToBaseline();
    genRef.current += 1;
    setAttemptId(genRef.current);
    setEditingPath(null);
    setGrantId(null);
    setDirty(false);
    setStructuralDirty(false);
    setConfirmingSave(false);
    setError(null);
    setSigWarningDismissed(false);
    actionIdRef.current = null;
  }, []);

  const requestSave = useCallback(() => {
    if (!editing || !dirty || savePendingRef.current) return;
    setError(null);
    setConfirmingSave(true);
  }, [dirty, editing]);

  const cancelSaveConfirmation = useCallback(() => {
    if (savePendingRef.current) return;
    setConfirmingSave(false);
  }, []);

  const runSave = useCallback(
    async (stayEditing: boolean): Promise<FileSaveOutcome> => {
      if (!editing || !filePath || !grantId || savePendingRef.current) return "skipped";
      if (!runtime?.workspace?.saveBinaryFileEdit || !bridgeRef.current) return "failed";
      savePendingRef.current = true;
      setSavePending(true);
      setError(null);
      try {
        const built = await bridgeRef.current.serializeForSave();
        if (!built) {
          setError("Could not serialize PDF edits.");
          return "failed";
        }
        const actionId = actionIdRef.current ?? createUserActionId();
        actionIdRef.current = actionId;
        const result = await runtime.workspace.saveBinaryFileEdit({
          grantId,
          path: filePath,
          bytes: built.bytes,
          actionId,
          visitId: visit != null ? String(visit) : null,
        });
        if (result.status !== "saved") {
          setError(result.message || "Could not save PDF.");
          setConfirmingSave(false);
          return result.status === "uncertain" ? "uncertain" : "failed";
        }
        bridgeRef.current.commitSavedBaseline(built.bytes);
        setDirty(false);
        setStructuralDirty(false);
        setConfirmingSave(false);
        setHasDigitalSignature(false);
        setSigWarningDismissed(false);
        actionIdRef.current = createUserActionId();
        onAfterSave?.();
        showToast({
          message: `Saved ${filePath.split(/[\\/]/).pop() || filePath} (${
            built.usedStructuralPass ? "pdf.js + @cantoo/pdf-lib" : "incremental PDF"
          })`,
          kind: "success",
        });
        if (stayEditing && runtime.workspace.beginBinaryFileEdit) {
          const renewed = await runtime.workspace.beginBinaryFileEdit(
            filePath,
            visit != null ? String(visit) : null,
          );
          if (renewed.editable && renewed.grant_id) {
            setGrantId(renewed.grant_id);
          } else {
            setEditingPath(null);
            setGrantId(null);
          }
        } else {
          setEditingPath(null);
          setGrantId(null);
        }
        return "saved";
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not save PDF.");
        setConfirmingSave(false);
        return "failed";
      } finally {
        savePendingRef.current = false;
        setSavePending(false);
      }
    },
    [editing, filePath, grantId, onAfterSave, runtime, visit],
  );

  const confirmSave = useCallback(() => runSave(true), [runSave]);
  const saveAndConfirm = useCallback(() => runSave(false), [runSave]);

  const saveCopy = useCallback(async () => {
    if (!filePath || savePendingRef.current) return;
    if (!runtime?.workspace?.saveBinaryFileCopy || !bridgeRef.current) {
      setError("Save a copy is not available in this host.");
      return;
    }
    savePendingRef.current = true;
    setSavePending(true);
    setError(null);
    try {
      const built = await bridgeRef.current.serializeForSave();
      if (!built) {
        setError("Could not build PDF copy.");
        return;
      }
      const res = await runtime.workspace.saveBinaryFileCopy({
        sourcePath: filePath,
        bytes: built.bytes,
        actionId: createUserActionId(),
        visitId: visit != null ? String(visit) : null,
        grantId,
      });
      if (res.status !== "saved") {
        setError(res.message || "Could not create editable PDF copy.");
        return;
      }
      bridgeRef.current.discardToBaseline();
      setEditingPath(null);
      setGrantId(null);
      setDirty(false);
      setStructuralDirty(false);
      setConfirmingSave(false);
      setSigWarningDismissed(false);
      const copyName = res.path.split(/[\\/]/).pop() || res.path;
      showToast({
        message: `Created ${copyName} — signed original untouched`,
        kind: "success",
      });
      onOpenPath?.(res.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create PDF copy.");
    } finally {
      savePendingRef.current = false;
      setSavePending(false);
    }
  }, [filePath, grantId, onOpenPath, runtime, visit]);

  return {
    editing,
    opening,
    dirty,
    structuralDirty,
    confirmingSave,
    savePending,
    error,
    openError,
    attemptId,
    hasDigitalSignature,
    sigWarningDismissed,
    dismissSigWarning: () => setSigWarningDismissed(true),
    dismissOpenError: () => setOpenError(null),
    registerBridge,
    reportDirty,
    reportDigitalSignature,
    begin,
    cancel,
    requestSave,
    cancelSaveConfirmation,
    confirmSave,
    saveAndConfirm,
    saveCopy,
  };
}

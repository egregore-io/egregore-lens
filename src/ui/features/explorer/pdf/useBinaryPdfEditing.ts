import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useLensRuntimeOptional } from "@/runtime";
import { createUserActionId, emitUserAction } from "@/stores/userActions";
import { toast as showToast } from "@/stores/toasts";
import type { FileSaveOutcome } from "@/stores/workbench/explorer";
import {
  clearRelocatedPdfEditSnapshot,
  isRelocatedSnapshotValidForSession,
  isSurfacePreserving,
  peekRelocatedPdfEditSnapshot,
  saveRelocatedPdfEditSnapshot,
} from "@/stores/workbench/explorer/previewPlacement";
import { sha256Hex } from "./pdfSha256";

export interface PdfBaselineInfo {
  sha256: string | null;
  sizeBytes: number;
  ready?: boolean;
}

export interface PdfCommitBaselineOptions {
  sha256?: string | null;
  preserveNewerEdits?: boolean;
  snapshotRevision?: number;
}

export interface PdfSerializedSave {
  bytes: Uint8Array;
  usedStructuralPass: boolean;
  baselineSha256?: string | null;
  baselineSizeBytes?: number | null;
  snapshotRevision?: number;
}

export interface PdfEditorBridge {
  serializeForSave: (options?: {
    allowEncryptionDowngrade?: boolean;
  }) => Promise<PdfSerializedSave | null>;
  commitSavedBaseline: (
    savedBytes: Uint8Array,
    options?: PdfCommitBaselineOptions,
  ) => void | Promise<{ loaded?: boolean; reason?: string } | void>;
  discardToBaseline: () => void;
  getBaseline?: () => PdfBaselineInfo | null;
  reloadBaseline?: (
    bytes: Uint8Array,
    sha256: string,
  ) => Promise<{ loaded: boolean; hasDigitalSignature?: boolean; reason?: string }>;
}

export type PrepareBinaryFileEdit = (
  file: WorkspaceFileReadResult,
) => Promise<{ selectedPath: string; visitId: string }>;

interface BinaryGrantBinding {
  grantId: string;
  filePath: string;
  selectedPath: string;
  visitId: string | null;
  owner: string | null;
  baselineSha256: string | null;
  baselineSizeBytes: number | null;
}

function consentKeyOf(grant: BinaryGrantBinding): string {
  return `${grant.grantId}\0${grant.baselineSha256 ?? ""}\0${grant.baselineSizeBytes ?? ""}`;
}

function baselineMatchesGrant(
  candidate: { sha256: string | null; sizeBytes: number | null; ready?: boolean } | null,
  grant: { baselineSha256: string | null; baselineSizeBytes: number | null },
): boolean {
  if (!candidate || candidate.ready === false) return false;
  if (grant.baselineSizeBytes != null && candidate.sizeBytes !== grant.baselineSizeBytes) {
    return false;
  }
  if (grant.baselineSha256 != null) {
    if (!candidate.sha256) return false;
    if (candidate.sha256.toLowerCase() !== grant.baselineSha256.toLowerCase()) {
      return false;
    }
  }
  return true;
}

export function useBinaryPdfEditing({
  surfaceId,
  sessionId,
  enabled,
  file,
  selectedPath,
  visit,
  owner,
  prepareEdit,
  onOpenPath,
  onAfterSave,
}: {
  surfaceId?: string | null;
  sessionId?: string | null;
  enabled: boolean;
  file: WorkspaceFileReadResult | null;
  /** The exact path spelled by the user in Files (distinct from resolved file.path for symlinks). */
  selectedPath?: string | null;
  /** Local selection-generation fence (increments on every file selection transition). */
  visit?: number | string;
  /** Exact Files pane admission token recorded with the host (`visit_id`). */
  owner?: string | null;
  /** Takes a fresh visit-tagged host read of the selected spelling before binary Begin. */
  prepareEdit?: PrepareBinaryFileEdit;
  onOpenPath?: (path: string) => void;
  onAfterSave?: () => void;
}) {
  const runtime = useLensRuntimeOptional();
  const initialRelocatedRef = useRef(
    (() => {
      if (!surfaceId || !isSurfacePreserving(surfaceId)) return null;
      const candidate = peekRelocatedPdfEditSnapshot(surfaceId);
      if (!candidate) return null;
      if (!isRelocatedSnapshotValidForSession(candidate.sessionId, sessionId)) {
        clearRelocatedPdfEditSnapshot(surfaceId);
        return null;
      }
      return candidate;
    })(),
  );
  const initial = initialRelocatedRef.current;

  const [grant, setGrant] = useState<BinaryGrantBinding | null>(
    () => initial?.grant ?? null,
  );
  const [opening, setOpening] = useState(false);
  const [dirty, setDirty] = useState(() => initial?.dirty ?? false);
  const [structuralDirty, setStructuralDirty] = useState(
    () => initial?.structuralDirty ?? false,
  );
  const [confirmingSave, setConfirmingSave] = useState(
    () => initial?.confirmingSave ?? false,
  );
  const [savePending, setSavePending] = useState(false);
  const [error, setError] = useState<string | null>(() => initial?.error ?? null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [hasDigitalSignature, setHasDigitalSignature] = useState(
    () => initial?.hasDigitalSignature ?? false,
  );
  const [signedWriteConsentKey, setSignedWriteConsentKey] = useState<string | null>(
    () => initial?.signedWriteConsentKey ?? null,
  );
  const [signedDecisionRequired, setSignedDecisionRequired] = useState(
    () => initial?.signedDecisionRequired ?? false,
  );
  const [attemptId, setAttemptId] = useState(0);

  // Never send a numeric selection counter as a host admission token.
  const resolvedOwner: string | null =
    owner !== undefined ? owner : typeof visit === "string" ? visit : null;
  const filePath = file?.path ?? null;

  const bridgeRef = useRef<PdfEditorBridge | null>(null);
  const grantRef = useRef<BinaryGrantBinding | null>(initial?.grant ?? null);
  grantRef.current = grant;
  const actionIdRef = useRef<string | null>(null);
  const savePendingRef = useRef(false);
  const saveTokenRef = useRef(0);
  const openingRef = useRef(false);
  const openTokenRef = useRef(0);
  const inFlightBeginRef = useRef<Promise<boolean> | null>(null);
  const errorRef = useRef<string | null>(null);
  const openErrorRef = useRef<string | null>(null);
  const genRef = useRef(0);
  const mutationRevisionRef = useRef(initial?.mutationRevision ?? 0);
  const hasDigitalSignatureRef = useRef(initial?.hasDigitalSignature ?? false);
  const signedWriteConsentKeyRef = useRef<string | null>(
    initial?.signedWriteConsentKey ?? null,
  );
  const surfaceIdRef = useRef(surfaceId ?? null);
  surfaceIdRef.current = surfaceId ?? null;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const pdfStateRef = useRef({
    grant,
    dirty,
    structuralDirty,
    confirmingSave,
    error,
    hasDigitalSignature,
    signedWriteConsentKey,
    signedDecisionRequired,
  });
  pdfStateRef.current = {
    grant,
    dirty,
    structuralDirty,
    confirmingSave,
    error,
    hasDigitalSignature,
    signedWriteConsentKey,
    signedDecisionRequired,
  };
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const fileRef = useRef(file);
  fileRef.current = file;
  const selectedPathRef = useRef(selectedPath ?? null);
  selectedPathRef.current = selectedPath ?? null;
  const visitRef = useRef(visit);
  visitRef.current = visit;
  const ownerRef = useRef(resolvedOwner);
  ownerRef.current = resolvedOwner;
  errorRef.current = error;
  openErrorRef.current = openError;

  const editing = Boolean(
    enabled &&
      filePath &&
      grant &&
      grant.filePath === filePath &&
      grant.owner === resolvedOwner,
  );
  const currentConsentKey = grant ? consentKeyOf(grant) : null;
  const hasValidSignedWriteConsent = Boolean(
    currentConsentKey && signedWriteConsentKey === currentConsentKey,
  );
  const needsSignedWriteConsent = Boolean(
    editing && hasDigitalSignature && !hasValidSignedWriteConsent,
  );

  const discardedPdfGrantsRef = useRef<Set<string>>(new Set());
  const discardPdfGrantOnce = useCallback((grantId: string, visitOrOwner: string) => {
    const discardFn = runtimeRef.current?.workspace?.discardBinaryFileEdit;
    if (!discardFn || !grantId || discardedPdfGrantsRef.current.has(grantId)) return;
    discardedPdfGrantsRef.current.add(grantId);
    void discardFn(grantId, visitOrOwner).catch(() => {});
  }, []);

  // Keep the host-owned PDF edit handoff snapshot up to date while editing.
  useEffect(() => {
    if (!surfaceId) return;
    if (grant) {
      const hasDiscard = Boolean(runtimeRef.current?.workspace?.discardBinaryFileEdit);
      saveRelocatedPdfEditSnapshot(surfaceId, {
        grant,
        dirty,
        structuralDirty,
        confirmingSave,
        error,
        hasDigitalSignature,
        signedWriteConsentKey,
        signedDecisionRequired,
        mutationRevision: mutationRevisionRef.current,
        sessionId,
        onDiscard: hasDiscard
          ? () => discardPdfGrantOnce(grant.grantId, grant.visitId ?? grant.owner ?? "")
          : undefined,
      });
    } else if (!isSurfacePreserving(surfaceId)) {
      clearRelocatedPdfEditSnapshot(surfaceId);
    }
  }, [
    confirmingSave,
    dirty,
    discardPdfGrantOnce,
    error,
    grant,
    hasDigitalSignature,
    sessionId,
    signedDecisionRequired,
    signedWriteConsentKey,
    structuralDirty,
    surfaceId,
  ]);

  // Retire all pending work on unmount; preserve PDF edit session across layout
  // relocations and background-tab hides.
  useEffect(() => {
    return () => {
      genRef.current += 1;
      openTokenRef.current += 1;
      saveTokenRef.current += 1;
      const sid = surfaceIdRef.current;
      if (!sid) return;
      if (isSurfacePreserving(sid)) {
        const cur = pdfStateRef.current;
        if (cur.grant) {
          const capturedGrant = cur.grant;
          const hasDiscard = Boolean(runtimeRef.current?.workspace?.discardBinaryFileEdit);
          saveRelocatedPdfEditSnapshot(sid, {
            grant: capturedGrant,
            dirty: cur.dirty,
            structuralDirty: cur.structuralDirty,
            confirmingSave: cur.confirmingSave,
            error: cur.error,
            hasDigitalSignature: cur.hasDigitalSignature,
            signedWriteConsentKey: cur.signedWriteConsentKey,
            signedDecisionRequired: cur.signedDecisionRequired,
            mutationRevision: mutationRevisionRef.current,
            sessionId: sessionIdRef.current,
            onDiscard: hasDiscard
              ? () =>
                  discardPdfGrantOnce(
                    capturedGrant.grantId,
                    capturedGrant.visitId ?? capturedGrant.owner ?? "",
                  )
              : undefined,
          });
        }
        return;
      }
      clearRelocatedPdfEditSnapshot(sid);
    };
  }, [discardPdfGrantOnce]);

  // Reset digital-signature detection whenever the displayed file path changes.
  const prevSigPathRef = useRef(filePath);
  useEffect(() => {
    if (prevSigPathRef.current === filePath) return;
    prevSigPathRef.current = filePath;
    hasDigitalSignatureRef.current = false;
    setHasDigitalSignature(false);
  }, [filePath]);

  // Local generation fence: reset active edit session whenever the file path,
  // selection visit, or pane admission owner actually changes (skipping initial
  // mount so hydrated relocation/suspension state survives remount).
  const prevTargetRef = useRef({ filePath, visit, resolvedOwner });
  useEffect(() => {
    const prev = prevTargetRef.current;
    if (
      prev.filePath === filePath &&
      prev.visit === visit &&
      prev.resolvedOwner === resolvedOwner
    ) {
      return;
    }
    prevTargetRef.current = { filePath, visit, resolvedOwner };
    genRef.current += 1;
    openTokenRef.current += 1;
    openingRef.current = false;
    inFlightBeginRef.current = null;
    setOpening(false);
    saveTokenRef.current += 1;
    setAttemptId(genRef.current);
    grantRef.current = null;
    setGrant(null);
    setDirty(false);
    setStructuralDirty(false);
    setConfirmingSave(false);
    setSavePending(false);
    savePendingRef.current = false;
    errorRef.current = null;
    openErrorRef.current = null;
    setError(null);
    setOpenError(null);
    signedWriteConsentKeyRef.current = null;
    setSignedWriteConsentKey(null);
    setSignedDecisionRequired(false);
    actionIdRef.current = null;
    mutationRevisionRef.current = 0;
  }, [filePath, visit, resolvedOwner]);

  const registerBridge = useCallback((bridge: PdfEditorBridge | null) => {
    bridgeRef.current = bridge;
  }, []);

  const reportDirty = useCallback(
    (nextDirty: boolean, nextStructural: boolean, revision?: number) => {
      if (revision !== undefined) {
        mutationRevisionRef.current = revision;
      } else if (nextDirty) {
        mutationRevisionRef.current += 1;
      }
      setDirty(nextDirty);
      setStructuralDirty(nextStructural);
    },
    [],
  );

  const reportDigitalSignature = useCallback((signed: boolean) => {
    hasDigitalSignatureRef.current = signed;
    setHasDigitalSignature(signed);
    if (!signed) {
      setSignedDecisionRequired(false);
    }
  }, []);

  const grantSignedWriteConsent = useCallback(() => {
    const activeGrant = grantRef.current;
    if (!activeGrant || activeGrant.filePath !== filePathRef.current) return;
    const key = consentKeyOf(activeGrant);
    signedWriteConsentKeyRef.current = key;
    setSignedWriteConsentKey(key);
    setSignedDecisionRequired(false);
    setError(null);
  }, []);

  const setSaveErrorMessage = useCallback((msg: string | null) => {
    errorRef.current = msg;
    setError(msg);
  }, []);

  const setOpenErrorMessage = useCallback((msg: string | null) => {
    openErrorRef.current = msg;
    setOpenError(msg);
  }, []);

  const beginInternal = useCallback(async (): Promise<boolean> => {
    const targetFile = fileRef.current;
    const targetFilePath = targetFile?.path ?? null;
    if (!enabled || !targetFile || !targetFilePath || savePendingRef.current) {
      return false;
    }
    const existingGrant = grantRef.current;
    if (
      existingGrant &&
      existingGrant.filePath === targetFilePath &&
      existingGrant.owner === ownerRef.current
    ) {
      return true;
    }
    if (openingRef.current && inFlightBeginRef.current) {
      return inFlightBeginRef.current;
    }
    if (!runtime?.workspace?.beginBinaryFileEdit) {
      setOpenErrorMessage("Binary PDF editing is not available in this host.");
      return false;
    }
    const myOpenToken = ++openTokenRef.current;
    openingRef.current = true;
    setOpening(true);
    setOpenErrorMessage(null);
    setSaveErrorMessage(null);

    const myGen = genRef.current;
    const visitAtStart = visitRef.current;
    const ownerAtStart = ownerRef.current;
    const ownsBegin = () =>
      openTokenRef.current === myOpenToken &&
      genRef.current === myGen &&
      visitRef.current === visitAtStart &&
      ownerRef.current === ownerAtStart &&
      filePathRef.current === targetFilePath;

    let promise!: Promise<boolean>;
    promise = (async (): Promise<boolean> => {
      try {
        let targetSelectedPath = selectedPathRef.current || targetFilePath;
        let targetVisitId: string | null = ownerAtStart;
        if (prepareEdit) {
          const prepared = await prepareEdit(targetFile);
          if (!ownsBegin()) return false;
          targetSelectedPath = prepared.selectedPath;
          targetVisitId = prepared.visitId;
        }

        const opened = await runtime.workspace.beginBinaryFileEdit(
          targetSelectedPath,
          targetVisitId,
        );
        if (!ownsBegin()) return false;
        if (!opened.editable || !opened.grant_id) {
          setOpenErrorMessage(opened.reason || "This PDF cannot be edited here.");
          return false;
        }
        if (opened.path && opened.path !== targetFilePath) {
          setOpenErrorMessage(
            "This path now names a different file than the one shown. Reload it and try again.",
          );
          return false;
        }

        const nextGrant: BinaryGrantBinding = {
          grantId: opened.grant_id,
          filePath: targetFilePath,
          selectedPath: targetSelectedPath,
          visitId: targetVisitId,
          owner: ownerAtStart,
          baselineSha256: opened.sha256 ?? null,
          baselineSizeBytes: typeof opened.size_bytes === "number" ? opened.size_bytes : null,
        };

        const bridge = bridgeRef.current;
        if (bridge?.getBaseline) {
          const current = bridge.getBaseline();
          if (!baselineMatchesGrant(current, nextGrant)) {
            if (bridge.reloadBaseline && runtime.workspace.readBinaryFile) {
              const freshBytes = await runtime.workspace.readBinaryFile(targetSelectedPath);
              if (!ownsBegin()) return false;
              const freshSha256 = await sha256Hex(freshBytes);
              if (!ownsBegin()) return false;
              if (
                !baselineMatchesGrant(
                  { sha256: freshSha256, sizeBytes: freshBytes.byteLength, ready: true },
                  nextGrant,
                )
              ) {
                setOpenErrorMessage(
                  "File changed on disk while opening for edit. Reload the file and try again.",
                );
                return false;
              }
              const reloaded = await bridge.reloadBaseline(freshBytes, freshSha256);
              if (!ownsBegin()) return false;
              if (!reloaded.loaded) {
                setOpenErrorMessage(
                  reloaded.reason || "Could not load the latest PDF revision before editing.",
                );
                return false;
              }
              if (typeof reloaded.hasDigitalSignature === "boolean") {
                hasDigitalSignatureRef.current = reloaded.hasDigitalSignature;
                setHasDigitalSignature(reloaded.hasDigitalSignature);
              }
              if (current !== null) {
                showToast({
                  message: "File changed on disk — reloaded latest revision before editing.",
                  kind: "info",
                });
              }
            } else {
              setOpenErrorMessage(
                "Preview is out of date with the file on disk. Reload the file before editing.",
              );
              return false;
            }
          }
        } else if (
          nextGrant.baselineSizeBytes != null &&
          typeof targetFile.size_bytes === "number" &&
          targetFile.size_bytes !== nextGrant.baselineSizeBytes
        ) {
          setOpenErrorMessage(
            "Preview is out of date with the file on disk. Reload the file before editing.",
          );
          return false;
        }

        grantRef.current = nextGrant;
        setGrant(nextGrant);
        signedWriteConsentKeyRef.current = null;
        setSignedWriteConsentKey(null);
        setSignedDecisionRequired(false);
        const nextActionId = createUserActionId();
        actionIdRef.current = nextActionId;
        emitUserAction({
          actionId: nextActionId,
          action: "file.edit",
          area: "files",
          phase: "intent",
          target: { kind: "file", id: targetFilePath },
          details: { source: "file-viewer", mode: "workspace" },
        });
        genRef.current += 1;
        setAttemptId(genRef.current);
        return true;
      } catch (err) {
        if (!ownsBegin()) return false;
        setOpenErrorMessage(err instanceof Error ? err.message : "Could not open PDF for editing.");
        return false;
      } finally {
        if (
          openTokenRef.current === myOpenToken &&
          visitRef.current === visitAtStart &&
          ownerRef.current === ownerAtStart &&
          filePathRef.current === targetFilePath
        ) {
          openingRef.current = false;
          setOpening(false);
        }
        if (openTokenRef.current === myOpenToken) {
          inFlightBeginRef.current = null;
        }
      }
    })();

    inFlightBeginRef.current = promise;
    return promise;
  }, [enabled, prepareEdit, runtime, setOpenErrorMessage, setSaveErrorMessage]);

  const begin = useCallback(async () => {
    await beginInternal();
  }, [beginInternal]);

  const ensureReady = useCallback(async (): Promise<boolean> => {
    return beginInternal();
  }, [beginInternal]);

  const cancel = useCallback((reason = "discarded") => {
    if (savePendingRef.current) return;
    const activeGrant = grantRef.current;
    if (activeGrant && actionIdRef.current) {
      emitUserAction({
        actionId: actionIdRef.current,
        action: "file.edit",
        area: "files",
        phase: "cancelled",
        target: { kind: "file", id: activeGrant.filePath },
        details: { mode: "workspace", reason },
      });
    }
    bridgeRef.current?.discardToBaseline();
    genRef.current += 1;
    setAttemptId(genRef.current);
    grantRef.current = null;
    setGrant(null);
    setDirty(false);
    setStructuralDirty(false);
    setConfirmingSave(false);
    setSaveErrorMessage(null);
    signedWriteConsentKeyRef.current = null;
    setSignedWriteConsentKey(null);
    setSignedDecisionRequired(false);
    actionIdRef.current = null;
  }, [setSaveErrorMessage]);

  const requestSave = useCallback(() => {
    const activeGrant = grantRef.current;
    if (!editing || !activeGrant || !dirty || savePendingRef.current) return;
    if (
      hasDigitalSignatureRef.current &&
      signedWriteConsentKeyRef.current !== consentKeyOf(activeGrant)
    ) {
      setSignedDecisionRequired(true);
      setConfirmingSave(false);
      setSaveErrorMessage(
        "This PDF is digitally signed. Choose Save a copy or Edit original anyway before saving over the original.",
      );
      return;
    }
    setSaveErrorMessage(null);
    setConfirmingSave(true);
  }, [dirty, editing, setSaveErrorMessage]);

  const cancelSaveConfirmation = useCallback(() => {
    if (savePendingRef.current) return;
    setConfirmingSave(false);
  }, []);

  const runSave = useCallback(
    async (stayEditing: boolean): Promise<FileSaveOutcome> => {
      const activeGrant = grantRef.current;
      if (
        !enabled ||
        !activeGrant ||
        activeGrant.filePath !== filePathRef.current ||
        activeGrant.owner !== ownerRef.current ||
        savePendingRef.current
      ) {
        return "skipped";
      }
      if (!runtime?.workspace?.saveBinaryFileEdit || !bridgeRef.current) return "failed";

      // Write-time signed-file decision gate (blocks both Save and Save & Leave).
      if (
        hasDigitalSignatureRef.current &&
        signedWriteConsentKeyRef.current !== consentKeyOf(activeGrant)
      ) {
        setSignedDecisionRequired(true);
        setConfirmingSave(false);
        setSaveErrorMessage(
          "This PDF is digitally signed. Choose Save a copy or Edit original anyway before saving over the original.",
        );
        return "failed";
      }

      const dispatchedBridge = bridgeRef.current;
      const dispatchedRevision = mutationRevisionRef.current;
      const mySaveToken = ++saveTokenRef.current;
      const genAtStart = genRef.current;
      const visitAtStart = visitRef.current;
      const ownerAtStart = ownerRef.current;
      const ownsUi = () =>
        genRef.current === genAtStart &&
        visitRef.current === visitAtStart &&
        ownerRef.current === ownerAtStart &&
        filePathRef.current === activeGrant.filePath;

      savePendingRef.current = true;
      setSavePending(true);
      setSaveErrorMessage(null);

      let dispatchedActionId: string | null = null;
      try {
        let built: PdfSerializedSave | null = null;
        let result: Awaited<ReturnType<NonNullable<typeof runtime.workspace.saveBinaryFileEdit>>>;
        try {
          built = await dispatchedBridge.serializeForSave();
          if (!built) {
            if (ownsUi()) {
              setSaveErrorMessage("Could not serialize PDF edits.");
              setConfirmingSave(false);
            }
            return "failed";
          }
          if (!ownsUi()) return "skipped";

          // Exact baseline verification against Begin receipt before dispatching write.
          const bridgeBaseline = dispatchedBridge.getBaseline?.() ?? null;
          const effectiveSha256 = built.baselineSha256 ?? bridgeBaseline?.sha256 ?? null;
          const effectiveSizeBytes = built.baselineSizeBytes ?? bridgeBaseline?.sizeBytes ?? null;
          const baselineVerified =
            activeGrant.baselineSha256 != null
              ? baselineMatchesGrant(
                  { sha256: effectiveSha256, sizeBytes: effectiveSizeBytes, ready: true },
                  activeGrant,
                )
              : activeGrant.baselineSizeBytes != null
                ? effectiveSizeBytes != null
                  ? effectiveSizeBytes === activeGrant.baselineSizeBytes
                  : fileRef.current?.size_bytes === activeGrant.baselineSizeBytes
                : true;

          if (!baselineVerified) {
            if (ownsUi()) {
              setSaveErrorMessage(
                "Preview is out of date with the file on disk. Reload the file before saving.",
              );
              setConfirmingSave(false);
            }
            return "failed";
          }

          if (!ownsUi()) return "skipped";

          const actionId = actionIdRef.current ?? createUserActionId();
          actionIdRef.current = actionId;
          dispatchedActionId = actionId;
          emitUserAction({
            actionId,
            action: "file.edit",
            area: "files",
            phase: "started",
            target: { kind: "file", id: activeGrant.filePath },
            details: { source: "file-viewer", mode: "workspace" },
          });

          result = await runtime.workspace.saveBinaryFileEdit({
            grantId: activeGrant.grantId,
            path: activeGrant.selectedPath,
            bytes: built.bytes,
            actionId,
            visitId: activeGrant.visitId,
          });
        } catch (err) {
          if (dispatchedActionId) {
            emitUserAction({
              actionId: dispatchedActionId,
              action: "file.edit",
              area: "files",
              phase: "failed",
              target: { kind: "file", id: activeGrant.filePath },
              details: { source: "file-viewer", mode: "workspace" },
            });
          }
          if (ownsUi()) {
            setSaveErrorMessage(err instanceof Error ? err.message : "Could not save PDF.");
            setConfirmingSave(false);
            if (actionIdRef.current === dispatchedActionId) {
              actionIdRef.current = null;
            }
          }
          return "failed";
        }

        const actionId = dispatchedActionId!;
        dispatchedActionId = null;

        if (result.status === "uncertain") {
          emitUserAction({
            actionId,
            action: "file.edit",
            area: "files",
            phase: "succeeded",
            target: { kind: "file", id: activeGrant.filePath },
            details: {
              source: "file-viewer",
              mode: "workspace",
              status: "durability-unknown",
            },
          });
          if (ownsUi()) {
            const msg =
              result.message ||
              "The file was replaced, but the system could not confirm it reached the disk.";
            setSaveErrorMessage(msg);
            setConfirmingSave(false);
            showToast({ message: msg, kind: "error" });
            if (grantRef.current === activeGrant) {
              grantRef.current = null;
              setGrant(null);
            }
            if (actionIdRef.current === actionId) {
              actionIdRef.current = null;
            }
          }
          return "uncertain";
        }

        if (result.status !== "saved") {
          emitUserAction({
            actionId,
            action: "file.edit",
            area: "files",
            phase: "failed",
            target: { kind: "file", id: activeGrant.filePath },
            details: { source: "file-viewer", mode: "workspace" },
          });
          if (ownsUi()) {
            setSaveErrorMessage(result.message || "Could not save PDF.");
            setConfirmingSave(false);
            if (actionIdRef.current === actionId) {
              actionIdRef.current = null;
            }
          }
          return "failed";
        }

        // Terminal commit receipt: emit succeeded once regardless of whether the pane has rebound.
        emitUserAction({
          actionId,
          action: "file.edit",
          area: "files",
          phase: "succeeded",
          target: { kind: "file", id: activeGrant.filePath },
          details: { source: "file-viewer", mode: "workspace" },
        });

        if (!ownsUi()) return "skipped";

        // Immediately retire the spent grant and action refs on the owning visit.
        if (grantRef.current === activeGrant) {
          grantRef.current = null;
        }
        if (actionIdRef.current === actionId) {
          actionIdRef.current = null;
        }

        let savedSha256: string | null = null;
        try {
          savedSha256 = await sha256Hex(built.bytes);
        } catch {
          savedSha256 = null;
        }
        if (!ownsUi()) return "skipped";

        const effectiveDispatchedRevision = built.snapshotRevision ?? dispatchedRevision;
        const hasPostDispatchEdits = mutationRevisionRef.current !== effectiveDispatchedRevision;

        setConfirmingSave(false);
        hasDigitalSignatureRef.current = false;
        setHasDigitalSignature(false);
        signedWriteConsentKeyRef.current = null;
        setSignedWriteConsentKey(null);
        setSignedDecisionRequired(false);
        onAfterSave?.();

        showToast({
          message: `Saved ${activeGrant.filePath.split(/[\\/]/).pop() || activeGrant.filePath} (${
            built.usedStructuralPass
              ? "PDF structural rewrite · atomic rename"
              : "PDF rewrite · atomic rename"
          })`,
          kind: "success",
        });

        // Await saved-baseline reload before unlocking mutators or seating a renewed grant.
        let reloadFailureReason: string | null = null;
        try {
          const reloadRes = await dispatchedBridge.commitSavedBaseline(built.bytes, {
            sha256: savedSha256,
            preserveNewerEdits: hasPostDispatchEdits,
            snapshotRevision: effectiveDispatchedRevision,
          });
          if (reloadRes && typeof reloadRes === "object" && reloadRes.loaded === false) {
            reloadFailureReason = reloadRes.reason || "Could not reload the saved PDF preview.";
          }
        } catch (reloadErr) {
          reloadFailureReason =
            reloadErr instanceof Error
              ? reloadErr.message
              : "Could not reload the saved PDF preview.";
        }
        if (!ownsUi()) return "skipped";

        if (!hasPostDispatchEdits && !reloadFailureReason) {
          setDirty(false);
          setStructuralDirty(false);
        }

        if (reloadFailureReason) {
          if (grantRef.current === activeGrant) {
            grantRef.current = null;
          }
          setGrant(null);
          if (actionIdRef.current === actionId) {
            actionIdRef.current = null;
          }
          const reloadMsg = `Saved PDF, but the updated preview could not be reloaded (${reloadFailureReason}). Reopen Edit to continue editing.`;
          setOpenErrorMessage(reloadMsg);
          showToast({ message: reloadMsg, kind: "error" });
          return "saved";
        }

        if ((stayEditing || hasPostDispatchEdits) && runtime.workspace.beginBinaryFileEdit) {
          let renewFailureReason: string | null = null;
          try {
            const renewed = await runtime.workspace.beginBinaryFileEdit(
              activeGrant.selectedPath,
              activeGrant.visitId,
            );
            if (!ownsUi()) return "skipped";
            if (renewed.editable && renewed.grant_id) {
              const renewedGrant: BinaryGrantBinding = {
                grantId: renewed.grant_id,
                filePath: activeGrant.filePath,
                selectedPath: activeGrant.selectedPath,
                visitId: activeGrant.visitId,
                owner: activeGrant.owner,
                baselineSha256: renewed.sha256 ?? savedSha256,
                baselineSizeBytes:
                  typeof renewed.size_bytes === "number"
                    ? renewed.size_bytes
                    : built.bytes.byteLength,
              };
              grantRef.current = renewedGrant;
              setGrant(renewedGrant);
              const nextActionId = createUserActionId();
              actionIdRef.current = nextActionId;
              emitUserAction({
                actionId: nextActionId,
                action: "file.edit",
                area: "files",
                phase: "intent",
                target: { kind: "file", id: activeGrant.filePath },
                details: { source: "file-viewer", mode: "workspace" },
              });
            } else {
              renewFailureReason = renewed.reason || "Edit session could not be renewed.";
            }
          } catch (renewErr) {
            if (!ownsUi()) return "skipped";
            renewFailureReason =
              renewErr instanceof Error ? renewErr.message : "Edit session could not be renewed.";
          }

          if (renewFailureReason) {
            if (grantRef.current === activeGrant) {
              grantRef.current = null;
            }
            setGrant(null);
            if (actionIdRef.current === actionId) {
              actionIdRef.current = null;
            }
            const reopenMsg = `Saved PDF, but Edit could not stay open (${renewFailureReason}). Reopen Edit to continue editing.`;
            setOpenErrorMessage(reopenMsg);
            showToast({ message: reopenMsg, kind: "info" });
          }
        } else {
          if (grantRef.current === activeGrant) {
            grantRef.current = null;
          }
          setGrant(null);
          if (actionIdRef.current === actionId) {
            actionIdRef.current = null;
          }
        }
        return "saved";
      } finally {
        if (saveTokenRef.current === mySaveToken && ownsUi()) {
          savePendingRef.current = false;
          setSavePending(false);
        }
      }
    },
    [enabled, onAfterSave, runtime],
  );

  const confirmSave = useCallback(() => runSave(true), [runSave]);
  const saveAndConfirm = useCallback(() => runSave(false), [runSave]);

  const saveDirectly = useCallback(async (): Promise<{
    ok: boolean;
    error: string | null;
  }> => {
    const ready = await beginInternal();
    if (!ready) {
      return {
        ok: false,
        error: openErrorRef.current ?? errorRef.current ?? "Could not open PDF for editing.",
      };
    }
    const outcome = await runSave(false);
    if (outcome === "saved") {
      return { ok: true, error: null };
    }
    return {
      ok: false,
      error: errorRef.current ?? openErrorRef.current ?? "Could not save PDF.",
    };
  }, [beginInternal, runSave]);

  const saveCopy = useCallback(async () => {
    const targetFilePath = filePathRef.current;
    if (!targetFilePath || savePendingRef.current) return;
    if (!runtime?.workspace?.saveBinaryFileCopy || !bridgeRef.current) {
      setError("Save a copy is not available in this host.");
      return;
    }

    const activeGrant = grantRef.current;
    const dispatchedBridge = bridgeRef.current;
    const mySaveToken = ++saveTokenRef.current;
    const genAtStart = genRef.current;
    const visitAtStart = visitRef.current;
    const ownerAtStart = ownerRef.current;
    const ownsUi = () =>
      genRef.current === genAtStart &&
      visitRef.current === visitAtStart &&
      ownerRef.current === ownerAtStart &&
      filePathRef.current === targetFilePath;

    savePendingRef.current = true;
    setSavePending(true);
    setError(null);
    let dispatchedActionId: string | null = null;
    try {
      const built = await dispatchedBridge.serializeForSave({
        allowEncryptionDowngrade: true,
      });
      if (!built) {
        if (ownsUi()) setError("Could not build PDF copy.");
        return;
      }
      if (!ownsUi()) return;

      const copyActionId = createUserActionId();
      dispatchedActionId = copyActionId;
      emitUserAction({
        actionId: copyActionId,
        action: "file.edit",
        area: "files",
        phase: "intent",
        target: { kind: "file", id: targetFilePath },
        details: { source: "file-viewer", mode: "workspace", operation: "copy" },
      });
      emitUserAction({
        actionId: copyActionId,
        action: "file.edit",
        area: "files",
        phase: "started",
        target: { kind: "file", id: targetFilePath },
        details: { source: "file-viewer", mode: "workspace", operation: "copy" },
      });

      const res = await runtime.workspace.saveBinaryFileCopy({
        sourcePath: activeGrant?.selectedPath ?? selectedPathRef.current ?? targetFilePath,
        bytes: built.bytes,
        actionId: copyActionId,
        visitId: activeGrant?.visitId ?? ownerAtStart,
        grantId: activeGrant?.grantId ?? null,
      });
      if (res.status !== "saved") {
        emitUserAction({
          actionId: copyActionId,
          action: "file.edit",
          area: "files",
          phase: "failed",
          target: { kind: "file", id: targetFilePath },
          details: { source: "file-viewer", mode: "workspace", operation: "copy" },
        });
        if (ownsUi()) setError(res.message || "Could not create editable PDF copy.");
        return;
      }

      emitUserAction({
        actionId: copyActionId,
        action: "file.edit",
        area: "files",
        phase: "succeeded",
        target: { kind: "file", id: res.path },
        details: { source: "file-viewer", mode: "workspace", operation: "copy" },
      });

      if (!ownsUi()) return;

      dispatchedBridge.discardToBaseline();
      if (grantRef.current === activeGrant) {
        grantRef.current = null;
      }
      setGrant(null);
      setDirty(false);
      setStructuralDirty(false);
      setConfirmingSave(false);
      signedWriteConsentKeyRef.current = null;
      setSignedWriteConsentKey(null);
      setSignedDecisionRequired(false);
      actionIdRef.current = null;
      const copyName = res.path.split(/[\\/]/).pop() || res.path;
      showToast({
        message: `Created ${copyName} — signed original untouched`,
        kind: "success",
      });
      onOpenPath?.(res.path);
    } catch (err) {
      if (dispatchedActionId) {
        emitUserAction({
          actionId: dispatchedActionId,
          action: "file.edit",
          area: "files",
          phase: "failed",
          target: { kind: "file", id: targetFilePath },
          details: { source: "file-viewer", mode: "workspace", operation: "copy" },
        });
      }
      if (ownsUi()) {
        setError(err instanceof Error ? err.message : "Could not create PDF copy.");
      }
    } finally {
      if (saveTokenRef.current === mySaveToken && ownsUi()) {
        savePendingRef.current = false;
        setSavePending(false);
      }
    }
  }, [onOpenPath, runtime]);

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
    needsSignedWriteConsent,
    signedDecisionRequired,
    sigWarningDismissed: !needsSignedWriteConsent,
    grantSignedWriteConsent,
    dismissSigWarning: grantSignedWriteConsent,
    dismissOpenError: () => setOpenErrorMessage(null),
    registerBridge,
    reportDirty,
    reportDigitalSignature,
    begin,
    ensureReady,
    saveDirectly,
    cancel,
    requestSave,
    cancelSaveConfirmation,
    confirmSave,
    saveAndConfirm,
    saveCopy,
  };
}

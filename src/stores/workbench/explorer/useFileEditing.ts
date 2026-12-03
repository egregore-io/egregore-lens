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
import {
  clearInFlightTextSave,
  clearRelocatedTextEditSnapshot,
  getInFlightTextSave,
  isRelocatedSnapshotValidForSession,
  isSurfacePreserving,
  peekRelocatedTextEditSnapshot,
  registerInFlightTextSave,
  saveRelocatedTextEditSnapshot,
  settleInFlightTextSave,
  type InFlightTextSaveRecord,
} from "./previewPlacement";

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

export type FileSaveOutcome = "saved" | "uncertain" | "failed" | "skipped";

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

/** Bind the next edit to the bytes just written through this same door. */
async function renewFileEdit(
  binding: FileEditBinding,
  contents: string,
  saved: SavedFileEdit,
  openWorkspace: OpenFileEdit | undefined,
): Promise<FileEditBinding> {
  if (binding.writer === "session") return { ...binding, baseContents: contents };
  // Workspace grants cover the pre-write bytes, so the next save needs a
  // fresh, visit-tagged grant for the same file and text.
  const next = await openWorkspace?.(saved);
  if (next?.writer !== "workspace" || next.path !== binding.path || next.baseContents !== contents) {
    throw new Error("Press Edit to review the current file.");
  }
  return next;
}

/** Unsaved text of an edit whose pane visit ended: kept for Copy or Discard only. */
export type RetiredDraft = {
  id: string;
  path: string;
  name: string;
  text: string;
  /** Its save is in flight: Copy is available, Discard waits for settlement. */
  pending: boolean;
};

function fileNameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function withoutBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export function useFileEditing({
  surfaceId,
  sessionId,
  canEdit,
  file,
  openEdit,
  openWorkspaceEdit,
  saveFile,
  visit,
  owner,
}: {
  surfaceId?: string | null;
  sessionId?: string | null;
  canEdit: boolean;
  file: WorkspaceFileReadResult | null;
  openEdit?: OpenFileEdit;
  /** Opens the workspace route only: used by an explicit choice or to renew an existing disk edit. */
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
  const initialRelocatedRef = useRef(
    (() => {
      if (!surfaceId || !isSurfacePreserving(surfaceId)) return null;
      const candidate = peekRelocatedTextEditSnapshot(surfaceId);
      if (!candidate) return null;
      if (!isRelocatedSnapshotValidForSession(candidate.sessionId, sessionId)) {
        clearRelocatedTextEditSnapshot(surfaceId);
        // Fence the old session's writer/binding, but retain any unsaved text
        // as a read-only Copy/Discard retired draft so nothing is silently lost.
        const retired: RetiredDraft[] = [...candidate.keptDrafts];
        const prevBinding = candidate.binding as FileEditBinding | null;
        if (
          candidate.editingPath &&
          prevBinding &&
          candidate.draft !== prevBinding.baseContents
        ) {
          retired.push({
            id: createUserActionId(),
            path: candidate.editingPath,
            name: fileNameOf(candidate.editingPath),
            text: candidate.draft,
            pending: false,
          });
        }
        return retired.length > 0
          ? {
              editingPath: null,
              binding: null,
              draft: "",
              confirmingSave: false,
              error: null,
              actionId: null,
              keptDrafts: retired,
              sessionId,
            }
          : null;
      }
      return candidate;
    })(),
  );
  const initialInFlightRef = useRef<InFlightTextSaveRecord | null>(
    (() => {
      if (!surfaceId || !isSurfacePreserving(surfaceId)) return null;
      const candidate = getInFlightTextSave(surfaceId);
      if (!candidate || candidate.settled) return null;
      if (!isRelocatedSnapshotValidForSession(candidate.sessionId, sessionId)) return null;
      if (owner && candidate.owner && candidate.owner !== owner) return null;
      return candidate;
    })(),
  );
  const initial = initialRelocatedRef.current;
  const initialInFlight = initialInFlightRef.current;

  const [editingPath, setEditingPath] = useState<string | null>(
    () => initial?.editingPath ?? initialInFlight?.editingPath ?? null,
  );
  const [binding, setBinding] = useState<FileEditBinding | null>(
    () => ((initial?.binding ?? initialInFlight?.binding) as FileEditBinding | null) ?? null,
  );
  const [draft, setDraftState] = useState(
    () => initial?.draft ?? initialInFlight?.contents ?? "",
  );
  const [confirmingSave, setConfirmingSave] = useState(
    () => initial?.confirmingSave ?? Boolean(initialInFlight),
  );
  const [savePending, setSavePending] = useState(() => Boolean(initialInFlight));
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(() => initial?.error ?? null);
  const [openFailure, setOpenFailure] = useState<
    { path: string; message: string; owner: string | null } | null
  >(null);
  const [diskOffer, setDiskOffer] = useState<
    { path: string; message: string; owner: string | null } | null
  >(null);
  // Pane-local: unsaved text of edits retired by an owner change, kept whatever
  // file (or none) the pane shows, until the user copies or discards it.
  const [keptDrafts, setKeptDrafts] = useState<RetiredDraft[]>(
    () => initial?.keptDrafts ?? [],
  );
  const [attemptId, setAttemptId] = useState(0);
  const actionIdRef = useRef<string | null>(
    initial?.actionId ?? initialInFlight?.actionId ?? null,
  );
  const savePendingRef = useRef(Boolean(initialInFlight));
  const openingRef = useRef(false);
  // Every begin, reset and discard moves the edit generation; an async result
  // from an older generation or visit never publishes into the current edit.
  const editGenRef = useRef(0);
  const visitRef = useRef(visit);
  visitRef.current = visit;
  const surfaceIdRef = useRef(surfaceId ?? null);
  surfaceIdRef.current = surfaceId ?? null;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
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
  // A retired edit never blocks: it is not a pending edit of this owner.
  const staleDraft = Boolean(editingPath && binding && stale);
  const staleDirty = staleDraft && draft !== baseContents;
  const ownerRef = useRef(owner ?? null);
  ownerRef.current = owner ?? null;
  const dirty = editing && draft !== baseContents;

  const textStateRef = useRef({
    editingPath,
    binding,
    draft,
    confirmingSave,
    error,
    keptDrafts,
  });
  textStateRef.current = {
    editingPath,
    binding,
    draft,
    confirmingSave,
    error,
    keptDrafts,
  };

  // Keep the host-owned text-edit handoff snapshot up to date whenever an edit
  // or retired draft is active so relayout remounts and background-tab hides
  // preserve 100% of unsaved text drafts.
  useEffect(() => {
    if (!surfaceId) return;
    if ((editingPath && binding) || keptDrafts.length > 0) {
      saveRelocatedTextEditSnapshot(surfaceId, {
        editingPath,
        binding,
        draft,
        confirmingSave,
        error,
        actionId: actionIdRef.current,
        keptDrafts,
        sessionId,
      });
    } else if (!isSurfacePreserving(surfaceId)) {
      clearRelocatedTextEditSnapshot(surfaceId);
    }
  }, [binding, confirmingSave, draft, editingPath, error, keptDrafts, sessionId, surfaceId]);

  // Unmounting retires every pending open, save outcome and writer choice.
  // Preserve unsaved draft state across layout relocations / background-tab hides.
  useEffect(() => {
    return () => {
      editGenRef.current += 1;
      const sid = surfaceIdRef.current;
      if (!sid) return;
      if (isSurfacePreserving(sid)) {
        const cur = textStateRef.current;
        if ((cur.editingPath && cur.binding) || cur.keptDrafts.length > 0) {
          saveRelocatedTextEditSnapshot(sid, {
            editingPath: cur.editingPath,
            binding: cur.binding,
            draft: cur.draft,
            confirmingSave: cur.confirmingSave,
            error: cur.error,
            actionId: actionIdRef.current,
            keptDrafts: cur.keptDrafts,
            sessionId: sessionIdRef.current,
          });
        }
        return;
      }
      clearRelocatedTextEditSnapshot(sid);
    };
  }, []);

  // Locked from Save file until the save settles: the confirmed text is the text.
  const setDraft = useCallback((next: string) => {
    if (savePendingRef.current) return;
    setDraftState(next);
  }, []);

  const reset = useCallback(() => {
    editGenRef.current += 1;
    setAttemptId(editGenRef.current);
    actionIdRef.current = null;
    setEditingPath(null);
    setBinding(null);
    setDraftState("");
    setConfirmingSave(false);
    savePendingRef.current = false;
    setSavePending(false);
    setError(null);
  }, []);

  // Adopt an in-flight text save that was dispatched before a relayout remount
  // so Save stays locked until it settles and the outcome updates this mount.
  useEffect(() => {
    const adopted = initialInFlightRef.current;
    const sid = surfaceIdRef.current;
    if (!adopted || !sid) return;
    const applySettled = () => {
      if (initialInFlightRef.current !== adopted) return;
      initialInFlightRef.current = null;
      clearInFlightTextSave(sid, adopted);
      if (adopted.outcome === "saved" || adopted.outcome === "uncertain") {
        reset();
      } else {
        actionIdRef.current = null;
        savePendingRef.current = false;
        setSavePending(false);
        setConfirmingSave(false);
        if (adopted.error) {
          setError(adopted.error);
          showToast({ kind: "error", message: adopted.error });
        }
      }
    };
    if (adopted.settled) {
      applySettled();
      return;
    }
    adopted.listeners.add(applySettled);
    return () => {
      adopted.listeners.delete(applySettled);
    };
  }, [reset]);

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

  const beginAttempt = useCallback((path: string, edit: FileEditBinding, trigger?: "writer-choice" | "retry") => {
    const actionId = createUserActionId();
    actionIdRef.current = actionId;
    emitUserAction({
      actionId,
      action: "file.edit",
      area: "files",
      phase: "intent",
      sessionId: factSessionId(edit),
      target: { kind: "file", id: path },
      details: { source: "file-viewer", mode: edit.writer, ...(trigger ? { trigger } : {}) },
    });
    return actionId;
  }, []);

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
        (editingPath && !staleRef.current)
      ) {
        return;
      }
      if (editingPath && staleRef.current) {
        // A retired edit sits beside a new one: its text moves to the kept
        // list (never lost) and its attempt ends.
        if (draft !== baseContents) {
          const kept: RetiredDraft = {
            id: createUserActionId(),
            path: editingPath,
            name: fileNameOf(editingPath),
            text: draft,
            pending: false,
          };
          setKeptDrafts((current) => [...current, kept]);
        }
        emit("cancelled", { reason: "owner-retired" });
        reset();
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
          setDiskOffer({ path: target.path, message: caught.message, owner: ownerRef.current });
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
        setOpenFailure({ path: target.path, message, owner: ownerRef.current });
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
      setAttemptId(gen);
      setBinding(opened);
      setEditingPath(target.path);
      setDraftState(opened.baseContents);
      setConfirmingSave(false);
      setSavePending(false);
      setError(null);
      beginAttempt(target.path, opened, origin === "disk-choice" ? "writer-choice" : undefined);
    },
    [baseContents, beginAttempt, canEdit, draft, editingPath, emit, file, openWorkspaceEdit, reset, saveFile],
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
        beginAttempt(editingPath ?? "", binding, "retry");
      }
      setError(null);
      setConfirmingSave(true);
    },
    [baseContents, beginAttempt, binding, draft, editing, editingPath],
  );

  const runSave = useCallback(
    async (ensureIntent: boolean, contents = draft, keepEditing = false): Promise<FileSaveOutcome> => {
      if (
        !editingPath ||
        !binding ||
        !saveFile ||
        staleRef.current || // a binding from another pane owner is never dispatched
        savePendingRef.current ||
        openingRef.current || // a writer choice is in flight: one attempt at a time
        contents === baseContents
      ) {
        return "skipped";
      }
      if (!actionIdRef.current && !ensureIntent) return "skipped";
      const actionId = actionIdRef.current ?? beginAttempt(editingPath, binding, "retry");
      savePendingRef.current = true;
      setSavePending(true);
      setError(null);
      const gen = editGenRef.current;
      const visitAtStart = visitRef.current;
      const ownerAtStart = ownerRef.current;
      const sidAtStart = surfaceIdRef.current;
      const inFlightRecord: InFlightTextSaveRecord | null = sidAtStart
        ? {
            editingPath,
            binding,
            contents,
            actionId,
            owner: ownerAtStart,
            sessionId: sessionIdRef.current,
            keepEditing,
            settled: false,
            listeners: new Set(),
          }
        : null;
      if (sidAtStart && inFlightRecord) {
        registerInFlightTextSave(sidAtStart, inFlightRecord);
      }
      const ownsUi = () => editGenRef.current === gen && visitRef.current === visitAtStart;
      // The succeeded fact reads these details after the save resolves, so a
      // published-but-unconfirmed outcome is recorded on the fact itself.
      const details: Record<string, unknown> = { source: "file-viewer", mode: binding.writer };
      let failureMessage: string | null = null;
      // Always the binding chosen at begin: a failure keeps it, never switches it.
      const saved = await runTrackedUserAction(
        async () => {
          const result = await saveFile(binding, contents, actionId);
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
            failureMessage = message;
            if (!ownsUi()) return;
            setError(message);
            showToast({ kind: "error", message });
          },
          target: { kind: "file", id: editingPath },
        },
      );
      if (editGenRef.current !== gen) {
        if (sidAtStart && inFlightRecord) {
          settleInFlightTextSave(sidAtStart, inFlightRecord, {
            outcome: saved
              ? saved.durability === "unknown"
                ? "uncertain"
                : "saved"
              : "failed",
            savedResult: saved ?? undefined,
            error: failureMessage,
          });
        }
        return "skipped"; // this save belongs to an edit that is gone
      }
      if (sidAtStart && inFlightRecord) {
        clearInFlightTextSave(sidAtStart, inFlightRecord);
      }
      if (saved) {
        const uncertain = saved.durability === "unknown";
        const stillOwned = () => ownsUi() && ownerRef.current === ownerAtStart && filePathRef.current === editingPath;
        if (keepEditing && !uncertain && stillOwned()) {
          try {
            const next = await renewFileEdit(binding, contents, saved, openWorkspaceEdit ?? openEdit);
            if (!stillOwned()) {
              if (editGenRef.current === gen) reset();
              return "skipped";
            }
            setBinding(next);
            setDraftState(contents);
            setAttemptId(++editGenRef.current);
            beginAttempt(editingPath, next);
            savePendingRef.current = false;
            setSavePending(false);
            setConfirmingSave(false);
            return "saved";
          } catch (cause) {
            if (editGenRef.current !== gen) return "skipped";
            if (stillOwned()) setOpenFailure({
              owner: ownerAtStart,
              path: editingPath,
              message: `Saved. ${fileEditOpenFailureMessage(editingPath, cause)}`,
            });
          }
        }
        const outcome = uncertain ? "uncertain" : stillOwned() ? "saved" : "skipped";
        reset();
        return outcome;
      }
      actionIdRef.current = null;
      savePendingRef.current = false;
      setSavePending(false);
      setConfirmingSave(false);
      return "failed";
    },
    [baseContents, beginAttempt, binding, draft, editingPath, openEdit, openWorkspaceEdit, reset, saveFile],
  );

  const confirmSave = useCallback(async () => {
    await runSave(false);
  }, [runSave]);

  const saveAndConfirm = useCallback((contents?: string, keepEditing = false) => runSave(true, contents, keepEditing), [runSave]);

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
    setBinding(opened);
    if (opened.bom) setDraftState((text) => withoutBom(text));
    beginAttempt(target.path, opened, "writer-choice");
    setConfirmingSave(true);
  }, [beginAttempt, binding, canChooseWorkspaceSave, file, openWorkspaceEdit]);

  // Discard only when the file itself can no longer be edited here. A
  // historical version (canEdit false) suspends the edit instead.
  useEffect(() => {
    if (
      savePending ||
      stale || // a retired edit's text is kept whatever this owner's file shows
      !editingPath ||
      editingPath !== filePath ||
      (file && !file.binary && !file.truncated && saveFile && openEdit)
    ) {
      return;
    }
    emit("cancelled", { reason: "editing-unavailable" });
    reset();
  }, [editingPath, emit, file, filePath, openEdit, reset, saveFile, savePending, stale]);

  // An earlier owner's actionable choices never carry over: retire them.
  useEffect(() => {
    setDiskOffer((offer) => (offer && offer.owner !== (owner ?? null) ? null : offer));
    setOpenFailure((failure) => (failure && failure.owner !== (owner ?? null) ? null : failure));
  }, [owner]);

  const pendingHere = Boolean(editingPath) && !stale;
  const openError =
    openFailure &&
    openFailure.owner === (owner ?? null) &&
    openFailure.path === filePath &&
    !pendingHere
      ? openFailure.message
      : null;
  const diskChoice =
    diskOffer && diskOffer.owner === (owner ?? null) && diskOffer.path === filePath && !pendingHere
      ? diskOffer.message
      : null;

  const retiredDrafts = useMemo<RetiredDraft[]>(
    () => [
      ...(staleDirty && editingPath
        ? [{ id: "current", path: editingPath, name: fileNameOf(editingPath), text: draft, pending: savePending }]
        : []),
      ...keptDrafts,
    ],
    [draft, editingPath, keptDrafts, savePending, staleDirty],
  );
  const discardRetired = useCallback(
    (id: string) => {
      if (id === "current") {
        // A write already dispatched settles first: it ends only as itself.
        if (!staleRef.current || savePendingRef.current) return;
        emit("cancelled", { reason: "retired-discarded" });
        reset();
        return;
      }
      setKeptDrafts((current) => current.filter((kept) => kept.id !== id));
    },
    [emit, reset],
  );

  const dismissOpenError = useCallback(() => setOpenFailure(null), []);

  return useMemo(
    () => ({
      attemptId,
      begin,
      cancel,
      cancelSaveConfirmation: () => setConfirmingSave(false),
      canChooseWorkspaceSave,
      chooseWorkspaceSave,
      confirmSave,
      confirmingSave,
      diskChoice,
      dismissDiskChoice: () => setDiskOffer(null),
      dismissOpenError,
      dirty,
      draft,
      editOnDisk,
      editing,
      error,
      hasPendingEdit: pendingHere,
      openError,
      retiredDrafts,
      discardRetired,
      staleDraft,
      opening,
      pendingPath: pendingHere ? editingPath : null,
      requestSave,
      saveAndConfirm,
      savePending,
      setDraft,
      writer: binding?.writer ?? null,
    }),
    [
      attemptId,
      begin,
      binding,
      cancel,
      canChooseWorkspaceSave,
      chooseWorkspaceSave,
      confirmSave,
      confirmingSave,
      diskChoice,
      dismissOpenError,
      dirty,
      draft,
      editOnDisk,
      editing,
      error,
      editingPath,
      openError,
      opening,
      pendingHere,
      requestSave,
      retiredDrafts,
      discardRetired,
      saveAndConfirm,
      savePending,
      setDraft,
      staleDraft,
    ],
  );
}

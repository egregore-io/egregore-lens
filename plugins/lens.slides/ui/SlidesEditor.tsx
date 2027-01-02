import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Lock,
  MoreHorizontal,
  PanelLeft,
  PencilLine,
  Presentation,
  SlidersHorizontal,
  StickyNote,
} from "lucide-react";
import { useWholeScreenActive, WholeScreenLeftTab, WindowSide, type SeatedFileEditorProps } from "@lens/plugin";
import { SlideEditToolbar } from "./SlideEditToolbar";
import { SlideFilmstrip } from "./SlideFilmstrip";
import { SlideStage } from "./SlideStage";
import {
  FIFTY_MIB_BYTES,
  analyzeExportCompleteness,
  buildExportPdfHtml,
  defaultPdfFileName,
  fileBasename,
  formatAspectDescriptor,
  formatBytes,
  formatVersionTag,
  sanitizeSelectedDataPath,
  type SlideOp,
  type SlideZoom,
  type SlidesApplyOpsResult,
  type SlidesBackendInvoke,
  type SlidesInspectResult,
  type SlidesToastFn,
  type SlidesValidateResult,
} from "./types";
import {
  deleteCachedSlidesViewState,
  getCachedSlidesViewState,
  setCachedSlidesViewState,
} from "./viewStateCache";

const TEXT_DEBOUNCE_MS = 400;
const NOTES_DEBOUNCE_MS = 400;
const ZOOM_OPTIONS: readonly { value: SlideZoom; label: string }[] = [
  { value: "fit", label: "Fit" },
  { value: "75", label: "75%" },
  { value: "100", label: "100%" },
  { value: "125", label: "125%" },
];

export type SlidesEditorProps = SeatedFileEditorProps & {
  invoke: SlidesBackendInvoke;
  notify?: SlidesToastFn;
  onError?: (action: string, error: unknown) => void;
};

type PendingTextEdit = {
  dataPath: string;
  slideIndex: number;
  text: string;
};

type PendingNotesEdit = {
  slideIndex: number;
  notes: string;
};

type FailedStageState = {
  message: string;
  unknownStage: boolean;
  textDraft: PendingTextEdit | null;
  notesDraft: PendingNotesEdit | null;
};

type DispatchOpsOutcome =
  | { ok: true; result: SlidesApplyOpsResult }
  | { ok: false; stale?: boolean; error: string };

const UNKNOWN_STAGE_ERROR_RE =
  /unknown\s+stage|unknown\s+state|officecli\s+close|flush\s+outcome|rollback|taint|timed?\s*out|abandon\s+edits/i;

function isUnknownStageError(message: string): boolean {
  return UNKNOWN_STAGE_ERROR_RE.test(message);
}

function detectLeakedStageMutation(
  inspected: SlidesInspectResult,
  prevDeck: SlidesInspectResult | null,
  failed: FailedStageState,
): boolean {
  if (failed.textDraft) {
    const { slideIndex, dataPath, text } = failed.textDraft;
    const inspectedSlide = inspected.slides.find(
      (s, idx) => (s.index || idx + 1) === slideIndex,
    );
    const prevSlide = prevDeck?.slides.find(
      (s, idx) => (s.index || idx + 1) === slideIndex,
    );
    const inspectedEl = inspectedSlide?.elements.find((el) => el.dataPath === dataPath);
    const prevEl = prevSlide?.elements.find((el) => el.dataPath === dataPath);
    if (inspectedEl && inspectedEl.text === text && prevEl?.text !== text) {
      return true;
    }
    if (
      inspectedEl?.kind === "title" &&
      inspectedSlide?.title === text &&
      prevSlide?.title !== text
    ) {
      return true;
    }
  }

  if (failed.notesDraft) {
    const { slideIndex, notes } = failed.notesDraft;
    const inspectedSlide = inspected.slides.find(
      (s, idx) => (s.index || idx + 1) === slideIndex,
    );
    const prevSlide = prevDeck?.slides.find(
      (s, idx) => (s.index || idx + 1) === slideIndex,
    );
    if (inspectedSlide && inspectedSlide.notes === notes && prevSlide?.notes !== notes) {
      return true;
    }
  }

  if (prevDeck) {
    if (
      inspected.undoDepth !== prevDeck.undoDepth ||
      inspected.slideCount !== prevDeck.slideCount ||
      inspected.slides.length !== prevDeck.slides.length
    ) {
      return true;
    }
    for (let i = 0; i < inspected.slides.length; i += 1) {
      const nextSl = inspected.slides[i];
      const prevSl = prevDeck.slides[i];
      if (!nextSl || !prevSl) return true;
      if (
        nextSl.title !== prevSl.title ||
        nextSl.notes !== prevSl.notes ||
        JSON.stringify(nextSl.elements) !== JSON.stringify(prevSl.elements)
      ) {
        return true;
      }
    }
  }

  return false;
}

function inspectionFailure(deck: SlidesInspectResult): string | null {
  if (deck.error) return deck.error;
  if (!Array.isArray(deck.slides) || deck.slideCount !== deck.slides.length) {
    return "Lens could not read all slides in this presentation.";
  }
  if (!deck.officecliAvailable) return "The presentation preview requires officecli.";
  if (deck.slideCount === 0 && (deck.legacyPpt || deck.oversize)) {
    return "Open this presentation in its default app to view the slides.";
  }
  return null;
}

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message.trim();
  if (typeof cause === "string" && cause.trim()) return cause.trim();
  return fallback;
}

export function SlidesEditor({
  EditorTools,
  file,
  cwd,
  visitId,
  mode,
  dirty,
  saving,
  binarySession,
  onDirtyChange,
  onEditCapabilityChange,
  onStatusChange,
  registerBeforeSaveValidate,
  registerDiscardHandler,
  registerExportPdfHandler,
  onOpenDefault,
  onRequestModeChange,
  invoke,
  notify,
  onError,
}: SlidesEditorProps) {
  const initialCached = useMemo(
    () => getCachedSlidesViewState(file.path, binarySession?.grantId),
    // Only seed on initial mount; target changes restore via effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [loading, setLoading] = useState(true);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [deck, setDeck] = useState<SlidesInspectResult | null>(null);
  const [busy, setBusy] = useState(false);

  const [activeSlideIndex, setActiveSlideIndex] = useState<number>(
    () => initialCached?.activeSlideIndex ?? 0,
  );
  const [zoom, setZoom] = useState<SlideZoom>(() => initialCached?.zoom ?? "fit");
  const large = useWholeScreenActive();
  const [filmstripOpen, setFilmstripOpen] = useState<boolean>(
    () => initialCached?.filmstripOpen ?? false,
  );
  const [notesOpen, setNotesOpen] = useState<boolean>(
    () => initialCached?.notesOpen ?? false,
  );
  const [selectedDataPath, setSelectedDataPath] = useState<string | null>(
    () => initialCached?.selectedDataPath ?? null,
  );

  const [inlineTextDraft, setInlineTextDraft] = useState<PendingTextEdit | null>(() =>
    binarySession?.grantId ? initialCached?.inlineTextDraft ?? null : null,
  );
  const [notesDraft, setNotesDraft] = useState<PendingNotesEdit | null>(() =>
    binarySession?.grantId ? initialCached?.notesDraft ?? null : null,
  );
  const [failedStageError, setFailedStageError] = useState<string | null>(null);
  const [failedStageUnknown, setFailedStageUnknown] = useState(false);
  const [toolsPinned, setToolsPinned] = useState(initialCached?.toolsPinned ?? false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsHovered, setToolsHovered] = useState(false);
  const [openPopover, setOpenPopover] = useState<"toolbar" | "zoom" | null>(null);
  const [inspectRetryTick, setInspectRetryTick] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const notesInputRef = useRef<HTMLTextAreaElement | null>(null);
  const toolbarMoreBtnRef = useRef<HTMLButtonElement>(null);
  const zoomMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const zoomMenuRef = useRef<HTMLDivElement | null>(null);
  const userToggledFilmstripRef = useRef<boolean>(initialCached !== null);

  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);
  const inspectPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const inspectedTargetRef = useRef<{
    epoch: number;
    path: string;
    grantId: string | null;
    stagedPath: string | null;
  } | null>(null);
  const opChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingAddFirstSlideRef = useRef<string | null>(null);

  const pendingTextRef = useRef<PendingTextEdit | null>(
    binarySession?.grantId ? initialCached?.inlineTextDraft ?? null : null,
  );
  const pendingNotesRef = useRef<PendingNotesEdit | null>(
    binarySession?.grantId ? initialCached?.notesDraft ?? null : null,
  );
  const failedStageRef = useRef<FailedStageState | null>(null);
  const pendingTextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingNotesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeTargetRef = useRef({
    path: file.path,
    grantId: binarySession?.grantId ?? null,
    stagedPath: binarySession?.stagedPath ?? null,
  });
  activeTargetRef.current = {
    path: file.path,
    grantId: binarySession?.grantId ?? null,
    stagedPath: binarySession?.stagedPath ?? null,
  };

  const deckRef = useRef(deck);
  deckRef.current = deck;
  const activeSlideIndexRef = useRef(activeSlideIndex);
  activeSlideIndexRef.current = activeSlideIndex;
  const selectedDataPathRef = useRef(selectedDataPath);
  selectedDataPathRef.current = selectedDataPath;
  const latestViewportRef = useRef({
    activeSlideIndex,
    zoom,
    filmstripOpen,
    toolsPinned,
    notesOpen,
    selectedDataPath,
  });
  latestViewportRef.current = {
    activeSlideIndex,
    zoom,
    filmstripOpen,
    toolsPinned,
    notesOpen,
    selectedDataPath,
  };
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const reportedDirtyRef = useRef(dirty);
  useEffect(() => {
    reportedDirtyRef.current = dirty;
  }, [dirty]);
  const flushingForValidationRef = useRef(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const binarySessionRef = useRef(binarySession);
  binarySessionRef.current = binarySession;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  const reportDirty = useCallback((nextDirty: boolean, nextCount?: number) => {
    reportedDirtyRef.current = nextDirty;
    onDirtyChangeRef.current(nextDirty, nextCount);
  }, []);
  const onEditCapabilityChangeRef = useRef(onEditCapabilityChange);
  onEditCapabilityChangeRef.current = onEditCapabilityChange;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const registerBeforeSaveValidateRef = useRef(registerBeforeSaveValidate);
  registerBeforeSaveValidateRef.current = registerBeforeSaveValidate;
  const registerDiscardHandlerRef = useRef(registerDiscardHandler);
  registerDiscardHandlerRef.current = registerDiscardHandler;
  const registerExportPdfHandlerRef = useRef(registerExportPdfHandler);
  registerExportPdfHandlerRef.current = registerExportPdfHandler;
  const invokeRef = useRef(invoke);
  invokeRef.current = invoke;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [localNotice, setLocalNotice] = useState<{
    kind: "info" | "success";
    message: string;
  } | null>(null);
  const visitIdRef = useRef(visitId);
  visitIdRef.current = visitId;
  useEffect(() => {
    setLocalNotice(null);
  }, [file.path, visitId]);
  const emitNonErrorNotice = useCallback(
    (notice: { kind: "info" | "success"; message: string }) => {
      if (notifyRef.current) {
        notifyRef.current(notice);
        return;
      }
      setLocalNotice(notice);
    },
    [],
  );

  const clearPendingTimers = useCallback((clearDrafts: boolean) => {
    if (pendingTextTimerRef.current !== null) {
      clearTimeout(pendingTextTimerRef.current);
      pendingTextTimerRef.current = null;
    }
    if (pendingNotesTimerRef.current !== null) {
      clearTimeout(pendingNotesTimerRef.current);
      pendingNotesTimerRef.current = null;
    }
    if (clearDrafts) {
      pendingTextRef.current = null;
      pendingNotesRef.current = null;
      failedStageRef.current = null;
      setInlineTextDraft(null);
      setNotesDraft(null);
      setFailedStageError(null);
      setFailedStageUnknown(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
      const target = activeTargetRef.current;
      if (target.grantId && (pendingTextRef.current || pendingNotesRef.current)) {
        setCachedSlidesViewState(target.path, target.grantId, {
          ...latestViewportRef.current,
          inlineTextDraft: pendingTextRef.current,
          notesDraft: pendingNotesRef.current,
        });
      }
      if (pendingTextTimerRef.current !== null) {
        clearTimeout(pendingTextTimerRef.current);
        pendingTextTimerRef.current = null;
      }
      if (pendingNotesTimerRef.current !== null) {
        clearTimeout(pendingNotesTimerRef.current);
        pendingNotesTimerRef.current = null;
      }
    };
  }, []);

  // Auto-collapse filmstrip when container narrows below 560px unless user toggled explicitly.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const checkWidth = () => {
      if (userToggledFilmstripRef.current) return;
      if (root.clientWidth > 0 && root.clientWidth < 560) {
        setFilmstripOpen(false);
      }
    };
    checkWidth();
    const observer = new ResizeObserver(checkWidth);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  // Persist lightweight viewport state (plus grant-scoped un-staged drafts) so
  // placement flips or tab suspension feel 100% continuous.
  useEffect(() => {
    setCachedSlidesViewState(file.path, binarySession?.grantId ?? null, {
      activeSlideIndex,
      zoom,
      filmstripOpen,
      toolsPinned,
      notesOpen,
      selectedDataPath,
      inlineTextDraft: binarySession?.grantId ? inlineTextDraft : null,
      notesDraft: binarySession?.grantId ? notesDraft : null,
    });
  }, [
    activeSlideIndex,
    binarySession?.grantId,
    file.path,
    filmstripOpen,
    toolsPinned,
    inlineTextDraft,
    notesDraft,
    notesOpen,
    selectedDataPath,
    zoom,
  ]);

  // Derived operational states
  const isLegacyPpt = Boolean(
    deck?.legacyPpt || file.path.toLowerCase().endsWith(".ppt"),
  );
  const effectiveSizeBytes = deck?.sizeBytes ?? file.size_bytes ?? 0;
  const isOversize = Boolean(
    deck?.oversize || effectiveSizeBytes > FIFTY_MIB_BYTES,
  );
  const isOfficecliUnavailable = Boolean(
    deck && !isLegacyPpt && !isOversize && !deck.officecliAvailable,
  );
  const isReadOnlyBlocked = isLegacyPpt || isOversize || isOfficecliUnavailable;
  const isEditMode = Boolean(
    mode === "edit" && binarySession && deck && !inspectError && !isReadOnlyBlocked && !loading,
  );

  const slides = inspectError ? [] : deck?.slides ?? [];
  const slideCount = slides.length;
  const safeSlideIndex =
    slides.length > 0 ? Math.min(Math.max(0, activeSlideIndex), slides.length - 1) : 0;
  const activeSlide = slides.length > 0 ? slides[safeSlideIndex] ?? null : null;
  const activeSlideNumber = activeSlide ? activeSlide.index || safeSlideIndex + 1 : 0;

  const selectedElement = useMemo(() => {
    if (!activeSlide || !selectedDataPath) return null;
    return activeSlide.elements.find((el) => el.dataPath === selectedDataPath) ?? null;
  }, [activeSlide, selectedDataPath]);

  const isTargetStillCurrent = useCallback(
    (
      epoch: number,
      captured: { path: string; grantId: string | null; stagedPath: string | null },
    ): boolean =>
      mountedRef.current &&
      requestEpochRef.current === epoch &&
      activeTargetRef.current.path === captured.path &&
      activeTargetRef.current.grantId === captured.grantId &&
      activeTargetRef.current.stagedPath === captured.stagedPath,
    [],
  );

  // Sync a returned apply_ops snapshot into component state safely.
  const applyDeckUpdate = useCallback(
    (
      res: SlidesApplyOpsResult,
      options?: {
        nextSlideIndex?: number;
        preferredDataPath?: string | null;
        preserveNotesFocus?: boolean;
        fromValidationFlush?: boolean;
      },
    ) => {
      const prevDeck = deckRef.current;
      const merged: SlidesInspectResult = {
        path: prevDeck?.path ?? activeTargetRef.current.path,
        extension: prevDeck?.extension ?? ".pptx",
        sizeBytes: prevDeck?.sizeBytes ?? file.size_bytes ?? 0,
        legacyPpt: false,
        oversize: false,
        officecliAvailable: true,
        officecliVersion: prevDeck?.officecliVersion ?? null,
        widthPt: res.widthPt,
        heightPt: res.heightPt,
        widthPx: res.widthPx,
        heightPx: res.heightPx,
        aspectRatio: res.aspectRatio,
        slideCount: res.slideCount,
        slides: res.slides,
        canUndo: res.canUndo,
        canRedo: res.canRedo,
        undoDepth: res.undoDepth,
        redoDepth: res.redoDepth,
        error: null,
      };
      deckRef.current = merged;
      setDeck(merged);

      const clampedIdx =
        res.slides.length > 0
          ? Math.min(
              Math.max(0, options?.nextSlideIndex ?? activeSlideIndexRef.current),
              res.slides.length - 1,
            )
          : 0;
      activeSlideIndexRef.current = clampedIdx;
      setActiveSlideIndex(clampedIdx);

      const nextActiveSlide = res.slides[clampedIdx] ?? null;
      const nextSelected = sanitizeSelectedDataPath(
        nextActiveSlide,
        options?.preferredDataPath !== undefined
          ? options.preferredDataPath
          : selectedDataPathRef.current,
      );
      selectedDataPathRef.current = nextSelected;
      setSelectedDataPath(nextSelected);

      // Clear staged failure state and any draft that has no newer keystrokes pending.
      failedStageRef.current = null;
      setFailedStageError(null);
      setFailedStageUnknown(false);
      if (pendingTextRef.current === null) {
        setInlineTextDraft(null);
      }
      if (pendingNotesRef.current === null) {
        setNotesDraft(null);
      }

      // Explicitly sync the notes textarea DOM value so focused Ctrl+Z / Ctrl+Y
      // never shows stale text AND preserves focus inside #notes-input.
      if (notesInputRef.current && pendingNotesRef.current === null) {
        const nextNotes = nextActiveSlide?.notes ?? "";
        notesInputRef.current.value = nextNotes;
        if (options?.preserveNotesFocus) {
          notesInputRef.current.focus();
          queueMicrotask(() => {
            notesInputRef.current?.focus();
          });
        }
      }

      const hasMorePending = Boolean(pendingTextRef.current || pendingNotesRef.current);
      const nextEditCount = hasMorePending
        ? Math.max(1, res.undoDepth + 1)
        : res.undoDepth;
      if (!(options?.fromValidationFlush && reportedDirtyRef.current && nextEditCount > 0)) {
        reportDirty(nextEditCount > 0, nextEditCount);
      }
    },
    [file.size_bytes, reportDirty],
  );

  // Serialized apply_ops dispatcher with stale-epoch fencing and explicit failure tracking.
  const dispatchOps = useCallback(
    (
      ops: SlideOp[],
      options?: {
        nextSlideIndex?: number;
        preferredDataPath?: string | null;
        selectNewestElement?: boolean;
        preserveNotesFocus?: boolean;
        allowDuringSaveFlush?: boolean;
        fromValidationFlush?: boolean;
      },
    ): Promise<DispatchOpsOutcome> => {
      const session = binarySessionRef.current;
      if (!session || !inspectedTargetRef.current || ops.length === 0) {
        return Promise.resolve({ ok: false, stale: true, error: "No active edit session." });
      }
      if (failedStageRef.current?.unknownStage) {
        return Promise.resolve({ ok: false, error: failedStageRef.current.message });
      }
      if (savingRef.current && !options?.allowDuringSaveFlush) {
        return Promise.resolve({ ok: false, stale: true, error: "Save in progress." });
      }

      const captured = {
        path: activeTargetRef.current.path,
        grantId: session.grantId,
        stagedPath: session.stagedPath,
      };
      const epoch = requestEpochRef.current;

      const task = opChainRef.current.then(async (): Promise<DispatchOpsOutcome> => {
        if (!isTargetStillCurrent(epoch, captured)) {
          return { ok: false, stale: true, error: "Presentation changed." };
        }
        if (failedStageRef.current?.unknownStage) {
          return { ok: false, error: failedStageRef.current.message };
        }
        if (savingRef.current && !options?.allowDuringSaveFlush) {
          return { ok: false, stale: true, error: "Save in progress." };
        }
        setBusy(true);
        try {
          const beforeSlide = deckRef.current?.slides[activeSlideIndexRef.current] ?? null;
          const beforePaths = new Set(beforeSlide?.elements.map((e) => e.dataPath) ?? []);

          const res = await invokeRef.current<SlidesApplyOpsResult>("apply_ops", {
            grant_id: captured.grantId,
            staged_path: captured.stagedPath,
            ops,
          });
          if (!isTargetStillCurrent(epoch, captured)) {
            return { ok: false, stale: true, error: "Presentation changed." };
          }

          let preferredPath = options?.preferredDataPath;
          if (options?.selectNewestElement) {
            const targetIdx =
              options.nextSlideIndex !== undefined
                ? options.nextSlideIndex
                : activeSlideIndexRef.current;
            const afterSlide = res.slides[targetIdx] ?? null;
            const added = afterSlide?.elements.find((e) => !beforePaths.has(e.dataPath));
            if (added) preferredPath = added.dataPath;
          }

          applyDeckUpdate(res, {
            nextSlideIndex: options?.nextSlideIndex,
            preferredDataPath: preferredPath,
            preserveNotesFocus: options?.preserveNotesFocus,
            fromValidationFlush: options?.fromValidationFlush,
          });
          return { ok: true, result: res };
        } catch (cause) {
          const msg = errorText(cause, "Could not apply slide edit.");
          if (isTargetStillCurrent(epoch, captured)) {
            const unknownStage = Boolean(
              failedStageRef.current?.unknownStage || isUnknownStageError(msg),
            );
            failedStageRef.current = {
              message: msg,
              unknownStage,
              textDraft: pendingTextRef.current ?? failedStageRef.current?.textDraft ?? null,
              notesDraft: pendingNotesRef.current ?? failedStageRef.current?.notesDraft ?? null,
            };
            setFailedStageError(msg);
            setFailedStageUnknown(unknownStage);
            const baseCount = deckRef.current?.undoDepth ?? 0;
            reportDirty(true, Math.max(1, baseCount + 1));
            notifyRef.current?.({ kind: "error", message: msg });
            onErrorRef.current?.("apply_ops", cause);
            return { ok: false, error: msg };
          }
          return { ok: false, stale: true, error: msg };
        } finally {
          if (mountedRef.current) setBusy(false);
        }
      });

      opChainRef.current = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
    [applyDeckUpdate, isTargetStillCurrent, reportDirty],
  );

  // Flush any pending debounced text or speaker-notes edits to staged_path.
  // Preserves failed drafts and returns { ok: false } when staging fails so
  // Save / Save & Leave / Export never proceed on stale staged bytes.
  const flushPendingEdits = useCallback(
    async (options?: {
      retryFailed?: boolean;
      allowDuringSaveFlush?: boolean;
      fromValidationFlush?: boolean;
    }): Promise<{ ok: boolean; error?: string }> => {
      if (pendingTextTimerRef.current !== null) {
        clearTimeout(pendingTextTimerRef.current);
        pendingTextTimerRef.current = null;
      }
      if (pendingNotesTimerRef.current !== null) {
        clearTimeout(pendingNotesTimerRef.current);
        pendingNotesTimerRef.current = null;
      }

      if (failedStageRef.current?.unknownStage) {
        return { ok: false, error: failedStageRef.current.message };
      }
      if (savingRef.current && !options?.allowDuringSaveFlush) {
        return { ok: false, error: "Save in progress." };
      }

      const textPending =
        pendingTextRef.current ??
        (options?.retryFailed ? failedStageRef.current?.textDraft ?? null : null);
      const notesPending =
        pendingNotesRef.current ??
        (options?.retryFailed ? failedStageRef.current?.notesDraft ?? null : null);

      const ops: SlideOp[] = [];
      if (textPending) {
        const currentSlide = deckRef.current?.slides.find(
          (s, idx) => (s.index || idx + 1) === textPending.slideIndex,
        );
        const currentEl = currentSlide?.elements.find(
          (el) => el.dataPath === textPending.dataPath,
        );
        if (!currentEl || currentEl.text !== textPending.text) {
          ops.push({
            op: "set_text",
            dataPath: textPending.dataPath,
            text: textPending.text,
          });
        }
      }

      if (notesPending) {
        const currentSlide = deckRef.current?.slides.find(
          (s, idx) => (s.index || idx + 1) === notesPending.slideIndex,
        );
        if (!currentSlide || currentSlide.notes !== notesPending.notes) {
          ops.push({
            op: "set_notes",
            slideIndex: notesPending.slideIndex,
            notes: notesPending.notes,
          });
        }
      }

      if (ops.length > 0 && binarySessionRef.current) {
        if (pendingTextRef.current === textPending) {
          pendingTextRef.current = null;
        }
        if (pendingNotesRef.current === notesPending) {
          pendingNotesRef.current = null;
        }
        const outcome = await dispatchOps(ops, {
          allowDuringSaveFlush: options?.allowDuringSaveFlush,
          fromValidationFlush: options?.fromValidationFlush,
        });
        if (!outcome.ok) {
          if (!outcome.stale) {
            if (textPending && pendingTextRef.current === null) {
              pendingTextRef.current = textPending;
              setInlineTextDraft(textPending);
            }
            if (notesPending && pendingNotesRef.current === null) {
              pendingNotesRef.current = notesPending;
              setNotesDraft(notesPending);
            }
            const unknownStage = Boolean(
              failedStageRef.current?.unknownStage || isUnknownStageError(outcome.error),
            );
            failedStageRef.current = {
              message: outcome.error,
              unknownStage,
              textDraft: pendingTextRef.current ?? textPending,
              notesDraft: pendingNotesRef.current ?? notesPending,
            };
            setFailedStageError(outcome.error);
            setFailedStageUnknown(unknownStage);
            const baseCount = deckRef.current?.undoDepth ?? 0;
            reportDirty(true, Math.max(1, baseCount + 1));
          }
          return { ok: false, error: outcome.error };
        }
        return { ok: true };
      }

      await opChainRef.current;
      if (failedStageRef.current) {
        return { ok: false, error: failedStageRef.current.message };
      }
      return { ok: true };
    },
    [dispatchOps, reportDirty],
  );

  // Shared pre-output choke point for Save, Save & Leave, and Export PDF:
  // awaits in-flight operations, flushes pending debounced drafts, and blocks
  // output whenever any staged write failed or left the stage unknown.
  const ensureStageSyncedForOutput = useCallback(
    async (
      actionLabel: "save" | "export PDF",
      options?: { fromValidation?: boolean },
    ): Promise<{ ok: true } | { ok: false; error: string }> => {
      if (options?.fromValidation) {
        flushingForValidationRef.current = true;
      }
      try {
        await inspectPromiseRef.current;
        const inspected = inspectedTargetRef.current;
        const target = activeTargetRef.current;
        const inspectCurrent = Boolean(
          deckRef.current &&
            inspected &&
            inspected.epoch === requestEpochRef.current &&
            inspected.path === target.path &&
            inspected.grantId === target.grantId &&
            inspected.stagedPath === target.stagedPath,
        );
        if (!inspectCurrent) {
          return {
            ok: false,
            error: `Cannot ${actionLabel}: presentation is still loading or failed to inspect.`,
          };
        }
        await opChainRef.current;
        if (failedStageRef.current) {
          const suffix = failedStageRef.current.unknownStage
            ? "Discard all edits and reopen Edit from disk."
            : "Retry sync or discard the failed draft first.";
          return {
            ok: false,
            error: `Cannot ${actionLabel}: last slide edit failed to stage (${failedStageRef.current.message}). ${suffix}`,
          };
        }
        const flush = await flushPendingEdits({
          allowDuringSaveFlush: options?.fromValidation,
          fromValidationFlush: options?.fromValidation,
        });
        const postFlushFailure = failedStageRef.current as FailedStageState | null;
        if (!flush.ok || postFlushFailure) {
          const msg =
            postFlushFailure?.message ||
            flush.error ||
            "Could not apply slide edit.";
          const suffix = postFlushFailure?.unknownStage
            ? "Discard all edits and reopen Edit from disk."
            : "Retry sync or discard the failed draft first.";
          return {
            ok: false,
            error: `Cannot ${actionLabel}: last slide edit failed to stage (${msg}). ${suffix}`,
          };
        }
        return { ok: true };
      } finally {
        if (options?.fromValidation) {
          flushingForValidationRef.current = false;
        }
      }
    },
    [flushPendingEdits],
  );

  const handleRetryFailedStage = useCallback(() => {
    if (
      savingRef.current ||
      flushingForValidationRef.current ||
      failedStageRef.current?.unknownStage
    ) {
      return;
    }
    void flushPendingEdits({ retryFailed: true });
  }, [flushPendingEdits]);

  const handleDiscardFailedDraft = useCallback(() => {
    const failed = failedStageRef.current;
    const session = binarySessionRef.current;
    if (
      !failed ||
      failed.unknownStage ||
      !session ||
      savingRef.current ||
      flushingForValidationRef.current
    ) {
      return;
    }

    const captured = {
      path: activeTargetRef.current.path,
      grantId: session.grantId,
      stagedPath: session.stagedPath,
    };
    const epoch = requestEpochRef.current;

    const verifyTask = opChainRef.current.then(async () => {
      if (!isTargetStillCurrent(epoch, captured)) return;
      const currentFailed = failedStageRef.current;
      if (!currentFailed || currentFailed.unknownStage) return;
      setBusy(true);
      try {
        const inspected = await invokeRef.current<SlidesInspectResult>("inspect", {
          path: captured.path,
          cwd: cwd ?? null,
          visit_id: visitId || null,
          grant_id: captured.grantId,
          staged_path: captured.stagedPath,
        });
        if (!isTargetStillCurrent(epoch, captured)) return;

        const failure = inspectionFailure(inspected);
        if (failure) throw new Error(failure);

        if (detectLeakedStageMutation(inspected, deckRef.current, currentFailed)) {
          const unknownMsg =
            "Staged presentation reflects the failed edit and is in an unknown state. Discard all edits and reopen Edit from disk.";
          failedStageRef.current = {
            ...currentFailed,
            message: unknownMsg,
            unknownStage: true,
          };
          setFailedStageError(unknownMsg);
          setFailedStageUnknown(true);
          const baseCount = deckRef.current?.undoDepth ?? 0;
          reportDirty(true, Math.max(1, baseCount + 1));
          notifyRef.current?.({ kind: "error", message: unknownMsg });
          onErrorRef.current?.("verify_stage", new Error(unknownMsg));
          return;
        }

        deckRef.current = inspected;
        setDeck(inspected);
        clearPendingTimers(true);
        const currentSlide = inspected.slides[activeSlideIndexRef.current] ?? null;
        if (notesInputRef.current) {
          notesInputRef.current.value = currentSlide?.notes ?? "";
        }
        reportDirty(inspected.undoDepth > 0, inspected.undoDepth);
      } catch (cause) {
        if (!isTargetStillCurrent(epoch, captured)) return;
        const unknownMsg = `Could not verify staged presentation state (${errorText(
          cause,
          currentFailed.message,
        )}). Discard all edits and reopen Edit from disk.`;
        failedStageRef.current = {
          ...currentFailed,
          message: unknownMsg,
          unknownStage: true,
        };
        setFailedStageError(unknownMsg);
        setFailedStageUnknown(true);
        const baseCount = deckRef.current?.undoDepth ?? 0;
        reportDirty(true, Math.max(1, baseCount + 1));
        notifyRef.current?.({ kind: "error", message: unknownMsg });
        onErrorRef.current?.("verify_stage", cause);
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    });

    opChainRef.current = verifyTask.then(
      () => undefined,
      () => undefined,
    );
  }, [clearPendingTimers, cwd, isTargetStillCurrent, reportDirty, visitId]);

  const flushPendingEditsRef = useRef(flushPendingEdits);
  flushPendingEditsRef.current = flushPendingEdits;

  // Inspect presentation whenever (file.path, binarySession?.grantId, binarySession?.stagedPath) changes.
  useEffect(() => {
    clearPendingTimers(true);
    inspectedTargetRef.current = null;
    const epoch = ++requestEpochRef.current;
    const captured = {
      path: file.path,
      grantId: binarySession?.grantId ?? null,
      stagedPath: binarySession?.stagedPath ?? null,
    };

    const cached = getCachedSlidesViewState(file.path, binarySession?.grantId ?? null);
    setToolsPinned(cached?.toolsPinned ?? false);
    setToolsOpen(false);
    if (cached) {
      setActiveSlideIndex(cached.activeSlideIndex);
      setZoom(cached.zoom);
      setFilmstripOpen(cached.filmstripOpen);
      setNotesOpen(cached.notesOpen);
      setSelectedDataPath(cached.selectedDataPath);
      if (captured.grantId) {
        if (cached.inlineTextDraft) {
          pendingTextRef.current = cached.inlineTextDraft;
          setInlineTextDraft(cached.inlineTextDraft);
        }
        if (cached.notesDraft) {
          pendingNotesRef.current = cached.notesDraft;
          setNotesDraft(cached.notesDraft);
        }
      }
    } else {
      setActiveSlideIndex(0);
      setSelectedDataPath(null);
    }

    setLoading(true);
    setInspectError(null);

    const args: Record<string, unknown> = {
      path: file.path,
      cwd: cwd ?? null,
      visit_id: visitId || null,
    };
    if (binarySession) {
      args.grant_id = binarySession.grantId;
      args.staged_path = binarySession.stagedPath;
    }

    const inspectTask = invokeRef.current<SlidesInspectResult>("inspect", args).then(
      (res) => {
        if (!isTargetStillCurrent(epoch, captured)) return;
        const addFirstSlide = pendingAddFirstSlideRef.current === captured.path;
        pendingAddFirstSlideRef.current = null;
        const failure = inspectionFailure(res);
        deckRef.current = res;
        setDeck(res);
        setLoading(false);
        setInspectError(failure);
        if (failure) return;
        inspectedTargetRef.current = { epoch, ...captured };

        const nextIdx =
          res.slides.length > 0
            ? Math.min(Math.max(0, cached?.activeSlideIndex ?? 0), res.slides.length - 1)
            : 0;
        activeSlideIndexRef.current = nextIdx;
        setActiveSlideIndex(nextIdx);

        const nextSlide = res.slides[nextIdx] ?? null;
        const nextPath = sanitizeSelectedDataPath(
          nextSlide,
          cached?.selectedDataPath ?? null,
        );
        selectedDataPathRef.current = nextPath;
        setSelectedDataPath(nextPath);

        if (captured.grantId) {
          let clearedCachedDraft = false;
          const pendingText = pendingTextRef.current;
          if (pendingText) {
            const inspectedSlide = res.slides.find(
              (s, idx) => (s.index || idx + 1) === pendingText.slideIndex,
            );
            const inspectedEl = inspectedSlide?.elements.find(
              (el) => el.dataPath === pendingText.dataPath,
            );
            const alreadyStaged = Boolean(
              (inspectedEl && inspectedEl.text === pendingText.text) ||
                (inspectedEl?.kind === "title" && inspectedSlide?.title === pendingText.text),
            );
            if (alreadyStaged) {
              pendingTextRef.current = null;
              if (pendingTextTimerRef.current !== null) {
                clearTimeout(pendingTextTimerRef.current);
                pendingTextTimerRef.current = null;
              }
              setInlineTextDraft(null);
              clearedCachedDraft = true;
            }
          }
          const pendingNotes = pendingNotesRef.current;
          if (pendingNotes) {
            const inspectedSlide = res.slides.find(
              (s, idx) => (s.index || idx + 1) === pendingNotes.slideIndex,
            );
            if (inspectedSlide && inspectedSlide.notes === pendingNotes.notes) {
              pendingNotesRef.current = null;
              if (pendingNotesTimerRef.current !== null) {
                clearTimeout(pendingNotesTimerRef.current);
                pendingNotesTimerRef.current = null;
              }
              setNotesDraft(null);
              clearedCachedDraft = true;
            }
          }
          if (clearedCachedDraft) {
            setCachedSlidesViewState(captured.path, captured.grantId, {
              ...latestViewportRef.current,
              activeSlideIndex: nextIdx,
              selectedDataPath: nextPath,
              inlineTextDraft: pendingTextRef.current,
              notesDraft: pendingNotesRef.current,
            });
          }

          const hasPendingText = Boolean(pendingTextRef.current);
          const hasPendingNotes = Boolean(pendingNotesRef.current);
          const hasPendingDraft = hasPendingText || hasPendingNotes;
          const nextDirty = res.undoDepth > 0 || hasPendingDraft;
          const nextEditCount =
            res.undoDepth > 0 ? res.undoDepth : hasPendingDraft ? 1 : 0;
          // Reconciliation during an in-flight Save validation only confirms an
          // already-reported dirty draft; re-reporting dirty here bumps the
          // host dirty revision and makes runBeforeSaveValidation drop
          // confirmation. Real user edits still report dirty unconditionally.
          if (!(flushingForValidationRef.current && reportedDirtyRef.current && nextDirty)) {
            reportDirty(nextDirty, nextEditCount);
          }
          if (hasPendingText && pendingTextTimerRef.current === null) {
            pendingTextTimerRef.current = setTimeout(() => {
              pendingTextTimerRef.current = null;
              void flushPendingEditsRef.current();
            }, TEXT_DEBOUNCE_MS);
          }
          if (hasPendingNotes && pendingNotesTimerRef.current === null) {
            pendingNotesTimerRef.current = setTimeout(() => {
              pendingNotesTimerRef.current = null;
              void flushPendingEditsRef.current();
            }, NOTES_DEBOUNCE_MS);
          }
        }

        // Complete deferred "Add first slide" flow when user clicked it in Read mode.
        if (
          addFirstSlide &&
          captured.grantId &&
          res.slideCount === 0 &&
          !res.legacyPpt &&
          !res.oversize &&
          res.officecliAvailable
        ) {
          void dispatchOps(
            [{ op: "add_slide", afterIndex: 0, title: "Untitled Slide" }],
            { nextSlideIndex: 0 },
          );
        }
      },
      (cause) => {
        if (!isTargetStillCurrent(epoch, captured)) return;
        pendingAddFirstSlideRef.current = null;
        deckRef.current = null;
        setDeck(null);
        setLoading(false);
        setInspectError(errorText(cause, "Failed to inspect presentation."));
      },
    );
    inspectPromiseRef.current = inspectTask.then(
      () => undefined,
      () => undefined,
    );
  }, [
    binarySession?.grantId,
    binarySession?.stagedPath,
    clearPendingTimers,
    cwd,
    dispatchOps,
    file.path,
    inspectRetryTick,
    isTargetStillCurrent,
    reportDirty,
    visitId,
  ]);

  // Publish edit capability to FileViewer.
  useEffect(() => {
    if (loading) {
      if (mode === "edit" && binarySession) {
        onEditCapabilityChangeRef.current({ editable: true, disabledReason: null });
      } else {
        onEditCapabilityChangeRef.current({
          editable: false,
          disabledReason: "Loading presentation…",
        });
      }
      return;
    }
    if (isLegacyPpt) {
      onEditCapabilityChangeRef.current({
        editable: false,
        disabledReason: "Legacy .ppt is read-only — save as .pptx to edit",
      });
      return;
    }
    if (isOversize) {
      onEditCapabilityChangeRef.current({
        editable: false,
        disabledReason: "Exceeds 50 MiB binary edit cap",
      });
      return;
    }
    if (isOfficecliUnavailable) {
      onEditCapabilityChangeRef.current({
        editable: false,
        disabledReason: "officecli binary unavailable",
      });
      return;
    }
    if (inspectError) {
      onEditCapabilityChangeRef.current({
        editable: false,
        disabledReason: "Presentation could not be loaded",
      });
      return;
    }
    onEditCapabilityChangeRef.current({ editable: true, disabledReason: null });
  }, [
    binarySession,
    inspectError,
    isLegacyPpt,
    isOfficecliUnavailable,
    isOversize,
    loading,
    mode,
  ]);

  // Publish status bar left/right strings to FileViewer (data-path lives HERE only,
  // never floating over the slide canvas).
  useEffect(() => {
    if (loading) {
      onStatusChangeRef.current({
        left: "Rendering via officecli view html…",
        right: "Loading",
      });
      return;
    }
    const sizeText = formatBytes(effectiveSizeBytes);
    const verText = formatVersionTag(deck?.officecliVersion);
    if (isLegacyPpt) {
      onStatusChangeRef.current({
        left: `PPT · Legacy binary (read-only) · ${sizeText}`,
        right:
          slideCount > 0
            ? `Slide ${safeSlideIndex + 1} of ${slideCount} · Read-only`
            : "Read-only",
      });
      return;
    }
    if (isOversize) {
      onStatusChangeRef.current({
        left: `PPTX · ${sizeText} (exceeds 50 MiB C30 cap) · Read-only`,
        right:
          slideCount > 0
            ? `Slide ${safeSlideIndex + 1} of ${slideCount} · Read-only`
            : "Read-only",
      });
      return;
    }
    if (isOfficecliUnavailable) {
      onStatusChangeRef.current({
        left: `PPTX · officecli unavailable · ${sizeText}`,
        right: "Read-only",
      });
      return;
    }
    if (inspectError) {
      onStatusChangeRef.current({
        left: `PPTX · ${sizeText}`,
        right: "Error",
      });
      return;
    }
    if (slideCount === 0) {
      onStatusChangeRef.current({
        left: `PPTX · 0 slides · ${sizeText} · ${verText}`,
        right: "Empty presentation",
      });
      return;
    }
    const aspectText = formatAspectDescriptor(deck?.aspectRatio);
    onStatusChangeRef.current({
      left: `PPTX · ${aspectText} · ${sizeText} · ${verText} (surgical OOXML)`,
      right: isEditMode
        ? `Slide ${safeSlideIndex + 1} of ${slideCount} · ${selectedDataPath ?? "Edit mode"}`
        : `Slide ${safeSlideIndex + 1} of ${slideCount} · Read mode`,
    });
  }, [
    deck?.aspectRatio,
    deck?.officecliVersion,
    effectiveSizeBytes,
    inspectError,
    isEditMode,
    isLegacyPpt,
    isOfficecliUnavailable,
    isOversize,
    loading,
    safeSlideIndex,
    selectedDataPath,
    slideCount,
  ]);

  // Register C30 before-save validation hook (flushes pending text/notes first and blocks Save
  // whenever any staged write failed — including carried-forward debounced failures).
  useEffect(() => {
    if (!binarySession) {
      registerBeforeSaveValidateRef.current(null);
      return;
    }
    registerBeforeSaveValidateRef.current(async () => {
      const captured = {
        path: activeTargetRef.current.path,
        grantId: binarySession.grantId,
        stagedPath: binarySession.stagedPath,
      };
      const sync = await ensureStageSyncedForOutput("save", { fromValidation: true });
      if (!sync.ok) {
        return { valid: false, errors: [sync.error] };
      }
      const res = await invokeRef.current<SlidesValidateResult>("validate", {
        grant_id: captured.grantId,
        staged_path: captured.stagedPath,
      });
      return {
        valid: Boolean(res?.valid),
        errors: Array.isArray(res?.errors) ? res.errors.map(String) : [],
      };
    });
    return () => registerBeforeSaveValidateRef.current(null);
  }, [binarySession, ensureStageSyncedForOutput]);

  // Register discard handler (cancels pending timers & clears grant view cache).
  useEffect(() => {
    registerDiscardHandlerRef.current(() => {
      requestEpochRef.current += 1;
      pendingAddFirstSlideRef.current = null;
      clearPendingTimers(true);
      const session = binarySessionRef.current;
      if (session) {
        deleteCachedSlidesViewState(activeTargetRef.current.path, session.grantId);
      }
      reportDirty(false, 0);
    });
    return () => registerDiscardHandlerRef.current(null);
  }, [clearPendingTimers, reportDirty]);

  // Register Export PDF handler.
  const canExportPdf = !loading && slideCount > 0;
  useEffect(() => {
    if (!canExportPdf) {
      registerExportPdfHandlerRef.current(null);
      return;
    }
    registerExportPdfHandlerRef.current(async () => {
      const currentDeck = deckRef.current;
      if (!currentDeck || currentDeck.slides.length === 0) return;
      const startEpoch = requestEpochRef.current;
      const startVisitId = visitIdRef.current;
      const startTarget = { ...activeTargetRef.current };
      const isExportStillCurrent = () =>
        visitIdRef.current === startVisitId && isTargetStillCurrent(startEpoch, startTarget);
      const exportFn = window.lensElectron?.exportSlidesPdf;
      if (typeof exportFn !== "function") {
        if (isExportStillCurrent()) {
          emitNonErrorNotice({
            kind: "info",
            message: "Export PDF is available in the Lens desktop app.",
          });
        }
        return;
      }
      if (binarySessionRef.current) {
        const sync = await ensureStageSyncedForOutput("export PDF", {
          fromValidation: savingRef.current,
        });
        if (!isExportStillCurrent()) return;
        if (!sync.ok) {
          notifyRef.current?.({ kind: "error", message: sync.error });
          onErrorRef.current?.("export_pdf", new Error(sync.error));
          return;
        }
      }
      const latestDeck = deckRef.current ?? currentDeck;
      const completeness = analyzeExportCompleteness(latestDeck.slides);
      if (!completeness.complete) {
        if (!isExportStillCurrent()) return;
        const message = `Cannot export complete PDF: ${completeness.summary}. Open in PowerPoint or LibreOffice for a complete PDF export.`;
        notifyRef.current?.({
          kind: "error",
          message,
        });
        onErrorRef.current?.("export_pdf", new Error(message));
        return;
      }
      const html = buildExportPdfHtml({
        title: fileBasename(startTarget.path),
        widthPt: latestDeck.widthPt,
        heightPt: latestDeck.heightPt,
        slides: latestDeck.slides,
      });
      try {
        const result = await exportFn({
          html,
          defaultFileName: defaultPdfFileName(startTarget.path),
        });
        if (!isExportStillCurrent()) return;
        if (result && "saved" in result && result.saved) {
          emitNonErrorNotice({
            kind: "success",
            message: `Exported PDF to ${result.path}`,
          });
        }
      } catch (cause) {
        if (!isExportStillCurrent()) return;
        notifyRef.current?.({
          kind: "error",
          message: errorText(cause, "Could not export presentation to PDF."),
        });
        onErrorRef.current?.("export_pdf", cause);
      }
    });
    return () => registerExportPdfHandlerRef.current(null);
  }, [canExportPdf, emitNonErrorNotice, ensureStageSyncedForOutput, file.path, isTargetStillCurrent]);

  // Handlers for slide navigation, editing, undo/redo, notes, and toolbar actions.
  const handleSelectSlide = useCallback(
    (index: number) => {
      if (index === activeSlideIndexRef.current) return;
      if (!savingRef.current && !flushingForValidationRef.current) {
        void flushPendingEdits().then((res) => {
          if (res.ok && !failedStageRef.current) {
            if (pendingTextRef.current === null) setInlineTextDraft(null);
            if (pendingNotesRef.current === null) setNotesDraft(null);
          }
        });
      }
      const currentSlides = deckRef.current?.slides ?? [];
      const clamped = Math.min(Math.max(0, index), Math.max(0, currentSlides.length - 1));
      activeSlideIndexRef.current = clamped;
      setActiveSlideIndex(clamped);
      const nextSlide = currentSlides[clamped] ?? null;
      const nextSelected = sanitizeSelectedDataPath(nextSlide, null);
      selectedDataPathRef.current = nextSelected;
      setSelectedDataPath(nextSelected);
    },
    [flushPendingEdits],
  );

  const handleSelectElement = useCallback(
    (dataPath: string) => {
      if (
        !savingRef.current &&
        !flushingForValidationRef.current &&
        pendingTextRef.current &&
        pendingTextRef.current.dataPath !== dataPath
      ) {
        void flushPendingEdits();
      }
      selectedDataPathRef.current = dataPath;
      setSelectedDataPath(dataPath);
    },
    [flushPendingEdits],
  );

  const handleInlineTextChange = useCallback(
    (dataPath: string, text: string) => {
      if (
        !isEditMode ||
        !activeSlide ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      const slideIdx = activeSlide.index || safeSlideIndex + 1;
      const draft: PendingTextEdit = { dataPath, slideIndex: slideIdx, text };
      pendingTextRef.current = draft;
      setInlineTextDraft(draft);

      const baseCount = deckRef.current?.undoDepth ?? 0;
      reportDirty(true, Math.max(1, baseCount + 1));

      if (pendingTextTimerRef.current !== null) {
        clearTimeout(pendingTextTimerRef.current);
      }
      pendingTextTimerRef.current = setTimeout(() => {
        pendingTextTimerRef.current = null;
        void flushPendingEdits();
      }, TEXT_DEBOUNCE_MS);
    },
    [activeSlide, flushPendingEdits, isEditMode, reportDirty, safeSlideIndex],
  );

  const handleInlineTextBlur = useCallback(() => {
    if (pendingTextRef.current && !savingRef.current && !flushingForValidationRef.current) {
      void flushPendingEdits();
    }
  }, [flushPendingEdits]);

  const handleNotesChange = useCallback(
    (nextNotes: string) => {
      if (
        !isEditMode ||
        !activeSlide ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      const slideIdx = activeSlide.index || safeSlideIndex + 1;
      const draft: PendingNotesEdit = { slideIndex: slideIdx, notes: nextNotes };
      pendingNotesRef.current = draft;
      setNotesDraft(draft);

      const baseCount = deckRef.current?.undoDepth ?? 0;
      reportDirty(true, Math.max(1, baseCount + 1));

      if (pendingNotesTimerRef.current !== null) {
        clearTimeout(pendingNotesTimerRef.current);
      }
      pendingNotesTimerRef.current = setTimeout(() => {
        pendingNotesTimerRef.current = null;
        void flushPendingEdits();
      }, NOTES_DEBOUNCE_MS);
    },
    [activeSlide, flushPendingEdits, isEditMode, reportDirty, safeSlideIndex],
  );

  const handleNotesBlur = useCallback(() => {
    if (pendingNotesRef.current && !savingRef.current && !flushingForValidationRef.current) {
      void flushPendingEdits();
    }
  }, [flushPendingEdits]);

  const handleUndo = useCallback(
    async (preserveNotesFocus = false) => {
      if (
        !binarySessionRef.current ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      const hasPendingDraft = Boolean(pendingTextRef.current || pendingNotesRef.current);
      if (hasPendingDraft) {
        const flush = await flushPendingEdits();
        if (!flush.ok) return;
      }
      if (!deckRef.current?.canUndo && !hasPendingDraft) return;
      await dispatchOps([{ op: "undo" }], { preserveNotesFocus });
    },
    [dispatchOps, flushPendingEdits],
  );

  const handleRedo = useCallback(
    async (preserveNotesFocus = false) => {
      if (
        !binarySessionRef.current ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      if (!deckRef.current?.canRedo) return;
      clearPendingTimers(true);
      await dispatchOps([{ op: "redo" }], { preserveNotesFocus });
    },
    [clearPendingTimers, dispatchOps],
  );

  const handleInsertTextbox = useCallback(async () => {
    if (
      !isEditMode ||
      !activeSlideNumber ||
      savingRef.current ||
      flushingForValidationRef.current ||
      failedStageRef.current?.unknownStage
    ) {
      return;
    }
    await flushPendingEdits();
    await dispatchOps(
      [
        {
          op: "add_textbox",
          slideIndex: activeSlideNumber,
          text: "New text box",
          x: 120,
          y: 160,
          width: 320,
          height: 80,
        },
      ],
      { selectNewestElement: true },
    );
  }, [activeSlideNumber, dispatchOps, flushPendingEdits, isEditMode]);

  const handleInsertShape = useCallback(async () => {
    if (
      !isEditMode ||
      !activeSlideNumber ||
      savingRef.current ||
      flushingForValidationRef.current ||
      failedStageRef.current?.unknownStage
    ) {
      return;
    }
    await flushPendingEdits();
    await dispatchOps(
      [
        {
          op: "add_shape",
          slideIndex: activeSlideNumber,
          shapeType: "roundRect",
          text: "Callout",
          x: 160,
          y: 220,
          width: 240,
          height: 110,
        },
      ],
      { selectNewestElement: true },
    );
  }, [activeSlideNumber, dispatchOps, flushPendingEdits, isEditMode]);

  const handleInsertImage = useCallback(async () => {
    if (
      !isEditMode ||
      !activeSlideNumber ||
      savingRef.current ||
      flushingForValidationRef.current ||
      failedStageRef.current?.unknownStage
    ) {
      return;
    }
    const pickImage = window.lensElectron?.pickImageFilePath;
    if (typeof pickImage !== "function") {
      emitNonErrorNotice({
        kind: "info",
        message: "Image picker is available in the Lens desktop app.",
      });
      return;
    }
    let imagePath: string | null = null;
    try {
      imagePath = await pickImage();
    } catch (cause) {
      notifyRef.current?.({
        kind: "error",
        message: errorText(cause, "Could not open image picker."),
      });
      onErrorRef.current?.("pick_image", cause);
      return;
    }
    if (!imagePath || savingRef.current || flushingForValidationRef.current) return;
    await flushPendingEdits();
    await dispatchOps(
      [
        {
          op: "add_image",
          slideIndex: activeSlideNumber,
          imagePath,
          x: 140,
          y: 140,
          width: 280,
          height: 200,
        },
      ],
      { selectNewestElement: true },
    );
  }, [activeSlideNumber, dispatchOps, emitNonErrorNotice, flushPendingEdits, isEditMode]);

  const handleStyleChange = useCallback(
    async (patch: {
      fontSizePt?: number;
      bold?: boolean;
      italic?: boolean;
      align?: "left" | "center";
      color?: string;
    }) => {
      const targetPath = selectedDataPathRef.current;
      if (
        !isEditMode ||
        !targetPath ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      await flushPendingEdits();
      await dispatchOps([{ op: "set_style", dataPath: targetPath, ...patch }]);
    },
    [dispatchOps, flushPendingEdits, isEditMode],
  );

  const handleResizeCommit = useCallback(
    async (
      dataPath: string,
      bounds: { x: number; y: number; width: number; height: number },
    ) => {
      if (
        !isEditMode ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      await flushPendingEdits();
      await dispatchOps([{ op: "set_bounds", dataPath, ...bounds }]);
    },
    [dispatchOps, flushPendingEdits, isEditMode],
  );

  const handleDeleteElement = useCallback(async () => {
    const targetPath = selectedDataPathRef.current;
    if (
      !isEditMode ||
      !targetPath ||
      savingRef.current ||
      flushingForValidationRef.current ||
      failedStageRef.current?.unknownStage
    ) {
      return;
    }
    clearPendingTimers(true);
    await dispatchOps([{ op: "remove_element", dataPath: targetPath }]);
  }, [clearPendingTimers, dispatchOps, isEditMode]);

  const handleAddSlide = useCallback(async () => {
    if (
      !isEditMode ||
      savingRef.current ||
      flushingForValidationRef.current ||
      failedStageRef.current?.unknownStage
    ) {
      return;
    }
    await flushPendingEdits();
    const afterIndex = activeSlideNumber;
    const nextIdx = slideCount === 0 ? 0 : safeSlideIndex + 1;
    await dispatchOps(
      [{ op: "add_slide", afterIndex, title: "Untitled Slide" }],
      { nextSlideIndex: nextIdx, preferredDataPath: null },
    );
  }, [activeSlideNumber, dispatchOps, flushPendingEdits, isEditMode, safeSlideIndex, slideCount]);

  const handleAddFirstSlide = useCallback(() => {
    if (
      savingRef.current ||
      flushingForValidationRef.current ||
      failedStageRef.current?.unknownStage
    ) {
      return;
    }
    if (isEditMode) {
      void handleAddSlide();
      return;
    }
    pendingAddFirstSlideRef.current = file.path;
    onRequestModeChange("edit");
  }, [file.path, handleAddSlide, isEditMode, onRequestModeChange]);

  const handleMoveSlideUp = useCallback(
    async (slideNumber: number) => {
      if (
        !isEditMode ||
        slideNumber <= 1 ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      await flushPendingEdits();
      await dispatchOps(
        [{ op: "move_slide", fromIndex: slideNumber, toIndex: slideNumber - 1 }],
        { nextSlideIndex: Math.max(0, safeSlideIndex - 1) },
      );
    },
    [dispatchOps, flushPendingEdits, isEditMode, safeSlideIndex],
  );

  const handleMoveSlideDown = useCallback(
    async (slideNumber: number) => {
      if (
        !isEditMode ||
        slideNumber >= slideCount ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      await flushPendingEdits();
      await dispatchOps(
        [{ op: "move_slide", fromIndex: slideNumber, toIndex: slideNumber + 1 }],
        { nextSlideIndex: Math.min(slideCount - 1, safeSlideIndex + 1) },
      );
    },
    [dispatchOps, flushPendingEdits, isEditMode, safeSlideIndex, slideCount],
  );

  const handleDuplicateSlide = useCallback(
    async (slideNumber: number) => {
      if (
        !isEditMode ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      await flushPendingEdits();
      await dispatchOps([{ op: "duplicate_slide", slideIndex: slideNumber }], {
        nextSlideIndex: slideCount,
        preferredDataPath: null,
      });
    },
    [dispatchOps, flushPendingEdits, isEditMode, slideCount],
  );

  const handleDeleteSlide = useCallback(
    async (slideNumber: number) => {
      if (
        !isEditMode ||
        slideCount <= 1 ||
        savingRef.current ||
        flushingForValidationRef.current ||
        failedStageRef.current?.unknownStage
      ) {
        return;
      }
      clearPendingTimers(true);
      await dispatchOps([{ op: "delete_slide", slideIndex: slideNumber }], {
        nextSlideIndex: Math.max(0, safeSlideIndex - 1),
        preferredDataPath: null,
      });
    },
    [clearPendingTimers, dispatchOps, isEditMode, safeSlideIndex, slideCount],
  );

  const closePopover = useCallback((restoreFocus = false) => {
    const targetBtn =
      openPopover === "toolbar"
        ? toolbarMoreBtnRef.current
        : openPopover === "zoom"
          ? zoomMoreBtnRef.current
          : null;
    setOpenPopover(null);
    if (restoreFocus) {
      targetBtn?.focus();
    }
  }, [openPopover]);

  const handleMenuKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLDivElement>) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closePopover(true);
        return;
      }
      if (ev.key === "Tab") {
        setOpenPopover(null);
        return;
      }
      const items = Array.from(
        ev.currentTarget.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), .sl-swatch:not(:disabled)',
        ),
      );
      if (items.length === 0) return;
      const active = document.activeElement as HTMLButtonElement | null;
      const idx = active ? items.indexOf(active) : -1;
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        ev.stopPropagation();
        items[(idx + 1 + items.length) % items.length]?.focus();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        ev.stopPropagation();
        items[(idx - 1 + items.length) % items.length]?.focus();
      } else if (ev.key === "Home") {
        ev.preventDefault();
        ev.stopPropagation();
        items[0]?.focus();
      } else if (ev.key === "End") {
        ev.preventDefault();
        ev.stopPropagation();
        items[items.length - 1]?.focus();
      }
    },
    [closePopover],
  );

  // Move focus into the zoom popover menu when opened.
  useEffect(() => {
    if (openPopover !== "zoom") return;
    const menu = zoomMenuRef.current;
    if (!menu) return;
    const preferred =
      menu.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)') ??
      menu.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)');
    preferred?.focus();
  }, [openPopover]);

  // Close popovers on outside click.
  useEffect(() => {
    if (!openPopover) return;
    const onDocClick = () => setOpenPopover(null);
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, [openPopover]);

  // Keyboard shortcuts: Escape (popovers), Ctrl/Cmd+Z / Ctrl/Cmd+Y / Ctrl/Cmd+Shift+Z
  // (including when #notes-input is focused!), and ArrowLeft / ArrowRight outside inputs.
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (openPopover !== null) {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          closePopover(true);
        }
        return;
      }

      const target = ev.target as HTMLElement | null;
      const isNotesInput = Boolean(target && target === notesInputRef.current);
      const isEditableField = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable),
      );

      const mod = ev.ctrlKey || ev.metaKey;
      if (
        mod &&
        modeRef.current === "edit" &&
        binarySessionRef.current &&
        !savingRef.current &&
        !flushingForValidationRef.current &&
        !failedStageRef.current?.unknownStage
      ) {
        const key = ev.key.toLowerCase();
        // Inside inline text editor (other than #notes-input), let native input undo work unless notes is focused or focus is outside inputs.
        if (!isEditableField || isNotesInput) {
          if (key === "z" && !ev.shiftKey) {
            if (deckRef.current?.canUndo || pendingTextRef.current || pendingNotesRef.current) {
              ev.preventDefault();
              void handleUndo(isNotesInput);
              return;
            }
          }
          if (key === "y" || (key === "z" && ev.shiftKey)) {
            if (deckRef.current?.canRedo) {
              ev.preventDefault();
              void handleRedo(isNotesInput);
              return;
            }
          }
        }
      }

      if (isEditableField) return;
      const count = deckRef.current?.slides.length ?? 0;
      if (count <= 1) return;
      if (ev.key === "ArrowLeft" && activeSlideIndexRef.current > 0) {
        ev.preventDefault();
        handleSelectSlide(activeSlideIndexRef.current - 1);
      } else if (ev.key === "ArrowRight" && activeSlideIndexRef.current < count - 1) {
        ev.preventDefault();
        handleSelectSlide(activeSlideIndexRef.current + 1);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [closePopover, handleRedo, handleSelectSlide, handleUndo, openPopover]);

  // Live filmstrip title update while user is typing in the active slide's title element.
  const liveTitleOverride = useMemo(() => {
    if (!inlineTextDraft || !activeSlide) return null;
    if (inlineTextDraft.slideIndex !== activeSlideNumber) return null;
    const target = activeSlide.elements.find(
      (el) => el.dataPath === inlineTextDraft.dataPath,
    );
    return target?.kind === "title" ? inlineTextDraft.text : null;
  }, [activeSlide, activeSlideNumber, inlineTextDraft]);

  const activeNotesValue =
    notesDraft && notesDraft.slideIndex === activeSlideNumber
      ? notesDraft.notes
      : activeSlide?.notes ?? "";

  const showEditToolbar = isEditMode && slideCount > 0;
  const effectiveBusy = busy || saving;
  const canUndoNow = Boolean(
    deck?.canUndo || inlineTextDraft !== null || notesDraft !== null,
  );
  const canRedoNow = Boolean(deck?.canRedo);

  const readOnlyBannerMessage = isOversize ? (
    <>
      <strong>Read-only</strong> · File exceeds 50 MiB C30 binary edit cap (
      {formatBytes(effectiveSizeBytes)}) — open in default app to edit.
    </>
  ) : isLegacyPpt ? (
    <>
      <strong>Read-only</strong> · Legacy binary .ppt format — save as .pptx in
      LibreOffice or PowerPoint to edit in Lens.
    </>
  ) : isOfficecliUnavailable ? (
    <>
      <strong>Read-only</strong> · officecli binary unavailable — reinstall Lens
      or open in default app to view and edit.
    </>
  ) : null;

  const trigger = (
    <button
      className="sl-tools-trigger"
      type="button"
      title="Slide controls"
      aria-label="Slide controls"
      aria-expanded={toolsOpen || toolsHovered}
      onPointerEnter={(event) => { if (event.pointerType === "mouse") setToolsHovered(true); }}
      onPointerLeave={() => setToolsHovered(false)}
      onClick={() => {
        setToolsHovered(false);
        setToolsOpen(!toolsOpen);
      }}
    >
      {showEditToolbar ? <PencilLine size={15} /> : <SlidersHorizontal size={15} />}
    </button>
  );

  const notesPart = (
    <div
      className={notesOpen ? "sl-notes-acc is-open" : "sl-notes-acc"}
      data-testid="slides-notes-drawer"
      aria-hidden={!notesOpen}
    >
      <div className="sl-notes-acc-inner">
        <div className="sl-notes-inner">
          <div className="sl-notes-head">
            <span>
              {slideCount > 0
                ? `Speaker notes · Slide ${safeSlideIndex + 1}`
                : "Speaker notes"}
            </span>
            <span className="sl-notes-hint" data-testid="slides-notes-hint">
              {isEditMode && slideCount > 0
                ? `Editable (notesSlide${activeSlideNumber}.xml)`
                : "Read-only"}
            </span>
          </div>
          {isEditMode && slideCount > 0 ? (
            <textarea
              ref={notesInputRef}
              id="notes-input"
              className="sl-notes-input"
              aria-label="Speaker notes"
              placeholder="Add speaker notes for this slide…"
              readOnly={effectiveBusy || failedStageUnknown}
              value={activeNotesValue}
              onChange={(ev) => handleNotesChange(ev.target.value)}
              onBlur={handleNotesBlur}
            />
          ) : (
            <p className="sl-notes-read" data-testid="slides-notes-read">
              {activeSlide?.notes?.trim()
                ? activeSlide.notes
                : "No speaker notes for this slide."}
            </p>
          )}
        </div>
      </div>
    </div>
  );

  // The slides of the file: beside the slide, and while it is large a tab of the left rail.
  const filmstrip = (
    <SlideFilmstrip
      slides={slides}
      activeSlideIndex={safeSlideIndex}
      open={large || filmstripOpen}
      loading={loading}
      unavailable={Boolean(inspectError)}
      editable={isEditMode}
      busy={effectiveBusy || failedStageUnknown}
      liveTitleOverride={liveTitleOverride}
      onSelectSlide={handleSelectSlide}
      onAddSlide={() => void handleAddSlide()}
      onMoveSlideUp={(num) => void handleMoveSlideUp(num)}
      onMoveSlideDown={(num) => void handleMoveSlideDown(num)}
      onDuplicateSlide={(num) => void handleDuplicateSlide(num)}
      onDeleteSlide={(num) => void handleDeleteSlide(num)}
    />
  );

  return (
    <div
      ref={rootRef}
      data-tools-visible={toolsOpen || toolsHovered || openPopover !== null}
      data-tools-pinned={toolsPinned}
      onKeyDown={(event) => {
        if (event.defaultPrevented) return;
        if (event.key === "Escape" && !openPopover) {
          setToolsOpen(false);
          setToolsHovered(false);
          if (event.target instanceof HTMLElement && event.target.closest(".sl-edit-toolbar, .sl-stage-bar")) {
            event.target.blur();
          }
        }
      }}
      onPointerDown={(event) => {
        if (event.target instanceof Element && event.target.closest(".sl-stage, .sl-notes-acc")) {
          setToolsOpen(false);
        }
      }}
      className="sl-root"
      data-testid="slides-editor"
      data-mode={isEditMode ? "edit" : "read"}
      data-slide-count={slideCount}
    >
      {!loading && readOnlyBannerMessage ? (
        <div className="sl-ro-banner" role="status" data-testid="slides-ro-banner">
          <div className="sl-ro-banner-left">
            <Lock size={14} className="sl-ro-banner-icon" aria-hidden="true" />
            <span className="sl-ro-banner-text">{readOnlyBannerMessage}</span>
          </div>
          <button
            type="button"
            className="sl-ro-action"
            onClick={onOpenDefault}
          >
            Open in app
          </button>
        </div>
      ) : null}

      {!loading && isEditMode && failedStageError ? (
        <div
          className="sl-ro-banner"
          role="alert"
          data-testid="slides-stage-error-banner"
          data-unknown-stage={failedStageUnknown ? "true" : "false"}
        >
          <div className="sl-ro-banner-left">
            <AlertTriangle size={14} className="sl-ro-banner-icon" aria-hidden="true" />
            <span className="sl-ro-banner-text">
              {failedStageUnknown ? (
                <>
                  <strong>Staged presentation is in an unknown state</strong> · {failedStageError} — Save, Export, and further edits are blocked until all edits are discarded and reopened from disk.
                </>
              ) : (
                <>
                  <strong>Edit failed to stage</strong> · {failedStageError} — Save and Export are blocked until synced or discarded.
                </>
              )}
            </span>
          </div>
          <div className="sl-ro-actions">
            {failedStageUnknown ? (
              <button
                type="button"
                className="sl-ro-action sl-ro-action--primary"
                disabled={effectiveBusy}
                onClick={() => onRequestModeChange("read")}
              >
                Discard all &amp; reopen
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="sl-ro-action sl-ro-action--primary"
                  disabled={effectiveBusy}
                  onClick={handleRetryFailedStage}
                >
                  Retry sync
                </button>
                <button
                  type="button"
                  className="sl-ro-action"
                  disabled={effectiveBusy}
                  onClick={handleDiscardFailedDraft}
                >
                  Discard draft
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {!loading && localNotice ? (
        <div
          className="sl-ro-banner"
          role="status"
          data-testid="slides-notice-banner"
          data-notice-kind={localNotice.kind}
        >
          <div className="sl-ro-banner-left">
            <span className="sl-ro-banner-text">{localNotice.message}</span>
          </div>
          <button
            type="button"
            className="sl-ro-action"
            onClick={() => setLocalNotice(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {EditorTools ? <EditorTools>{trigger}</EditorTools> : <div className="sl-tools-fallback">{trigger}</div>}
      <div className="sl-viewport">
      {showEditToolbar ? (
        <SlideEditToolbar
          pinned={toolsPinned}
          onTogglePin={() => setToolsPinned((pinned) => !pinned)}
          selectedElement={selectedElement}
          canUndo={canUndoNow && !failedStageUnknown}
          canRedo={canRedoNow && !failedStageUnknown}
          busy={effectiveBusy || failedStageUnknown}
          overflowOpen={openPopover === "toolbar"}
          overflowTriggerRef={toolbarMoreBtnRef}
          onMenuKeyDown={handleMenuKeyDown}
          onToggleOverflow={() =>
            setOpenPopover((prev) => (prev === "toolbar" ? null : "toolbar"))
          }
          onCloseOverflow={() => setOpenPopover(null)}
          onUndo={() => void handleUndo(false)}
          onRedo={() => void handleRedo(false)}
          onInsertTextbox={() => void handleInsertTextbox()}
          onInsertShape={() => void handleInsertShape()}
          onInsertImage={() => void handleInsertImage()}
          onStyleChange={(patch) => void handleStyleChange(patch)}
          onDeleteElement={() => void handleDeleteElement()}
        />
      ) : null}

      <div className="sl-workspace">
        {large ? <WholeScreenLeftTab id="slides" label="Slides" Icon={Presentation}><div className="sl-in-rail">{filmstrip}</div></WholeScreenLeftTab> : filmstrip}

        <div className="sl-stage-col">
          <SlideStage
            loading={loading}
            error={inspectError}
            slide={activeSlide}
            slideCount={slideCount}
            widthPt={deck?.widthPt ?? 960}
            heightPt={deck?.heightPt ?? 540}
            widthPx={deck?.widthPx ?? 1280}
            heightPx={deck?.heightPx ?? 720}
            editable={isEditMode && !failedStageUnknown && !saving}
            zoom={zoom}
            selectedDataPath={selectedDataPath}
            inlineTextDraft={
              inlineTextDraft && inlineTextDraft.slideIndex === activeSlideNumber
                ? { dataPath: inlineTextDraft.dataPath, text: inlineTextDraft.text }
                : null
            }
            canAddFirstSlide={!isReadOnlyBlocked && !effectiveBusy && !failedStageUnknown}
            onSelectElement={handleSelectElement}
            onInlineTextChange={handleInlineTextChange}
            onInlineTextBlur={handleInlineTextBlur}
            onResizeCommit={(dataPath, bounds) => void handleResizeCommit(dataPath, bounds)}
            onAddFirstSlide={handleAddFirstSlide}
            onRetryInspect={() => setInspectRetryTick((n) => n + 1)}
            onOpenDefault={onOpenDefault}
          />

          {/* Persistent-DOM Collapsible Speaker Notes Drawer */}
          {large ? (notesOpen ? <WindowSide id="notes" label="Notes" className="sl-in-rail">{notesPart}</WindowSide> : null) : notesPart}

          {/* Stage Footer Controls */}
          <div className="sl-stage-bar" data-testid="slides-stage-footer">
            <div className="sl-stage-grp">
              {large ? null : <button
                type="button"
                className="sl-tb-btn"
                aria-pressed={filmstripOpen}
                aria-label="Toggle slide filmstrip"
                title="Toggle slide filmstrip"
                onClick={() => {
                  userToggledFilmstripRef.current = true;
                  setFilmstripOpen((prev) => !prev);
                }}
              >
                <PanelLeft size={14} aria-hidden="true" />
                <span>Slides</span>
              </button>}

              <button
                type="button"
                className="sl-tb-btn"
                aria-label="Previous slide"
                title="Previous slide (←)"
                disabled={loading || slideCount === 0 || safeSlideIndex === 0}
                onClick={() => handleSelectSlide(safeSlideIndex - 1)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>

              <span className="sl-nav-count" data-testid="slides-nav-count">
                {loading || inspectError
                  ? "— / —"
                  : slideCount > 0
                    ? `${safeSlideIndex + 1} / ${slideCount}`
                    : "0 / 0"}
              </span>

              <button
                type="button"
                className="sl-tb-btn"
                aria-label="Next slide"
                title="Next slide (→)"
                disabled={loading || slideCount === 0 || safeSlideIndex >= slideCount - 1}
                onClick={() => handleSelectSlide(safeSlideIndex + 1)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="sl-stage-grp">
              <div className="sl-zoom-seg sl-hide-narrow" role="group" aria-label="Stage zoom">
                {ZOOM_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={zoom === opt.value}
                    onClick={() => setZoom(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="sl-zoom-more-wrap">
                <button
                  ref={zoomMoreBtnRef}
                  type="button"
                  className="sl-tb-btn"
                  aria-label="Stage zoom options"
                  aria-haspopup="menu"
                  aria-expanded={openPopover === "zoom"}
                  title="Stage zoom"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setOpenPopover((prev) => (prev === "zoom" ? null : "zoom"));
                  }}
                >
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
                {openPopover === "zoom" ? (
                  <div
                    ref={zoomMenuRef}
                    className="sl-pop sl-pop--up"
                    role="menu"
                    aria-label="Stage zoom"
                    data-testid="slides-zoom-overflow"
                    onClick={(ev) => ev.stopPropagation()}
                    onKeyDown={handleMenuKeyDown}
                  >
                    <span className="sl-pop-lbl">Stage Zoom</span>
                    {ZOOM_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={zoom === opt.value}
                        className={zoom === opt.value ? "sl-pop-item is-active" : "sl-pop-item"}
                        onClick={() => {
                          setZoom(opt.value);
                          closePopover(true);
                        }}
                      >
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <button
                type="button"
                className="sl-tb-btn"
                aria-pressed={notesOpen}
                aria-label="Toggle speaker notes"
                title="Toggle speaker notes"
                onClick={() => setNotesOpen((prev) => !prev)}
              >
                <StickyNote size={14} aria-hidden="true" />
                <span>Notes</span>
              </button>
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}

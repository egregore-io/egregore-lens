import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import { wireAttachments } from "@/ports/comments/commentEntries";
import { saveComment } from "@/ui/features/comments/Discussion";
import { Fragment, useId, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Eraser,
  Highlighter,
  History as HistoryIcon,
  Lock,
  MoreHorizontal,
  MousePointer2,
  PanelLeft,
  PenTool,
  PencilLine,
  Pin,
  PinOff,
  Plus,
  Redo2,
  Search,
  Signature,
  Sparkles,
  StickyNote,
  TextCursor,
  Type,
  Undo2,
  X,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { useLensRuntimeOptional } from "@/runtime";
import type {
  ReviewFile,
  ReviewMark,
  ReviewMarkPageRebind,
  ReviewSuggestion,
  ReviewSuggestionStatus,
  ReviewVersionKind,
} from "@/runtime/types/reviews";
import { shownFile } from "./review/shownFile";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { createUserActionId } from "@/stores/userActions";
import { canSend, resolveCommentRecipients, sendComment } from "@/ui/features/comments/sendComment";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { activeProjectIdForRail } from "@/ui/features/projects/rail/projectRailScope";
import {
  fileCommentProjectId,
  type RequestedFileThreadFocus,
  type StandaloneFileAgent,
} from "./useFileReaderComments";
import { reviewSnapshotItems } from "./review/sendReviewSnapshot";
import { reviewNotesOf, reviewSendReportLines, sendWaitingReviewNotes } from "./review/sendReviewNote";
import { reviewOwnerIdOf } from "./review/FileReviewHost";
import type { RectBounds } from "./review/reviewCardPosition";
import type { ReviewAnchor, ReviewSendReport } from "./review/reviewTypes";
import { ReviewSendIsland, useReviewSendIsland } from "./review/ReviewSendIsland";
import { reviewSendRoutes } from "./review/reviewMentions";
import {
  clearRelocatedPdfViewerSnapshot,
  isRelocatedSnapshotValidForSession,
  isSurfacePreserving,
  peekRelocatedPdfViewerSnapshot,
  saveRelocatedPdfViewerSnapshot,
  type RelocatedPdfViewerSnapshot,
} from "@/stores/workbench/explorer";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { rereads } from "@/lib/rereads";
import { onFileMoment } from "@/lib/fileChanges";
import { useOnScreen } from "@/ui/design/utils/useOnScreen";
import {
  applyPdfEditsToBytes,
  applySuggestionToSnapshot,
  cloneSnapshot,
  createInitialSnapshot,
  detectDigitalSignatureBytes,
  detectPdfEncrypted,
  hasBinaryPdfSnapshotChanges,
  hasStructuralPageChanges,
  inspectPdfMetadata,
  normalizeSuggestionRect,
  rejectSuggestionInSnapshot,
  type HighlightSwatch,
  type PdfAnnotation,
  type PdfEditSnapshot,
  type PdfFormFieldMeta,
  type PdfPageItem,
  type PdfPageViewportGeometry,
  type PdfTool,
  type PdfUndoEntry,
} from "./pdf/pdfDocumentModel";
import { PdfPageSheet, PdfPageThumb, type PdfSearchHit } from "./pdf/PdfPageSheet";
import { PdfSignDrawer, type SavedVisualSignature } from "./pdf/PdfSignDrawer";
import { PdfAmbientAiBar } from "./pdf/PdfAmbientAiBar";
import { PdfSelectionBar, type PdfPick } from "./pdf/PdfSelectionBar";
import { PdfDock } from "./pdf/PdfDock";
import { PdfHistoryDrawer } from "./pdf/PdfHistoryDrawer";
import {
  PdfInlineAskPopover,
  type PdfAiSendPhase,
  type PdfInlineAskSelection,
} from "./pdf/PdfInlineAskPopover";
import { PdfCommentsColumn } from "./pdf/PdfCommentsColumn";
import { PdfMarkFloatingCard, usePictureInDraft } from "./pdf/PdfMarkOverlay";
import { useNotesPlacement } from "./review/ReviewNotesRail";
import { sha256Hex } from "./pdf/pdfSha256";
import {
  loadVerifiedRenditionBytes as loadVerifiedRenditionBytesShared,
  resolveVerifiedDiskVersion,
  verifySuggestionAgainstDiskRendition,
} from "./pdf/pdfRenditionProof";
import type { PdfCommitBaselineOptions, PdfEditorBridge } from "./pdf/useBinaryPdfEditing";
import { PdfWholeScreenSlots } from "./pdf/PdfWholeScreenSlots";
import {
  applyMarkRebindsToReviewFile,
  computeMarkRebindsForStructuralSave,
  resolveMarkDisplayIndex,
} from "./pdf/pdfPageIdentity";
import {
  useWholeScreenActive,
  useWholeScreenLeftHosted,
  useWholeScreenLeftRailMounted,
  useWholeScreenLeftReveal,
  useWholeScreenLeftTabActive,
  WindowSide,
  useWholeScreenRightControls,
} from "@/ui/workbench/wholeScreen";
import "./pdf/PdfEditor.css";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type ZoomMode = "fit" | "75" | "100" | "125";

const ZOOM_PX: Record<ZoomMode, number> = {
  fit: 680,
  "75": 520,
  "100": 680,
  "125": 840,
};

const ZOOM_FACTOR: Record<ZoomMode, number> = {
  fit: 1,
  "75": 0.75,
  "100": 1,
  "125": 1.25,
};

const MAX_UNDO_ENTRIES = 50;

const ENCRYPTION_DOWNGRADE_ERR =
  "Cannot replace a password-protected PDF with an unencrypted revision in place. Export or save the unencrypted revision separately to preserve password protection on this file.";
const UNSAVED_REPLACEMENT_CONFLICT_ERR =
  "Save or discard your unsaved edits before applying a full-PDF replacement.";

const validateSuggestionTarget = verifySuggestionAgainstDiskRendition;

function collectAcceptedSuggestionIds(
  snap: PdfEditSnapshot,
  review: ReviewFile | null,
): string[] {
  const backendStatusById = new Map<string, ReviewSuggestionStatus>();
  for (const s of review?.suggestions ?? []) {
    backendStatusById.set(s.id, s.status);
  }
  const ids = new Set<string>();
  for (const [id, status] of Object.entries(snap.suggestionStates ?? {})) {
    if (status === "accepted") {
      const backend = backendStatusById.get(id);
      if (!backend || backend === "pending") {
        ids.add(id);
      }
    }
  }
  for (const id of snap.acceptedSuggestionIds ?? []) {
    const backend = backendStatusById.get(id);
    if (!backend || backend === "pending") {
      ids.add(id);
    }
  }
  return [...ids];
}

interface PdfViewerUndoEntry extends PdfUndoEntry {
  beforeBytes?: Uint8Array;
  beforeSha256?: string | null;
  beforeBytesDirty?: boolean;
  afterBytes?: Uint8Array;
  afterSha256?: string | null;
}

function cloneUndoEntry(entry: PdfViewerUndoEntry): PdfViewerUndoEntry {
  return { ...entry, snapshot: cloneSnapshot(entry.snapshot) };
}

export interface PdfFileViewerProps {
  EditorTools?: React.ComponentType<{ children: React.ReactNode }>;
  /** The everyday tools float over the page; the toolbar with all of them opens above. */
  docked?: boolean;
  surfaceId?: string | null;
  sessionId?: string | null;
  file: WorkspaceFileReadResult;
  /**
   * Explorer selection counter; scopes pending mark jumps across cached switches. It does not
   * start a new review: the Send island is owned by `file.path`.
   */
  fileVisit?: number;
  projectRoot?: string | null;
  projectId?: string | null;
  /** Shared Editor owner, null while routing is not available for this file. */
  standaloneAgent?: StandaloneFileAgent | null;
  /** Optional file-mark thread alias (`TH-<n>`) requested by an external open. */
  requestedThreadFocus?: RequestedFileThreadFocus | null;
  editable?: boolean;
  editSessionReady?: boolean;
  onEnsureEditReady?: () => Promise<boolean>;
  onSavePdf?: () => Promise<{ ok: boolean; error: string | null }>;
  saving?: boolean;
  hasDigitalSignature?: boolean;
  needsSignedWriteConsent?: boolean;
  sigWarningDismissed?: boolean;
  suppressSigWarning?: boolean;
  onDismissSigWarning?: () => void;
  onDiscardEdits?: () => void;
  onSaveCopy?: () => void;
  onRegisterBridge?: (bridge: PdfEditorBridge | null) => void;
  onDirtyChange?: (dirty: boolean, structural: boolean, revision?: number) => void;
  onDigitalSignatureDetected?: (signed: boolean) => void;
  onFindReady?: (openFind: (() => void) | null) => void;
  onOpenDefault?: (path: string) => void;
  /** For the button that opens and shuts the comments. */
  onComments?: (comments: { count: number; shown: boolean; toggle: () => void } | null) => void;
}

function labelForAnnotation(ann: PdfAnnotation): string {
  switch (ann.kind) {
    case "highlight":
      return "Highlight";
    case "whiteout":
      return "Whiteout";
    case "text":
      return "Add text box";
    case "note":
      return "Add sticky note";
    case "draw":
      return "Freehand draw";
    case "signature":
      return "Place signature";
  }
}

function deriveSaveMeta(entries: PdfViewerUndoEntry[]): {
  kind: ReviewVersionKind;
  summary: string;
} {
  const hasAiAccept = entries.some((e) => e.kind === "ai_accept");
  const hasRestore = entries.some((e) => e.kind === "restore");
  return {
    kind: hasAiAccept ? "ai_accepted" : hasRestore ? "restore" : "manual",
    summary: hasAiAccept
      ? "Accepted AI suggestions"
      : hasRestore
        ? "Restored earlier version"
        : "Manual edit",
  };
}

function useActiveProjectIdSafe(): string | null {
  const layoutPort = useLayoutPortOptional();
  const currentSessionId = useSessionSliceStore((s) => s.currentSessionId);
  const activeSessionMeta = useSessionSliceStore((s) =>
    s.currentSessionId ? s.sessions[s.currentSessionId]?.meta ?? null : null,
  );
  return useMemo(() => {
    if (!layoutPort) return null;
    const mainId = layoutPort.state.regions.main.activeSurfaceId;
    const surface = mainId ? layoutPort.state.surfaces[mainId] ?? null : null;
    return activeProjectIdForRail({
      currentSessionId,
      sessions: activeSessionMeta ? [activeSessionMeta] : [],
      surface,
    });
  }, [layoutPort, currentSessionId, activeSessionMeta]);
}

export function PdfFileViewer({
  EditorTools = Fragment,
  docked = false,
  surfaceId = null,
  sessionId = null,
  file,
  fileVisit,
  projectRoot: _projectRoot = null,
  projectId: propProjectId = null,
  standaloneAgent,
  requestedThreadFocus = null,
  editable = false,
  editSessionReady = false,
  onEnsureEditReady,
  onSavePdf,
  saving = false,
  hasDigitalSignature = false,
  needsSignedWriteConsent,
  sigWarningDismissed = false,
  suppressSigWarning = false,
  onDismissSigWarning,
  onDiscardEdits,
  onSaveCopy,
  onRegisterBridge,
  onDirtyChange,
  onDigitalSignatureDetected,
  onFindReady,
  onOpenDefault,
  onComments,
}: PdfFileViewerProps) {
  const runtime = useLensRuntimeOptional();
  const rawReviewApi = runtime?.comments?.review;
  const reviewApi =
    rawReviewApi && typeof rawReviewApi === "object" && typeof rawReviewApi.open === "function"
      ? rawReviewApi
      : undefined;
  const commentsPort = useRuntimeCommentsPort();
  const fallbackActiveProjectId = useActiveProjectIdSafe();
  const title = useMemo(() => fileName(file.path), [file.path]);
  const draftSessionIdRef = useRef(sessionId);
  const initialRelocated = useMemo<RelocatedPdfViewerSnapshot | null>(() => {
    if (!surfaceId || !isSurfacePreserving(surfaceId)) return null;
    const snap = peekRelocatedPdfViewerSnapshot(surfaceId);
    if (
      !snap ||
      snap.filePath !== file.path ||
      !isRelocatedSnapshotValidForSession(snap.sessionId, sessionId)
    ) return null;
    return snap;
    // Only seed on initial mount; subsequent file.path changes load fresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const pendingRelocatedRestoreRef = useRef<RelocatedPdfViewerSnapshot | null>(initialRelocated);

  const [loadState, setLoadState] = useState<"loading" | "ready" | "encrypted" | "error">("loading");
  const [loadedDoc, setLoadedDoc] = useState<{ path: string; pathSession: number } | null>(null);
  const [mountedPageTick, setMountedPageTick] = useState(0);
  const [reloadingBaseline, setReloadingBaseline] = useState(false);
  const [ensuringEdit, setEnsuringEdit] = useState(false);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const isBusySaving = Boolean(
    saving || reloadingBaseline || ensuringEdit || restoringVersion !== null,
  );
  const canMutate = Boolean(editable && !isBusySaving && loadState === "ready");
  const [statusMsg, setStatusMsg] = useState("Preparing PDF");
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [unlockedPassword, setUnlockedPassword] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | null>(null);
  const [historyNotice, setHistoryNotice] = useState<string | null>(null);
  const [currentBaseSha256, setCurrentBaseSha256] = useState<string | null>(null);

  const [pdfDoc, setPdfDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [extraPdfDocs, setExtraPdfDocs] = useState<Map<string, pdfjs.PDFDocumentProxy>>(
    () => new Map(),
  );
  const extraPdfDocsRef = useRef(extraPdfDocs);
  extraPdfDocsRef.current = extraPdfDocs;
  const baseBytesRef = useRef<Uint8Array | null>(null);
  const baseSha256Ref = useRef<string | null>(null);
  const diskBytesRef = useRef<Uint8Array | null>(null);
  const diskSha256Ref = useRef<string | null>(null);
  const diskSignedRef = useRef(false);
  const diskEncryptedRef = useRef(false);
  const lastSavedDiskShaRef = useRef<string | null>(null);
  const lastSerializedAcceptedIdsRef = useRef<string[]>([]);
  const lastSerializedPagesRef = useRef<readonly PdfPageItem[] | null>(null);
  const lastSavedMarkRebindsRef = useRef<readonly ReviewMarkPageRebind[]>([]);
  const lastSavedPreservedNewerEditsRef = useRef(false);
  const diskBaselinePendingReloadRef = useRef(false);
  const extraSourcesRef = useRef<Map<string, Uint8Array>>(
    new Map(initialRelocated?.extraSources ?? []),
  );
  const initialFormValuesRef = useRef<Record<string, string | boolean>>({});
  const originalNumPagesRef = useRef(initialRelocated?.originalNumPages ?? 0);
  const pageViewportsRef = useRef<Map<string, PdfPageViewportGeometry>>(new Map());

  const [formFields, setFormFields] = useState<PdfFormFieldMeta[]>([]);
  const [savedBaseline, setSavedBaseline] = useState<PdfEditSnapshot>(() =>
    initialRelocated
      ? cloneSnapshot(initialRelocated.savedBaseline as PdfEditSnapshot)
      : createInitialSnapshot(0),
  );
  const [snapshot, setSnapshot] = useState<PdfEditSnapshot>(() =>
    initialRelocated
      ? cloneSnapshot(initialRelocated.snapshot as PdfEditSnapshot)
      : createInitialSnapshot(0),
  );
  const [bytesDirty, setBytesDirty] = useState(false);
  const [undoStack, setUndoStack] = useState<PdfViewerUndoEntry[]>(() =>
    initialRelocated
      ? (initialRelocated.undoStack as PdfViewerUndoEntry[]).map(cloneUndoEntry)
      : [],
  );
  const [redoStack, setRedoStack] = useState<PdfViewerUndoEntry[]>(() =>
    initialRelocated
      ? (initialRelocated.redoStack as PdfViewerUndoEntry[]).map(cloneUndoEntry)
      : [],
  );
  const [editRevision, setEditRevision] = useState(() => initialRelocated?.editRevision ?? 0);

  const [railOpen, setRailOpen] = useState(false);
  const wholeScreenActive = useWholeScreenActive();
  const pdfLeftHosted = useWholeScreenLeftHosted("pdf");
  const pdfLeftRailMounted = useWholeScreenLeftRailMounted();
  const pdfLeftTabActive = useWholeScreenLeftTabActive("pdf");
  const revealWholeScreenLeftTab = useWholeScreenLeftReveal();
  const toolsId = useId();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsPinned, setToolsPinned] = useState(false);
  const [toolsHovered, setToolsHovered] = useState(false);
  const hideToolsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverTools = (inside: boolean) => {
    if (hideToolsTimer.current !== null) clearTimeout(hideToolsTimer.current);
    if (inside) setToolsHovered(true);
    else hideToolsTimer.current = setTimeout(() => setToolsHovered(false), 240);
  };
  useEffect(() => () => {
    if (hideToolsTimer.current !== null) clearTimeout(hideToolsTimer.current);
  }, []);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [activePageIdx, setActivePageIdx] = useState(() => initialRelocated?.activePageIdx ?? 0);
  const [zoom, setZoom] = useState<ZoomMode>("fit");
  const [tool, setTool] = useState<PdfTool>("select");
  const [swatch, setSwatch] = useState<HighlightSwatch>("yellow");
  const [moreOpen, setMoreOpen] = useState(false);

  const [findQuery, setFindQuery] = useState("");
  const [searchHits, setSearchHits] = useState<PdfSearchHit[]>([]);
  const [currentHitIdx, setCurrentHitIdx] = useState(0);

  // Unified AI, Suggestions, Comments, & Review state
  const [reviewFile, setReviewFile] = useState<ReviewFile | null>(null);
  const [reviewSettled, setReviewSettled] = useState(!reviewApi);
  const [inlineSelection, setInlineSelection] = useState<PdfInlineAskSelection | null>(null);
  const [pick, setPick] = useState<PdfPick | null>(null);
  const [areaPicture, setAreaPicture] = useState<Promise<File | null> | null>(null);
  const [inlineInitialPrompt, setInlineInitialPrompt] = useState("");
  const [activeSuggestionId, setActiveSuggestionId] = useState<string | null>(null);
  const [activeMarkId, setActiveMarkId] = useState<string | null>(null);
  const [draftAnchor, setDraftAnchor] = useState<ReviewAnchor | null>(null);
  const [cardMinimized, setCardMinimized] = useState(false);
  const [cardJumpSeq, setCardJumpSeq] = useState(0);
  const [aiSendPhase, setAiSendPhase] = useState<PdfAiSendPhase>("idle");
  const [aiSendError, setAiSendError] = useState<string | null>(null);
  const [chosenLinkChoice, setChosenLinkChoice] = useState<{
    project: string | null;
    linkId: string;
  } | null>(null);
  const [popoverBounds, setPopoverBounds] = useState<{
    anchor: RectBounds | null;
    container: RectBounds | null;
  }>({ anchor: null, container: null });

  const containerRef = useRef<HTMLElement | null>(null);
  const stageShellRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const askInputRef = useRef<HTMLInputElement | null>(null);
  const insertFileRef = useRef<HTMLInputElement | null>(null);
  const pageElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const loadGenRef = useRef(0);
  const activeLoadingTaskRef = useRef<pdfjs.PDFDocumentLoadingTask | null>(null);
  const activePdfDocRef = useRef<pdfjs.PDFDocumentProxy | null>(null);
  const reloadingBaselineRef = useRef(false);
  reloadingBaselineRef.current = reloadingBaseline;
  const ensuringEditRef = useRef(false);
  ensuringEditRef.current = ensuringEdit;
  const restoringVersionRef = useRef<number | null>(restoringVersion);
  restoringVersionRef.current = restoringVersion;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const savedBaselineRef = useRef(savedBaseline);
  savedBaselineRef.current = savedBaseline;
  const bytesDirtyRef = useRef(bytesDirty);
  bytesDirtyRef.current = bytesDirty;
  const undoStackRef = useRef(undoStack);
  undoStackRef.current = undoStack;
  const redoStackRef = useRef(redoStack);
  redoStackRef.current = redoStack;
  const unlockedPasswordRef = useRef(unlockedPassword);
  unlockedPasswordRef.current = unlockedPassword;
  const loadStateRef = useRef(loadState);
  loadStateRef.current = loadState;
  const canMutateRef = useRef(canMutate);
  canMutateRef.current = canMutate;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const editSessionReadyRef = useRef(editSessionReady);
  editSessionReadyRef.current = editSessionReady;
  const onEnsureEditReadyRef = useRef(onEnsureEditReady);
  onEnsureEditReadyRef.current = onEnsureEditReady;
  const editRevisionRef = useRef(editRevision);
  editRevisionRef.current = editRevision;
  const activePageIdxRef = useRef(activePageIdx);
  activePageIdxRef.current = activePageIdx;
  const filePathRef = useRef(file.path);
  filePathRef.current = file.path;
  const surfaceIdRef = useRef(surfaceId);
  surfaceIdRef.current = surfaceId;
  const onDigitalSignatureDetectedRef = useRef(onDigitalSignatureDetected);
  onDigitalSignatureDetectedRef.current = onDigitalSignatureDetected;

  // One session per file path (bumped only when file.path changes, never on `fileVisit`): the
  // fence that keeps an earlier file's async work off the file now shown.
  const pathSessionRef = useRef(0);
  const inFlightSuggestionIdsRef = useRef<Set<string>>(new Set());
  const suggestionSyncSeqRef = useRef<Map<string, number>>(new Map());
  const suggestionWriteQueueRef = useRef<Map<string, Promise<void>>>(new Map());
  const pendingSaveMetaRef = useRef<{ kind: ReviewVersionKind; summary: string } | null>(null);
  const reviewApiRef = useRef(reviewApi);
  reviewApiRef.current = reviewApi;

  const isBusyRef = useCallback(
    () =>
      Boolean(
        savingRef.current ||
          reloadingBaselineRef.current ||
          ensuringEditRef.current ||
          restoringVersionRef.current !== null,
      ),
    [],
  );

  const syncCanMutateRef = useCallback(() => {
    const ready = Boolean(editableRef.current && !isBusyRef() && loadStateRef.current === "ready");
    canMutateRef.current = ready;
    return ready;
  }, [isBusyRef]);

  const reviewGenRef = useRef(0);
  const reviewReadingRef = useRef(0);
  const reviewMutationInFlightRef = useRef(0);
  const canonicalPathRef = useRef(file.path);
  const reviewFileRef = useRef(reviewFile);
  reviewFileRef.current = reviewFile;

  const isDirty = useMemo(
    () =>
      bytesDirty ||
      hasBinaryPdfSnapshotChanges(snapshot, savedBaseline) ||
      collectAcceptedSuggestionIds(snapshot, reviewFile).length > 0,
    [bytesDirty, snapshot, savedBaseline, reviewFile],
  );
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  const isCurrentlyDirty = useCallback(
    () =>
      bytesDirtyRef.current ||
      hasBinaryPdfSnapshotChanges(snapshotRef.current, savedBaselineRef.current) ||
      collectAcceptedSuggestionIds(snapshotRef.current, reviewFileRef.current).length > 0,
    [],
  );

  const canStageFullPdfReplacement = useCallback((): { ok: boolean; reason?: string } => {
    if (isCurrentlyDirty()) {
      return { ok: false, reason: UNSAVED_REPLACEMENT_CONFLICT_ERR };
    }
    return { ok: true };
  }, [isCurrentlyDirty]);

  const fileOwner = standaloneAgent?.path === file.path ? standaloneAgent : null;
  const fileOwnerMode = standaloneAgent !== undefined &&
    (reviewFile?.project_id === null || (fileOwner !== null && !reviewFile?.project_id));
  const resolvedProjectId = fileCommentProjectId({
    fileProjectId: reviewFile?.project_id ?? null,
    activeProjectId: standaloneAgent === undefined ? (propProjectId ?? fallbackActiveProjectId) : null,
    settled: reviewSettled,
  });
  const projectDelivery = useProjectCommentDelivery({ projectId: resolvedProjectId });
  const delivery = fileOwnerMode ? fileOwner?.delivery ?? null : projectDelivery;
  const deliveryTargets = delivery?.targets ?? [];
  const chosenLinkId = chosenLinkChoice?.project === resolvedProjectId ? chosenLinkChoice.linkId : null;
  // The Ask / ambient AI recipient (not a review note): the choice, else the project's manager.
  const selectedLinkId = fileOwnerMode
    ? fileOwner?.target?.linkId ?? ""
    : chosenLinkId ?? delivery?.projectManagerLinkId ?? deliveryTargets[0]?.linkId ?? "";
  //: a review note's owner is the file owner (or the recipient chosen on the card),
  // never the project manager by default; with no owner a note goes only to whom it mentions.
  const reviewOwnerLinkId = fileOwnerMode ? selectedLinkId : chosenLinkId ?? "";
  // every waiting note goes to the owner (its exact id) plus the agents the
  // note mentions, resolved at Send from the delivery current then (read through a ref).
  const reviewOwnerTarget = fileOwnerMode
    ? fileOwner?.target ?? null
    : deliveryTargets.find((target) => target.linkId === reviewOwnerLinkId) ?? null;
  const reviewOwnerId = reviewOwnerIdOf(reviewOwnerTarget) ??
    (fileOwnerMode ? fileOwner?.delivery?.ownerId ?? null : null);
  const sendDelivery = useMemo(
    () => (delivery ? { ...delivery, ownerLinkId: reviewOwnerTarget?.linkId ?? null, ownerId: reviewOwnerId } : null),
    [delivery, reviewOwnerTarget?.linkId, reviewOwnerId],
  );
  const deliveryNowRef = useRef(sendDelivery);
  deliveryNowRef.current = sendDelivery;
  const deliveryUnavailableReason = fileOwnerMode
    ? fileOwner?.saving
      ? "Saving file owner…"
      : delivery?.loading
        ? "Loading agents…"
        : delivery?.unavailableReason ??
          (deliveryTargets.length === 0 ? "No agents available for this file." : null)
    : delivery?.unavailableReason ?? null;
  const handleSelectLinkId = useCallback(
    (linkId: string) => {
      if (fileOwnerMode) {
        fileOwner?.selectOwner(linkId);
      } else {
        setChosenLinkChoice({ project: resolvedProjectId, linkId });
      }
    },
    [fileOwner, fileOwnerMode, resolvedProjectId],
  );

  const formFieldsByName = useMemo(() => {
    const map = new Map<string, PdfFormFieldMeta>();
    for (const f of formFields) map.set(f.name, f);
    return map;
  }, [formFields]);

  const publishReviewFile = useCallback((next: ReviewFile) => {
    canonicalPathRef.current = next.path;
    reviewFileRef.current = next;
    setReviewFile(next);
    setReviewSettled(true);
  }, []);
  const publishReviewFileRef = useRef(publishReviewFile);
  publishReviewFileRef.current = publishReviewFile;

  const { ref: seen, onScreen } = useOnScreen();
  const pane = useCallback((element: HTMLElement | null) => {
    containerRef.current = element;
    seen(element);
  }, [seen]);
  const onScreenRef = useRef(false);
  const seenBefore = useRef(false);
  /** A change came while nobody could see the file. */
  const missedRef = useRef(false);
  const reviewTurnRef = useRef(0);
  const refreshReview = useCallback(
    async ({ force = false }: { force?: boolean } = {}) => {
      if (!reviewApi) {
        setReviewSettled(true);
        return;
      }
      if (!force && reviewMutationInFlightRef.current > 0) return;
      const gen = reviewGenRef.current;
      const targetPath = filePathRef.current;
      const turn = ++reviewTurnRef.current;
      reviewReadingRef.current += 1;
      try {
        const next = await reviewApi.open(targetPath);
        // An older read that comes after a newer one was asked for says nothing any more.
        if (gen !== reviewGenRef.current || turn !== reviewTurnRef.current || filePathRef.current !== targetPath) return;
        if (!force && reviewMutationInFlightRef.current > 0) return;
        publishReviewFile(next);
      } catch {
        if (gen === reviewGenRef.current && filePathRef.current === targetPath) {
          setReviewSettled(true);
        }
      } finally {
        reviewReadingRef.current = Math.max(0, reviewReadingRef.current - 1);
      }
    },
    [publishReviewFile, reviewApi],
  );

  useEffect(() => {
    pathSessionRef.current += 1;
    setLoadedDoc(null);
    inFlightSuggestionIdsRef.current.clear();
    suggestionSyncSeqRef.current.clear();
    lastSavedDiskShaRef.current = null;
    lastSerializedAcceptedIdsRef.current = [];
    lastSerializedPagesRef.current = null;
    lastSavedMarkRebindsRef.current = [];
    lastSavedPreservedNewerEditsRef.current = false;
    diskBaselinePendingReloadRef.current = false;
    pendingSaveMetaRef.current = null;
  }, [file.path]);

  // Reset review & UI overlay state when switching files
  useEffect(() => {
    reviewGenRef.current += 1;
    canonicalPathRef.current = file.path;
    reviewFileRef.current = null;
    setReviewFile(null);
    setReviewSettled(!reviewApi);
    setInlineSelection(null);
    setPick(null);
    setAreaPicture(null);
    setInlineInitialPrompt("");
    setActiveSuggestionId(null);
    setActiveMarkId(null);
    setDraftAnchor(null);
    setCardMinimized(false);
    setAiSendPhase("idle");
    setAiSendError(null);
    setActionError(null);
    setHistoryNotice(null);
    setBytesDirty(false);
    bytesDirtyRef.current = false;

    reviewApi?.reopen?.(file.path);
    void refreshReview({ force: true });
    const reading = rereads(refreshReview);
    const stop = commentsPort?.subscribe((event) => {
      if (
        event.subjectKind === null ||
        (event.subjectKind === "file_mark" &&
          (event.subjectKey === canonicalPathRef.current || event.subjectKey === file.path))
      ) {
        if (onScreenRef.current) reading.again();
        else missedRef.current = true;
      }
    });
    return () => {
      reviewGenRef.current += 1;
      reading.end();
      stop?.();
    };
  }, [commentsPort, file.path, refreshReview, reviewApi]);
  useEffect(() => {
    if (!onScreen) return;
    return onFileMoment(file.path, () => { if (reviewMutationInFlightRef.current === 0) void refreshReview(); });
  }, [file.path, onScreen, refreshReview]);
  // Nothing is asked while nobody can see the file; back on the screen it shows what is new.
  useEffect(() => {
    onScreenRef.current = onScreen;
    if (!onScreen) return;
    // Only a file opened in plain sight has its first read still out, and that one is new enough.
    const opening = !seenBefore.current && reviewReadingRef.current > 0 && !missedRef.current;
    seenBefore.current = true;
    missedRef.current = false;
    if (!opening && reviewMutationInFlightRef.current === 0) void refreshReview();
  }, [onScreen, refreshReview]);

  const openBytesIntoViewer = useCallback(
    async (
      bytes: Uint8Array,
      sha256: string,
      options: {
        resetSnapshot: boolean;
        password?: string;
        expectedSnapshotRevision?: number;
        preserveSuggestionStates?: Record<string, ReviewSuggestionStatus>;
        recordAsDiskBaseline?: boolean;
      },
    ): Promise<{ loaded: boolean; hasDigitalSignature?: boolean; reason?: string }> => {
      const myGen = ++loadGenRef.current;
      const startEditRevision = editRevisionRef.current;
      const isDiskBaseline = Boolean(options.recordAsDiskBaseline);
      const passwordToUse = options.password ?? unlockedPasswordRef.current;
      reloadingBaselineRef.current = true;
      canMutateRef.current = false;
      setReloadingBaseline(true);

      const applyLoadedDocument = (
        doc: pdfjs.PDFDocumentProxy,
        loadingTask: pdfjs.PDFDocumentLoadingTask,
        fields: PdfFormFieldMeta[],
        signed: boolean,
      ) => {
        activeLoadingTaskRef.current = loadingTask;
        activePdfDocRef.current = doc;
        setPdfDoc(doc);
        originalNumPagesRef.current = doc.numPages;

        const initialForms = Object.fromEntries(fields.map((f) => [f.name, f.value]));
        initialFormValuesRef.current = initialForms;
        setFormFields(fields);

        if (isDiskBaseline) {
          onDigitalSignatureDetectedRef.current?.(signed);
        } else if (diskSignedRef.current) {
          // Never downgrade disk-baseline signed protection when staging candidate bytes.
          onDigitalSignatureDetectedRef.current?.(true);
        }

        // Never overwrite a snapshot that received newer edits after this reload started.
        const noNewerEdits =
          editRevisionRef.current === startEditRevision &&
          (options.expectedSnapshotRevision === undefined ||
            editRevisionRef.current === options.expectedSnapshotRevision);
        if (options.resetSnapshot && noNewerEdits) {
          pageViewportsRef.current.clear();
          const pendingRestore = isDiskBaseline ? pendingRelocatedRestoreRef.current : null;
          const canRestore = pendingRestore && pendingRestore.filePath === filePathRef.current &&
            (!pendingRestore.editedBase || pendingRestore.editedBase.diskSha256 === sha256);
          if (isDiskBaseline && (!canRestore || !pendingRestore?.editedBase)) {
            pendingRelocatedRestoreRef.current = null;
          }
          if (canRestore) {
            extraSourcesRef.current = new Map(pendingRestore.extraSources);
          } else {
            const initSnap = createInitialSnapshot(doc.numPages, initialForms);
            if (options.preserveSuggestionStates) {
              initSnap.suggestionStates = { ...options.preserveSuggestionStates };
            }
            if (isDiskBaseline) {
              setSavedBaseline(cloneSnapshot(initSnap));
              savedBaselineRef.current = cloneSnapshot(initSnap);
            }
            setSnapshot(initSnap);
            snapshotRef.current = initSnap;
            if (!options.preserveSuggestionStates) {
              setUndoStack([]);
              undoStackRef.current = [];
              setRedoStack([]);
              redoStackRef.current = [];
            }
            setActivePageIdx((cur) => Math.max(0, Math.min(cur, Math.max(0, doc.numPages - 1))));
          }
        }
        loadStateRef.current = "ready";
        setLoadState("ready");
        setLoadedDoc({ path: filePathRef.current, pathSession: pathSessionRef.current });
        setPasswordError(null);
        setStatusMsg(`Page 1 of ${doc.numPages}`);
      };

      if (!isDiskBaseline) {
        // Pre-validate candidate bytes (Restore / pdf_patch / Undo) BEFORE touching live viewer state.
        let candidateTask: pdfjs.PDFDocumentLoadingTask | null = null;
        let candidateDoc: pdfjs.PDFDocumentProxy | null = null;
        const destroyCandidate = () => {
          const d = candidateDoc as unknown as { destroy?: () => Promise<void> } | null;
          if (d && typeof d.destroy === "function") {
            void d.destroy().catch(() => {});
          }
          if (candidateTask) {
            void candidateTask.destroy().catch(() => {});
          }
        };
        try {
          candidateTask = pdfjs.getDocument({
            data: bytes.slice(),
            ...(passwordToUse ? { password: passwordToUse } : {}),
          });
          candidateDoc = await candidateTask.promise;
          if (loadGenRef.current !== myGen) {
            destroyCandidate();
            return { loaded: false, reason: "Superseded by a newer PDF load." };
          }
          const meta = await inspectPdfMetadata(bytes, passwordToUse);
          if (loadGenRef.current !== myGen) {
            destroyCandidate();
            return { loaded: false, reason: "Superseded by a newer PDF load." };
          }
          if (diskEncryptedRef.current && !meta.isEncrypted) {
            destroyCandidate();
            return { loaded: false, reason: ENCRYPTION_DOWNGRADE_ERR };
          }

          const prevDoc = activePdfDocRef.current as { destroy?: () => Promise<void> } | null;
          activePdfDocRef.current = null;
          if (prevDoc && typeof prevDoc.destroy === "function") {
            void prevDoc.destroy().catch(() => {});
          }
          if (activeLoadingTaskRef.current) {
            void activeLoadingTaskRef.current.destroy().catch(() => {});
            activeLoadingTaskRef.current = null;
          }
          baseBytesRef.current = bytes;
          baseSha256Ref.current = sha256;
          setCurrentBaseSha256(sha256);

          applyLoadedDocument(candidateDoc, candidateTask, meta.formFields, meta.hasDigitalSignature);
          return {
            loaded: true,
            hasDigitalSignature: diskSignedRef.current || meta.hasDigitalSignature,
          };
        } catch (err) {
          destroyCandidate();
          if (loadGenRef.current !== myGen) {
            return { loaded: false, reason: "Superseded by a newer PDF load." };
          }
          const name = (err as { name?: string })?.name;
          if (name === "PasswordException") {
            return {
              loaded: false,
              reason: "Candidate PDF is password-protected with an unrecognized password.",
            };
          }
          return {
            loaded: false,
            reason: err instanceof Error ? err.message : "Could not load candidate PDF.",
          };
        } finally {
          if (loadGenRef.current === myGen) {
            reloadingBaselineRef.current = false;
            setReloadingBaseline(false);
            syncCanMutateRef();
          }
        }
      }

      const prevDoc = activePdfDocRef.current as { destroy?: () => Promise<void> } | null;
      activePdfDocRef.current = null;
      if (prevDoc && typeof prevDoc.destroy === "function") {
        void prevDoc.destroy().catch(() => {});
      }
      if (activeLoadingTaskRef.current) {
        void activeLoadingTaskRef.current.destroy().catch(() => {});
        activeLoadingTaskRef.current = null;
      }
      baseBytesRef.current = bytes;
      baseSha256Ref.current = sha256;
      setCurrentBaseSha256(sha256);
      diskBytesRef.current = bytes;
      diskSha256Ref.current = sha256;

      try {
        const loadingTask = pdfjs.getDocument({
          data: bytes.slice(),
          ...(passwordToUse ? { password: passwordToUse } : {}),
        });
        activeLoadingTaskRef.current = loadingTask;
        const doc = await loadingTask.promise;
        if (loadGenRef.current !== myGen) {
          const staleDoc = doc as unknown as { destroy?: () => Promise<void> };
          if (typeof staleDoc.destroy === "function") {
            void staleDoc.destroy().catch(() => {});
          }
          void loadingTask.destroy().catch(() => {});
          return { loaded: false, reason: "Superseded by a newer PDF load." };
        }

        let fields: PdfFormFieldMeta[] = [];
        let signed = detectDigitalSignatureBytes(bytes);
        let encrypted = false;
        try {
          const meta = await inspectPdfMetadata(bytes, passwordToUse);
          fields = meta.formFields;
          signed = meta.hasDigitalSignature;
          encrypted = meta.isEncrypted;
        } catch {
          encrypted = await detectPdfEncrypted(bytes);
        }
        if (loadGenRef.current !== myGen) {
          return { loaded: false, reason: "Superseded by a newer PDF load." };
        }

        diskSignedRef.current = signed;
        diskEncryptedRef.current = encrypted;
        applyLoadedDocument(doc, loadingTask, fields, signed);
        return { loaded: true, hasDigitalSignature: signed };
      } catch (err) {
        if (loadGenRef.current !== myGen) {
          return { loaded: false, reason: "Superseded by a newer PDF load." };
        }
        const name = (err as { name?: string })?.name;
        if (name === "PasswordException") {
          diskEncryptedRef.current = true;
          loadStateRef.current = "encrypted";
          setLoadState("encrypted");
          setStatusMsg("Password-protected PDF");
          if (passwordToUse) setPasswordError("Incorrect password — try again.");
          return {
            loaded: false,
            reason: "Unlock this password-protected PDF before editing.",
          };
        }
        const msg = err instanceof Error ? err.message : "PDF render failed";
        loadStateRef.current = "error";
        setLoadState("error");
        setStatusMsg(msg);
        return { loaded: false, reason: msg };
      } finally {
        if (loadGenRef.current === myGen) {
          reloadingBaselineRef.current = false;
          setReloadingBaseline(false);
          syncCanMutateRef();
        }
      }
    },
    [syncCanMutateRef],
  );

  const openBytesIntoViewerRef = useRef(openBytesIntoViewer);
  openBytesIntoViewerRef.current = openBytesIntoViewer;

  // Load PDF bytes (artifact server first, workspace chunked read fallback).
  useEffect(() => {
    let cancelled = false;
    const myGen = ++loadGenRef.current;
    if (activeLoadingTaskRef.current) {
      void activeLoadingTaskRef.current.destroy();
      activeLoadingTaskRef.current = null;
    }
    baseBytesRef.current = null;
    baseSha256Ref.current = null;
    diskBytesRef.current = null;
    diskSha256Ref.current = null;
    diskSignedRef.current = false;
    diskEncryptedRef.current = false;
    lastSavedDiskShaRef.current = null;
    lastSerializedAcceptedIdsRef.current = [];
    lastSerializedPagesRef.current = null;
    lastSavedMarkRebindsRef.current = [];
    lastSavedPreservedNewerEditsRef.current = false;
    diskBaselinePendingReloadRef.current = false;
    setCurrentBaseSha256(null);
    pageViewportsRef.current.clear();
    loadStateRef.current = "loading";
    canMutateRef.current = false;
    setLoadState("loading");
    setLoadedDoc(null);
    setStatusMsg("Loading PDF");
    setPasswordError(null);

    const loadSource = async (): Promise<
      { kind: "bytes"; bytes: Uint8Array } | { kind: "url"; url: string } | null
    > => {
      let fallbackUrl: string | null = null;
      if (runtime?.artifacts?.artifactUrlForPath) {
        try {
          const url = await runtime.artifacts.artifactUrlForPath("project", file.path);
          fallbackUrl = url;
          const resp = await fetch(url, { cache: "no-store" });
          if (resp.ok) {
            return { kind: "bytes", bytes: new Uint8Array(await resp.arrayBuffer()) };
          }
        } catch {
          // Fall through to workspace binary chunk reader (handles arbitrary paths outside project root).
        }
      }
      if (runtime?.workspace?.readBinaryFile) {
        try {
          const bytes = await runtime.workspace.readBinaryFile(file.path);
          if (bytes && bytes.byteLength > 0) {
            return { kind: "bytes", bytes };
          }
        } catch {
          // Fall through to direct URL preview if available.
        }
      }
      if (fallbackUrl) {
        return { kind: "url", url: fallbackUrl };
      }
      return null;
    };

    void loadSource()
      .then(async (source) => {
        if (cancelled || loadGenRef.current !== myGen) return;
        if (!source) {
          setPdfDoc(null);
          loadStateRef.current = "error";
          canMutateRef.current = false;
          setLoadState("error");
          setStatusMsg(
            runtime?.artifacts?.artifactUrlForPath
              ? "PDF bytes could not be loaded."
              : "Electron artifact server bridge is not available.",
          );
          return;
        }
        if (source.kind === "url") {
          const loadingTask = pdfjs.getDocument({
            url: source.url,
            ...(unlockedPassword ? { password: unlockedPassword } : {}),
          });
          activeLoadingTaskRef.current = loadingTask;
          const doc = await loadingTask.promise;
          if (cancelled || loadGenRef.current !== myGen) {
            const staleDoc = doc as unknown as { destroy?: () => Promise<void> };
            if (typeof staleDoc.destroy === "function") {
              void staleDoc.destroy().catch(() => {});
            }
            void loadingTask.destroy().catch(() => {});
            return;
          }
          activePdfDocRef.current = doc;
          setPdfDoc(doc);
          originalNumPagesRef.current = doc.numPages;
          const pendingRestore = pendingRelocatedRestoreRef.current;
          pendingRelocatedRestoreRef.current = null;
          if (pendingRestore && pendingRestore.filePath === filePathRef.current && !pendingRestore.editedBase) {
            extraSourcesRef.current = new Map(pendingRestore.extraSources);
          } else {
            const initSnap = createInitialSnapshot(doc.numPages, {});
            setSavedBaseline(cloneSnapshot(initSnap));
            savedBaselineRef.current = cloneSnapshot(initSnap);
            setSnapshot(initSnap);
            snapshotRef.current = initSnap;
            setUndoStack([]);
            undoStackRef.current = [];
            setRedoStack([]);
            redoStackRef.current = [];
          }
          loadStateRef.current = "ready";
          setLoadState("ready");
          setLoadedDoc({ path: filePathRef.current, pathSession: pathSessionRef.current });
          syncCanMutateRef();
          setPasswordError(null);
          setStatusMsg(`Page 1 of ${doc.numPages}`);
          return;
        }
        const sha256 = await sha256Hex(source.bytes);
        if (cancelled || loadGenRef.current !== myGen) return;
        const diskLoad = await openBytesIntoViewerRef.current(source.bytes, sha256, {
          resetSnapshot: true,
          password: unlockedPassword,
          recordAsDiskBaseline: true,
        });
        const pendingRestore = pendingRelocatedRestoreRef.current;
        const editedBase = pendingRestore?.editedBase;
        if (cancelled || !diskLoad.loaded || !pendingRestore || !editedBase ||
            pendingRestore.filePath !== filePathRef.current || editedBase.diskSha256 !== sha256) {
          return;
        }
        const restored = await openBytesIntoViewerRef.current(editedBase.bytes, editedBase.sha256, {
          resetSnapshot: false,
          password: unlockedPassword,
        });
        if (cancelled || pendingRelocatedRestoreRef.current !== pendingRestore) return;
        if (restored.loaded) {
          pendingRelocatedRestoreRef.current = null;
          bytesDirtyRef.current = true;
          setBytesDirty(true);
        } else {
          loadStateRef.current = "error";
          canMutateRef.current = false;
          setLoadState("error");
          setStatusMsg(restored.reason ?? "The staged PDF could not be reopened.");
        }
      })
      .catch((err) => {
        if (cancelled || loadGenRef.current !== myGen) return;
        loadStateRef.current = "error";
        canMutateRef.current = false;
        setLoadState("error");
        setStatusMsg(err instanceof Error ? err.message : "PDF render failed");
      });

    return () => {
      cancelled = true;
      loadGenRef.current += 1;
      reloadingBaselineRef.current = false;
      const doc = activePdfDocRef.current as { destroy?: () => Promise<void> } | null;
      activePdfDocRef.current = null;
      if (doc && typeof doc.destroy === "function") {
        void doc.destroy().catch(() => {});
      }
      if (activeLoadingTaskRef.current) {
        void activeLoadingTaskRef.current.destroy().catch(() => {});
        activeLoadingTaskRef.current = null;
      }
    };
  }, [file.path, runtime, unlockedPassword]);

  // Reopen any relocated imported-PDF source bytes into live pdf.js documents so
  // inserted pages, thumbnails, and Find render immediately after remount.
  useEffect(() => {
    const entries = Array.from(extraSourcesRef.current.entries());
    if (entries.length === 0) return;
    let cancelled = false;
    const tasks: pdfjs.PDFDocumentLoadingTask[] = [];
    const openedDocs: pdfjs.PDFDocumentProxy[] = [];

    for (const [sourceId, sourceBytes] of entries) {
      if (extraPdfDocsRef.current.has(sourceId)) continue;
      const task = pdfjs.getDocument({ data: sourceBytes.slice() });
      tasks.push(task);
      void task.promise
        .then((extDoc) => {
          if (cancelled) {
            const stale = extDoc as unknown as { destroy?: () => Promise<void> };
            if (typeof stale.destroy === "function") {
              void stale.destroy().catch(() => {});
            }
            return;
          }
          openedDocs.push(extDoc);
          setExtraPdfDocs((prev) => {
            if (prev.get(sourceId) === extDoc) return prev;
            const next = new Map(prev);
            next.set(sourceId, extDoc);
            return next;
          });
        })
        .catch(() => {
          // Ignore invalid or superseded imported PDF reload.
        });
    }

    return () => {
      cancelled = true;
      for (const task of tasks) {
        void task.destroy().catch(() => {});
      }
      for (const doc of openedDocs) {
        const d = doc as unknown as { destroy?: () => Promise<void> };
        if (typeof d.destroy === "function") {
          void d.destroy().catch(() => {});
        }
      }
    };
  }, [file.path]);

  // Reset tool to select when leaving Edit mode or while a Save / baseline reload is pending.
  useEffect(() => {
    if (!editable) {
      setTool("select");
      setMoreOpen(false);
    } else if (isBusySaving) {
      setMoreOpen(false);
    }
  }, [editable, isBusySaving]);

  const isStructural = useMemo(
    () => hasStructuralPageChanges(snapshot, originalNumPagesRef.current),
    [snapshot],
  );
  useEffect(() => {
    onDirtyChange?.(isDirty, isStructural, editRevision);
  }, [isDirty, isStructural, editRevision, onDirtyChange]);

  const relocatedEditedBase = useCallback(() => {
    const bytes = baseBytesRef.current;
    const sha256 = baseSha256Ref.current;
    const diskSha256 = diskSha256Ref.current;
    return bytesDirtyRef.current && bytes && sha256 && diskSha256
      ? { bytes, sha256, diskSha256 }
      : undefined;
  }, []);

  // Preserve in-memory PDF edit snapshot across Files surface relocation or suspension.
  useEffect(() => {
    if (!surfaceId) return;
    if (editable) {
      saveRelocatedPdfViewerSnapshot(surfaceId, pendingRelocatedRestoreRef.current ?? {
        filePath: file.path,
        sessionId: draftSessionIdRef.current,
        editedBase: relocatedEditedBase(),
        snapshot: cloneSnapshot(snapshot),
        savedBaseline: cloneSnapshot(savedBaseline),
        undoStack: undoStack.map(cloneUndoEntry),
        redoStack: redoStack.map(cloneUndoEntry),
        editRevision,
        extraSources: Array.from(extraSourcesRef.current.entries()),
        activePageIdx,
        originalNumPages: originalNumPagesRef.current,
      });
    } else if (!isSurfacePreserving(surfaceId)) {
      clearRelocatedPdfViewerSnapshot(surfaceId);
    }
  }, [
    activePageIdx,
    bytesDirty,
    editRevision,
    editable,
    file.path,
    redoStack,
    relocatedEditedBase,
    savedBaseline,
    snapshot,
    surfaceId,
    undoStack,
  ]);

  useEffect(
    () => () => {
      const sid = surfaceIdRef.current;
      if (!sid) return;
      if (isSurfacePreserving(sid)) {
        if (pendingRelocatedRestoreRef.current) {
          saveRelocatedPdfViewerSnapshot(sid, pendingRelocatedRestoreRef.current);
        } else if (editableRef.current) {
          saveRelocatedPdfViewerSnapshot(sid, {
            filePath: filePathRef.current,
            sessionId: draftSessionIdRef.current,
            editedBase: relocatedEditedBase(),
            snapshot: cloneSnapshot(snapshotRef.current),
            savedBaseline: cloneSnapshot(savedBaselineRef.current),
            undoStack: undoStackRef.current.map(cloneUndoEntry),
            redoStack: redoStackRef.current.map(cloneUndoEntry),
            editRevision: editRevisionRef.current,
            extraSources: Array.from(extraSourcesRef.current.entries()),
            activePageIdx: activePageIdxRef.current,
            originalNumPages: originalNumPagesRef.current,
          });
        }
      } else {
        clearRelocatedPdfViewerSnapshot(sid);
      }
    },
    [relocatedEditedBase],
  );

  // Register C30 save/discard/baseline bridge for useBinaryPdfEditing.
  useEffect(() => {
    if (!onRegisterBridge) return;
    const recordExternalSaveIfNeeded = async (
      initiatedByPerformSave: boolean,
      externalMeta: { kind: ReviewVersionKind; summary: string } | null,
      targetPath: string,
      startPathSession: number,
      savedSha256: string,
      acceptedSuggestionIds: string[],
      markRebinds: readonly ReviewMarkPageRebind[],
      preserveLiveMarks = false,
    ) => {
      if (initiatedByPerformSave || !externalMeta) return;
      if (!reviewApiRef.current?.recordSave) {
        for (const sid of acceptedSuggestionIds) {
          await syncSuggestionStatusToBackendRef.current(sid, "accepted");
        }
        return;
      }
      reviewMutationInFlightRef.current += 1;
      try {
        const updated = await reviewApiRef.current.recordSave({
          path: targetPath,
          ...shownFile(reviewFileRef.current),
          author: "You",
          summary: externalMeta.summary,
          kind: externalMeta.kind,
          expectedSha256: savedSha256,
          ...(acceptedSuggestionIds.length > 0 ? { acceptedSuggestionIds } : {}),
          ...(markRebinds.length > 0 ? { markRebinds } : {}),
        });
        if (filePathRef.current === targetPath && pathSessionRef.current === startPathSession) {
          if (updated.conflict_suggestion_ids && updated.conflict_suggestion_ids.length > 0) {
            setHistoryNotice(
              `Saved PDF to disk, but ${updated.conflict_suggestion_ids.length} suggestion(s) had already changed status elsewhere (${updated.conflict_suggestion_ids.join(", ")}).`,
            );
          } else {
            setHistoryNotice(null);
          }
          const currentReview = reviewFileRef.current;
          publishReviewFileRef.current(
            preserveLiveMarks && currentReview
              ? { ...updated, marks: currentReview.marks }
              : updated,
          );
        }
      } catch (err) {
        if (filePathRef.current === targetPath && pathSessionRef.current === startPathSession) {
          const msg = err instanceof Error ? err.message : "Could not record saved version.";
          setHistoryNotice(
            `Saved PDF to disk, but version history could not be updated: ${msg}`,
          );
        }
      } finally {
        reviewMutationInFlightRef.current = Math.max(0, reviewMutationInFlightRef.current - 1);
      }
    };

    onRegisterBridge({
      getBaseline: () => {
        const base = baseBytesRef.current;
        if (!base) return null;
        const disk = diskBytesRef.current ?? base;
        const diskSha = diskSha256Ref.current ?? baseSha256Ref.current;
        return {
          sha256: diskSha,
          sizeBytes: disk.byteLength,
          ready: loadStateRef.current === "ready" && !reloadingBaselineRef.current,
        };
      },
      reloadBaseline: async (bytes: Uint8Array, sha256: string) => {
        pendingRelocatedRestoreRef.current = null;
        return openBytesIntoViewerRef.current(bytes, sha256, {
          resetSnapshot: true,
          recordAsDiskBaseline: true,
        });
      },
      serializeForSave: async (options?: { allowEncryptionDowngrade?: boolean }) => {
        const base = baseBytesRef.current;
        if (!base) return null;
        if (loadStateRef.current === "encrypted") {
          throw new Error("Unlock this password-protected PDF before saving.");
        }
        if (loadStateRef.current !== "ready" || reloadingBaselineRef.current) {
          throw new Error("PDF preview is not ready to save yet.");
        }
        const capturedRevision = editRevisionRef.current;
        const capturedPages = snapshotRef.current.pages.map((page) => ({ ...page }));
        const capturedAcceptedIds = collectAcceptedSuggestionIds(
          snapshotRef.current,
          reviewFileRef.current,
        );
        const built = await applyPdfEditsToBytes(base, snapshotRef.current, {
          extraPdfSources: extraSourcesRef.current,
          password: unlockedPasswordRef.current,
          initialFormValues: initialFormValuesRef.current,
          pageViewports: pageViewportsRef.current,
        });
        if (diskEncryptedRef.current && !options?.allowEncryptionDowngrade) {
          const stillEncrypted = await detectPdfEncrypted(built.bytes);
          if (!stillEncrypted) {
            throw new Error(ENCRYPTION_DOWNGRADE_ERR);
          }
        }
        lastSerializedAcceptedIdsRef.current = capturedAcceptedIds;
        lastSerializedPagesRef.current = capturedPages;
        const disk = diskBytesRef.current ?? base;
        const diskSha = diskSha256Ref.current ?? baseSha256Ref.current;
        return {
          ...built,
          baselineSha256: diskSha,
          baselineSizeBytes: disk.byteLength,
          snapshotRevision: capturedRevision,
        };
      },
      commitSavedBaseline: async (
        savedBytes: Uint8Array,
        options?: PdfCommitBaselineOptions,
      ): Promise<{ loaded: boolean; reason?: string }> => {
        const targetPath = filePathRef.current;
        const startPathSession = pathSessionRef.current;
        const initiatedByPerformSave = Boolean(pendingSaveMetaRef.current);
        const acceptedIds =
          lastSerializedAcceptedIdsRef.current.length > 0
            ? [...lastSerializedAcceptedIdsRef.current]
            : collectAcceptedSuggestionIds(snapshotRef.current, reviewFileRef.current);
        lastSerializedAcceptedIdsRef.current = [];
        const savedPages = lastSerializedPagesRef.current ?? snapshotRef.current.pages;
        lastSerializedPagesRef.current = null;
        const markRebinds = computeMarkRebindsForStructuralSave(
          reviewFileRef.current?.marks ?? [],
          savedPages,
          { includeUnchanged: diskBaselinePendingReloadRef.current },
        );
        const rawExternalMeta = initiatedByPerformSave
          ? null
          : deriveSaveMeta(undoStackRef.current);
        const externalMeta =
          rawExternalMeta && acceptedIds.length > 0 && rawExternalMeta.kind === "manual"
            ? { kind: "ai_accepted" as const, summary: "Accepted AI suggestions" }
            : rawExternalMeta;
        const hasNewerEdits = () =>
          Boolean(
            options?.preserveNewerEdits ||
              (options?.snapshotRevision !== undefined &&
                editRevisionRef.current !== options.snapshotRevision),
          );
        if (hasNewerEdits()) {
          const sha256 = options?.sha256 ?? (await sha256Hex(savedBytes));
          lastSavedDiskShaRef.current = sha256;
          diskBytesRef.current = savedBytes;
          diskSha256Ref.current = sha256;
          diskBaselinePendingReloadRef.current = true;
          lastSavedPreservedNewerEditsRef.current = true;
          lastSavedMarkRebindsRef.current = initiatedByPerformSave ? markRebinds : [];
          await recordExternalSaveIfNeeded(
            initiatedByPerformSave,
            externalMeta,
            targetPath,
            startPathSession,
            sha256,
            acceptedIds,
            markRebinds,
            true,
          );
          return { loaded: true };
        }
        reloadingBaselineRef.current = true;
        canMutateRef.current = false;
        setReloadingBaseline(true);
        try {
          const sha256 = options?.sha256 ?? (await sha256Hex(savedBytes));
          lastSavedDiskShaRef.current = sha256;
          diskBytesRef.current = savedBytes;
          diskSha256Ref.current = sha256;
          if (hasNewerEdits()) {
            reloadingBaselineRef.current = false;
            setReloadingBaseline(false);
            syncCanMutateRef();
            diskBaselinePendingReloadRef.current = true;
            lastSavedPreservedNewerEditsRef.current = true;
            lastSavedMarkRebindsRef.current = initiatedByPerformSave ? markRebinds : [];
            await recordExternalSaveIfNeeded(
              initiatedByPerformSave,
              externalMeta,
              targetPath,
              startPathSession,
              sha256,
              acceptedIds,
              markRebinds,
              true,
            );
            return { loaded: true };
          }
          baseBytesRef.current = savedBytes;
          baseSha256Ref.current = sha256;
          setCurrentBaseSha256(sha256);
          bytesDirtyRef.current = false;
          setBytesDirty(false);
          const loadedRes = await openBytesIntoViewerRef.current(savedBytes, sha256, {
            resetSnapshot: true,
            expectedSnapshotRevision: options?.snapshotRevision,
            recordAsDiskBaseline: true,
          });
          if (loadedRes.loaded) {
            diskBaselinePendingReloadRef.current = false;
            lastSavedPreservedNewerEditsRef.current = false;
            if (markRebinds.length > 0 && reviewFileRef.current) {
              const rebound = applyMarkRebindsToReviewFile(reviewFileRef.current, markRebinds);
              if (rebound && rebound !== reviewFileRef.current) {
                publishReviewFileRef.current(rebound);
              }
            }
            lastSavedMarkRebindsRef.current = initiatedByPerformSave ? markRebinds : [];
            await recordExternalSaveIfNeeded(
              initiatedByPerformSave,
              externalMeta,
              targetPath,
              startPathSession,
              sha256,
              acceptedIds,
              markRebinds,
            );
          } else if (hasNewerEdits()) {
            diskBaselinePendingReloadRef.current = true;
            lastSavedPreservedNewerEditsRef.current = true;
            lastSavedMarkRebindsRef.current = initiatedByPerformSave ? markRebinds : [];
            await recordExternalSaveIfNeeded(
              initiatedByPerformSave,
              externalMeta,
              targetPath,
              startPathSession,
              sha256,
              acceptedIds,
              markRebinds,
              true,
            );
          }
          return loadedRes;
        } catch (err) {
          reloadingBaselineRef.current = false;
          setReloadingBaseline(false);
          syncCanMutateRef();
          return {
            loaded: false,
            reason: err instanceof Error ? err.message : "Failed to reload saved PDF.",
          };
        }
      },
      discardToBaseline: () => {
        const reverts = new Map<string, ReviewSuggestionStatus>();
        for (let i = undoStackRef.current.length - 1; i >= 0; i -= 1) {
          const sc = undoStackRef.current[i]?.suggestionChange;
          if (sc && sc.nextStatus === "rejected") {
            reverts.set(sc.id, sc.prevStatus);
          }
        }
        lastSerializedAcceptedIdsRef.current = [];
        setBytesDirty(false);
        bytesDirtyRef.current = false;
        setUndoStack([]);
        undoStackRef.current = [];
        setRedoStack([]);
        redoStackRef.current = [];
        const diskBytes = diskBytesRef.current;
        const diskSha = diskSha256Ref.current;
        if (
          diskBytes &&
          diskSha &&
          (diskBaselinePendingReloadRef.current || diskBytes !== baseBytesRef.current)
        ) {
          diskBaselinePendingReloadRef.current = false;
          const targetPath = filePathRef.current;
          const startPathSession = pathSessionRef.current;
          void openBytesIntoViewerRef.current(diskBytes, diskSha, {
            resetSnapshot: true,
            recordAsDiskBaseline: true,
          }).then((loaded) => {
            if (!loaded.loaded || !reviewApiRef.current?.open) return;
            void reviewApiRef.current.open(targetPath).then((fresh) => {
              if (filePathRef.current === targetPath && pathSessionRef.current === startPathSession) {
                publishReviewFileRef.current(fresh);
              }
            }).catch(() => {});
          });
        } else {
          const clean = cloneSnapshot(savedBaselineRef.current);
          setSnapshot(clean);
          snapshotRef.current = clean;
        }
        setTool("select");
        for (const [suggestionId, prevStatus] of reverts) {
          void syncSuggestionStatusToBackendRef.current(suggestionId, prevStatus);
        }
      },
    });
    return () => onRegisterBridge(null);
  }, [onRegisterBridge, syncCanMutateRef]);

  const [findRequested, setFindRequested] = useState(false);
  const revealFind = useCallback(() => {
    if (wholeScreenActive) {
      revealWholeScreenLeftTab("pdf");
    }
    setToolsOpen(true);
    setFindRequested(true);
  }, [wholeScreenActive, revealWholeScreenLeftTab]);
  useLayoutEffect(() => {
    if (!findRequested) return;
    if (wholeScreenActive && pdfLeftRailMounted && !pdfLeftTabActive) return;
    const input = findInputRef.current;
    if (!input || input.closest("[inert]")) return;
    input.focus();
    input.select();
    setFindRequested(false);
  }, [findRequested, wholeScreenActive, pdfLeftRailMounted, pdfLeftTabActive]);

  // Register Cmd/Ctrl+F Find callback with FileViewer surface header.
  useEffect(() => {
    if (!onFindReady) return;
    onFindReady(revealFind);
    return () => onFindReady(null);
  }, [onFindReady, revealFind]);

  // Live substring Find in PDF across all rendered pages.
  useEffect(() => {
    let cancelled = false;
    const q = findQuery.trim().toLowerCase();
    if (!q || !pdfDoc || loadState !== "ready") {
      setSearchHits([]);
      setCurrentHitIdx(0);
      return;
    }

    void (async () => {
      const hits: PdfSearchHit[] = [];
      for (const pageItem of snapshot.pages) {
        if (pageItem.origin === "blank") continue;
        const doc =
          pageItem.origin === "inserted" && pageItem.extraSourceId
            ? extraPdfDocs.get(pageItem.extraSourceId) ?? null
            : pdfDoc;
        if (!doc) continue;
        try {
          const page = await doc.getPage(pageItem.sourceIndex + 1);
          if (cancelled) return;
          const rot = (page.rotate + pageItem.rotationDelta) % 360;
          const vp = page.getViewport({ scale: 1, rotation: rot });
          const textContent = await page.getTextContent();
          if (cancelled) return;
          for (const rawItem of textContent.items) {
            const it = rawItem as {
              str?: string;
              transform?: number[];
              width?: number;
              height?: number;
            };
            const str = it.str || "";
            if (!str.toLowerCase().includes(q) || !Array.isArray(it.transform)) continue;
            const tx = pdfjs.Util.transform(vp.transform, it.transform);
            const left = Math.max(0, tx[4]);
            const height = Math.max(10, Math.hypot(tx[2], tx[3]) || it.height || 12);
            const top = Math.max(0, tx[5] - height);
            const width = Math.max(16, (it.width || str.length * 6) * vp.scale);
            hits.push({
              pageId: pageItem.id,
              leftPct: (left / Math.max(1, vp.width)) * 100,
              topPct: (top / Math.max(1, vp.height)) * 100,
              widthPct: Math.min(100, (width / Math.max(1, vp.width)) * 100),
              heightPct: Math.min(100, (height / Math.max(1, vp.height)) * 100),
            });
          }
        } catch {
          // Ignore pages with unreadable text streams.
        }
      }
      if (!cancelled) {
        setSearchHits(hits);
        setCurrentHitIdx(0);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [findQuery, pdfDoc, extraPdfDocs, snapshot.pages, loadState]);

  const bumpRevision = useCallback(() => {
    editRevisionRef.current += 1;
    setEditRevision(editRevisionRef.current);
  }, []);

  /**
   * Lazily acquire the C30 binary edit grant on first mutation/accept/restore/save.
   * Executes synchronously when the grant is already active or when mounted standalone.
   */
  const runWithLazyEditGrant = useCallback(
    (action: () => void): void => {
      if (!canMutateRef.current) return;
      const ensure = onEnsureEditReadyRef.current;
      if (!ensure || editSessionReadyRef.current) {
        action();
        return;
      }
      const targetPath = filePathRef.current;
      const startPathSession = pathSessionRef.current;
      ensuringEditRef.current = true;
      canMutateRef.current = false;
      setEnsuringEdit(true);
      setActionError(null);
      void ensure()
        .then((ok) => {
          ensuringEditRef.current = false;
          setEnsuringEdit(false);
          const readyToMutate = syncCanMutateRef();
          if (
            ok &&
            readyToMutate &&
            filePathRef.current === targetPath &&
            pathSessionRef.current === startPathSession
          ) {
            action();
          }
        })
        .catch((err) => {
          ensuringEditRef.current = false;
          setEnsuringEdit(false);
          syncCanMutateRef();
          setActionError(err instanceof Error ? err.message : "Could not unlock PDF for editing.");
        });
    },
    [syncCanMutateRef],
  );

  const ensureEditReadyAsync = useCallback(async (): Promise<boolean> => {
    const ensure = onEnsureEditReadyRef.current;
    if (!ensure || editSessionReadyRef.current) {
      return syncCanMutateRef();
    }
    ensuringEditRef.current = true;
    canMutateRef.current = false;
    setEnsuringEdit(true);
    setActionError(null);
    try {
      const ok = await ensure();
      ensuringEditRef.current = false;
      setEnsuringEdit(false);
      if (!ok) {
        syncCanMutateRef();
        return false;
      }
      return syncCanMutateRef();
    } catch (err) {
      ensuringEditRef.current = false;
      setEnsuringEdit(false);
      syncCanMutateRef();
      setActionError(err instanceof Error ? err.message : "Could not unlock PDF for editing.");
      return false;
    }
  }, [syncCanMutateRef]);

  const syncSuggestionStatusToBackend = useCallback(
    async (suggestionId: string, status: ReviewSuggestionStatus) => {
      const seq = (suggestionSyncSeqRef.current.get(suggestionId) ?? 0) + 1;
      suggestionSyncSeqRef.current.set(suggestionId, seq);
      setReviewFile((prev) =>
        prev
          ? {
              ...prev,
              suggestions: prev.suggestions.map((s) =>
                s.id === suggestionId ? { ...s, status } : s,
              ),
            }
          : prev,
      );
      if (!reviewApi?.suggestionSetStatus) return;
      const gen = reviewGenRef.current;
      const targetPath = filePathRef.current;
      const prior = suggestionWriteQueueRef.current.get(suggestionId) ?? Promise.resolve();
      const queued = prior
        .catch(() => {})
        .then(async () => {
          if (gen !== reviewGenRef.current || filePathRef.current !== targetPath) return;
          reviewMutationInFlightRef.current += 1;
          try {
            const updated = await reviewApi.suggestionSetStatus({
              path: targetPath,
              suggestionId,
              status,
            });
            if (
              gen === reviewGenRef.current &&
              filePathRef.current === targetPath &&
              suggestionSyncSeqRef.current.get(suggestionId) === seq
            ) {
              publishReviewFile(updated);
            }
          } catch (err) {
            if (
              gen === reviewGenRef.current &&
              filePathRef.current === targetPath &&
              suggestionSyncSeqRef.current.get(suggestionId) === seq
            ) {
              setActionError(
                err instanceof Error ? err.message : "Could not sync suggestion status.",
              );
            }
          } finally {
            reviewMutationInFlightRef.current = Math.max(0, reviewMutationInFlightRef.current - 1);
          }
        });
      suggestionWriteQueueRef.current.set(suggestionId, queued);
      await queued;
    },
    [publishReviewFile, reviewApi],
  );
  const syncSuggestionStatusToBackendRef = useRef(syncSuggestionStatusToBackend);
  syncSuggestionStatusToBackendRef.current = syncSuggestionStatusToBackend;

  // Mutate snapshot with unified labeled Undo/Redo history (capped at 50 entries).
  const pushSnapshot = useCallback(
    (
      mutator: (draft: PdfEditSnapshot) => PdfEditSnapshot | void,
      meta: {
        label: string;
        kind?: PdfUndoEntry["kind"];
        suggestionChange?: PdfUndoEntry["suggestionChange"];
      },
    ) => {
      if (!canMutateRef.current && meta.kind !== "ai_reject") return;
      bumpRevision();
      const prev = snapshotRef.current;
      const draft = cloneSnapshot(prev);
      const returned = mutator(draft);
      const next = returned ?? draft;
      const entry: PdfViewerUndoEntry = {
        snapshot: cloneSnapshot(prev),
        label: meta.label,
        kind: meta.kind ?? "manual",
        ...(meta.suggestionChange ? { suggestionChange: meta.suggestionChange } : {}),
      };
      const nextUndo = [...undoStackRef.current.slice(-(MAX_UNDO_ENTRIES - 1)), entry];
      undoStackRef.current = nextUndo;
      redoStackRef.current = [];
      snapshotRef.current = next;
      setUndoStack(nextUndo);
      setRedoStack([]);
      setSnapshot(next);
    },
    [bumpRevision],
  );

  const doUndo = useCallback(async () => {
    const list = undoStackRef.current;
    if (list.length === 0 || isBusyRef() || loadStateRef.current !== "ready") return;
    const targetPath = filePathRef.current;
    const startPathSession = pathSessionRef.current;
    const entry = list[list.length - 1]!;
    bumpRevision();
    const currentSnap = cloneSnapshot(snapshotRef.current);
    const currentBytes = baseBytesRef.current;
    const currentSha = baseSha256Ref.current;

    const redoEntry: PdfViewerUndoEntry = {
      ...entry,
      snapshot: currentSnap,
      ...(entry.beforeBytes
        ? {
            afterBytes: entry.afterBytes ?? currentBytes ?? undefined,
            afterSha256: entry.afterSha256 ?? currentSha,
          }
        : {}),
    };

    const nextUndo = list.slice(0, -1);
    const nextRedo = [...redoStackRef.current.slice(-(MAX_UNDO_ENTRIES - 1)), redoEntry];
    undoStackRef.current = nextUndo;
    redoStackRef.current = nextRedo;
    setUndoStack(nextUndo);
    setRedoStack(nextRedo);

    if (entry.beforeBytes) {
      const targetSha = entry.beforeSha256 ?? (await sha256Hex(entry.beforeBytes));
      if (filePathRef.current !== targetPath || pathSessionRef.current !== startPathSession) return;
      const openRes = await openBytesIntoViewerRef.current(entry.beforeBytes, targetSha, {
        resetSnapshot: false,
      });
      if (!openRes.loaded || filePathRef.current !== targetPath || pathSessionRef.current !== startPathSession) {
        if (!openRes.loaded && openRes.reason && filePathRef.current === targetPath) {
          setActionError(openRes.reason);
        }
        return;
      }
      const restoredDirty = Boolean(entry.beforeBytesDirty);
      bytesDirtyRef.current = restoredDirty;
      setBytesDirty(restoredDirty);
    }

    if (filePathRef.current !== targetPath || pathSessionRef.current !== startPathSession) return;
    const restoredSnap = cloneSnapshot(entry.snapshot);
    snapshotRef.current = restoredSnap;
    setSnapshot(restoredSnap);

    if (entry.suggestionChange && entry.suggestionChange.nextStatus === "rejected") {
      await syncSuggestionStatusToBackend(
        entry.suggestionChange.id,
        entry.suggestionChange.prevStatus,
      );
    }
  }, [bumpRevision, isBusyRef, syncSuggestionStatusToBackend]);

  const doRedo = useCallback(async () => {
    const list = redoStackRef.current;
    if (list.length === 0 || isBusyRef() || loadStateRef.current !== "ready") return;
    const targetPath = filePathRef.current;
    const startPathSession = pathSessionRef.current;
    const entry = list[list.length - 1]!;
    bumpRevision();
    const currentSnap = cloneSnapshot(snapshotRef.current);
    const currentBytes = baseBytesRef.current;
    const currentSha = baseSha256Ref.current;
    const currentBytesDirty = bytesDirtyRef.current;

    const undoEntry: PdfViewerUndoEntry = {
      ...entry,
      snapshot: currentSnap,
      ...(entry.afterBytes
        ? {
            beforeBytes: entry.beforeBytes ?? currentBytes ?? undefined,
            beforeSha256: entry.beforeSha256 ?? currentSha,
            beforeBytesDirty: currentBytesDirty,
          }
        : {}),
    };

    const nextRedo = list.slice(0, -1);
    const nextUndo = [...undoStackRef.current.slice(-(MAX_UNDO_ENTRIES - 1)), undoEntry];
    redoStackRef.current = nextRedo;
    undoStackRef.current = nextUndo;
    setRedoStack(nextRedo);
    setUndoStack(nextUndo);

    if (entry.afterBytes) {
      const targetSha = entry.afterSha256 ?? (await sha256Hex(entry.afterBytes));
      if (filePathRef.current !== targetPath || pathSessionRef.current !== startPathSession) return;
      const openRes = await openBytesIntoViewerRef.current(entry.afterBytes, targetSha, {
        resetSnapshot: false,
      });
      if (!openRes.loaded || filePathRef.current !== targetPath || pathSessionRef.current !== startPathSession) {
        if (!openRes.loaded && openRes.reason && filePathRef.current === targetPath) {
          setActionError(openRes.reason);
        }
        return;
      }
      bytesDirtyRef.current = true;
      setBytesDirty(true);
    }

    if (filePathRef.current !== targetPath || pathSessionRef.current !== startPathSession) return;
    const restoredSnap = cloneSnapshot(entry.snapshot);
    snapshotRef.current = restoredSnap;
    setSnapshot(restoredSnap);

    if (entry.suggestionChange && entry.suggestionChange.nextStatus === "rejected") {
      await syncSuggestionStatusToBackend(
        entry.suggestionChange.id,
        entry.suggestionChange.nextStatus,
      );
    }
  }, [bumpRevision, isBusyRef, syncSuggestionStatusToBackend]);

  const performSave = useCallback(
    async ({
      kind,
      summary,
    }: {
      kind: ReviewVersionKind;
      summary: string;
    }): Promise<{
      ok: boolean;
      error: string | null;
      historyError?: string | null;
      savedSha256?: string | null;
      reviewFile?: ReviewFile;
    }> => {
      if (!editable) {
        return { ok: false, error: "This PDF is read-only." };
      }
      if (!isCurrentlyDirty()) {
        return {
          ok: true,
          error: null,
          historyError: null,
          savedSha256: diskSha256Ref.current,
          reviewFile: reviewFileRef.current ?? undefined,
        };
      }

      setActionError(null);
      const acceptedSuggestionIds = collectAcceptedSuggestionIds(
        snapshotRef.current,
        reviewFileRef.current,
      );
      let savedSha256: string | null = null;
      let markRebinds: readonly ReviewMarkPageRebind[] = [];
      let preserveLiveMarks = false;

      if (onSavePdf) {
        pendingSaveMetaRef.current = { kind, summary };
        lastSavedDiskShaRef.current = null;
        lastSavedMarkRebindsRef.current = [];
        lastSavedPreservedNewerEditsRef.current = false;
        let res: { ok: boolean; error: string | null };
        try {
          res = await onSavePdf();
        } finally {
          pendingSaveMetaRef.current = null;
        }
        if (!res.ok) {
          const msg = res.error || "Could not save PDF.";
          setActionError(msg);
          return { ok: false, error: msg };
        }
        savedSha256 = lastSavedDiskShaRef.current ?? diskSha256Ref.current;
        markRebinds = lastSavedMarkRebindsRef.current;
        preserveLiveMarks = lastSavedPreservedNewerEditsRef.current;
        lastSavedMarkRebindsRef.current = [];
        lastSavedPreservedNewerEditsRef.current = false;
      } else if (runtime?.workspace?.beginBinaryFileEdit && runtime?.workspace?.saveBinaryFileEdit) {
        try {
          const base = baseBytesRef.current;
          if (!base) return { ok: false, error: "PDF bytes are not loaded." };
          const opened = await runtime.workspace.beginBinaryFileEdit(file.path, null);
          if (!opened.editable || !opened.grant_id) {
            const msg = opened.reason || "Could not open PDF for saving.";
            setActionError(msg);
            return { ok: false, error: msg };
          }
          const pagesBeforeSave = snapshotRef.current.pages;
          const built = await applyPdfEditsToBytes(base, snapshotRef.current, {
            extraPdfSources: extraSourcesRef.current,
            password: unlockedPasswordRef.current,
            initialFormValues: initialFormValuesRef.current,
            pageViewports: pageViewportsRef.current,
          });
          if (diskEncryptedRef.current) {
            const stillEncrypted = await detectPdfEncrypted(built.bytes);
            if (!stillEncrypted) {
              setActionError(ENCRYPTION_DOWNGRADE_ERR);
              return { ok: false, error: ENCRYPTION_DOWNGRADE_ERR };
            }
          }
          const saved = await runtime.workspace.saveBinaryFileEdit({
            grantId: opened.grant_id,
            path: file.path,
            bytes: built.bytes,
            actionId: createUserActionId(),
            visitId: null,
          });
          if (saved.status !== "saved") {
            const msg = saved.message || "Could not save PDF.";
            setActionError(msg);
            return { ok: false, error: msg };
          }
          savedSha256 = await sha256Hex(built.bytes);
          lastSavedDiskShaRef.current = savedSha256;
          bytesDirtyRef.current = false;
          setBytesDirty(false);
          markRebinds = computeMarkRebindsForStructuralSave(
            reviewFileRef.current?.marks ?? [],
            pagesBeforeSave,
            { includeUnchanged: diskBaselinePendingReloadRef.current },
          );
          const loaded = await openBytesIntoViewerRef.current(built.bytes, savedSha256, {
            resetSnapshot: true,
            recordAsDiskBaseline: true,
          });
          if (loaded.loaded) {
            diskBaselinePendingReloadRef.current = false;
            if (markRebinds.length > 0 && reviewFileRef.current) {
              const rebound = applyMarkRebindsToReviewFile(reviewFileRef.current, markRebinds);
              if (rebound && rebound !== reviewFileRef.current) {
                publishReviewFile(rebound);
              }
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Could not save PDF.";
          setActionError(msg);
          return { ok: false, error: msg };
        }
      } else {
        const msg = "PDF saving is not available in this host.";
        setActionError(msg);
        return { ok: false, error: msg };
      }

      if (reviewApi?.recordSave) {
        reviewMutationInFlightRef.current += 1;
        try {
          const updated = await reviewApi.recordSave({
            path: file.path,
            ...shownFile(reviewFileRef.current),
            author: "You",
            summary,
            kind,
            ...(savedSha256 ? { expectedSha256: savedSha256 } : {}),
            ...(acceptedSuggestionIds.length > 0 ? { acceptedSuggestionIds } : {}),
            ...(markRebinds.length > 0 ? { markRebinds } : {}),
          });
          if (updated.conflict_suggestion_ids && updated.conflict_suggestion_ids.length > 0) {
            setHistoryNotice(
              `Saved PDF to disk, but ${updated.conflict_suggestion_ids.length} suggestion(s) had already changed status elsewhere (${updated.conflict_suggestion_ids.join(", ")}).`,
            );
          } else {
            setHistoryNotice(null);
          }
          const currentReview = reviewFileRef.current;
          const published =
            preserveLiveMarks && currentReview
              ? { ...updated, marks: currentReview.marks }
              : updated;
          publishReviewFile(published);
          return { ok: true, error: null, historyError: null, savedSha256, reviewFile: published };
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Could not record saved version.";
          const notice = `Saved PDF to disk, but version history could not be updated: ${msg}`;
          setHistoryNotice(notice);
          return {
            ok: true,
            error: null,
            historyError: notice,
            savedSha256,
            reviewFile: reviewFileRef.current ?? undefined,
          };
        } finally {
          reviewMutationInFlightRef.current = Math.max(
            0,
            reviewMutationInFlightRef.current - 1,
          );
        }
      }
      if (reviewApi?.suggestionSetStatus && acceptedSuggestionIds.length > 0) {
        for (const sid of acceptedSuggestionIds) {
          await syncSuggestionStatusToBackend(sid, "accepted");
        }
      }
      return {
        ok: true,
        error: null,
        historyError: null,
        reviewFile: reviewFileRef.current ?? undefined,
      };
    },
    [
      editable,
      file.path,
      isCurrentlyDirty,
      onSavePdf,
      publishReviewFile,
      reviewApi,
      runtime,
      syncSuggestionStatusToBackend,
    ],
  );

  const handleManualSave = useCallback(async () => {
    if (!editable || !isCurrentlyDirty() || isBusyRef()) return;
    const derived = deriveSaveMeta(undoStackRef.current);
    const hasAccepted =
      collectAcceptedSuggestionIds(snapshotRef.current, reviewFileRef.current).length > 0;
    const meta =
      hasAccepted && derived.kind === "manual"
        ? { kind: "ai_accepted" as const, summary: "Accepted AI suggestions" }
        : derived;
    await performSave(meta);
  }, [editable, isBusyRef, isCurrentlyDirty, performSave]);

  const handleManualSaveRef = useRef(handleManualSave);
  handleManualSaveRef.current = handleManualSave;

  // Pane-focus-scoped keyboard shortcuts (Ctrl/Cmd+Z, Ctrl/Cmd+Y, Cmd+Shift+Z, Ctrl/Cmd+F, Ctrl/Cmd+S, Escape).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const root = containerRef.current;
      if (!root) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const isSpecificTarget =
        target !== null &&
        target !== document &&
        target !== document.documentElement &&
        target !== document.body;
      const inThisPane = isSpecificTarget
        ? root.contains(target)
        : Boolean(active && root.contains(active));
      if (!inThisPane) return;

      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.key.toLowerCase() === "f") {
        event.preventDefault();
        revealFind();
        return;
      }
      if (mod && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleManualSaveRef.current();
        return;
      }
      if (mod) {
        const targetEl = target instanceof HTMLElement ? target : null;
        if (
          targetEl &&
          (targetEl === findInputRef.current ||
            targetEl.classList.contains("pdf-unlock-input") ||
            targetEl.tagName === "INPUT" ||
            targetEl.tagName === "TEXTAREA")
        ) {
          return;
        }
        const k = event.key.toLowerCase();
        if (k === "z" && !event.shiftKey && undoStackRef.current.length > 0 && !isBusySaving) {
          event.preventDefault();
          void doUndo();
          return;
        }
        if (
          (k === "y" || (k === "z" && event.shiftKey)) &&
          redoStackRef.current.length > 0 &&
          !isBusySaving
        ) {
          event.preventDefault();
          void doRedo();
          return;
        }
      }
      if (event.key === "Escape") {
        // Said out loud, so that the pane around it does not act on the same key.
        if (moreOpen || inlineSelection || pick || tool !== "select") event.preventDefault();
        if (moreOpen) {
          setMoreOpen(false);
          return;
        }
        if (inlineSelection) {
          setInlineSelection(null);
          return;
        }
        if (pick) {
          setPick(null);
          document.getSelection()?.removeAllRanges();
          return;
        }
        if (tool !== "select") {
          setTool("select");
          return;
        }
        setToolsOpen(false);
        setToolsHovered(false);
      }
    };
    // Escape on the document: before the window, where the workbench takes it when nobody used it.
    const onEscape = (event: KeyboardEvent) => { if (event.key === "Escape") onKeyDown(event); };
    const onOtherKey = (event: KeyboardEvent) => { if (event.key !== "Escape") onKeyDown(event); };
    document.addEventListener("keydown", onEscape);
    window.addEventListener("keydown", onOtherKey);
    return () => {
      document.removeEventListener("keydown", onEscape);
      window.removeEventListener("keydown", onOtherKey);
    };
  }, [doUndo, doRedo, inlineSelection, isBusySaving, moreOpen, pick, tool, revealFind]);

  const focusPaneOnPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    const el = event.target instanceof HTMLElement ? event.target : null;
    if (el?.closest("input, textarea, select, button, a, [tabindex]")) return;
    containerRef.current?.focus({ preventScroll: true });
  };

  const scrollToPage = useCallback((idx: number) => {
    const pages = snapshotRef.current.pages;
    const clamped = Math.max(0, Math.min(pages.length - 1, idx));
    setActivePageIdx(clamped);
    const id = pages[clamped]?.id;
    if (!id) return;
    pageElsRef.current.get(id)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, []);

  const handledThreadFocusNonceRef = useRef<number | null>(null);
  const pendingFocusPageRef = useRef<{
    path: string;
    fileVisit: number | undefined;
    pathSession: number;
    nonce: number;
    page: number;
    key?: string | null;
  } | null>(null);

  useEffect(() => {
    if (
      pendingFocusPageRef.current &&
      (pendingFocusPageRef.current.path !== file.path ||
        pendingFocusPageRef.current.fileVisit !== fileVisit ||
        pendingFocusPageRef.current.pathSession !== pathSessionRef.current)
    ) {
      pendingFocusPageRef.current = null;
    }
  }, [file.path, fileVisit]);

  useEffect(() => {
    if (
      !requestedThreadFocus ||
      !reviewFile ||
      reviewFileRef.current !== reviewFile ||
      (requestedThreadFocus.path !== file.path &&
        requestedThreadFocus.path !== reviewFile.path &&
        requestedThreadFocus.path !== canonicalPathRef.current) ||
      handledThreadFocusNonceRef.current === requestedThreadFocus.nonce
    ) {
      return;
    }
    const matched = reviewFile.marks.find(
      (mark) => mark.thread.ref === requestedThreadFocus.threadAlias,
    );
    if (!matched) return;
    handledThreadFocusNonceRef.current = requestedThreadFocus.nonce;
    setDraftAnchor(null);
    setActiveSuggestionId(null);
    setActiveMarkId(matched.thread.id);
    setCardMinimized(false);
    setCardJumpSeq((s) => s + 1);
    const currentPathSession = pathSessionRef.current;
    const docReadyForFile =
      loadState === "ready" &&
      loadStateRef.current === "ready" &&
      loadedDoc !== null &&
      loadedDoc.path === file.path &&
      loadedDoc.pathSession === currentPathSession &&
      snapshot.pages.length > 0;
    const pageIdx = docReadyForFile
      ? resolveMarkDisplayIndex(matched, snapshot.pages)
      : null;
    const targetPageId =
      docReadyForFile && pageIdx !== null ? snapshot.pages[pageIdx]?.id : undefined;
    if (docReadyForFile && pageIdx !== null && targetPageId && pageElsRef.current.has(targetPageId)) {
      pendingFocusPageRef.current = null;
      scrollToPage(pageIdx);
    } else if (!docReadyForFile) {
      pendingFocusPageRef.current = {
        path: file.path,
        fileVisit,
        pathSession: currentPathSession,
        nonce: requestedThreadFocus.nonce,
        page: matched.page,
        key: matched.key ?? null,
      };
    } else {
      pendingFocusPageRef.current = null;
    }
  }, [file.path, fileVisit, loadState, loadedDoc, requestedThreadFocus, reviewFile, scrollToPage, snapshot.pages]);

  useEffect(() => {
    const pending = pendingFocusPageRef.current;
    if (!pending) return;
    const currentPathSession = pathSessionRef.current;
    if (
      pending.path !== file.path ||
      pending.fileVisit !== fileVisit ||
      pending.pathSession !== currentPathSession
    ) {
      pendingFocusPageRef.current = null;
      return;
    }
    if (
      loadState !== "ready" ||
      loadStateRef.current !== "ready" ||
      loadedDoc === null ||
      loadedDoc.path !== file.path ||
      loadedDoc.pathSession !== currentPathSession ||
      snapshot.pages.length === 0
    ) {
      return;
    }
    const pageIdx = resolveMarkDisplayIndex(pending, snapshot.pages);
    if (pageIdx === null) {
      pendingFocusPageRef.current = null;
      return;
    }
    const targetPageId = snapshot.pages[pageIdx]?.id;
    if (!targetPageId || !pageElsRef.current.has(targetPageId)) return;
    pendingFocusPageRef.current = null;
    scrollToPage(pageIdx);
  }, [file.path, fileVisit, loadState, loadedDoc, mountedPageTick, scrollToPage, snapshot.pages]);

  const stepSearch = (delta: number) => {
    if (searchHits.length === 0) return;
    const nextIdx = (currentHitIdx + delta + searchHits.length) % searchHits.length;
    setCurrentHitIdx(nextIdx);
    const hitPageId = searchHits[nextIdx]?.pageId;
    const pIdx = snapshot.pages.findIndex((p) => p.id === hitPageId);
    if (pIdx >= 0) scrollToPage(pIdx);
  };

  // Structural page operations (@cantoo/pdf-lib) with lazy edit grant
  const movePage = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= snapshotRef.current.pages.length) return;
    runWithLazyEditGrant(() => {
      pushSnapshot(
        (draft) => {
          const [moved] = draft.pages.splice(idx, 1);
          if (moved) draft.pages.splice(target, 0, moved);
        },
        { label: "Reorder page" },
      );
      setActivePageIdx(target);
    });
  };

  const rotatePage = (idx: number) => {
    runWithLazyEditGrant(() => {
      pushSnapshot(
        (draft) => {
          const p = draft.pages[idx];
          if (!p) return;
          p.rotationDelta = ((p.rotationDelta + 90) % 360) as 0 | 90 | 180 | 270;
        },
        { label: `Rotate page ${idx + 1}` },
      );
    });
  };

  const deletePage = (idx: number) => {
    if (snapshotRef.current.pages.length <= 1) return;
    runWithLazyEditGrant(() => {
      const removedId = snapshotRef.current.pages[idx]?.id;
      pushSnapshot(
        (draft) => {
          draft.pages.splice(idx, 1);
          if (removedId) {
            draft.annotations = draft.annotations.filter((a) => a.pageId !== removedId);
          }
        },
        { label: `Delete page ${idx + 1}` },
      );
      setActivePageIdx((cur) => Math.max(0, Math.min(cur, snapshotRef.current.pages.length - 1)));
    });
  };

  const insertBlankPage = () => {
    runWithLazyEditGrant(() => {
      const insertAt = activePageIdxRef.current + 1;
      pushSnapshot(
        (draft) => {
          draft.pages.splice(insertAt, 0, {
            id: `blank-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            origin: "blank",
            sourceIndex: 0,
            rotationDelta: 0,
          });
        },
        { label: "Insert blank page" },
      );
      setActivePageIdx(insertAt);
    });
  };

  const handleInsertPdfFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0];
    event.target.value = "";
    if (!picked || !canMutateRef.current) return;
    try {
      const bytes = new Uint8Array(await picked.arrayBuffer());
      const extTask = pdfjs.getDocument({ data: bytes.slice() });
      const extDoc = await extTask.promise;
      if (!canMutateRef.current) {
        void extTask.destroy();
        return;
      }
      const ready = await ensureEditReadyAsync();
      if (!ready) {
        void extTask.destroy();
        return;
      }
      const sourceId = `ext-${Date.now()}`;
      extraSourcesRef.current.set(sourceId, bytes);
      setExtraPdfDocs((prev) => new Map(prev).set(sourceId, extDoc));
      pushSnapshot(
        (draft) => {
          const added = Array.from({ length: extDoc.numPages }, (_, i) => ({
            id: `${sourceId}-p${i}`,
            origin: "inserted" as const,
            sourceIndex: i,
            extraSourceId: sourceId,
            rotationDelta: 0 as const,
          }));
          draft.pages.splice(activePageIdxRef.current + 1, 0, ...added);
        },
        { label: "Insert PDF pages" },
      );
    } catch {
      // Ignore invalid non-PDF files.
    }
  };

  // Annotations & Signatures with lazy edit grant
  const handleAddAnnotation = (ann: PdfAnnotation) => {
    runWithLazyEditGrant(() => {
      pushSnapshot(
        (draft) => {
          draft.annotations.push(ann);
        },
        { label: labelForAnnotation(ann) },
      );
    });
  };

  /** One step, however many lines it has. */
  const handleHighlightLines = (pageId: string, lines: PdfPick["lines"]) => {
    runWithLazyEditGrant(() => {
      pushSnapshot(
        (draft) => {
          for (const { x, y, width, height } of lines) {
            draft.annotations.push({ id: `hl-${crypto.randomUUID()}`, pageId, kind: "highlight", x, y, width, height, swatch });
          }
        },
        { label: "Highlight text" },
      );
    });
  };
  const choosePick = useCallback((next: PdfPick | null) => {
    setPick(next);
    if (next) setInlineSelection(null);
  }, []);

  const textEditUndoIdRef = useRef<string | null>(null);
  const handleUpdateAnnotationText = (id: string, text: string) => {
    runWithLazyEditGrant(() => {
      if (textEditUndoIdRef.current !== id) {
        textEditUndoIdRef.current = id;
        const annotation = snapshotRef.current.annotations.find((a) => a.id === id);
        pushSnapshot(
          (draft) => {
            draft.annotations = draft.annotations.map((a) =>
              a.id === id && (a.kind === "note" || a.kind === "text") ? { ...a, text } : a,
            );
          },
          { label: annotation?.kind === "note" ? "Edit sticky note" : "Edit text box" },
        );
        return;
      }
      bumpRevision();
      const next = {
        ...snapshotRef.current,
        annotations: snapshotRef.current.annotations.map((a) =>
          a.id === id && (a.kind === "note" || a.kind === "text") ? { ...a, text } : a,
        ),
      };
      snapshotRef.current = next;
      setSnapshot(next);
    });
  };

  const handleDeleteAnnotation = (id: string) => {
    runWithLazyEditGrant(() => {
      pushSnapshot(
        (draft) => {
          draft.annotations = draft.annotations.filter((a) => a.id !== id);
        },
        { label: "Delete annotation" },
      );
    });
  };

  const handleFormChange = (name: string, value: string | boolean) => {
    runWithLazyEditGrant(() => {
      pushSnapshot(
        (draft) => {
          draft.formValues[name] = value;
        },
        { label: `Update ${name}` },
      );
    });
  };

  const activePage = snapshot.pages[activePageIdx] ?? snapshot.pages[0] ?? null;
  const hasSignatureOnActivePage = Boolean(
    activePage &&
      snapshot.annotations.some((a) => a.pageId === activePage.id && a.kind === "signature"),
  );

  const handlePlaceSignature = (sig: SavedVisualSignature) => {
    if (!activePage) return;
    runWithLazyEditGrant(() => {
      const targetPage = snapshotRef.current.pages[activePageIdxRef.current] ?? snapshotRef.current.pages[0];
      if (!targetPage) return;
      pushSnapshot(
        (draft) => {
          draft.annotations.push({
            id: `sig-${Date.now()}`,
            pageId: targetPage.id,
            kind: "signature",
            x: 0.56,
            y: 0.78,
            width: 0.3,
            height: 0.08,
            pngDataUrl: sig.pngDataUrl,
            label: sig.label,
          });
        },
        { label: "Place signature" },
      );
    });
  };

  const handleClearPageSignatures = () => {
    if (!activePage) return;
    runWithLazyEditGrant(() => {
      const targetPage = snapshotRef.current.pages[activePageIdxRef.current] ?? snapshotRef.current.pages[0];
      if (!targetPage) return;
      pushSnapshot(
        (draft) => {
          draft.annotations = draft.annotations.filter(
            (a) => !(a.pageId === targetPage.id && a.kind === "signature"),
          );
        },
        { label: "Clear page signatures" },
      );
    });
  };

  // Tracked AI Suggestions: Accept, Reject, Follow up, Accept all, Reject all
  const effectiveSuggestions = useMemo<ReviewSuggestion[]>(() => {
    const list = reviewFile?.suggestions ?? [];
    const states = snapshot.suggestionStates ?? {};
    return list.map((s) => {
      const local = states[s.id];
      return local ? { ...s, status: local } : s;
    });
  }, [reviewFile?.suggestions, snapshot.suggestionStates]);

  const pendingSuggestions = useMemo(
    () => effectiveSuggestions.filter((s) => s.status === "pending"),
    [effectiveSuggestions],
  );

  const loadVerifiedRenditionBytes = useCallback(
    (
      rendition: {
        data_url?: string | null;
        blob_path?: string | null;
        hash?: string | null;
      },
      label: string,
    ) =>
      loadVerifiedRenditionBytesShared(
        rendition,
        label,
        runtime?.workspace?.readBinaryFile ?? null,
      ),
    [runtime],
  );

  const handleAcceptSuggestion = useCallback(
    async (
      suggestion: ReviewSuggestion,
      options?: { clearPreviousError?: boolean },
    ) => {
      if (!canMutateRef.current || isBusyRef()) return;
      if (inFlightSuggestionIdsRef.current.has(suggestion.id)) return;
      if (snapshotRef.current.suggestionStates?.[suggestion.id] === "accepted") return;

      if (options?.clearPreviousError !== false) {
        setActionError(null);
      }

      const initialTargetCheck = validateSuggestionTarget(
        suggestion,
        snapshotRef.current,
        baseSha256Ref.current ?? diskSha256Ref.current,
      );
      if (!initialTargetCheck.ok) {
        setActionError(initialTargetCheck.reason);
        return;
      }

      if (suggestion.kind === "pdf_patch") {
        const replaceCheck = canStageFullPdfReplacement();
        if (!replaceCheck.ok) {
          setActionError(replaceCheck.reason ?? UNSAVED_REPLACEMENT_CONFLICT_ERR);
          return;
        }
      }

      const targetPath = filePathRef.current;
      const startPathSession = pathSessionRef.current;
      const startLoadGen = loadGenRef.current;
      inFlightSuggestionIdsRef.current.add(suggestion.id);
      try {
        const ready = await ensureEditReadyAsync();
        if (
          !ready ||
          filePathRef.current !== targetPath ||
          pathSessionRef.current !== startPathSession ||
          loadGenRef.current !== startLoadGen
        ) {
          return;
        }

        const targetCheck = validateSuggestionTarget(
          suggestion,
          snapshotRef.current,
          baseSha256Ref.current ?? diskSha256Ref.current,
        );
        if (!targetCheck.ok) {
          setActionError(targetCheck.reason);
          return;
        }

        const label =
          "Accepted @" + suggestion.author + (suggestion.summary ? ": " + suggestion.summary : "");

        if (suggestion.kind === "pdf_patch") {
          const replaceCheck = canStageFullPdfReplacement();
          if (!replaceCheck.ok) {
            setActionError(replaceCheck.reason ?? UNSAVED_REPLACEMENT_CONFLICT_ERR);
            return;
          }
          const returnedVersion =
            typeof suggestion.payload?.returnedVersion === "number"
              ? suggestion.payload.returnedVersion
              : typeof suggestion.payload?.returned_version === "number"
                ? suggestion.payload.returned_version
                : null;
          let renditionDescriptor: {
            data_url?: string | null;
            blob_path?: string | null;
            hash?: string | null;
          } = {
            data_url:
              typeof suggestion.payload?.data_url === "string"
                ? suggestion.payload.data_url
                : null,
            blob_path:
              typeof suggestion.payload?.blob_path === "string"
                ? suggestion.payload.blob_path
                : null,
            hash:
              typeof suggestion.payload?.replacementHash === "string"
                ? suggestion.payload.replacementHash
                : typeof suggestion.payload?.hash === "string"
                  ? suggestion.payload.hash
                  : null,
          };
          if (!renditionDescriptor.data_url && !renditionDescriptor.blob_path && returnedVersion !== null) {
            if (reviewApi?.restoreVersion) {
              renditionDescriptor = await reviewApi.restoreVersion(targetPath, returnedVersion);
            } else if (reviewApi?.content) {
              const res = await reviewApi.content(targetPath, returnedVersion);
              renditionDescriptor = { ...renditionDescriptor, data_url: res.data_url };
            }
          }
          if (
            filePathRef.current !== targetPath ||
            pathSessionRef.current !== startPathSession ||
            loadGenRef.current !== startLoadGen
          ) {
            return;
          }
          const loaded = await loadVerifiedRenditionBytes(
            renditionDescriptor,
            "this replacement suggestion",
          );
          if ("error" in loaded) {
            setActionError(loaded.error || "Could not load replacement PDF bytes for this suggestion.");
            return;
          }
          const afterBytes = loaded.bytes;
          const afterSha = loaded.sha256;
          const prevBytes = baseBytesRef.current ?? undefined;
          const prevSha = baseSha256Ref.current;
          const prevSnap = cloneSnapshot(snapshotRef.current);
          const prevBytesDirty = bytesDirtyRef.current;
          if (
            filePathRef.current !== targetPath ||
            pathSessionRef.current !== startPathSession ||
            loadGenRef.current !== startLoadGen
          ) {
            return;
          }
          const postAwaitCheck = canStageFullPdfReplacement();
          if (!postAwaitCheck.ok) {
            setActionError(postAwaitCheck.reason ?? UNSAVED_REPLACEMENT_CONFLICT_ERR);
            return;
          }

          const nextStates: Record<string, ReviewSuggestionStatus> = {
            ...(prevSnap.suggestionStates ?? {}),
            [suggestion.id]: "accepted",
          };
          const openRes = await openBytesIntoViewerRef.current(afterBytes, afterSha, {
            resetSnapshot: true,
            preserveSuggestionStates: nextStates,
          });
          if (
            !openRes.loaded ||
            filePathRef.current !== targetPath ||
            pathSessionRef.current !== startPathSession
          ) {
            if (!openRes.loaded && filePathRef.current === targetPath) {
              setActionError(
                openRes.reason || "Could not load replacement PDF bytes for this suggestion.",
              );
            }
            return;
          }
          bumpRevision();
          bytesDirtyRef.current = true;
          setBytesDirty(true);

          const entry: PdfViewerUndoEntry = {
            snapshot: prevSnap,
            label,
            kind: "ai_accept",
            suggestionChange: {
              id: suggestion.id,
              prevStatus: suggestion.status,
              nextStatus: "accepted",
            },
            beforeBytes: prevBytes,
            beforeSha256: prevSha,
            beforeBytesDirty: prevBytesDirty,
            afterBytes,
            afterSha256: afterSha,
          };
          const nextUndo = [...undoStackRef.current.slice(-(MAX_UNDO_ENTRIES - 1)), entry];
          undoStackRef.current = nextUndo;
          redoStackRef.current = [];
          setUndoStack(nextUndo);
          setRedoStack([]);
          return;
        }

        const targetPage = targetCheck.targetPage;
        if (!targetPage) return;

        pushSnapshot(
          (prev) => applySuggestionToSnapshot(prev, suggestion, targetPage.id),
          {
            label,
            kind: "ai_accept",
            suggestionChange: {
              id: suggestion.id,
              prevStatus: suggestion.status,
              nextStatus: "accepted",
            },
          },
        );
      } catch (err) {
        if (filePathRef.current === targetPath && pathSessionRef.current === startPathSession) {
          setActionError(
            err instanceof Error ? err.message : "Could not apply suggestion.",
          );
        }
      } finally {
        inFlightSuggestionIdsRef.current.delete(suggestion.id);
      }
    },
    [
      bumpRevision,
      canStageFullPdfReplacement,
      ensureEditReadyAsync,
      isBusyRef,
      loadVerifiedRenditionBytes,
      pushSnapshot,
      reviewApi,
    ],
  );

  const handleRejectSuggestion = useCallback(
    async (suggestion: ReviewSuggestion) => {
      if (isBusyRef() || loadStateRef.current !== "ready") return;
      if (inFlightSuggestionIdsRef.current.has(suggestion.id)) return;
      if (snapshotRef.current.suggestionStates?.[suggestion.id] === "rejected") return;
      inFlightSuggestionIdsRef.current.add(suggestion.id);
      try {
        pushSnapshot(
          (prev) => rejectSuggestionInSnapshot(prev, suggestion.id),
          {
            label: `Rejected @${suggestion.author}`,
            kind: "ai_reject",
            suggestionChange: {
              id: suggestion.id,
              prevStatus: suggestion.status,
              nextStatus: "rejected",
            },
          },
        );
        await syncSuggestionStatusToBackend(suggestion.id, "rejected");
      } finally {
        inFlightSuggestionIdsRef.current.delete(suggestion.id);
      }
    },
    [isBusyRef, pushSnapshot, syncSuggestionStatusToBackend],
  );

  const handleFollowUpSuggestion = useCallback(
    (suggestion: ReviewSuggestion) => {
      const match = deliveryTargets.find(
        (t) =>
          t.label.toLowerCase() === suggestion.author.toLowerCase() ||
          t.recipient.targetId.toLowerCase() === suggestion.author.toLowerCase(),
      );
      if (match && !fileOwnerMode) {
        handleSelectLinkId(match.linkId);
      }
      setActiveSuggestionId(suggestion.id);
      setInlineInitialPrompt("");
      setInlineSelection({
        page: suggestion.page,
        rect: normalizeSuggestionRect(suggestion.rect, {
          x: 0.08,
          y: 0.08,
          width: 0.5,
          height: 0.05,
        }),
        quote: suggestion.after_text || suggestion.before_text || suggestion.summary,
        anchorKey: suggestion.anchor_key || undefined,
        label: `@${suggestion.author}`,
      });
      const pageIdx = snapshotRef.current.pages.findIndex(
        (p) => p.origin === "source" && p.sourceIndex === suggestion.page - 1,
      );
      scrollToPage(pageIdx >= 0 ? pageIdx : Math.max(0, suggestion.page - 1));
    },
    [deliveryTargets, fileOwnerMode, handleSelectLinkId, scrollToPage],
  );

  const handleAcceptAllSuggestions = useCallback(async () => {
    const startPath = filePathRef.current;
    const startPathSession = pathSessionRef.current;
    const list = pendingSuggestions.slice();
    setActionError(null);
    for (const sug of list) {
      if (filePathRef.current !== startPath || pathSessionRef.current !== startPathSession) break;
      await handleAcceptSuggestion(sug, { clearPreviousError: false });
    }
  }, [handleAcceptSuggestion, pendingSuggestions]);

  const handleRejectAllSuggestions = useCallback(async () => {
    const startPath = filePathRef.current;
    const startPathSession = pathSessionRef.current;
    const list = pendingSuggestions.slice();
    for (const sug of list) {
      if (filePathRef.current !== startPath || pathSessionRef.current !== startPathSession) break;
      await handleRejectSuggestion(sug);
    }
  }, [handleRejectSuggestion, pendingSuggestions]);

  const jumpToNextPendingSuggestion = useCallback(() => {
    if (pendingSuggestions.length === 0) return;
    const curIdx = pendingSuggestions.findIndex((s) => s.id === activeSuggestionId);
    const next = pendingSuggestions[(curIdx + 1) % pendingSuggestions.length]!;
    setActiveSuggestionId(next.id);
    const pageIdx = snapshotRef.current.pages.findIndex(
      (p) => p.origin === "source" && p.sourceIndex === next.page - 1,
    );
    scrollToPage(pageIdx >= 0 ? pageIdx : Math.max(0, next.page - 1));
  }, [activeSuggestionId, pendingSuggestions, scrollToPage]);

  // Unified History Restore
  const handleRestoreVersion = useCallback(
    async (versionNumber: number) => {
      if (!canMutateRef.current || !reviewApi?.restoreVersion || isBusyRef()) return;
      const initialReplaceCheck = canStageFullPdfReplacement();
      if (!initialReplaceCheck.ok) {
        setActionError(initialReplaceCheck.reason ?? UNSAVED_REPLACEMENT_CONFLICT_ERR);
        return;
      }
      const targetPath = filePathRef.current;
      const startPathSession = pathSessionRef.current;
      const startLoadGen = loadGenRef.current;
      const ready = await ensureEditReadyAsync();
      if (
        !ready ||
        filePathRef.current !== targetPath ||
        pathSessionRef.current !== startPathSession ||
        loadGenRef.current !== startLoadGen
      ) {
        return;
      }

      const replaceCheck = canStageFullPdfReplacement();
      if (!replaceCheck.ok) {
        setActionError(replaceCheck.reason ?? UNSAVED_REPLACEMENT_CONFLICT_ERR);
        return;
      }

      restoringVersionRef.current = versionNumber;
      canMutateRef.current = false;
      setRestoringVersion(versionNumber);
      setActionError(null);
      try {
        const res = await reviewApi.restoreVersion(targetPath, versionNumber);
        if (
          filePathRef.current !== targetPath ||
          pathSessionRef.current !== startPathSession ||
          loadGenRef.current !== startLoadGen
        ) {
          return;
        }
        const loaded = await loadVerifiedRenditionBytes(res, `v${versionNumber}`);
        if ("error" in loaded) {
          setActionError(loaded.error);
          return;
        }
        const restoredBytes = loaded.bytes;
        const restoredSha = loaded.sha256;
        const prevBytes = baseBytesRef.current ?? undefined;
        const prevSha = baseSha256Ref.current;
        const prevSnap = cloneSnapshot(snapshotRef.current);
        const prevBytesDirty = bytesDirtyRef.current;
        if (
          filePathRef.current !== targetPath ||
          pathSessionRef.current !== startPathSession ||
          loadGenRef.current !== startLoadGen
        ) {
          return;
        }

        const openRes = await openBytesIntoViewerRef.current(restoredBytes, restoredSha, {
          resetSnapshot: true,
          preserveSuggestionStates: prevSnap.suggestionStates,
        });
        if (
          !openRes.loaded ||
          filePathRef.current !== targetPath ||
          pathSessionRef.current !== startPathSession
        ) {
          if (!openRes.loaded && filePathRef.current === targetPath) {
            setActionError(
              openRes.reason || `Could not restore version v${versionNumber}.`,
            );
          }
          return;
        }
        bumpRevision();
        bytesDirtyRef.current = true;
        setBytesDirty(true);

        const entry: PdfViewerUndoEntry = {
          snapshot: prevSnap,
          label: `Restored v${versionNumber}`,
          kind: "restore",
          beforeBytes: prevBytes,
          beforeSha256: prevSha,
          beforeBytesDirty: prevBytesDirty,
          afterBytes: restoredBytes,
          afterSha256: restoredSha,
        };
        const nextUndo = [...undoStackRef.current.slice(-(MAX_UNDO_ENTRIES - 1)), entry];
        undoStackRef.current = nextUndo;
        redoStackRef.current = [];
        setUndoStack(nextUndo);
        setRedoStack([]);
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : `Could not restore version v${versionNumber}.`,
        );
      } finally {
        restoringVersionRef.current = null;
        setRestoringVersion(null);
        syncCanMutateRef();
      }
    },
    [
      bumpRevision,
      canStageFullPdfReplacement,
      ensureEditReadyAsync,
      isBusyRef,
      loadVerifiedRenditionBytes,
      reviewApi,
      syncCanMutateRef,
    ],
  );

  const [markedPageStatus, setMarkedPageStatus] = useState<{ message: string; error?: boolean } | null>(null);
  const [sendingMarkedPages, setSendingMarkedPages] = useState(false);
  /** slice 1: the page's one Send island (its sending phase and last report). */
  const sendIsland = useReviewSendIsland();
  const markedSendRef = useRef<object | null>(null);
  const resetSendIsland = sendIsland.reset;
  useLayoutEffect(() => {
    markedSendRef.current = null;
    setMarkedPageStatus(null);
    setSendingMarkedPages(false);
    // Sender r1.1 #3 / r1.2: this viewer is reused across files, and the island belongs to the file
    // under review, by path. A different path (or session/surface) gets its own island, and the
    // earlier file's in-flight send can no longer complete it (its ticket is retired); its receipt
    // is still recorded for its own file. Re-selecting the same path advances `fileVisit` but does
    // not run this reset, so the island and an in-flight send carry over.
    resetSendIsland();
    return () => { markedSendRef.current = null; };
  }, [file.path, sessionId, surfaceId, resetSendIsland]);

  /**
   * Save any edits first (fail-closed), then the newest saved version a comment is filed against.
   * `onSaving` runs when a save starts.
   */
  const savedVersionForSend = useCallback(async (summary: string, onSaving?: () => void): Promise<{
    version: number;
    review: ReviewFile | null;
  }> => {
    let latestReview = reviewFileRef.current;
    let requiredSavedSha: string | null = diskSha256Ref.current;
    let saveHistoryError: string | null = null;
    if (isCurrentlyDirty()) {
      onSaving?.();
      const saveRes = await performSave({ kind: "auto_before_send", summary });
      if (!saveRes.ok) throw new Error(saveRes.error || "Could not save PDF before sending.");
      requiredSavedSha = saveRes.savedSha256 ?? diskSha256Ref.current;
      saveHistoryError = saveRes.historyError ?? null;
      if (saveRes.reviewFile) latestReview = saveRes.reviewFile;
    }
    let verifiedVersion = requiredSavedSha ? resolveVerifiedDiskVersion(latestReview, requiredSavedSha) : null;
    if (saveHistoryError || (verifiedVersion && !verifiedVersion.ok)) {
      let recovered: ReviewFile | null = null;
      if (requiredSavedSha && reviewApi?.open) {
        try {
          const opened = await reviewApi.open(file.path);
          const recoveredCheck = resolveVerifiedDiskVersion(opened, requiredSavedSha);
          if (recoveredCheck.ok) {
            recovered = opened;
            verifiedVersion = recoveredCheck;
            publishReviewFile(opened);
          }
        } catch {
          // Recovery failed; fail closed below without losing the committed disk save.
        }
      }
      if (!recovered) {
        const msg =
          saveHistoryError ||
          (!verifiedVersion?.ok ? verifiedVersion?.reason : null) ||
          "Saved PDF to disk, but version history could not be updated for the current rendition.";
        setHistoryNotice(msg);
        throw new Error(msg);
      }
      latestReview = recovered;
    }
    const visibleVers = (latestReview?.versions ?? []).filter((v) => v.kind !== "return");
    const version =
      (verifiedVersion?.ok ? verifiedVersion.version.number : undefined) ??
      visibleVers.at(-1)?.number ??
      latestReview?.versions.at(-1)?.number ??
      1;
    return { version, review: latestReview };
  }, [file.path, isCurrentlyDirty, performSave, publishReviewFile, reviewApi]);

  /**
   * The select-to-Ask popover and the ambient bar (Locked Default #2: send saves first). The
   * prompt is saved as a note (or a reply), then sent to the chosen agent plus the agents it
   * @mentions: one ordinary Nexus send each, resolved at the click from the
   * current delivery, the text only. Nexus's answer is shown per recipient; nothing is retried.
   */
  const sendPromptToAgent = useCallback(
    async ({
      prompt,
      target,
      selection,
      markThreadId,
    }: {
      prompt: string;
      target: CommentDeliveryTarget;
      selection?: PdfInlineAskSelection | null;
      markThreadId?: string | null;
    }): Promise<string> => {
      const refuse = (message: string): never => {
        setAiSendPhase("error");
        setAiSendError(message);
        throw new Error(message);
      };
      // As shown at the click: until the note is saved another file with another owner can be here.
      const { current } = deliveryNowRef;
      if (!reviewApi || !commentsPort || !canSend(commentsPort) || !current) {
        return refuse(deliveryUnavailableReason || "Agent delivery is unavailable in this window.");
      }
      const existing = markThreadId ? reviewFileRef.current?.marks.find((mark) => mark.thread.id === markThreadId) : undefined;
      if (markThreadId && !existing) return refuse("This note is no longer available.");
      if (markedSendRef.current) return refuse("A PDF send is already running.");
      const sendToken = {};
      markedSendRef.current = sendToken;
      setSendingMarkedPages(true);
      setAiSendPhase("sending");
      setAiSendError(null);
      reviewMutationInFlightRef.current += 1;
      try {
        const { version: latestVersion } = await savedVersionForSend(`Saved before asking @${target.label}`, () => setAiSendPhase("saving"));
        setAiSendPhase("sending");
        let threadId = markThreadId ?? null;
        let entryId: string | null = null;
        if (!threadId) {
          const sel = selection ?? {
            page: activePageIdxRef.current + 1,
            rect: { x: 0.05, y: 0.05, width: 0.9, height: 0.08 },
          };
          const created = await reviewApi.note({
            path: file.path,
            ...shownFile(reviewFileRef.current),
            version: latestVersion,
            page: sel.page,
            rect: [sel.rect.x, sel.rect.y, sel.rect.width, sel.rect.height],
            ...(sel.anchorKey ? { key: sel.anchorKey } : {}),
            ...(sel.quote ? { quote: sel.quote } : {}),
            body: prompt,
            ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
          });
          publishReviewFile(created);
          threadId = created.created_thread_id;
          if (!threadId) throw new Error("Saved note has no discussion ID.");
          const createdMark = created.marks.find((m) => m.thread.id === threadId);
          entryId = createdMark?.entries.find((e) => e.number === 1)?.id ?? createdMark?.entries[0]?.id ?? null;
          if (!entryId) throw new Error("Saved note has no comment entry ID.");
          setDraftAnchor(null);
        } else {
          if (existing?.thread.state === "closed") await commentsPort.reopenThread(threadId);
          const appended = await commentsPort.appendComment(threadId, prompt);
          entryId = appended?.id ?? null;
          if (!entryId) throw new Error("Saved reply has no comment entry ID.");
        }
        const entry = await reviewApi.sendEntry(file.path, threadId, latestVersion, entryId);
        if (entry.id !== entryId) throw new Error("A concurrent comment changed this thread before sending.");
        // The chosen agent leads, as an owner would; the prompt's @mentions follow.
        const addressing = resolveCommentRecipients(
          { ...current, ownerLinkId: target.linkId, ownerId: reviewOwnerIdOf(target) },
          prompt, undefined, "required",
        );
        const outcomes = await sendComment({ port: commentsPort, delivery: current, entryId: entry.id, addressing });
        const report: ReviewSendReport = { sent: [], failed: [], notices: [] };
        for (const outcome of outcomes) {
          if (outcome.ok) report.sent.push(outcome.label);
          else if (addressing.unreachable.some(({ reason }) => reason === outcome.error)) report.notices.push(outcome.error ?? "");
          else report.failed.push({ label: outcome.label, error: outcome.error ?? "" });
        }
        const lines = reviewSendReportLines(report);
        if (markedSendRef.current === sendToken) {
          setMarkedPageStatus({
            message: [lines.sent, ...lines.problems].filter(Boolean).join(" "),
            error: lines.problems.length > 0,
          });
        }
        await refreshReview({ force: true });
        if (lines.problems.length) {
          setAiSendPhase("error");
          setAiSendError(lines.problems.join(" "));
        } else {
          setAiSendPhase("idle");
          setAiSendError(null);
        }
        return threadId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not send prompt to agent.";
        setAiSendPhase("error");
        setAiSendError(msg);
        void refreshReview({ force: true });
        throw err;
      } finally {
        reviewMutationInFlightRef.current = Math.max(0, reviewMutationInFlightRef.current - 1);
        if (markedSendRef.current === sendToken) {
          markedSendRef.current = null;
          setSendingMarkedPages(false);
        }
      }
    },
    [
      commentsPort,
      deliveryUnavailableReason,
      file.path,
      publishReviewFile,
      refreshReview,
      resolvedProjectId,
      reviewApi,
      savedVersionForSend,
    ],
  );

  // Beside-mark comment handlers
  // slice 1: Save stores the note and never sends it; the Send island sends.
  const handleCreateMark = useCallback(
    async (
      anchor: ReviewAnchor,
      body: string,
      files: readonly AttachmentRef[],
    ) => {
      if (!reviewApi) {
        throw new Error("File comments are unavailable in this window.");
      }
      const verified = resolveVerifiedDiskVersion(
        reviewFileRef.current,
        diskSha256Ref.current,
      );
      const visibleVers = (reviewFileRef.current?.versions ?? []).filter(
        (v) => v.kind !== "return",
      );
      const latestVersion =
        (verified.ok ? verified.version.number : undefined) ??
        visibleVers.at(-1)?.number ??
        reviewFileRef.current?.versions.at(-1)?.number ??
        1;
      const created = await reviewApi.note({
        path: file.path,
        ...shownFile(reviewFileRef.current),
        version: latestVersion,
        page: anchor.page,
        rect: [anchor.x, anchor.y, anchor.width, anchor.height],
        ...(anchor.key ? { key: anchor.key } : {}),
        ...(anchor.quote ? { quote: anchor.quote } : {}),
        body,
        ...wireAttachments(files),
        ...(resolvedProjectId ? { project_id: resolvedProjectId } : {}),
      });
      publishReviewFile(created);
      setDraftAnchor(null);
      if (created.created_thread_id) {
        setActiveMarkId(created.created_thread_id);
      }
    },
    [file.path, publishReviewFile, resolvedProjectId, reviewApi],
  );

  const handleReplyMark = useCallback(
    async (
      mark: ReviewMark,
      body: string,
      files: readonly AttachmentRef[],
    ) => {
      // slice 1: a reply is saved like a note and waits for Send.
      if (!commentsPort) {
        throw new Error("File comments are unavailable in this window.");
      }
      if (mark.thread.state === "closed") {
        await commentsPort.reopenThread(mark.thread.id);
      }
      await saveComment(commentsPort, mark.thread.id, body, files);
      await refreshReview({ force: true });
    },
    [commentsPort, refreshReview],
  );

  const handleResolveMark = useCallback(
    async (mark: ReviewMark, resolved: boolean) => {
      if (!commentsPort) return;
      await (resolved
        ? commentsPort.closeThread(mark.thread.id)
        : commentsPort.reopenThread(mark.thread.id));
      await refreshReview({ force: true });
    },
    [commentsPort, refreshReview],
  );

  const handleDeleteMark = useCallback(
    async (mark: ReviewMark) => {
      if (!reviewApi) return;
      const updated = await reviewApi.remove(file.path, mark.thread.id);
      publishReviewFile(updated);
      setActiveMarkId(null);
    },
    [file.path, publishReviewFile, reviewApi],
  );

  // Measure popover anchor bounds inside stageShellRef (and re-measure on scroll / resize)
  const boundTo = inlineSelection ?? pick?.selection ?? null;
  useEffect(() => {
    if (!boundTo) {
      setPopoverBounds({ anchor: null, container: null });
      return;
    }
    const shellEl = stageShellRef.current;
    const stageEl = stageRef.current;
    const sheetEl = stageEl?.querySelector<HTMLElement>(
      `[data-pdf-page-number="${boundTo.shownPage ?? boundTo.page}"]`,
    );
    const measurePopoverBounds = () => {
      if (!shellEl || !sheetEl) {
        setPopoverBounds({ anchor: null, container: null });
        return;
      }
      const shellRect = shellEl.getBoundingClientRect();
      const sheetRect = sheetEl.getBoundingClientRect();
      if (
        shellRect.width <= 0 ||
        shellRect.height <= 0 ||
        sheetRect.width <= 0 ||
        sheetRect.height <= 0
      ) {
        setPopoverBounds({ anchor: null, container: null });
        return;
      }
      const r = boundTo.rect;
      setPopoverBounds({
        container: { left: 0, top: 0, right: shellRect.width, bottom: shellRect.height },
        anchor: {
          left: sheetRect.left - shellRect.left + r.x * sheetRect.width,
          top: sheetRect.top - shellRect.top + r.y * sheetRect.height,
          right: sheetRect.left - shellRect.left + (r.x + r.width) * sheetRect.width,
          bottom: sheetRect.top - shellRect.top + (r.y + r.height) * sheetRect.height,
        },
      });
    };

    measurePopoverBounds();
    stageEl?.addEventListener("scroll", measurePopoverBounds, { passive: true });
    window.addEventListener("resize", measurePopoverBounds);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && shellEl && sheetEl) {
      ro = new ResizeObserver(measurePopoverBounds);
      ro.observe(shellEl);
      ro.observe(sheetEl);
    }
    return () => {
      stageEl?.removeEventListener("scroll", measurePopoverBounds);
      window.removeEventListener("resize", measurePopoverBounds);
      ro?.disconnect();
    };
  }, [boundTo, zoom, railOpen, historyOpen]);

  const registerPageEl = useCallback((pageId: string, el: HTMLDivElement | null) => {
    if (el) {
      pageElsRef.current.set(pageId, el);
      if (pendingFocusPageRef.current) {
        setMountedPageTick((t) => t + 1);
      }
    } else {
      pageElsRef.current.delete(pageId);
    }
  }, []);

  const handleViewportGeometry = useCallback((pageId: string, geom: PdfPageViewportGeometry) => {
    pageViewportsRef.current.set(pageId, geom);
  }, []);

  const signedConsentPending =
    needsSignedWriteConsent !== undefined
      ? needsSignedWriteConsent
      : Boolean(hasDigitalSignature && !sigWarningDismissed);
  const showSigWarningBanner = Boolean(
    editable && hasDigitalSignature && signedConsentPending && !suppressSigWarning,
  );

  // Docked, a page that fits is as wide as there is room for, up to its real size.
  const [room, setRoom] = useState(ZOOM_PX.fit);
  useEffect(() => {
    const stage = stageRef.current;
    if (!docked || !stage || typeof ResizeObserver === "undefined") return;
    let timer = 0;
    const measure = () => {
      if (stage.clientWidth) setRoom(Math.max(200, Math.min(ZOOM_PX.fit, stage.clientWidth - 24)));
    };
    measure();
    // Pages are drawn anew for every width: only once the pane stands still.
    const observer = new ResizeObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 120);
    });
    observer.observe(stage);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [docked, loadState]);
  const zoomWidthPx = docked && zoom === "fit" ? room : ZOOM_PX[zoom];
  const zoomFactor = docked && zoom === "fit" ? room / ZOOM_PX["100"] : ZOOM_FACTOR[zoom];
  const nextZoom = (larger: boolean) => {
    const steps = (["75", "100", "125"] as const).filter((step) => larger ? ZOOM_PX[step] > zoomWidthPx : ZOOM_PX[step] < zoomWidthPx);
    const next = larger ? steps[0] : steps.at(-1);
    return next ? () => setZoom(next) : null;
  };
  const pageCount = snapshot.pages.length;

  const visibleVersions = useMemo(
    () => (reviewFile?.versions ?? []).filter((v) => v.kind !== "return"),
    [reviewFile?.versions],
  );
  const verifiedHistoryVersion = useMemo(
    () => resolveVerifiedDiskVersion(reviewFile, currentBaseSha256),
    [reviewFile, currentBaseSha256],
  );
  const currentVersionNumber =
    (verifiedHistoryVersion.ok ? verifiedHistoryVersion.version.number : undefined) ??
    visibleVersions.at(-1)?.number ??
    1;

  const marks = reviewFile?.marks ?? [];
  const activeMark = useMemo(
    () => (activeMarkId ? marks.find((m) => m.thread.id === activeMarkId) ?? null : null),
    [activeMarkId, marks],
  );
  const picture = usePictureInDraft(draftAnchor ? areaPicture : null, file.path);
  const notesPlacement = useNotesPlacement(docked, "pdf");
  const [commentsOpen, setCommentsOpen] = useState(false);
  /** Written in the list, beside the pages. Without a list, or floating, a comment stands beside its mark. */
  const inList = docked && !notesPlacement.floating;
  const columnShown = inList && commentsOpen && !wholeScreenActive;
  const { openTab: openRightTab } = useWholeScreenRightControls();
  const writing = Boolean(activeMark || draftAnchor);
  useEffect(() => {
    if (!inList || !writing) return;
    if (wholeScreenActive) openRightTab("comments");
    else setCommentsOpen(true);
  }, [activeMarkId, draftAnchor, inList, openRightTab, wholeScreenActive, writing]);
  // The column takes room from the pages: what the new comment is about stays in sight.
  useEffect(() => {
    if (!columnShown || !draftAnchor) return;
    const frame = requestAnimationFrame(() =>
      stageRef.current?.querySelector(".pdf-mark-rect.is-draft")?.scrollIntoView?.({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [columnShown, draftAnchor]);
  // A PDF with comments opens with them in sight.
  const commented = marks.length > 0;
  useEffect(() => setCommentsOpen(commented), [commented, file.path]);
  const leaveNote = () => {
    setActiveMarkId(null);
    setDraftAnchor(null);
    setCardMinimized(false);
  };
  const dockComments = () => {
    notesPlacement.toggle?.();
    setCommentsOpen(true);
  };
  const toggleComments = () => {
    if (notesPlacement.floating) return dockComments();
    if (commentsOpen) leaveNote();
    setCommentsOpen(!commentsOpen);
  };
  const toggleCommentsRef = useRef(toggleComments);
  toggleCommentsRef.current = toggleComments;
  useEffect(() => {
    onComments?.(wholeScreenActive ? null : { count: marks.length, shown: columnShown, toggle: () => toggleCommentsRef.current() });
  }, [columnShown, marks.length, onComments, wholeScreenActive]);
  useEffect(() => () => onComments?.(null), [onComments]);
  const nextMarkNumber = useMemo(
    () => marks.reduce((max, m) => Math.max(max, m.number), 0) + 1,
    [marks],
  );

  // Pre-compute per-page search hit slices
  const hitsByPage = useMemo(() => {
    const map = new Map<string, { hits: PdfSearchHit[]; offset: number }>();
    let offset = 0;
    for (const p of snapshot.pages) {
      const pageHits = searchHits.filter((h) => h.pageId === p.id);
      map.set(p.id, { hits: pageHits, offset });
      offset += pageHits.length;
    }
    return map;
  }, [searchHits, snapshot.pages]);

  const topUndoLabel = undoStack.at(-1)?.label;
  const topRedoLabel = redoStack.at(-1)?.label;

  // The notes waiting for Send: a standalone file's are all its own; a project file's are the
  // ones saved under its project.
  const waitingItems = reviewSnapshotItems(marks).filter(({ mark }) =>
    fileOwnerMode || mark.thread.project_id === resolvedProjectId);
  const routing = reviewSendRoutes(waitingItems, ({ mark }) => mark.thread.id, ({ entry }) => entry.body, sendDelivery);
  let sendWaitingReason: string | undefined;
  if (!sendDelivery || !commentsPort || !canSend(commentsPort) || !reviewApi) sendWaitingReason = "Agent delivery is unavailable";
  else if (fileOwner?.saving) sendWaitingReason = "Saving file owner…";
  else if (isBusySaving) sendWaitingReason = "Saving…";
  else if (waitingItems.length && routing.unrouted.length === waitingItems.length) {
    sendWaitingReason = deliveryTargets.length ? "Choose a file owner" : "No agents available for this file.";
  }

  /**
   * The Send island, or the comments of one note: each to the file's owner plus the agents it
   * mentions, resolved at the click from the current delivery; one ordinary Nexus send per
   * recipient, the note's text only. Edits are saved first; nothing is captured or retried.
   */
  const handleSendWaiting = async (threadId?: string): Promise<ReviewSendReport | null> => {
    const items = threadId ? waitingItems.filter(({ mark }) => mark.thread.id === threadId) : waitingItems;
    const port = commentsPort;
    const root = containerRef.current;
    if (markedSendRef.current || sendWaitingReason || !port || !canSend(port) || !reviewApi || !root || !items.length) return null;
    const token = {};
    // The path session this send began in: it stays current across a same-path re-selection
    // and ends when the viewer moves to a different path.
    const visit = pathSessionRef.current;
    const path = canonicalPathRef.current || file.path;
    const isCurrent = () => markedSendRef.current === token && visit === pathSessionRef.current &&
      root.isConnected && containerRef.current === root && filePathRef.current === file.path &&
      (canonicalPathRef.current || file.path) === path;
    const ticket = sendIsland.begin(items.length, threadId ? [] : routing.routes);
    markedSendRef.current = token;
    setSendingMarkedPages(true);
    setMarkedPageStatus(null);
    reviewMutationInFlightRef.current += 1;
    let report: ReviewSendReport | null = null;
    try {
      const { version } = await savedVersionForSend("Saved before sending notes");
      if (!isCurrent()) throw new Error("The PDF changed before sending.");
      report = await sendWaitingReviewNotes({
        port,
        notes: reviewNotesOf(items),
        delivery: sendDelivery,
        entryFor: ({ threadId, entryId }) => reviewApi.sendEntry(path, threadId, version, entryId),
      });
    } catch (error) {
      if (isCurrent()) setMarkedPageStatus({
        message: error instanceof Error ? error.message : "Could not send the notes.", error: true,
      });
    } finally {
      reviewMutationInFlightRef.current = Math.max(0, reviewMutationInFlightRef.current - 1);
      if (markedSendRef.current === token) {
        const refresh = isCurrent();
        markedSendRef.current = null;
        setSendingMarkedPages(false);
        if (refresh) void refreshReview({ force: true });
      }
    }
    // Only the island this send began on is completed (its ticket, retired if the path changed).
    if (report) sendIsland.done(ticket, items.length, report);
    else sendIsland.fail(ticket);
    return report;
  };

  const toolsVisible = toolsOpen || toolsPinned || toolsHovered || moreOpen;
  const dismissTools = () => {
    setToolsHovered(false);
    setToolsPinned(false);
    setToolsOpen(false);
    setMoreOpen(false);
  };
  const sendWaiting = (
    <ReviewSendIsland
      waiting={waitingItems.length}
      routes={routing.routes}
      peerWarning={routing.peerWarning}
      numberOf={(id) => marks.find((m) => m.thread.id === id)?.number ?? 0}
      disabledReason={sendWaitingReason}
      busy={sendingMarkedPages}
      phase={sendIsland.phase}
      onSend={() => void handleSendWaiting()}
    />
  );
  const noteCard = (
    <PdfMarkFloatingCard
      stageRef={stageShellRef}
      scrollRef={stageRef}
      positionKey={file.path}
      pageCount={pageCount}
      pages={snapshot.pages}
      displayWidth={zoomWidthPx}
      zoom={zoomFactor}
      jumpSeq={cardJumpSeq}
      activeMark={activeMark}
      draftAnchor={draftAnchor}
      picture={picture}
      inline={inList}
      onDock={notesPlacement.floating ? dockComments : undefined}
      nextMarkNumber={nextMarkNumber}
      path={file.path}
      minimized={cardMinimized}
      onMinimize={() => setCardMinimized(true)}
      onRestore={() => setCardMinimized(false)}
      onClose={leaveNote}
      targets={deliveryTargets}
      selectedLinkId={reviewOwnerLinkId}
      ownerSaving={fileOwnerMode && fileOwner?.saving}
      sendPhase={aiSendPhase}
      sendError={aiSendError}
      busy={isBusySaving || sendingMarkedPages}
      onCreateMark={handleCreateMark}
      onReplyMark={handleReplyMark}
      onResolveMark={handleResolveMark}
      sendBlocked={sendWaitingReason}
      onSendAndResolve={async (mark) => {
        const report = await handleSendWaiting(mark.thread.id);
        if (report && !report.untaken?.length) await handleResolveMark(mark, true);
      }}
      onDeleteMark={handleDeleteMark}
    />
  );
  const commentsColumn = (
    <PdfCommentsColumn
      marks={marks}
      pages={snapshot.pages}
      version={currentVersionNumber}
      activeId={activeMarkId}
      onSelect={(mark) => {
        const displayIdx = resolveMarkDisplayIndex(mark, snapshot.pages);
        if (displayIdx !== null) scrollToPage(displayIdx);
        setActiveMarkId(mark.thread.id);
        setDraftAnchor(null);
        setCardMinimized(false);
        setCardJumpSeq((s) => s + 1);
      }}
      onLeave={leaveNote}
      writing={inList && (activeMark || draftAnchor) ? noteCard : null}
      draft={Boolean(draftAnchor)}
      placement={docked ? notesPlacement : undefined}
      onClose={wholeScreenActive ? undefined : toggleComments}
      send={sendWaiting}
    />
  );
  return (
    <section
      ref={pane}
      tabIndex={-1}
      className="file-pdf-viewer pdf-editor-root"
      data-docked={docked ? "" : undefined}
      aria-label={`${title} PDF viewer`}
      onPointerDown={(event) => {
        if (!toolsPinned && (event.target as Element).closest(".pdf-stage")) dismissTools();
        focusPaneOnPointerDown(event);
      }}
    >
      {docked ? null : <EditorTools>
        <button
          type="button"
          className="pdf-tools-toggle"
          aria-label="PDF tools"
          title="PDF tools"
          aria-expanded={toolsVisible}
          aria-controls={toolsId}
          data-attention={isDirty || pendingSuggestions.length > 0}
          onPointerEnter={(event) => { if (event.pointerType === "mouse") hoverTools(true); }}
          onPointerLeave={() => hoverTools(false)}
          onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) hoverTools(true); }}
          onBlur={() => hoverTools(false)}
          onClick={() => {
            if (toolsOpen || toolsPinned) dismissTools();
            else setToolsOpen(true);
          }}
        >
          <PencilLine size={15} aria-hidden="true" />
        </button>
      </EditorTools>}
      <div
        id={toolsId}
        className="pdf-toolbar"
        role="toolbar"
        aria-label="PDF editing tools"
        data-pinned={toolsPinned}
        data-visible={toolsVisible}
        onPointerEnter={(event) => { if (event.pointerType === "mouse") hoverTools(true); }}
        onPointerLeave={() => hoverTools(false)}
        onFocus={() => setToolsOpen(true)}
      >
        <div className="pdf-tb-grp">
          <button
            type="button"
            className="pdf-tb-btn"
            aria-pressed={toolsPinned}
            aria-label="Pin PDF tools"
            title={toolsPinned ? "Unpin PDF tools" : "Pin PDF tools"}
            onClick={() => setToolsPinned((old) => !old)}
          >
            {toolsPinned ? <PinOff size={14} /> : <Pin size={14} />}
          </button>
          <button type="button" className="pdf-tb-btn" aria-label="Close PDF tools" onClick={dismissTools}>
            <X size={14} />
          </button>
        </div>
        <div className="pdf-tb-grp">
          {pdfLeftHosted ? null : (
            <button
              type="button"
              className="pdf-tb-btn"
              aria-pressed={railOpen}
              title="Toggle page thumbnails"
              onClick={() => setRailOpen((v) => !v)}
            >
              <PanelLeft size={14} aria-hidden="true" />
              <span className="pdf-tb-lbl">Pages</span>
            </button>
          )}
          <span className="pdf-version-badge" title="Current saved version">
            v{currentVersionNumber}
          </span>
          <span className="pdf-nav-count">
            {pageCount > 0 ? `${activePageIdx + 1} / ${pageCount}` : statusMsg}
          </span>
          {pendingSuggestions.length > 0 ? (
            <div className="pdf-ai-pending-wrap" role="group" aria-label="Pending AI suggestions">
              <button
                type="button"
                className="pdf-ai-pending-pill"
                title="Jump to next pending AI suggestion"
                onClick={jumpToNextPendingSuggestion}
              >
                <Sparkles size={11} aria-hidden="true" />
                <span>{pendingSuggestions.length} AI pending</span>
              </button>
              <button
                type="button"
                className="pdf-ai-batch-btn"
                disabled={!canMutate || isBusySaving}
                onClick={() => void handleAcceptAllSuggestions()}
              >
                Accept all
              </button>
              <button
                type="button"
                className="pdf-ai-batch-btn"
                disabled={isBusySaving || loadState !== "ready"}
                onClick={() => void handleRejectAllSuggestions()}
              >
                Reject all
              </button>
            </div>
          ) : null}
        </div>

        <div className="pdf-tb-grp" role="group" aria-label="Comment">
          <span className="pdf-tb-name" aria-hidden="true">Comment</span>
          <button
            type="button"
            className="pdf-tb-btn"
            aria-pressed={tool === "select"}
            title="Select words, a thing on the page or an area"
            onClick={() => setTool("select")}
          >
            <MousePointer2 size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Select</span>
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={loadState !== "ready" || isBusySaving}
            aria-pressed={tool === "words"}
            aria-label="Select text"
            title="Select text"
            onClick={() => setTool((t) => (t === "words" ? "select" : "words"))}
          >
            <TextCursor size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Text</span>
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={loadState !== "ready" || isBusySaving}
            aria-pressed={tool === "area"}
            aria-label="Select an area"
            title="Select an area and comment on it, with its picture"
            onClick={() => setTool((t) => (t === "area" ? "select" : "area"))}
          >
            <Crosshair size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Area</span>
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={!canMutate}
            aria-pressed={tool === "highlight"}
            title="Highlight text, or an area"
            onClick={() => setTool((t) => (t === "highlight" ? "select" : "highlight"))}
          >
            <Highlighter size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Highlight</span>
          </button>
          <div className="pdf-swatches pdf-hide-narrow" role="group" aria-label="Highlight color">
            {(["yellow", "mint", "blue"] as const).map((sw) => (
              <button
                key={sw}
                type="button"
                disabled={!canMutate}
                className={`pdf-swatch is-${sw}${swatch === sw ? " is-active" : ""}`}
                aria-label={`${sw} highlight`}
                onClick={() => {
                  setSwatch(sw);
                  setTool("highlight");
                }}
              />
            ))}
          </div>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={!canMutate}
            aria-pressed={tool === "note"}
            title="Add sticky note"
            onClick={() => setTool((t) => (t === "note" ? "select" : "note"))}
          >
            <StickyNote size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Note</span>
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={!deliveryTargets.length}
            title={deliveryTargets.length ? "Ask an agent about this PDF (Ctrl+K)" : deliveryUnavailableReason || "Link an agent to ask about this PDF"}
            aria-label="Ask about the PDF"
            onClick={() => { dismissTools(); askInputRef.current?.focus({ preventScroll: true }); }}
          >
            <Sparkles size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Ask</span>
          </button>
        </div>

        <div className="pdf-tb-grp" role="group" aria-label="Edit">
          <span className="pdf-tb-name" aria-hidden="true">Edit</span>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={!canMutate}
            aria-pressed={tool === "text"}
            aria-label="Add text"
            title="Add overlay text box"
            onClick={() => setTool((t) => (t === "text" ? "select" : "text"))}
          >
            <Type size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Text</span>
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={!canMutate}
            aria-pressed={tool === "draw"}
            title="Freehand draw"
            onClick={() => setTool((t) => (t === "draw" ? "select" : "draw"))}
          >
            <PenTool size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Draw</span>
          </button>
          <button
            type="button"
            className="pdf-tb-btn pdf-hide-narrow"
            disabled={!canMutate}
            aria-pressed={tool === "whiteout"}
            title="Whiteout visual cover (does not strip underlying text)"
            onClick={() => setTool((t) => (t === "whiteout" ? "select" : "whiteout"))}
          >
            <Eraser size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Whiteout</span>
          </button>
          <button
            type="button"
            className="pdf-tb-btn pdf-hide-narrow"
            disabled={!canMutate}
            aria-pressed={tool === "sign"}
            title="Visual signature stamp (non-X.509)"
            onClick={() => setTool((t) => (t === "sign" ? "select" : "sign"))}
          >
            <Signature size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">Sign</span>
          </button>
          <span className="pdf-tb-div" aria-hidden="true" />
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={isBusySaving || loadState !== "ready" || undoStack.length === 0}
            title={topUndoLabel ? `Undo: ${topUndoLabel} (Ctrl Z)` : "Undo (Ctrl Z)"}
            aria-label="Undo"
            onClick={() => void doUndo()}
          >
            <Undo2 size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            disabled={isBusySaving || loadState !== "ready" || redoStack.length === 0}
            title={topRedoLabel ? `Redo: ${topRedoLabel} (Ctrl Shift Z)` : "Redo (Ctrl Shift Z)"}
            aria-label="Redo"
            onClick={() => void doRedo()}
          >
            <Redo2 size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="pdf-tb-grp">
          <button
            type="button"
            className={`pdf-save-btn${isDirty ? " is-dirty" : ""}`}
            disabled={!editable || !isDirty || isBusySaving || aiSendPhase === "saving"}
            title={isDirty ? "Save PDF changes (Ctrl S)" : "All changes saved"}
            onClick={() => void handleManualSave()}
          >
            {aiSendPhase === "saving"
              ? "Saving before send…"
              : isBusySaving
                ? "Saving…"
                : isDirty
                  ? "Save"
                  : "Saved"}
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            aria-pressed={historyOpen}
            title="History & Unified Undo"
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <HistoryIcon size={14} aria-hidden="true" />
            <span className="pdf-tb-lbl">
              {visibleVersions.length > 0 ? `History (${visibleVersions.length})` : "History"}
            </span>
          </button>

          {pdfLeftHosted ? null : (
          <div className="pdf-find-wrap">
            <Search size={12} aria-hidden="true" />
            <input
              ref={findInputRef}
              type="search"
              className="pdf-find-input"
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearch(e.shiftKey ? -1 : 1);
                }
              }}
              placeholder="Find in PDF…"
              aria-label="Find in PDF"
            />
            {findQuery.trim() ? (
              <>
                <span className="pdf-find-count">
                  {searchHits.length > 0 ? `${currentHitIdx + 1} / ${searchHits.length}` : "0 / 0"}
                </span>
                <button
                  type="button"
                  className="pdf-tb-btn"
                  disabled={searchHits.length === 0}
                  aria-label="Previous match"
                  onClick={() => stepSearch(-1)}
                >
                  <ChevronUp size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="pdf-tb-btn"
                  disabled={searchHits.length === 0}
                  aria-label="Next match"
                  onClick={() => stepSearch(1)}
                >
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
          )}

          <div className="pdf-zoom-seg pdf-hide-narrow" role="group" aria-label="PDF zoom">
            {(["fit", "75", "100", "125"] as const).map((z) => (
              <button
                key={z}
                type="button"
                aria-pressed={zoom === z}
                onClick={() => setZoom(z)}
              >
                {z === "fit" ? "Fit" : `${z}%`}
              </button>
            ))}
          </div>
          <div className="pdf-more-wrap">
            <button
              type="button"
              className="pdf-tb-btn"
              aria-label="More PDF edit tools"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>
            {moreOpen ? (
              <div className="pdf-pop" role="menu">
                <button
                  type="button"
                  disabled={!canMutate}
                  className={`pdf-pop-item${tool === "sign" ? " is-active" : ""}`}
                  onClick={() => {
                    setTool("sign");
                    setMoreOpen(false);
                  }}
                >
                  <span>Sign (visual stamp)</span>
                </button>
                <button
                  type="button"
                  disabled={!canMutate}
                  className={`pdf-pop-item${tool === "whiteout" ? " is-active" : ""}`}
                  onClick={() => {
                    setTool("whiteout");
                    setMoreOpen(false);
                  }}
                >
                  <span>Whiteout</span>
                </button>
                <div className="pdf-pop-sep" />
                <span className="pdf-pop-lbl">Zoom</span>
                {(["fit", "75", "100", "125"] as const).map((z) => (
                  <button
                    key={z}
                    type="button"
                    className={`pdf-pop-item${zoom === z ? " is-active" : ""}`}
                    onClick={() => {
                      setZoom(z);
                      setMoreOpen(false);
                    }}
                  >
                    <span>{z === "fit" ? "Fit width" : `${z}%`}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Cryptographically signed PDF decision banner */}
      {showSigWarningBanner ? (
        <div className="pdf-subbar is-warn" role="status">
          <div className="pdf-subbar-left">
            <Lock size={13} aria-hidden="true" />
            <span>
              <strong>Digitally signed PDF</strong> — saving edits directly will invalidate the
              existing cryptographic signature.
            </span>
          </div>
          <div className="pdf-subbar-actions">
            {onSaveCopy ? (
              <Button size="xs" variant="primary" disabled={saving} onClick={onSaveCopy}>
                Save a copy
              </Button>
            ) : null}
            {onDismissSigWarning ? (
              <Button size="xs" variant="ghost" disabled={saving} onClick={onDismissSigWarning}>
                Edit original anyway
              </Button>
            ) : null}
            {onDiscardEdits ? (
              <Button size="xs" variant="ghost" disabled={saving} onClick={onDiscardEdits}>
                Discard
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Inline action/save error notice */}
      {actionError ? (
        <div className="pdf-subbar is-error" role="alert">
          <div className="pdf-subbar-left">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{actionError}</span>
          </div>
          <div className="pdf-subbar-actions">
            <Button size="xs" variant="ghost" onClick={() => setActionError(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}

      {/* Non-blocking history recording warning (committed PDF save stays intact) */}
      {historyNotice ? (
        <div className="pdf-subbar is-warn" role="status">
          <div className="pdf-subbar-left">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{historyNotice}</span>
          </div>
          <div className="pdf-subbar-actions">
            <Button size="xs" variant="ghost" onClick={() => setHistoryNotice(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}

      {/* Honest Whiteout Framing Sub-bar */}
      {markedPageStatus ? (
        <div className="pdf-marked-send-status" role={markedPageStatus.error ? "alert" : "status"}>
          {markedPageStatus.message}
        </div>
      ) : null}
      {editable && tool === "whiteout" ? (
        <div className="pdf-subbar" role="status">
          <div className="pdf-subbar-left">
            <Eraser size={13} aria-hidden="true" />
            <span>
              <strong>Whiteout</strong> covers visually with an opaque white box — underlying PDF
              text is not stripped (not true redaction).
            </span>
          </div>
        </div>
      ) : null}

      {/* Visual Signature Drawer */}
      {editable && tool === "sign" ? (
        <PdfSignDrawer
          activePageNumber={activePageIdx + 1}
          hasSignatureOnActivePage={hasSignatureOnActivePage}
          disabled={!canMutate}
          onPlaceSignature={handlePlaceSignature}
          onClearPageSignatures={handleClearPageSignatures}
          onClose={() => setTool("select")}
        />
      ) : null}

      {/* Main Split: Collapsible Thumbnail Rail + Stage Shell + History Drawer */}
      <input
        ref={insertFileRef}
        type="file"
        accept="application/pdf,.pdf"
        disabled={!canMutate}
        hidden
        onChange={(e) => void handleInsertPdfFile(e)}
      />
      <PdfWholeScreenSlots
        pdfDoc={pdfDoc}
        pages={snapshot.pages}
        activePageIdx={activePageIdx}
        findQuery={findQuery}
        onFindQueryChange={setFindQuery}
        findInputRef={findInputRef}
        searchHitCount={searchHits.length}
        currentHitIdx={currentHitIdx}
        onStepSearch={stepSearch}
        editable={editable}
        canMutate={canMutate}
        onInsertBlankPage={insertBlankPage}
        onTriggerInsertPdf={() => insertFileRef.current?.click()}
        renderPageThumb={(item, idx) => {
          const docForPage =
            item.origin === "inserted" && item.extraSourceId
              ? extraPdfDocs.get(item.extraSourceId) ?? null
              : pdfDoc;
          return (
            <PdfPageThumb
              key={item.id}
              pdfDoc={docForPage}
              item={item}
              displayNumber={idx + 1}
              active={idx === activePageIdx}
              editable={editable}
              saving={isBusySaving}
              canMoveUp={idx > 0}
              canMoveDown={idx < snapshot.pages.length - 1}
              canDelete={snapshot.pages.length > 1}
              onSelect={() => scrollToPage(idx)}
              onMoveUp={() => movePage(idx, -1)}
              onMoveDown={() => movePage(idx, 1)}
              onRotate={() => rotatePage(idx)}
              onDelete={() => deletePage(idx)}
            />
          );
        }}
        marks={marks}
        comments={wholeScreenActive ? commentsColumn : null}
        annotations={snapshot.annotations}
        onSelectPage={scrollToPage}
      />
      <div className="pdf-workspace">
        {pdfLeftHosted ? null : (
        <aside
          className={`pdf-rail${!railOpen || loadState !== "ready" ? " is-collapsed" : ""}`}
          aria-label="PDF pages"
        >
          <div className="pdf-rail-head">
            <span className="pdf-rail-title">Pages · {pageCount}</span>
            {editable ? (
              <div className="pdf-tb-grp">
                <button
                  type="button"
                  className="pdf-tb-btn"
                  disabled={!canMutate}
                  title="Insert blank page"
                  aria-label="Insert blank page"
                  onClick={insertBlankPage}
                >
                  <Plus size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="pdf-tb-btn"
                  disabled={!canMutate}
                  title="Insert pages from another PDF"
                  onClick={() => insertFileRef.current?.click()}
                >
                  PDF
                </button>
              </div>
            ) : null}
          </div>
          <div className="pdf-rail-list">
            {snapshot.pages.map((item, idx) => {
              const docForPage =
                item.origin === "inserted" && item.extraSourceId
                  ? extraPdfDocs.get(item.extraSourceId) ?? null
                  : pdfDoc;
              return (
                <PdfPageThumb
                  key={item.id}
                  pdfDoc={docForPage}
                  item={item}
                  displayNumber={idx + 1}
                  active={idx === activePageIdx}
                  editable={editable}
                  saving={isBusySaving}
                  canMoveUp={idx > 0}
                  canMoveDown={idx < snapshot.pages.length - 1}
                  canDelete={snapshot.pages.length > 1}
                  onSelect={() => scrollToPage(idx)}
                  onMoveUp={() => movePage(idx, -1)}
                  onMoveDown={() => movePage(idx, 1)}
                  onRotate={() => rotatePage(idx)}
                  onDelete={() => deletePage(idx)}
                />
              );
            })}
          </div>
        </aside>
        )}

        <div className="pdf-reading">
        <div className="pdf-stage-shell" ref={stageShellRef}>
          {docked ? (
            <PdfDock tool={tool} onTool={setTool} canMark={canMutate}
              percent={Math.round(zoomFactor * 100)} onSmaller={nextZoom(false)} onLarger={nextZoom(true)} onFit={() => setZoom("fit")}
              toolsId={toolsId} toolsShown={toolsVisible} attention={pendingSuggestions.length > 0}
              onTools={() => { if (toolsVisible) dismissTools(); else setToolsOpen(true); }} />
          ) : null}
          <div className="pdf-stage" ref={stageRef}>
            {loadState === "encrypted" ? (
              <div className="pdf-state-card" role="region" aria-label="Unlock encrypted PDF">
                <Lock size={22} aria-hidden="true" />
                <h3>Password-protected PDF</h3>
                <p>Enter the document password to view or edit {title}.</p>
                <form
                  className="pdf-unlock-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!passwordInput) return;
                    setUnlockedPassword(passwordInput);
                  }}
                >
                  <input
                    type="password"
                    className="pdf-unlock-input"
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder="Document password"
                    aria-label="PDF password"
                  />
                  <Button type="submit" size="xs" variant="primary">
                    Unlock
                  </Button>
                </form>
                {passwordError ? <p role="alert">{passwordError}</p> : null}
              </div>
            ) : loadState === "ready" && snapshot.pages.length > 0 ? (
              snapshot.pages.map((item, idx) => {
                const docForPage =
                  item.origin === "inserted" && item.extraSourceId
                    ? extraPdfDocs.get(item.extraSourceId) ?? null
                    : pdfDoc;
                const pageHits = hitsByPage.get(item.id) ?? { hits: [], offset: 0 };
                return (
                  <PdfPageSheet
                    key={item.id}
                    pdfDoc={docForPage}
                    title={title}
                    item={item}
                    displayNumber={idx + 1}
                    zoomWidthPx={zoomWidthPx}
                    editable={editable}
                    saving={isBusySaving}
                    activeTool={tool}
                    highlightSwatch={swatch}
                    annotations={snapshot.annotations.filter((a) => a.pageId === item.id)}
                    searchHits={pageHits.hits}
                    currentHitIndex={currentHitIdx}
                    hitOffset={pageHits.offset}
                    formFieldsByName={formFieldsByName}
                    formValues={snapshot.formValues}
                    onFormChange={handleFormChange}
                    onAddAnnotation={handleAddAnnotation}
                    onUpdateAnnotationText={handleUpdateAnnotationText}
                    onDeleteAnnotation={handleDeleteAnnotation}
                    onSelectPage={() => setActivePageIdx(idx)}
                    registerPageEl={registerPageEl}
                    onViewportGeometry={handleViewportGeometry}
                    suggestions={effectiveSuggestions}
                    currentBaseHash={currentBaseSha256}
                    suggestionsBusy={isBusySaving}
                    activeSuggestionId={activeSuggestionId}
                    onAcceptSuggestion={(sug) => void handleAcceptSuggestion(sug)}
                    onRejectSuggestion={(sug) => void handleRejectSuggestion(sug)}
                    onFollowUpSuggestion={handleFollowUpSuggestion}
                    marks={marks}
                    activeMarkId={activeMarkId}
                    draftAnchor={draftAnchor}
                    onSelectMark={(markId) => {
                      setDraftAnchor(null);
                      setActiveMarkId(markId);
                      setCardMinimized(false);
                      setCardJumpSeq((s) => s + 1);
                    }}
                    pick={pick?.pageId === item.id ? pick : null}
                    onPick={choosePick}
                    onHighlightLines={handleHighlightLines}
                    onStartCommentAnchor={(anchor, picture) => {
                      setInlineSelection(null);
                      setPick(null);
                      setAreaPicture(picture ?? null);
                      setActiveMarkId(null);
                      setDraftAnchor(anchor);
                      setCardMinimized(false);
                      setCardJumpSeq((s) => s + 1);
                    }}
                  />
                );
              })
            ) : (
              <div className="file-pdf-page" role="document">
                <canvas aria-label={`${title} first page`} />
                <small>{statusMsg}</small>
                {loadState === "error" && onOpenDefault ? (
                  <Button size="xs" variant="secondary" onClick={() => onOpenDefault(file.path)}>
                    Open in default app
                  </Button>
                ) : null}
              </div>
            )}
          </div>

          {pick && !inlineSelection && popoverBounds.anchor && popoverBounds.container ? (
            <PdfSelectionBar
              key={`${pick.pageId}:${pick.selection.rect.x}:${pick.selection.rect.y}:${pick.selection.quote ?? ""}`}
              pick={pick}
              anchor={popoverBounds.anchor}
              container={popoverBounds.container}
              canHighlight={canMutate}
              onComment={() => {
                const { page, rect, anchorKey, quote } = pick.selection;
                setPick(null);
                setActiveMarkId(null);
                setAreaPicture(null);
                setDraftAnchor({ page, ...rect, ...(anchorKey ? { key: anchorKey } : {}), ...(quote ? { quote } : {}) });
                setCardMinimized(false);
                setCardJumpSeq((s) => s + 1);
              }}
              onHighlight={() => {
                handleHighlightLines(pick.pageId, pick.lines);
                setPick(null);
                document.getSelection()?.removeAllRanges();
              }}
              onAsk={() => {
                setInlineInitialPrompt("");
                setInlineSelection(pick.selection);
                setPick(null);
                setAiSendError(null);
                if (aiSendPhase === "error") setAiSendPhase("idle");
              }}
            />
          ) : null}

          {/* Select-to-Ask AI Popover */}
          <PdfInlineAskPopover
            open={Boolean(inlineSelection)}
            selection={inlineSelection}
            anchorBounds={popoverBounds.anchor}
            containerBounds={popoverBounds.container}
            targets={deliveryTargets}
            selectedLinkId={selectedLinkId}
            onSelectLinkId={handleSelectLinkId}
            fileOwnerMode={fileOwnerMode}
            ownerSaving={fileOwnerMode && fileOwner?.saving}
            deliveryUnavailableReason={deliveryUnavailableReason}
            dirty={isDirty}
            phase={aiSendPhase}
            errorMessage={aiSendError}
            initialPrompt={inlineInitialPrompt}
            onSend={async (prompt, target) => {
              await sendPromptToAgent({
                prompt,
                target,
                selection: inlineSelection,
              });
              setInlineSelection(null);
              setActiveSuggestionId(null);
            }}
            onSwitchToComment={(sel) => {
              setInlineSelection(null);
              setActiveMarkId(null);
              setAreaPicture(null);
              setDraftAnchor({
                page: sel.page,
                x: sel.rect.x,
                y: sel.rect.y,
                width: sel.rect.width,
                height: sel.rect.height,
                ...(sel.anchorKey ? { key: sel.anchorKey } : {}),
                ...(sel.quote ? { quote: sel.quote } : {}),
              });
              setCardMinimized(false);
              setCardJumpSeq((s) => s + 1);
            }}
            onClose={() => {
              setInlineSelection(null);
              setActiveSuggestionId(null);
            }}
          />

          {/* The one Send of the PDF: here, or under the comments while their column is open. */}
          {wholeScreenActive || columnShown ? null : sendWaiting}

          {inList ? null : noteCard}
        </div>
        {columnShown ? commentsColumn : null}
        </div>

        {/* Unified History & Undo Drawer */}
        {historyOpen ? (
          <WindowSide id="history" label="History">
            <PdfHistoryDrawer
              open={historyOpen}
              onClose={() => setHistoryOpen(false)}
              undoEntries={undoStack}
              redoEntries={redoStack}
              canUndo={!isBusySaving && loadState === "ready" && undoStack.length > 0}
              canRedo={!isBusySaving && loadState === "ready" && redoStack.length > 0}
              onUndo={() => void doUndo()}
              onRedo={() => void doRedo()}
              versions={visibleVersions}
              currentVersionNumber={currentVersionNumber}
              pendingSuggestionsCount={pendingSuggestions.length}
              restoringVersion={restoringVersion}
              busy={isBusySaving}
              onRestoreVersion={(ver) => void handleRestoreVersion(ver)}
            />
          </WindowSide>
        ) : null}
      </div>

      {/* Always-present Docked Ambient AI Bar (Cmd/Ctrl+K) */}
      <PdfAmbientAiBar
        targets={deliveryTargets}
        selectedLinkId={selectedLinkId}
        onSelectLinkId={handleSelectLinkId}
        fileOwnerMode={fileOwnerMode}
        ownerSaving={fileOwnerMode && fileOwner?.saving}
        deliveryUnavailableReason={deliveryUnavailableReason}
        dirty={isDirty}
        phase={aiSendPhase}
        errorMessage={aiSendError}
        scopeRef={containerRef}
        inputRef={askInputRef}
        onSend={async (prompt, target) => {
          await sendPromptToAgent({ prompt, target });
        }}
      />

      {/* Status Footer */}
      <footer className="pdf-footer" data-visible={toolsVisible || isDirty || isBusySaving || hasDigitalSignature}>
        <span>
          <strong>{isStructural ? "pdf.js + @cantoo/pdf-lib" : "pdf.js viewer"}</strong>
          {pageCount > 0 ? ` · ${pageCount} ${pageCount === 1 ? "page" : "pages"}` : ""}
          {formFields.length > 0 ? ` · ${formFields.length} form fields` : ""}
          {hasDigitalSignature ? " · X.509 signed" : ""}
        </span>
        <span>
          {editable
            ? isBusySaving
              ? "Saving…"
              : isDirty
                ? isStructural
                  ? "Unsaved · structural save"
                  : "Unsaved changes"
                : "Saved"
            : "Read-only"}
        </span>
      </footer>
    </section>
  );
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

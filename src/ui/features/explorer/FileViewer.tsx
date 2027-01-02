import { FromLine } from "@/ui/design/motion/FromLine";
import { createPortal } from "react-dom";
import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { ArrowLeft, BookOpen, Code2, Download, Ellipsis, ExternalLink, Eye, FileCode2, FileImage, FilePlus, FileText, FolderTree, Presentation, Folders, History, List, ListTree, Lock, MessageSquare, MessageSquareDashed, PanelLeft, Pencil, Pin, PinOff, Plus, X } from "lucide-react";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { katexMathPlugin } from "@/ui/features/chat/rendering/katexMathPlugin";
import { EmptyState, LoadingPlaceholder } from "@/ui/design/patterns";
import { Button, IconButton, Skeleton } from "@/ui/design/primitives";
import { TabStrip, type TabStripItem } from "@/ui/design/patterns/navigation/TabStrip";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives/overlays";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useLensRuntimeOptional, type LensCreateLocalFileResult } from "@/runtime";
import {
  clearSurfacePreserving,
  isSurfacePreserving,
  useFileEditing,
  withoutBom,
  type ChatSide,
  type FileEditWriter,
  type FileVersionPreview,
  type FilesPlacement,
  type OpenFileEdit,
  type PreviewPlacementMode,
  type ResolvedPreviewSide,
  type SaveFileEdit,
} from "@/stores/workbench/explorer";
import {
  useFileEditorForPath,
  type SeatedFileEditorCapability,
  type SeatedFileEditorStatus,
} from "./fileEditorRegistry";
import {
  useBinaryFileEditing,
  type BeginBinaryFileEdit,
  type DiscardBinaryFileEdit,
  type SaveBinaryFileEdit,
} from "./useBinaryFileEditing";
import { PreviewPlacementMenu } from "./PreviewPlacementMenu";
import { contentTypeFor, type ContentRoute, type FileDomainType } from "./browserTabs";
import { AddressBar } from "./AddressBar";
import { madeForTwoSizes, useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { usePhoneDrawerClose } from "@/ui/workbench/layout/PhoneDrawerContext";
import { useCleanFilePreviewRefresh, type RefreshCleanPreview } from "./useCleanFilePreviewRefresh";
import { fileFrameDeclaration } from "./fileFrameHeader";
import { extractFileOutline, type FileOutlineItem } from "./fileOutline";
import { FileOutlineRail } from "./FileOutlineRail";
import {
  WholeScreenLeftTab,
  WholeScreenRightTab,
  useWholeScreenActive,
  useWholeScreenLeftHosted,
  useWholeScreenRightControls,
  useWholeScreenRightHosted,
} from "@/ui/workbench/wholeScreen";
import type { RequestedFileThreadFocus, StandaloneFileAgent } from "./useFileReaderComments";
import { useBinaryPdfEditing, type PrepareBinaryFileEdit } from "./pdf/useBinaryPdfEditing";
import { ImageFileViewer } from "./ImageFileViewer";
import { VideoFileViewer } from "./VideoFileViewer";
import { FileVersionPreviewBar } from "./FileVersionPreviewBar";
import { FileEditBar, type PendingLeavePrompt } from "./FileEditBar";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";
import {
  planHtmlPreviewImages,
  resolveHtmlPreviewImages,
  type HtmlPreviewImagePlan,
} from "./htmlPreviewImages";
import {
  CODE_LINE_REFUSALS,
  codeLineFocus,
  codeLineThreads,
  syncedCodeLineFocus,
  FileCommentMarks,
  type FileReaderComments,
} from "@/ui/features/comments/fileReader";
import {
  ReviewFileDraftContext,
  ReviewNoteDraftContext,
  type ReviewFileDraftStore,
  type ReviewTextDraft,
} from "./review/reviewDraftContext";
import { useReviewNoteDrafts } from "./review/reviewNoteDrafts";
import { detectLineBreaks, MIXED_LINE_ENDINGS_REASON } from "@/ui/features/editor/core/serialize";
import type { ReviewTools } from "./review/reviewTypes";
import { PageDock, ReviewDock } from "./FileDock";
import { ListPane } from "@/ui/workbench/listPane/ListPane";
import { useHeldLine } from "@/ui/workbench/listPane/useHeldLine";
import { NO_WALK, walkByKey, type PaneWalk } from "@/ui/workbench/listPane/PaneWalk";
import type { ListPaneState } from "@/ui/workbench/listPane/useListPane";
import { FileBar, MenuRow, type BarComments, type EditStep } from "./list/FileBar";
import { OpenFilesContext, type OpenFiles } from "./list/fileListContext";
import { FilesStart } from "./list/FilesStart";
import { TypedTextStrip } from "./markdown/TypedTextStrip";
import { useMarkdownDoors } from "./markdown/useMarkdownDoors";
import { goToPlaceOnPage, placeOnPage } from "./markdown/readingPlace";
import type { EditorSeat } from "@/ui/features/editor/place";
import { useMarkdownWays, useWayChord, WAY_KEYS, type MarkdownWay } from "./markdown/useMarkdownWays";
import { ReadingChecksContext, useReadingChecks } from "./markdown/useReadingChecks";
import { readingTables, ReadingTablesContext } from "./markdown/readingTables";
import { WayButton } from "./markdown/WayButton";
import { isAbsolutePath, typedPath } from "@/files/paths";
import { isTablePath } from "./table/delimitedText";
import { TableView } from "./table/TableView";
import { useDelimitedTable } from "./table/useDelimitedTable";
import { openMockupInPane } from "@/ui/workbench/routing/openMockup";

const CodeMirrorViewer = lazy(() => import("@/ui/features/editor/CodeMirrorViewer"));
const MarkdownEditor = lazy(() => import("@/ui/features/editor/markdown/MarkdownEditor"));
const PdfFileViewer = lazy(() => import("./PdfFileViewer").then(m => ({ default: m.PdfFileViewer })));

type FileViewMode = "preview" | "source";
export type FileViewerLeaveGuard = (request: {
  targetLabel: string;
  targetPath?: string;
  run: () => void;
}) => void;
type PendingLeave = PendingLeavePrompt & {
  path: string;
  visit: number | undefined;
  owner: string | null;
  attemptId: number;
  run: () => void;
  onCancel?: () => void;
};
export type LocalhostTrackerEntry = Readonly<{
  port: number;
  owner: string;
  purpose: string;
  pid?: number | null;
}>;

/**
 * The Files rail element (files-v5a): one sub-tab row with Up and
 * All files at the left edge, then one tab per open file. The body shows
 * what is highlighted: All files shows the tree, a file tab shows the file.
 * The path and the file owner sit in a strip that shows on hover and docks
 * when pinned.
 */
export type FilesRailControls = Readonly<{
  /** All files is the highlighted sub-tab. */
  browsing: boolean;
  /** The All files body (the tree). */
  allFilesPane: ReactNode;
  onShowAllFiles: () => void;
  onUp: () => void;
  upDisabled: boolean;
  upLabel: string;
  /** The folder the strip shows while All files is highlighted. */
  folderPath: string | null;
  onSubmitFolderPath: (path: string) => void;
  /** On a computer: the one bar, in place of the tabs and the path strip. */
  bar?: FilesBarControls;
}>;

export type FilesBarControls = Readonly<{
  /** Where the list is, and whether there is room for the words, the folder and the comments button. */
  pane: ListPaneState;
  list: ReactNode;
  onFind: () => void;
  /** Absent where Lens cannot make files. The argument asks for a place in the desktop's own dialog. */
  onNew?: (elsewhere?: () => void) => void;
  onRename?: (path: string) => void;
  onOpenPath: (path: string) => void;
  /** Through the files this pane has shown. */
  walk: PaneWalk;
  upload?: ReactNode;
}>;

function withoutIdentityInFilesRail(
  inFilesRail: boolean,
  decl: SurfaceHeaderDeclaration,
): SurfaceHeaderDeclaration {
  if (!inFilesRail) return decl;
  const { identity: _identity, ...rest } = decl;
  return rest;
}

/** The pane has its own bar; the frame only draws the general header, with the size in sight. */
const TWO_SIZES = madeForTwoSizes();

/** What a reader sees as a line: one of these stays at the top through every width. The text editor holds its own. */
const READING_LINES = ".markdown-body :is(p, li, h1, h2, h3, h4, h5, h6, pre, tr, img, hr)";

const PLACEMENT_WORDS: Record<string, string> = { auto: "Auto", left: "Left", right: "Right", pinned: "Pinned" };
const PATH_STRIP_PIN_KEY = "lens.files.pathStripPinned";

function readPathStripPinned(): boolean {
  try {
    return window.localStorage.getItem(PATH_STRIP_PIN_KEY) === "true";
  } catch {
    return false;
  }
}

export function FileViewer({
  file,
  projectRoot = null,
  projectId = null,
  openPaths,
  activePath,
  loading,
  error,
  treeOpen,
  treePane,
  treeResizeHandle,
  visible = true,
  onScreen = true,
  filesRail,
  onBrowseFiles,
  onBrowsingBlockedChange,
  commentsPane,
  commentsResizeHandle,
  commentsFoot,
  commentsOpen = false,
  commentCount = 0,
  onToggleComments,
  onToggleTree,
  onSelectFile,
  onCloseFile,
  onOpenPath,
  onChooseFile,
  onCreateFile,
  onOpenDefault,
  newFileTabActive = false,
  onNewTab,
  syncedPaths,
  readingPaths,
  localhostEntries = [],
  onRemoveFromContext,
  sidePaneOpen = treeOpen,
  versionHistoryOpen = false,
  versionPreview,
  versionCompare = false,
  versionRestoreConfirmation = false,
  versionRestorePending = false,
  onBackToCurrentVersion,
  onToggleVersionCompare,
  onBeginVersionRestore,
  onCancelVersionRestore,
  onConfirmVersionRestore,
  hasFileVersions,
  onPrefetchFileVersions,
  onOpenFileVersions,
  canEditFile = false,
  fileEditWriter = "workspace",
  fileEditOwner,
  fileVisit,
  onOpenFileEdit,
  onOpenWorkspaceFileEdit,
  onPrepareBinaryFileEdit,
  onSaveFile,
  onBeginBinaryFileEdit,
  onSaveBinaryFileEdit,
  onDiscardBinaryFileEdit,
  onBinaryFileSaved,
  surfaceId = null,
  sessionId = null,
  cwd = null,
  previewPlacement,
  activeChatSide = "left",
  resolvedPreviewSide,
  livePreviewPlacement = null,
  onSelectPreviewPlacement,
  onRefreshCleanPreview,
  leaveGuardRef,
  fileComments,
  requestedThreadFocus = null,
  requestedLineFocus = null,
  ownerControl,
  ownerPickerOpen = false,
  standaloneAgent,
  ownershipBar,
  renderReview,
}: {
  renderReview?: (
    file: WorkspaceFileReadResult,
    kind: "pdf" | "image" | "html",
    /** Draws the review's tools in place of its toolbar. */
    renderTools?: (tools: ReviewTools) => ReactNode,
  ) => ReactNode;
  file: WorkspaceFileReadResult | null;
  projectRoot?: string | null;
  projectId?: string | null;
  surfaceId?: string | null;
  sessionId?: string | null;
  cwd?: string | null;
  openPaths: readonly string[];
  activePath: string | null;
  loading: boolean;
  error: string | null;
  treeOpen: boolean;
  treePane?: ReactNode;
  treeResizeHandle?: ReactNode;
  /** The same pane can show the browser without unmounting its editor draft. */
  visible?: boolean;
  /** The person can see it: no hidden tab, no hidden window. */
  onScreen?: boolean;
  /** files-v5a: the viewer is the body of the one Files rail element. */
  filesRail?: FilesRailControls;
  onBrowseFiles?: () => void;
  onBrowsingBlockedChange?: (blocked: boolean) => void;
  commentsPane?: ReactNode;
  commentsResizeHandle?: ReactNode;
  /** Under the comments, above Send. */
  commentsFoot?: ReactNode;
  commentsOpen?: boolean;
  commentCount?: number;
  onToggleComments?: () => void;
  onToggleTree: () => void;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  onOpenPath?: (path: string) => void;
  onChooseFile?: () => Promise<string | null | undefined>;
  onCreateFile?: () => Promise<LensCreateLocalFileResult>;
  onOpenDefault?: (path: string) => Promise<void> | void;
  newFileTabActive?: boolean;
  onNewTab?: () => void;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  localhostEntries?: LocalhostTrackerEntry[];
  onRemoveFromContext?: (path: string) => Promise<void>;
  sidePaneOpen?: boolean;
  versionHistoryOpen?: boolean;
  versionPreview?: FileVersionPreview | null;
  versionCompare?: boolean;
  versionRestoreConfirmation?: boolean;
  versionRestorePending?: boolean;
  onBackToCurrentVersion?: () => void;
  onToggleVersionCompare?: () => void;
  onBeginVersionRestore?: () => void;
  onCancelVersionRestore?: () => void;
  onConfirmVersionRestore?: () => void;
  hasFileVersions?: (path: string) => boolean;
  onPrefetchFileVersions?: (path: string) => void;
  onOpenFileVersions?: (path: string) => void;
  canEditFile?: boolean;
  /**
   * The writer an edit started now would use, when it is known before Edit
   * (`workspace` with no session bound); null when Edit decides it.
   */
  fileEditWriter?: FileEditWriter | null;
  /** Moves on every new visit of a file; fences late edit results. */
  fileVisit?: number;
  /** The pane visit (mount and session) edits started now belong to. */
  fileEditOwner?: string | null;
  onOpenFileEdit?: OpenFileEdit;
  /** The workspace route only, for the explicit "save on disk instead" choice. */
  onOpenWorkspaceFileEdit?: OpenFileEdit;
  /** Fresh visit-tagged read and exact selected spelling for binary workspace edits. */
  onPrepareBinaryFileEdit?: PrepareBinaryFileEdit;
  onSaveFile?: SaveFileEdit;
  onBeginBinaryFileEdit?: BeginBinaryFileEdit;
  onSaveBinaryFileEdit?: SaveBinaryFileEdit;
  onDiscardBinaryFileEdit?: DiscardBinaryFileEdit;
  onBinaryFileSaved?: (path: string) => Promise<WorkspaceFileReadResult | void>;
  previewPlacement?: PreviewPlacementMode;
  activeChatSide?: ChatSide;
  resolvedPreviewSide?: ResolvedPreviewSide;
  livePreviewPlacement?: FilesPlacement | null;
  onSelectPreviewPlacement?: (mode: PreviewPlacementMode) => void;
  onRefreshCleanPreview?: RefreshCleanPreview;
  /** Optional ref allowing host surfaces (e.g. file tree) to honor the unsaved-changes guard. */
  leaveGuardRef?: MutableRefObject<FileViewerLeaveGuard | null>;
  /** Comment margin for the rendered Markdown of this file (its panel is the host's side pane). */
  fileComments?: FileReaderComments | null;
  /** Optional comment thread alias (`TH-<n>`) requested by an external file open. */
  requestedThreadFocus?: RequestedFileThreadFocus | null;
  /** Optional 1-based line jump requested by an external symbol/file open. */
  requestedLineFocus?: { path: string; line: number; nonce: number } | null;
  /** Optional one-click File Owner chip in the file header. */
  ownerControl?: ReactNode;
  /** The owner chip's picker was asked for from elsewhere, so the chip must be in sight. */
  ownerPickerOpen?: boolean;
  standaloneAgent?: StandaloneFileAgent | null;
  /** Optional Batch Send Bar shown below the file header when drafts are pending. */
  ownershipBar?: ReactNode;
}) {
  const [viewModesByPath, setViewModesByPath] = useState<Record<string, FileViewMode>>({});
  const [allowedRemoteHtmlByPath, setAllowedRemoteHtmlByPath] = useState<Record<string, boolean>>({});
  const [pendingLeave, setPendingLeave] = useState<PendingLeave | null>(null);
  const [addressResetCount, setAddressResetCount] = useState(0);
  const closeDrawer = usePhoneDrawerClose();
  const [optionsOpen, setOptionsOpen] = useState(false);
  const bar = filesRail?.bar;
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingPath, setEditingPath] = useState(false);
  useEffect(() => {
    setMenuOpen(false);
    setEditingPath(false);
  }, [activePath]);
  useEffect(() => {
    if (bar && ownerPickerOpen) setMenuOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerPickerOpen]);
  const [pathStripPinned, setPathStripPinned] = useState(readPathStripPinned);
  const [paneHeadHovered, setPaneHeadHovered] = useState(false);
  const [frameRowHovered, setFrameRowHovered] = useState(false);
  const [panePathFocused, setPanePathFocused] = useState(false);
  const togglePathStripPinned = () => {
    setPathStripPinned((previous) => {
      const next = !previous;
      try {
        window.localStorage.setItem(PATH_STRIP_PIN_KEY, next ? "true" : "false");
      } catch {
        // Storage is optional; the pin still holds for this pane.
      }
      return next;
    });
  };
  const [choosingFile, setChoosingFile] = useState(false);
  const [chooserUnavailable, setChooserUnavailable] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const autoEditCreated = useRef<{ path: string; visit?: number; owner: string | null } | null>(null);
  const choosingFileRef = useRef(false);
  const [cursorPosition, setCursorPosition] = useState<{ line: number; column: number } | null>(null);
  const editorUndoRef = useRef<{ undo: () => void; canUndo: () => boolean } | null>(null);
  const onUndoReady = useCallback((handle: { undo: () => void; canUndo: () => boolean } | null) => {
    editorUndoRef.current = handle;
  }, []);
  useEffect(() => {
    setCursorPosition(null);
  }, [activePath]);
  const displayedFile = versionPreview?.file ?? file;
  const contentType = useMemo(
    () => contentTypeFor(displayedFile?.path ?? ""),
    [displayedFile?.path],
  );
  const fileType = isFilesRoute(contentType) ? contentType.fileType : "code";
  const matchedSeatedEditor = useFileEditorForPath(displayedFile?.path);
  // Disabling a file type stops new opens. Keep a staged edit until its owner finishes.
  const [editingSeat, setEditingSeat] = useState<{
    path: string;
    editor: NonNullable<typeof matchedSeatedEditor>;
  } | null>(null);
  const seatedEditor = versionPreview ? null
    : editingSeat && editingSeat.path === displayedFile?.path ? editingSeat.editor : matchedSeatedEditor;
  const isBinarySeated = Boolean(seatedEditor?.binaryCapable);
  const seatKey = `${displayedFile?.path ?? ""}\0${seatedEditor?.id ?? ""}`;
  const seatKeyRef = useRef(seatKey);
  seatKeyRef.current = seatKey;
  const [seatedCapabilityState, setSeatedCapabilityState] = useState<{
    key: string;
    value: SeatedFileEditorCapability;
  }>({ key: "", value: { editable: true, disabledReason: null } });
  const [seatedStatusState, setSeatedStatusState] = useState<{
    key: string;
    value: SeatedFileEditorStatus | null;
  }>({ key: "", value: null });
  const [exportPdfState, setExportPdfState] = useState<{
    key: string;
    fn: (() => Promise<void> | void) | null;
  }>({ key: "", fn: null });
  const seatedCapability =
    seatedCapabilityState.key === seatKey
      ? seatedCapabilityState.value
      : { editable: true, disabledReason: null };
  const seatedStatus =
    seatedStatusState.key === seatKey ? seatedStatusState.value : null;
  const exportPdfHandler =
    exportPdfState.key === seatKey ? exportPdfState.fn : null;
  const handleEditCapabilityChange = useCallback((cap: SeatedFileEditorCapability) => {
    setSeatedCapabilityState({ key: seatKeyRef.current, value: cap });
  }, []);
  const handleStatusChange = useCallback((next: SeatedFileEditorStatus | null) => {
    setSeatedStatusState({ key: seatKeyRef.current, value: next });
  }, []);
  const handleRegisterExportPdf = useCallback(
    (fn: (() => Promise<void> | void) | null) => {
      setExportPdfState({ key: seatKeyRef.current, fn });
    },
    [],
  );
  const [reviewOpenByPath, setReviewOpenByPath] = useState<Record<string, boolean>>({});
  const reviewDraftsRef = useRef(new Map<string, ReviewTextDraft>());
  const reviewDraftListenersRef = useRef(new Map<string, Set<() => void>>());
  const reviewKind = fileType === "image" || fileType === "html" ? fileType : null;
  const hasPreviewMode = !seatedEditor && (fileType === "markdown" || fileType === "html");
  // On a computer a Markdown file is written in without pressing Edit first.
  const markdownHere = Boolean(bar && displayedFile && fileType === "markdown" && !seatedEditor);
  const mixedBreaks = useMemo(
    () => markdownHere && detectLineBreaks(displayedFile!.contents) === "mixed",
    [displayedFile, markdownHere],
  );
  const markdownWritable = Boolean(
    markdownHere && canEditFile && onSaveFile && onOpenFileEdit && file && !versionPreview && !file.binary && !file.truncated && !mixedBreaks,
  );
  const ways = useMarkdownWays(displayedFile?.path ?? null, markdownWritable);
  const way = markdownHere ? ways.way : null;
  const direct = markdownWritable && way !== "read";
  const { doors, links } = useMarkdownDoors(displayedFile?.path ?? "", projectRoot);
  const activeMode: FileViewMode =
    way ? (way === "read" ? "preview" : "source") : displayedFile && hasPreviewMode
      ? viewModesByPath[displayedFile.path] ?? "preview"
      : "source";
  const isPdfFile = fileType === "pdf";
  const MAX_PDF_EDIT_BYTES = 50 * 1024 * 1024;
  const pdfOversize = Boolean(isPdfFile && file && file.size_bytes > MAX_PDF_EDIT_BYTES);
  const fileEditing = useFileEditing({
    surfaceId,
    sessionId,
    canEdit: canEditFile && !versionPreview && !isPdfFile && !isBinarySeated,
    file,
    openEdit: onOpenFileEdit,
    openWorkspaceEdit: onOpenWorkspaceFileEdit,
    saveFile: onSaveFile,
    visit: fileVisit,
    owner: fileEditOwner,
  });
  const pdfEditing = useBinaryPdfEditing({
    surfaceId,
    sessionId,
    enabled: Boolean(isPdfFile && canEditFile && !versionPreview && !pdfOversize),
    file: isPdfFile ? file : null,
    selectedPath: isPdfFile ? activePath : null,
    visit: fileVisit,
    owner: fileEditOwner,
    prepareEdit: onPrepareBinaryFileEdit,
    onOpenPath,
    onAfterSave: () => {
      if (file && onRefreshCleanPreview) {
        void onRefreshCleanPreview(file, () => true);
      }
    },
  });
  const binaryEditing = useBinaryFileEditing({
    surfaceId,
    sessionId,
    file,
    seatedEditor,
    canEdit: canEditFile && !versionPreview && isBinarySeated,
    visitId: fileEditOwner ?? "",
    fileVisit,
    onBeginBinaryFileEdit,
    onSaveBinaryFileEdit,
    onDiscardBinaryFileEdit,
    onBinaryFileSaved,
  });
  // Clear relocation/suspension markers once every child editor hook (and
  // PdfFileViewer, whose mount effect runs before FileViewer's) has hydrated.
  useEffect(() => {
    if (surfaceId && isSurfacePreserving(surfaceId)) {
      clearSurfacePreserving(surfaceId);
    }
  }, [surfaceId]);
  const activeEditor = isBinarySeated ? binaryEditing : isPdfFile ? pdfEditing : fileEditing;
  const activeEditing = activeEditor.editing;
  // Typed before its edit was open: unsaved all the same.
  const typed = markdownHere ? fileEditing.typed : null;
  const activeDirty = activeEditor.dirty || typed !== null;
  const activeOpening = activeEditor.opening;
  const activeSavePending = activeEditor.savePending;
  const activeValidating = isBinarySeated && binaryEditing.validating;
  const retainSeat = isBinarySeated && (
    activeEditing || activeDirty || activeOpening || activeSavePending || activeValidating || activeEditor.confirmingSave
  );
  useLayoutEffect(() => {
    if (!retainSeat || !seatedEditor || !displayedFile) {
      if (editingSeat) setEditingSeat(null);
    } else if (editingSeat?.path !== displayedFile.path || editingSeat.editor !== seatedEditor) {
      setEditingSeat({ path: displayedFile.path, editor: seatedEditor });
    }
  }, [retainSeat, seatedEditor, displayedFile, editingSeat]);
  const [ticking, setTicking] = useState(false);
  const activeConfirmingSave = activeEditor.confirmingSave;
  const browsingBlocked = Boolean(
    activeOpening || activeSavePending || activeValidating || activeConfirmingSave ||
    pendingLeave || versionRestoreConfirmation || versionRestorePending || choosingFile || ticking
  );
  useLayoutEffect(() => {
    onBrowsingBlockedChange?.(browsingBlocked);
  }, [browsingBlocked, onBrowsingBlockedChange]);
  const activeError = isBinarySeated ? binaryEditing.saveError : isPdfFile ? pdfEditing.error : fileEditing.error;
  const activeOpenError = activeEditor.openError;
  const activeAttemptId = activeEditor.attemptId;
  // Locked from Save file until the save settles.
  const editorWritable = fileEditing.editing && !fileEditing.savePending;
  const showingPreview = Boolean(
    displayedFile && hasPreviewMode && (way ? way === "read" : !activeEditing && activeMode === "preview"),
  );
  const shownText = typed ?? (fileEditing.editing ? fileEditing.draft : displayedFile?.contents ?? "");
  // A table is another view of the same text: both write the one draft.
  const tableFile = Boolean(bar && displayedFile && fileType === "code" && isTablePath(displayedFile.path) && !displayedFile.binary);
  const { table, problem: tableProblem, change: changeTable } = useDelimitedTable(
    tableFile && !displayedFile!.truncated ? (fileEditing.editing ? fileEditing.draft : displayedFile!.contents) : null,
    displayedFile?.path ?? "",
  );
  const showingTable = Boolean(table && viewModesByPath[displayedFile!.path] !== "source");
  const reviewAvailable = Boolean(renderReview && reviewKind && !versionPreview && !activeEditing && !seatedEditor);
  const [pdfComments, setPdfComments] = useState<Omit<BarComments, "label"> | null>(null);
  const reviewLabel = reviewKind === "html" ? "Review elements" : "Review file";
  const reviewing = Boolean(
    displayedFile && reviewOpenByPath[displayedFile.path] && reviewAvailable,
  );
  useCleanFilePreviewRefresh(
    file,
    onRefreshCleanPreview,
    visible && onScreen && !loading && !error && !newFileTabActive && !versionPreview && !reviewing && typed === null &&
      !fileEditing.hasPendingEdit && !activeEditing && !activeDirty && !activeOpening && !activeSavePending && !activeValidating,
  );
  // A note that is half written stays while the file is only looked at, and through a restart.
  const noteDraftStore = useReviewNoteDrafts(displayedFile?.path);
  const [pageAsPhone, setPageAsPhone] = useState(false);
  const reviewDraftStore = useMemo<ReviewFileDraftStore | null>(() => {
    const targetPath = displayedFile?.path;
    if (!targetPath) return null;
    const notify = () => {
      const listeners = reviewDraftListenersRef.current.get(targetPath);
      if (!listeners) return;
      for (const listener of listeners) listener();
    };
    return {
      get: () => reviewDraftsRef.current.get(targetPath) ?? null,
      set: (draft) => {
        if (draft && draft.edits.length > 0) {
          reviewDraftsRef.current.set(targetPath, draft);
        } else {
          reviewDraftsRef.current.delete(targetPath);
        }
        notify();
      },
      settle: (token) => {
        const current = reviewDraftsRef.current.get(targetPath);
        if (current && current.token === token) {
          reviewDraftsRef.current.delete(targetPath);
          notify();
        }
      },
      subscribe: (listener) => {
        let listeners = reviewDraftListenersRef.current.get(targetPath);
        if (!listeners) {
          listeners = new Set();
          reviewDraftListenersRef.current.set(targetPath, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) {
            reviewDraftListenersRef.current.delete(targetPath);
          }
        };
      },
    };
  }, [displayedFile?.path]);
  const htmlAllowRemote = Boolean(
    displayedFile && fileType === "html" && allowedRemoteHtmlByPath[displayedFile.path],
  );
  const htmlPreviewPlan = useMemo(
    () =>
      !loading && !error && !reviewing && showingPreview && fileType === "html" && displayedFile
        ? planHtmlPreviewImages(displayedFile.contents, displayedFile.path, projectRoot, {
            allowRemote: htmlAllowRemote,
          })
        : null,
    [loading, error, reviewing, showingPreview, fileType, displayedFile, projectRoot, htmlAllowRemote],
  );
  const [takeFocus, setTakeFocus] = useState({ path: "", count: 0 });
  const [discards, setDiscards] = useState(0);
  const directRef = useRef(direct);
  directRef.current = direct;
  const mountedRef = useRef(true);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  useHeldLine(viewerRef, ".markdown-file-preview", READING_LINES);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const editModeButton = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const filePathRef = useRef(file?.path ?? null);
  filePathRef.current = file?.path ?? null;
  const activePathRef = useRef(activePath);
  activePathRef.current = activePath;
  const fileVisitRef = useRef(fileVisit);
  fileVisitRef.current = fileVisit;
  const fileEditOwnerRef = useRef(fileEditOwner ?? null);
  fileEditOwnerRef.current = fileEditOwner ?? null;
  const attemptIdRef = useRef(activeAttemptId);
  attemptIdRef.current = activeAttemptId;
  const pendingLeaveRef = useRef(pendingLeave);
  pendingLeaveRef.current = pendingLeave;
  const editingRef = useRef(activeEditing);
  editingRef.current = activeEditing;
  const dirtyRef = useRef(activeDirty);
  dirtyRef.current = activeDirty;
  const savePendingRef = useRef(activeSavePending);
  savePendingRef.current = activeSavePending;
  const openingRef = useRef(activeOpening);
  openingRef.current = activeOpening;
  const isPdfRef = useRef(isPdfFile);
  isPdfRef.current = isPdfFile;
  const validatingRef = useRef(activeValidating);
  validatingRef.current = activeValidating;
  const isBinarySeatedRef = useRef(isBinarySeated);
  isBinarySeatedRef.current = isBinarySeated;
  const savingLeaveRef = useRef(false);

  const tablesRead = useMemo(
    () => (showingPreview && way ? readingTables(displayedFile!.path, withoutBom(shownText)) : null),
    [displayedFile?.path, showingPreview, shownText, way],
  );

  // Comments on lines of the code view: the same file threads as the
  // rendered Markdown margin, on the current file only (never a past version).
  const lineCommentHost =
    !versionPreview && fileComments && displayedFile && fileComments.path === displayedFile.path
      ? fileComments
      : null;
  // Comments are placed on the saved file only, so what the editor shows must
  // be the saved file: a draft that differs (typed, or the file refreshed on
  // disk under an open edit) turns starting one off; marks still follow the
  // draft and open their threads where those are in the saved file.
  const hostMarks = lineCommentHost?.marks;
  const shownIsSaved = !displayedFile || shownText === displayedFile.contents;
  const sourceBlock = shownIsSaved
    ? null
    : activeDirty ? CODE_LINE_REFUSALS.unsaved : CODE_LINE_REFUSALS.changedOnDisk;
  const lineComments = useMemo(
    () => (hostMarks ? { threads: codeLineThreads(hostMarks, displayedFile?.content_hash), blocked: sourceBlock } : undefined),
    [displayedFile?.content_hash, hostMarks, sourceBlock],
  );
  const lineCommentKind = fileType === "code" ? "code" : "block";
  const savedTruncated = displayedFile?.truncated === true;
  const codeLineComments = lineCommentHost && displayedFile
    ? {
        lineComments,
        onLineRangeComment: (
          range: { start: number; end: number },
          threadAliases?: readonly string[],
          quote?: string,
        ) => {
          if (!threadAliases?.length && sourceBlock) return;
          lineCommentHost.onFocus(codeLineFocus({
            path: lineCommentHost.path,
            contents: displayedFile.contents,
            contentHash: displayedFile.content_hash,
            range,
            marks: lineCommentHost.marks,
            kind: lineCommentKind,
            truncated: savedTruncated,
            ...(threadAliases?.length ? { threadAliases } : quote ? { quote } : {}),
          }));
        },
      }
    : {};
  // A panel opened before the draft changed hears the refusal too (checked at save).
  const hostOnSourceBlock = lineCommentHost?.onSourceBlock;
  useEffect(() => {
    if (!hostOnSourceBlock) return;
    hostOnSourceBlock(sourceBlock);
    return () => hostOnSourceBlock(null);
  }, [hostOnSourceBlock, sourceBlock]);
  // In the code view (source mode or active edit), a thread asked for elsewhere
  // (the change log) opens at its lines, and an open thread's panel follows its thread.
  const sourceShown = way ? way === "text" : fileEditing.editing || activeMode === "source";
  const hostFocus = lineCommentHost?.focus ?? null;
  const hostPath = lineCommentHost?.path ?? null;
  const hostOnFocus = lineCommentHost?.onFocus;
  const savedContents = lineCommentHost ? displayedFile?.contents : undefined;
  useEffect(() => {
    if (!sourceShown || !hostPath || !hostOnFocus || !hostMarks || savedContents === undefined) return;
    const next = syncedCodeLineFocus({
      focus: hostFocus, path: hostPath, contents: savedContents, contentHash: displayedFile?.content_hash, marks: hostMarks, kind: lineCommentKind,
      truncated: savedTruncated,
    });
    if (next) hostOnFocus(next);
  }, [displayedFile?.content_hash, hostFocus, hostMarks, hostOnFocus, hostPath, lineCommentKind, savedContents, savedTruncated, sourceShown]);

  const setActiveViewMode = (mode: FileViewMode) => {
    if (!displayedFile) return;
    setViewModesByPath((current) => ({ ...current, [displayedFile.path]: mode }));
  };

  const filesLeftHosted = useWholeScreenLeftHosted("files");
  const commentsRightHosted = useWholeScreenRightHosted("comments");
  const wholeScreenRight = useWholeScreenRightControls();
  const [outlineLineFocus, setOutlineLineFocus] = useState<{
    path: string;
    line: number;
    nonce: number;
  } | null>(null);
  const [activeOutlineLine, setActiveOutlineLine] = useState<number | null>(null);
  useEffect(() => {
    setActiveOutlineLine(null);
  }, [displayedFile?.path]);
  const effectiveLineFocus =
    outlineLineFocus &&
    (!requestedLineFocus || outlineLineFocus.nonce >= requestedLineFocus.nonce)
      ? outlineLineFocus
      : requestedLineFocus;

  const tableLine = effectiveLineFocus && effectiveLineFocus.path === displayedFile?.path && !versionPreview
    ? effectiveLineFocus
    : hostFocus?.kind === "place"
      ? { line: hostFocus.block.start, nonce: `${hostFocus.threadAlias ?? ""}:${hostFocus.block.start}` }
      : null;

  // Clear any pending leave prompt as soon as the edit it belongs to is no
  // longer active, dirty, or owned by the same file/visit/pane-owner/attempt.
  useEffect(() => {
    if (!pendingLeave) return;
    const stillValid =
      activeEditing &&
      activeDirty &&
      file?.path === pendingLeave.path &&
      fileVisit === pendingLeave.visit &&
      (fileEditOwner ?? null) === pendingLeave.owner &&
      activeAttemptId === pendingLeave.attemptId;
    if (!stillValid) setPendingLeave(null);
  }, [
    activeAttemptId,
    file?.path,
    fileEditOwner,
    activeAttemptId,
    activeDirty,
    activeEditing,
    fileVisit,
    pendingLeave,
  ]);

  // Normal save confirmation supersedes a pending leave prompt so two
  // confirmation prompts never compete.
  useEffect(() => {
    if (activeConfirmingSave && pendingLeave) setPendingLeave(null);
  }, [activeConfirmingSave, pendingLeave]);

  const leaveMatchesCurrent = (leave: PendingLeave) =>
    mountedRef.current &&
    filePathRef.current === leave.path &&
    fileVisitRef.current === leave.visit &&
    fileEditOwnerRef.current === leave.owner;

  const requestLeave = useCallback(
    (
      request: PendingLeavePrompt & {
        cancelReason: string;
        run: () => void;
        onCancel?: () => void;
      },
    ) => {
      if (!editingRef.current && !dirtyRef.current) {
        request.run();
        return;
      }
      if (savePendingRef.current || openingRef.current || validatingRef.current) {
        return;
      }
      if (!dirtyRef.current) {
        if (isBinarySeatedRef.current) void binaryEditing.discard();
        else if (isPdfRef.current) pdfEditing.cancel();
        else fileEditing.cancel(request.cancelReason);
        request.run();
        return;
      }
      const path = filePathRef.current;
      if (!path) return;
      if (isBinarySeatedRef.current) binaryEditing.cancelSaveConfirmation();
      else if (isPdfRef.current) pdfEditing.cancelSaveConfirmation();
      else fileEditing.cancelSaveConfirmation();
      setPendingLeave({
        targetLabel: request.targetLabel,
        discardLabel: request.discardLabel,
        saveLabel: request.saveLabel,
        path,
        visit: fileVisitRef.current,
        owner: fileEditOwnerRef.current,
        attemptId: attemptIdRef.current,
        run: request.run,
        onCancel: request.onCancel,
      });
    },
    [
      binaryEditing.cancelSaveConfirmation,
      binaryEditing.discard,
      fileEditing.cancel,
      fileEditing.cancelSaveConfirmation,
      pdfEditing.cancel,
      pdfEditing.cancelSaveConfirmation,
    ],
  );

  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = ({ targetLabel, targetPath, run }) => {
      if (
        targetPath &&
        (targetPath === filePathRef.current ||
          (activePathRef.current !== null && targetPath === activePathRef.current))
      ) {
        run();
        return;
      }
      const label = fileName(targetLabel);
      requestLeave({
        cancelReason: "switched-file",
        targetLabel: `opening ${label}`,
        discardLabel: `Discard & open ${label}`,
        saveLabel: `Save & open ${label}`,
        run,
      });
    };
    return () => {
      leaveGuardRef.current = null;
    };
  }, [leaveGuardRef, requestLeave]);

  /** The line at the top, and the cursor, on the way from one view of the file to another. */
  const seat = useRef<EditorSeat>({ path: "", top: null, cursor: null, read: null });
  const seatPath = displayedFile?.path ?? "";
  if (seat.current.path !== seatPath) seat.current = { path: seatPath, top: null, cursor: null, read: null };
  const readingPage = () => viewerRef.current?.querySelector<HTMLElement>(".markdown-file-preview") ?? null;
  const [lineReached, setLineReached] = useState<number | null>(null);
  const keepPlace = () => {
    const page = way === "read" ? readingPage() : null;
    const editor = seat.current.read?.();
    if (page) seat.current.top = placeOnPage(page);
    else if (editor) Object.assign(seat.current, editor);
    // A line that was asked for once is not asked for again by the next view.
    setLineReached(effectiveLineFocus?.nonce ?? null);
  };
  useLayoutEffect(() => {
    const page = way === "read" ? readingPage() : null;
    if (!page || seat.current.top === null) return;
    goToPlaceOnPage(page, seat.current.top);
    seat.current.top = null;
  }, [seatPath, way]);

  const chooseWay = (next: MarkdownWay, only = false) => {
    if (fileEditing.savePending) return;
    if (next !== way) keepPlace();
    // Nothing was changed: an open edit ends, and the page follows the disk again.
    if (next === "read" && fileEditing.editing && !fileEditing.dirty) fileEditing.cancel("switched-to-preview");
    (only ? ways.show : ways.choose)(next);
  };
  /** Chosen by hand: where one can write, the keyboard goes into the text. */
  const turnTo = (next: MarkdownWay) => {
    chooseWay(next);
    if (next !== "read") setTakeFocus((last) => ({ path: displayedFile!.path, count: last.count + 1 }));
  };
  useWayChord(viewerRef, way && visible ? () => turnTo(ways.next) : null);
  /** Comments stand beside the saved text, read. The way there from wherever one is. */
  const leadToComments = (then: () => void) => {
    const go = () => {
      keepPlace();
      ways.show("read");
      then();
    };
    if (typed !== null) {
      fileEditing.setTypedAside();
      go();
    } else {
      requestLeave({
        cancelReason: "switched-to-preview",
        targetLabel: "showing the comments",
        discardLabel: "Discard & show comments",
        saveLabel: "Save & show comments",
        run: go,
      });
    }
  };
  const ledFocus = useRef(hostFocus);
  useEffect(() => {
    const before = ledFocus.current;
    ledFocus.current = hostFocus;
    if (!hostFocus || hostFocus === before || hostFocus.kind === "changes") return;
    if (way === "write" || (way === "read" && activeDirty)) leadToComments(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostFocus, way]);

  const beginEditing = () => {
    if (markdownWritable) {
      turnTo("write");
      return;
    }
    if (isBinarySeated) {
      void binaryEditing.begin();
      return;
    }
    // Do not change Preview/Source before begin() resolves: a declined open
    // keeps the file in Read mode and its current view.
    if (isPdfFile) {
      closeReviewForCurrentFile();
      void pdfEditing.begin();
      return;
    }
    void fileEditing.begin();
  };

  const beginEditingRef = useRef<() => void>(() => {});
  const requestReadModeRef = useRef<() => void>(() => {});
  const requestReadMode = () => {
    if (!activeEditing || activeSavePending || activeOpening || activeValidating) return;
    requestLeave({
      cancelReason: "switched-to-read",
      targetLabel: "switching to Read mode",
      discardLabel: "Discard & switch to Read",
      saveLabel: "Save & switch to Read",
      run: () => {},
    });
  };

  const handleSeatedRequestModeChange = useCallback((nextMode: "read" | "edit") => {
    if (nextMode === "edit") {
      beginEditingRef.current();
    } else {
      requestReadModeRef.current();
    }
  }, []);

  const handleSeatedOpenDefault = useCallback(() => {
    const target = filePathRef.current;
    if (!target || !onOpenDefault) return;
    void onOpenDefault(target);
  }, [onOpenDefault]);

  const toggleReview = () => {
    if (!displayedFile) return;
    setReviewOpenByPath((current) => ({ ...current, [displayedFile.path]: !reviewing }));
  };

  // One press on Save writes: the bar names the file. The phone's own bar still asks.
  const savePressed = (contents?: string) => {
    if (markdownHere) void fileEditing.saveWritten(contents);
    else if (!bar) fileEditing.requestSave(contents);
    else if (isBinarySeated) void binaryEditing.savePressed();
    else if (isPdfFile) void pdfEditing.confirmSave();
    else void fileEditing.savePressed(contents);
  };

  const discardEdits = () => {
    if (typed !== null) fileEditing.dropTyped();
    else if (isBinarySeated) void binaryEditing.discard();
    else if (isPdfFile) pdfEditing.cancel();
    else fileEditing.cancel();
    setDiscards((count) => count + 1);
  };

  const closeReviewForCurrentFile = () => {
    if (!displayedFile) return;
    setReviewOpenByPath((current) =>
      current[displayedFile.path] ? { ...current, [displayedFile.path]: false } : current,
    );
  };

  const requestPreviewView = () => {
    closeReviewForCurrentFile();
    if (!displayedFile || !hasPreviewMode) return;
    if (!fileEditing.editing) {
      setActiveViewMode("preview");
      return;
    }
    if (fileEditing.savePending || fileEditing.opening) return;
    const targetPath = displayedFile.path;
    requestLeave({
      cancelReason: "switched-to-preview",
      targetLabel: "switching to Preview",
      discardLabel: "Discard & preview",
      saveLabel: "Save & preview",
      run: () => setViewModesByPath((current) => ({ ...current, [targetPath]: "preview" })),
    });
  };

  const requestSourceView = () => {
    closeReviewForCurrentFile();
    if (!displayedFile || !hasPreviewMode) return;
    if (fileEditing.editing) return;
    setActiveViewMode("source");
  };

  const isCurrentPath = (candidate: string) =>
    candidate === file?.path || (activePath !== null && candidate === activePath);

  const handleSelectFile = (nextPath: string) => {
    if (isCurrentPath(nextPath) || activeSavePending) {
      onSelectFile(nextPath);
      return;
    }
    const label = fileName(nextPath);
    requestLeave({
      cancelReason: "switched-file",
      targetLabel: `opening ${label}`,
      discardLabel: `Discard & open ${label}`,
      saveLabel: `Save & open ${label}`,
      run: () => onSelectFile(nextPath),
    });
  };

  const handleCloseFile = (path: string) => {
    if (!isCurrentPath(path) || activeSavePending) {
      onCloseFile(path);
      return;
    }
    requestLeave({
      cancelReason: "closed-file",
      targetLabel: `closing ${fileName(path)}`,
      discardLabel: "Discard & close",
      saveLabel: "Save & close",
      run: () => onCloseFile(path),
    });
  };

  const handleNewTab = onNewTab
    ? () => {
        if (activeSavePending) {
          onNewTab();
          return;
        }
        requestLeave({
          cancelReason: "new-tab",
          targetLabel: "opening a new tab",
          discardLabel: "Discard & open new tab",
          saveLabel: "Save & open new tab",
          run: () => onNewTab(),
        });
      }
    : undefined;

  const handleOpenPath = (nextPath: string, newFile = false) => {
    const open = () => {
      autoEditCreated.current = newFile
        ? { path: nextPath, visit: fileVisitRef.current, owner: fileEditOwnerRef.current }
        : null;
      onOpenPath?.(nextPath);
    };
    if (isCurrentPath(nextPath) || activeSavePending) {
      open();
      return;
    }
    const label = fileName(nextPath);
    requestLeave({
      cancelReason: "opened-path",
      targetLabel: `opening ${label}`,
      discardLabel: `Discard & open ${label}`,
      saveLabel: `Save & open ${label}`,
      onCancel: () => setAddressResetCount((count) => count + 1),
      run: open,
    });
  };

  const focusPath = () => {
    if (closeDrawer) setOptionsOpen(true);
    else if (bar) setEditingPath(true);
    else viewerRef.current?.querySelector<HTMLInputElement>(".file-path-bar input")?.focus();
  };
  const chooseFile = async () => {
    if (choosingFileRef.current) return;
    if (!onChooseFile) {
      focusPath();
      return;
    }
    const visit = fileVisitRef.current;
    const owner = fileEditOwnerRef.current;
    const pathAtOpen = activePathRef.current;
    const stillHere = () =>
      mountedRef.current && visibleRef.current && fileVisitRef.current === visit &&
      fileEditOwnerRef.current === owner && activePathRef.current === pathAtOpen;
    choosingFileRef.current = true;
    setChoosingFile(true);
    setChooserUnavailable(false);
    let selected: string | null | undefined;
    try {
      selected = await onChooseFile();
    } catch {
      selected = undefined;
    } finally {
      choosingFileRef.current = false;
      if (mountedRef.current) setChoosingFile(false);
    }
    if (!stillHere() || selected === null) return;
    if (selected && isAbsolutePath(selected)) {
      handleOpenPath(selected);
    } else {
      setChooserUnavailable(true);
      focusPath();
    }
  };

  const createElsewhere = onCreateFile && onOpenPath ? () => void createFile() : undefined;
  const createFile = async () => {
    if (!onCreateFile || !onOpenPath || choosingFileRef.current) return;
    const visit = fileVisitRef.current;
    const owner = fileEditOwnerRef.current;
    const previousPath = activePathRef.current;
    choosingFileRef.current = true;
    setChoosingFile(true);
    setCreateError(null);
    let result: LensCreateLocalFileResult;
    try {
      result = await onCreateFile();
    } catch {
      result = { status: "failed" };
    } finally {
      choosingFileRef.current = false;
      if (mountedRef.current) setChoosingFile(false);
    }
    if (!mountedRef.current || !visibleRef.current || fileVisitRef.current !== visit ||
        fileEditOwnerRef.current !== owner || activePathRef.current !== previousPath) return;
    if (result.status === "created") {
      handleOpenPath(result.path, true);
    } else if (result.status !== "cancelled") {
      setCreateError(result.status === "exists"
        ? "That file already exists. Choose a different name."
        : result.status === "unavailable"
          ? "The native file chooser is unavailable."
          : "Could not create the file. Check the folder and try again.");
    }
  };

  const handleOpenFileVersions = onOpenFileVersions
    ? (path: string) => {
        // Same-file version preview suspends the edit per C30; another file leaves it.
        if (isCurrentPath(path) || activeSavePending) {
          onOpenFileVersions(path);
          return;
        }
        const label = fileName(path);
        requestLeave({
          cancelReason: "switched-file",
          targetLabel: `opening versions of ${label}`,
          discardLabel: `Discard & open ${label}`,
          saveLabel: `Save & open ${label}`,
          run: () => onOpenFileVersions(path),
        });
      }
    : undefined;

  const focusEditor = useCallback(() => {
    if (!mountedRef.current || !(editingRef.current || directRef.current)) return;
    if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) {
      return;
    }
    const cmContent = viewerRef.current?.querySelector<HTMLElement>(".cm-content");
    if (cmContent && cmContent.isConnected) {
      cmContent.focus();
    }
  }, []);

  // Save is disabled while it writes and so loses the focus: the text takes it back.
  const wasSaving = useRef(false);
  useEffect(() => {
    if (bar && wasSaving.current && !activeSavePending && document.activeElement === document.body) focusEditor();
    wasSaving.current = activeSavePending;
  }, [activeSavePending, Boolean(bar), focusEditor]);

  const handleKeepEditing = () => {
    if (savingLeaveRef.current || savePendingRef.current) return;
    const leave = pendingLeaveRef.current;
    setPendingLeave(null);
    leave?.onCancel?.();
    focusEditor();
  };

  const handleCancelSave = () => {
    activeEditor.cancelSaveConfirmation();
    focusEditor();
  };

  const handleDiscardAndLeave = async () => {
    const leave = pendingLeaveRef.current;
    if (
      !leave ||
      savingLeaveRef.current ||
      savePendingRef.current ||
      openingRef.current ||
      validatingRef.current
    ) {
      return;
    }
    if (!leaveMatchesCurrent(leave) || attemptIdRef.current !== leave.attemptId) {
      setPendingLeave(null);
      return;
    }
    setPendingLeave(null);
    if (isBinarySeatedRef.current) {
      await binaryEditing.discard();
      if (!leaveMatchesCurrent(leave)) return;
    } else if (isPdfRef.current) {
      pdfEditing.cancel();
    } else {
      fileEditing.cancel("discarded");
    }
    leave.run();
  };

  const handleSaveAndLeave = async () => {
    const leave = pendingLeaveRef.current;
    if (
      !leave ||
      savingLeaveRef.current ||
      savePendingRef.current ||
      openingRef.current ||
      validatingRef.current
    ) {
      return;
    }
    if (!leaveMatchesCurrent(leave) || attemptIdRef.current !== leave.attemptId) {
      setPendingLeave(null);
      return;
    }
    savingLeaveRef.current = true;
    let outcome: string;
    try {
      outcome = isBinarySeatedRef.current
        ? await binaryEditing.saveAndLeave()
        : isPdfRef.current
          ? await pdfEditing.saveAndConfirm()
        : await fileEditing.saveAndConfirm();
    } finally {
      savingLeaveRef.current = false;
    }
    // Re-check captured state after the await: never navigate on failure,
    // validation failure, unknown durability, or a stale visit/owner/prompt.
    if (pendingLeaveRef.current === leave) setPendingLeave(null);
    if (outcome !== "saved") return;
    if (!leaveMatchesCurrent(leave)) return;
    leave.run();
  };

  const editUnavailableByProps = isBinarySeated
    ? !canEditFile || !onBeginBinaryFileEdit || !onSaveBinaryFileEdit
    : isPdfFile
      ? !canEditFile
    : !canEditFile || !onSaveFile || !onOpenFileEdit;
  const anotherFilePending = Boolean(
    !isBinarySeated &&
      fileEditing.hasPendingEdit &&
      file &&
      fileEditing.pendingPath !== file.path,
  );
  const stubFile = !seatedEditor && isStubPreviewType(fileType);
  const binaryExceedsCap = Boolean(
    isBinarySeated &&
      seatedEditor &&
      file &&
      typeof file.size_bytes === "number" &&
      seatedEditor.maxEditBytes > 0 &&
      file.size_bytes > seatedEditor.maxEditBytes,
  );
  const binaryCapMiB = seatedEditor?.maxEditBytes
    ? Math.round(seatedEditor.maxEditBytes / (1024 * 1024))
    : 50;
  const binaryCapabilityBlocked = Boolean(
    isBinarySeated && !seatedCapability.editable,
  );
  let editBlockReason: string | null = null;
  if (versionPreview) {
    editBlockReason = "Earlier version — return to Current to edit";
  } else if (binaryExceedsCap) {
    editBlockReason = `File exceeds ${binaryCapMiB} MiB binary edit cap`;
  } else if (binaryCapabilityBlocked) {
    editBlockReason = seatedCapability.disabledReason ?? "Read-only file";
  } else if (pdfOversize) {
    editBlockReason = "File exceeds 50 MiB binary edit limit — open in default app to edit";
  } else if (editUnavailableByProps) {
    editBlockReason = loading ? "Loading file…" : "Editing is not available here";
  } else if (!isPdfFile && !isBinarySeated && file?.binary) {
    editBlockReason = "Binary file — only complete text files can be edited";
  } else if (!isPdfFile && !isBinarySeated && file?.truncated) {
    editBlockReason = "File is truncated (too large) — only complete text files can be edited";
  } else if (stubFile) {
    editBlockReason = "Preview-only file type";
  } else if (mixedBreaks) {
    editBlockReason = MIXED_LINE_ENDINGS_REASON;
  } else if (anotherFilePending) {
    editBlockReason = `Finish editing ${fileName(fileEditing.pendingPath ?? "another file")} first`;
  }
  const checks = useReadingChecks({
    file: markdownHere && !versionPreview ? file : null,
    reason: editBlockReason ?? (fileEditing.savePending ? "The file is being saved" : null),
    open: onOpenFileEdit,
    save: onSaveFile,
    refresh: onRefreshCleanPreview && ((shown) => onRefreshCleanPreview(shown, () => mountedRef.current)),
    unsaved: activeDirty ? { text: shownText, write: fileEditing.write } : null,
  });
  useLayoutEffect(() => setTicking(checks.pending), [checks.pending]);
  const editDisabled = Boolean(editBlockReason || !file || activeOpening || activeValidating);
  const staticReadOnlyReason = displayedFile && !activeEditing ? editBlockReason : null;
  const editTitle = activeEditing
    ? "Editing file"
    : editBlockReason ?? activeOpenError ?? (
      isBinarySeated ? `Edit ${seatedEditor?.title.toLowerCase() ?? "file"} (saves to the file on disk)`
        : isPdfFile ? "Edit PDF (highlight, annotate, fill forms, visual sign, page ops)"
        : fileEditWriter === "workspace" ? "Edit file (saves to the file on disk)" : "Edit file"
    );

  beginEditingRef.current = beginEditing;
  requestReadModeRef.current = requestReadMode;
  useEffect(() => {
    const pending = autoEditCreated.current;
    if (!pending) return;
    if (pending.owner !== (fileEditOwner ?? null) ||
        (pending.visit !== fileVisit && pending.path !== activePath) || error) {
      autoEditCreated.current = null;
      return;
    }
    if (loading || activePath !== pending.path || file?.path !== pending.path) return;
    autoEditCreated.current = null;
    if (visible && !editDisabled && !isBinarySeated && !isPdfFile && !activeEditing) {
      // A new file is ready to type in: the editor takes the focus from its button.
      if (bar) editModeButton.current?.focus();
      // In a Markdown file the edit begins with the first letter.
      beginEditingRef.current();
    }
  }, [activeEditing, activePath, editDisabled, error, file?.path, fileEditOwner,
    fileVisit, isBinarySeated, isPdfFile, loading, visible]);
  const resolvedPlacement =
    resolvedPreviewSide ??
    (previewPlacement === "pinned"
      ? "pinned"
      : previewPlacement === "left" || previewPlacement === "right"
        ? previewPlacement
        : activeChatSide === "left"
          ? "right"
          : "left");
  const placementControl = useMemo(
    () =>
      previewPlacement && onSelectPreviewPlacement ? (
        <PreviewPlacementMenu
          mode={previewPlacement}
          activeChatSide={activeChatSide}
          resolvedSide={resolvedPlacement}
          livePlacement={livePreviewPlacement}
          onSelect={onSelectPreviewPlacement}
        />
      ) : null,
    [
      activeChatSide,
      livePreviewPlacement,
      onSelectPreviewPlacement,
      previewPlacement,
      resolvedPlacement,
    ],
  );
  // The surface frame draws the file's own items in its row (surface header
  // revision 2): path crumb and name, the saved state, Find and Read | Edit. Outside a
  // frame the viewer keeps its own mode bar.
  const headerPath = displayedFile?.path ?? null;
  const headerEditing = activeEditing;
  const headerDirty = activeDirty;
  const [openFind, setOpenFind] = useState<(() => void) | null>(null);
  const onFindReady = useCallback((find: (() => void) | null) => setOpenFind(() => find), []);
  // Find works in the text: a table gives way to it.
  const [findNext, setFindNext] = useState(false);
  useEffect(() => {
    if (!findNext || !openFind) return;
    setFindNext(false);
    openFind();
  }, [findNext, openFind]);
  const findInText = showingTable ? () => {
    setFindNext(true);
    setActiveViewMode("source");
  } : openFind;
  const onExportPdfAction = useMemo(
    () => (exportPdfHandler ? () => void exportPdfHandler() : null),
    [exportPdfHandler],
  );
  const onSeatedOpenDefaultAction = useMemo(
    () => (seatedEditor && onOpenDefault && displayedFile ? () => void onOpenDefault(displayedFile.path) : null),
    [displayedFile, onOpenDefault, seatedEditor],
  );
  const onFrameOpenDefaultAction = useMemo(
    () => (onOpenDefault && displayedFile ? () => void onOpenDefault(displayedFile.path) : null),
    [displayedFile, onOpenDefault],
  );
  const onOpenInMockupsAction = useMemo(
    () => (displayedFile && fileType === "html" ? () => void openMockupInPane(displayedFile.path) : null),
    [displayedFile, fileType],
  );
  const onCopyPathAction = useMemo(
    () =>
      displayedFile
        ? () => {
            void navigator.clipboard?.writeText(displayedFile.path);
          }
        : null,
    [displayedFile],
  );
  const placementOptions = useMemo(
    () =>
      previewPlacement && onSelectPreviewPlacement
        ? [
            {
              id: "auto",
              label: resolvedPlacement === "left" ? "Left · Auto" : "Right · Auto",
              selected: previewPlacement === "auto",
              onSelect: () => onSelectPreviewPlacement("auto"),
            },
            {
              id: "left",
              label: "Dock left",
              selected: previewPlacement === "left",
              onSelect: () => onSelectPreviewPlacement("left"),
            },
            {
              id: "right",
              label: "Dock right",
              selected: previewPlacement === "right",
              onSelect: () => onSelectPreviewPlacement("right"),
            },
            {
              id: "pinned",
              label: "Pin preview",
              selected: previewPlacement === "pinned",
              onSelect: () => onSelectPreviewPlacement("pinned"),
            },
          ]
        : undefined,
    [onSelectPreviewPlacement, previewPlacement, resolvedPlacement],
  );
  // In the Files rail the pane stays "Files"; the file is its sub-tab and its
  // path and owner live in the hover strip (files-v5a), not the frame row.
  const inFilesRail = Boolean(filesRail);
  const frameDecl = useMemo<SurfaceHeaderDeclaration | null>(
    () =>
      headerPath
        ? withoutIdentityInFilesRail(inFilesRail, fileFrameDeclaration({
            path: headerPath,
            editing: headerEditing,
            dirty: headerDirty,
            findAvailable: openFind !== null,
            ownerControl: versionPreview || inFilesRail ? null : ownerControl,
            unifiedEditor: isPdfFile,
            placementOptions,
            onCopyPath: onCopyPathAction,
            onExportPdf: onExportPdfAction,
            onOpenDefault: onFrameOpenDefaultAction,
            onOpenInMockups: onOpenInMockupsAction,
            onFind: () => openFind?.(),
          }))
        : null,
    [
      headerDirty,
      headerEditing,
      headerPath,
      isPdfFile,
      onCopyPathAction,
      onExportPdfAction,
      onFrameOpenDefaultAction,
      onOpenInMockupsAction,
      openFind,
      ownerControl,
      placementOptions,
      versionPreview,
      inFilesRail,
    ],
  );
  const wholeScreenActive = useWholeScreenActive();
  const barDecl = useMemo<SurfaceHeaderDeclaration>(() => {
    if (!headerPath) return TWO_SIZES;
    if (!wholeScreenActive) return { ...TWO_SIZES, link: headerPath };
    const segments = headerPath.split(/[\\/]/).filter(Boolean);
    const title = segments.pop() ?? headerPath;
    const crumb = segments.length ? segments.slice(-3).join(" / ") : undefined;
    return {
      ...TWO_SIZES,
      identity: { title, ...(crumb ? { crumb } : {}) },
      link: headerPath,
    };
  }, [headerPath, wholeScreenActive]);
  const hasFrameHeader = useSurfaceHeader(bar ? barDecl : visible && !closeDrawer ? frameDecl : null);

  const inlineMode = Boolean(filesRail && hasFrameHeader && !closeDrawer);
  const [toolsHost, setToolsHost] = useState<HTMLDivElement | null>(null);
  // The editor owns its trigger. Only placement crosses the contribution boundary.
  const EditorTools = useMemo(() => toolsHost && (inlineMode || bar)
    ? function FileEditorTools({ children }: { children: ReactNode }) {
        return createPortal(children, toolsHost);
      }
    : undefined, [inlineMode, Boolean(bar), toolsHost]);

  let mainContent: ReactNode;
  let status: ReactNode = null;

  const TextEditor = (way ? MarkdownEditor : CodeMirrorViewer) as typeof MarkdownEditor;
  if (loading) {
    mainContent = (
      <div role="status" aria-busy="true" aria-label="Loading file" className="lens-skeleton-doc">
        <Skeleton width="40%" height={14} />
        <Skeleton width="80%" height={10} />
        <Skeleton width="65%" height={10} />
        <Skeleton width="72%" height={10} />
      </div>
    );
  } else if (error) {
    // A failed read says so and offers the same read again (never a spinner).
    const retryPath = activePath;
    mainContent = (
      <EmptyState className="file-preview-error" title="Could not open file" body={error}>
        {retryPath && onOpenPath ? (
          <Button
            className="file-preview-retry"
            onClick={() => onOpenPath(retryPath)}
            size="xs"
            variant="secondary"
          >
            Try again
          </Button>
        ) : null}
      </EmptyState>
    );
  } else if (versionPreview && !versionPreview.result.exists) {
    mainContent = (
      <EmptyState
        title="File did not exist"
        body="This file was absent at the selected point in its history."
      />
    );
    status = (
      <FilePreviewStatus
        file={displayedFile}
        fileType={fileType}
        cursor={showingPreview ? null : cursorPosition}
        editing={activeEditing}
        override={seatedEditor ? seatedStatus : null}
      />
    );
  } else if (versionPreview?.result.binary) {
    mainContent = (
      <EmptyState
        title="Binary version"
        body="This earlier binary version can be restored, but not previewed here."
      />
    );
    status = (
      <FilePreviewStatus
        file={displayedFile}
        fileType={fileType}
        cursor={showingPreview ? null : cursorPosition}
        editing={activeEditing}
        override={seatedEditor ? seatedStatus : null}
      />
    );
  } else if (versionPreview && versionCompare && file) {
    mainContent = (
      <FileVersionCompare current={file} historical={versionPreview.file} />
    );
    status = <FilePreviewStatus file={versionPreview.file} />;
  } else if (displayedFile) {
    const SeatedEditorComponent = seatedEditor?.Component ?? null;
    mainContent =
      reviewing && renderReview && reviewKind ? (
        <ReviewFileDraftContext.Provider value={reviewDraftStore}>
          <ReviewNoteDraftContext.Provider value={noteDraftStore}>
            {renderReview(displayedFile, reviewKind, bar ? (tools) => <ReviewDock tools={tools} onLook={toggleReview} /> : undefined)}
          </ReviewNoteDraftContext.Provider>
        </ReviewFileDraftContext.Provider>
      ) : SeatedEditorComponent ? (
        <div className="file-seated-editor-host" data-seated-editor={seatedEditor?.id}>
          <SeatedEditorComponent
            EditorTools={EditorTools}
            file={displayedFile}
            cwd={cwd ?? projectRoot ?? undefined}
            visitId={fileEditOwner ?? ""}
            mode={binaryEditing.editing ? "edit" : "read"}
            dirty={binaryEditing.dirty}
            saving={
              binaryEditing.savePending ||
              binaryEditing.validating ||
              binaryEditing.confirmingSave
            }
            binarySession={binaryEditing.binarySession}
            onDirtyChange={binaryEditing.handleDirtyChange}
            onValidationErrorChange={binaryEditing.handleValidationErrorChange}
            onEditCapabilityChange={handleEditCapabilityChange}
            onStatusChange={handleStatusChange}
            registerBeforeSaveValidate={binaryEditing.registerBeforeSaveValidate}
            registerDiscardHandler={binaryEditing.registerDiscardHandler}
            registerExportPdfHandler={handleRegisterExportPdf}
            onOpenDefault={handleSeatedOpenDefault}
            onRequestModeChange={handleSeatedRequestModeChange}
          />
        </div>
      ) : fileType === "pdf" ? (
        <Suspense fallback={<LoadingPlaceholder className="code-editor-loading" label="Opening PDF…" />}>
        <PdfFileViewer
          EditorTools={EditorTools}
          docked={Boolean(bar)}
          surfaceId={surfaceId}
          sessionId={sessionId}
          file={displayedFile}
          fileVisit={fileVisit}
          projectRoot={projectRoot}
          projectId={projectId}
          standaloneAgent={versionPreview ? undefined : standaloneAgent}
          requestedThreadFocus={versionPreview ? null : requestedThreadFocus}
          editable={Boolean(canEditFile && !versionPreview && !pdfOversize)}
          editSessionReady={pdfEditing.editing}
          onEnsureEditReady={pdfEditing.ensureReady}
          onSavePdf={pdfEditing.saveDirectly}
          saving={pdfEditing.savePending}
          hasDigitalSignature={pdfEditing.hasDigitalSignature}
          needsSignedWriteConsent={pdfEditing.needsSignedWriteConsent}
          sigWarningDismissed={!pdfEditing.needsSignedWriteConsent}
          suppressSigWarning={
            !pdfEditing.signedDecisionRequired &&
            (pdfEditing.confirmingSave || Boolean(pendingLeave))
          }
          onDismissSigWarning={pdfEditing.grantSignedWriteConsent}
          onDiscardEdits={() => pdfEditing.cancel("discarded")}
          onSaveCopy={() => void pdfEditing.saveCopy()}
          onRegisterBridge={pdfEditing.registerBridge}
          onDirtyChange={pdfEditing.reportDirty}
          onDigitalSignatureDetected={pdfEditing.reportDigitalSignature}
          onFindReady={onFindReady}
          onOpenDefault={onOpenDefault ? (p) => void onOpenDefault(p) : undefined}
          onComments={setPdfComments}
        />
        </Suspense>
      ) : fileType === "image" ? (
        <ImageFileViewer file={displayedFile} dock={bar ? { onNote: reviewAvailable ? toggleReview : undefined } : undefined} />
      ) : fileType === "video" ? (
        <VideoFileViewer key={displayedFile.path} file={displayedFile} onOpenDefault={onOpenDefault ? () => void onOpenDefault(displayedFile.path) : undefined} />
      ) : isStubPreviewType(fileType) ? (
        <RoutedPreviewStub fileType={fileType} />
      ) : showingPreview ? (
        fileType === "html" && htmlPreviewPlan ? (
          bar ? (
            <div className="file-page-stage" data-phone-width={pageAsPhone ? "" : undefined}>
              <HtmlFilePreview plan={htmlPreviewPlan} path={displayedFile.path} projectRoot={projectRoot} />
              <PageDock phone={pageAsPhone} onPhone={setPageAsPhone} onNote={reviewAvailable ? toggleReview : undefined} />
            </div>
          ) : (
          <HtmlFilePreview
            plan={htmlPreviewPlan}
            path={displayedFile.path}
            projectRoot={projectRoot}
          />
          )
        ) : (
          <ReadingChecksContext.Provider value={markdownHere && !versionPreview ? checks : null}>
          <ReadingTablesContext.Provider value={markdownHere ? tablesRead : null}>
          <MarkdownFilePreview
            contents={way ? shownText : displayedFile.contents}
            contentHash={displayedFile.content_hash}
            documentPath={displayedFile.path}
            projectRoot={projectRoot}
            comments={
              !versionPreview && fileComments?.path === displayedFile.path && !(way && activeDirty) ? fileComments : null
            }
          />
          </ReadingTablesContext.Provider>
          </ReadingChecksContext.Provider>
        )
      ) : showingTable && table ? (
        <TableView
          key={displayedFile.path}
          name={fileName(displayedFile.path)}
          table={table}
          compact={!bar?.pane.wide}
          onChange={editorWritable ? (next) => fileEditing.setDraft(changeTable(next)) : undefined}
          onUndoReady={onUndoReady}
          onFind={findInText ?? undefined}
          focusFrom={editModeButton}
          comments={lineComments?.threads.filter((thread) => thread.state === "open")}
          onComment={codeLineComments.onLineRangeComment && !sourceBlock ? (lines) => codeLineComments.onLineRangeComment?.(lines) : undefined}
          showLine={tableLine}
        />
      ) : (
        <Suspense
          fallback={
            <LoadingPlaceholder
              className="code-editor-loading"
              label="Loading editor..."
            />
          }
        >
          <TextEditor
            inPlace={way === "write"}
            doors={doors}
            takeFocus={takeFocus.path === displayedFile.path ? takeFocus.count : 0}
            freshHistory={way ? discards : 0}
            seat={way ? seat : undefined}
            contents={way ? withoutBom(shownText) : shownText}
            editable={fileEditing.editing || direct}
            focusFrom={editModeButton}
            focusLine={
              !versionPreview &&
              effectiveLineFocus &&
              effectiveLineFocus.path === displayedFile.path &&
              effectiveLineFocus.nonce !== lineReached
                ? { line: effectiveLineFocus.line, nonce: effectiveLineFocus.nonce }
                : null
            }
            savePending={fileEditing.savePending && !direct}
            onCursorChange={setCursorPosition}
            onFindReady={onFindReady}
            onUndoReady={onUndoReady}
            dirty={activeDirty}
            onChange={direct ? fileEditing.write : editorWritable ? fileEditing.setDraft : undefined}
            onClose={(force) => {
              if (fileEditing.opening || fileEditing.savePending) return;
              if (force) {
                fileEditing.dropTyped();
                fileEditing.cancel("discarded");
                onCloseFile(displayedFile.path);
              } else handleCloseFile(displayedFile.path);
            }}
            onVimWrite={async (contents, closeAfter) => {
              if (direct) {
                const outcome = activeDirty ? await fileEditing.saveWritten(contents) : "saved";
                if (outcome === "saved" && closeAfter) onCloseFile(displayedFile.path);
                return;
              }
              if (!editorWritable || fileEditing.opening) return;
              if (!fileEditing.dirty && contents === fileEditing.draft) {
                if (closeAfter) handleCloseFile(displayedFile.path);
                return;
              }
              const outcome = await fileEditing.saveAndConfirm(contents, !closeAfter);
              if (outcome === "saved" && closeAfter) onCloseFile(displayedFile.path);
            }}
            onSave={editorWritable || direct ? savePressed : undefined}
            path={displayedFile.path}
            {...(way === "write" ? {} : codeLineComments)}
          />
        </Suspense>
      );
    status = (
      <FilePreviewStatus
        file={displayedFile}
        fileType={fileType}
        cursor={showingPreview ? null : cursorPosition}
        editing={activeEditing}
        override={seatedEditor ? seatedStatus : null}
      />
    );
  } else if (bar) {
    mainContent = (
      <FilesStart
        onOpenPath={bar.onOpenPath}
        onFind={bar.onFind}
        onNew={bar.onNew ? () => bar.onNew?.(createElsewhere) : undefined}
        upload={bar.upload}
        problem={chooserUnavailable ? "The file chooser is unavailable. Type the full path above." : null}
      />
    );
  } else {
    mainContent = (
      <div className="file-empty-workspace">
        <EmptyState
          className="file-empty-open"
          title="Open a file"
          body="Choose a file or enter its full path above."
        >
          {onOpenPath ? (
            <Button type="button" size="sm" disabled={choosingFile} onClick={() => void chooseFile()}>
              {onChooseFile ? "Open file" : "Enter file path"}
            </Button>
          ) : null}
          {chooserUnavailable ? (
            <span role="status">File chooser unavailable. Enter the full path above.</span>
          ) : null}
        </EmptyState>
      </div>
    );
  }

  const hasFileActions = reviewAvailable || hasPreviewMode || (!versionPreview && file && (
    onToggleComments || (onOpenFileVersions && hasFileVersions?.(file.path)) ||
    (fileComments?.path === file.path && fileComments.marks.length > 0)
  ));
  const compactTools =
    !loading && !error && displayedFile && hasFileActions ? (
      <div className="file-toolbar-inline-tools">
        {reviewAvailable ? (
          <button
            type="button"
            className="file-mode-option file-review-toggle"
            aria-label={reviewLabel}
            aria-pressed={reviewing}
            title={reviewLabel}
            onClick={() =>
              setReviewOpenByPath((current) => ({
                ...current,
                [displayedFile.path]: !reviewing,
              }))
            }
          >
            <MessageSquareDashed className="file-mode-glyph" aria-hidden="true" />
            {reviewKind === "html" ? reviewLabel : null}
          </button>
        ) : null}
        {!versionPreview && file && onOpenFileVersions && hasFileVersions?.(file.path) ? (
          <button
            type="button"
            className="file-mode-option file-versions-toggle"
            aria-pressed={versionHistoryOpen}
            aria-label="File versions"
            onClick={() => onOpenFileVersions(file.path)}
            title="File versions"
          >
            <History className="file-mode-glyph" aria-hidden="true" />
            <span>Versions</span>
          </button>
        ) : null}
        {!versionPreview && file && onToggleComments ? (
          <button
            type="button"
            className="file-mode-option file-comments-toggle"
            aria-pressed={commentsOpen}
            aria-label={commentCount > 0 ? `Comments (${commentCount})` : "Comments"}
            onClick={onToggleComments}
            title={commentsOpen ? "Hide comments" : "Show comments"}
          >
            <MessageSquare className="file-mode-glyph" aria-hidden="true" />
            <span>Comments</span>
            {commentCount > 0 ? (
              <span className="file-comments-count">{commentCount}</span>
            ) : null}
          </button>
        ) : null}
        {!versionPreview && file && fileComments?.path === file.path && fileComments.marks.length > 0 ? (
          <IconButton
            aria-label="Changes to this commented file"
            className="file-comments-changes-toggle"
            onClick={() => fileComments.onFocus({ kind: "changes", path: file.path })}
            title="Changes to this commented file"
            type="button"
            variant="ghost"
          >
            <History className="file-preview-mode-glyph" />
          </IconButton>
        ) : null}
        {hasPreviewMode ? (
          <div className="file-mode-switch" role="group" aria-label="View format">
            <button
              type="button"
              className="file-mode-option file-preview-mode-toggle"
              aria-pressed={showingPreview && !reviewing}
              aria-label={showingPreview ? "Preview" : "Switch to preview"}
              disabled={fileEditing.editing && (fileEditing.savePending || fileEditing.opening)}
              onClick={requestPreviewView}
              title={showingPreview ? "Previewing rendered file" : "Switch to preview"}
            >
              <FileText className="file-mode-glyph" aria-hidden="true" />
              <span>Preview</span>
            </button>
            <button
              type="button"
              className="file-mode-option file-preview-mode-toggle"
              aria-pressed={!showingPreview}
              aria-label={showingPreview ? "Switch to source view" : "Source view"}
              onClick={requestSourceView}
              title={showingPreview ? "Switch to source view" : "Viewing source"}
            >
              <Code2 className="file-mode-glyph" aria-hidden="true" />
              <span>Source</span>
            </button>
          </div>
        ) : null}
      </div>
    ) : null;

  // A strip under the bar only when there is something to answer or to read.
  const needsAnswer = Boolean(
    pendingLeave || activeConfirmingSave || activeError || (isBinarySeated && binaryEditing.validationError) ||
    (!isPdfFile && !isBinarySeated && fileEditing.canChooseWorkspaceSave),
  );
  const modeSwitch = !isPdfFile ? (
    <div className="file-mode-switch" role="group" aria-label="File mode" data-no-drag="">
      <button
        type="button"
        className="file-mode-option"
        aria-pressed={!activeEditing}
        aria-label="Read mode"
        disabled={activeEditing && (activeSavePending || activeOpening || activeValidating)}
        onClick={requestReadMode}
        title={activeEditing ? "Switch to Read mode" : "Reading file"}
      >
        <BookOpen className="file-mode-glyph" aria-hidden="true" />
        <span>Read</span>
      </button>
      <button
        type="button"
        ref={editModeButton}
        className="file-mode-option file-preview-edit-toggle"
        aria-pressed={activeEditing}
        aria-busy={activeOpening}
        aria-label="Edit file"
        disabled={!activeEditing && editDisabled && !activeOpening}
        aria-disabled={!activeEditing && editDisabled ? true : undefined}
        onClick={!activeEditing && !editDisabled ? beginEditing : undefined}
        title={editTitle}
      >
        <Pencil className="file-mode-glyph" aria-hidden="true" />
        <span>{activeOpening && !activeEditing ? "Opening…" : "Edit"}</span>
      </button>
    </div>
  ) : null;
  const showAddressBar = !closeDrawer && !inFilesRail && (!hasFrameHeader || newFileTabActive || !displayedFile);
  const showHoverAddressBar =
    !closeDrawer && !inFilesRail && hasFrameHeader && !newFileTabActive && Boolean(displayedFile);
  const paneAddressBarRevealed = showHoverAddressBar && (paneHeadHovered || frameRowHovered || panePathFocused);

  useEffect(() => {
    if (!showHoverAddressBar || !visible) {
      setPaneHeadHovered(false);
      setFrameRowHovered(false);
      setPanePathFocused(false);
    }
  }, [showHoverAddressBar, visible]);

  // Hovering the enclosing pane header row also reveals the Files address bar,
  // and Ctrl/Cmd+L from anywhere in the visible Files pane (or its frame header) jumps to it.
  useEffect(() => {
    if (!visible || bar) return;
    const viewer = viewerRef.current;
    if (!viewer) return;
    const frame = viewer.closest<HTMLElement>(".lens-surface-frame");
    const frameRow = showHoverAddressBar
      ? frame?.querySelector<HTMLElement>(":scope > .lens-surface-frame-row") ?? null
      : null;
    const onFrameRowEnter = () => setFrameRowHovered(true);
    const onFrameRowLeave = () => setFrameRowHovered(false);
    frameRow?.addEventListener("mouseenter", onFrameRowEnter);
    frameRow?.addEventListener("mouseleave", onFrameRowLeave);

    const keyScope = frame ?? viewer;
    const onScopeKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "l"
      ) {
        return;
      }
      const input = viewer.querySelector<HTMLInputElement>(".file-path-bar input");
      if (input) {
        event.preventDefault();
        setPanePathFocused(true);
        input.focus();
        input.select();
      } else if (closeDrawer) {
        event.preventDefault();
        setOptionsOpen(true);
      }
    };
    keyScope.addEventListener("keydown", onScopeKeyDown);

    return () => {
      frameRow?.removeEventListener("mouseenter", onFrameRowEnter);
      frameRow?.removeEventListener("mouseleave", onFrameRowLeave);
      keyScope.removeEventListener("keydown", onScopeKeyDown);
    };
  }, [Boolean(bar), closeDrawer, showHoverAddressBar, visible]);

  // The bar's keys work from anywhere in the pane and its frame.
  const barKeys = useRef<{ path(): void; find(): void; rename(): boolean; walk: PaneWalk } | null>(null);
  barKeys.current = bar ? {
    path: () => (activePath && !newFileTabActive ? setEditingPath(true) : bar.onFind()),
    find: bar.onFind,
    walk: browsingBlocked ? NO_WALK : bar.walk,
    rename: () => {
      if (!activePath || !renameFile || browsingBlocked) return false;
      renameFile(activePath);
      return true;
    },
  } : null;
  useEffect(() => {
    if (!visible || !bar) return;
    const viewer = viewerRef.current;
    const scope = viewer?.closest<HTMLElement>(".lens-surface-frame") ?? viewer;
    if (!scope) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const keys = barKeys.current;
      if (!keys || event.defaultPrevented || event.isComposing || event.shiftKey) return;
      const command = event.ctrlKey || event.metaKey;
      if (walkByKey(event, keys.walk) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (command && key === "l") keys.path();
      else if (command && key === "p") keys.find();
      else if (command || event.key !== "F2" || (event.target as Element).closest?.("input, textarea") || !keys.rename()) return;
      event.preventDefault();
    };
    scope.addEventListener("keydown", onKeyDown);
    return () => scope.removeEventListener("keydown", onKeyDown);
  }, [Boolean(bar), visible]);
  const railBrowsing = Boolean(filesRail?.browsing);
  const pathStripPath = filesRail
    ? railBrowsing ? filesRail.folderPath ?? "" : activePath ?? file?.path ?? ""
    : "";
  const drawerPath = (railBrowsing ? filesRail?.folderPath : activePath ?? file?.path) ?? "";
  const unsavedPaths = useMemo(() => {
    const paths = new Set<string>();
    if (activeDirty && file) paths.add(file.path);
    if (fileEditing.hasPendingEdit && fileEditing.pendingPath && fileEditing.pendingPath !== file?.path) {
      paths.add(fileEditing.pendingPath);
    }
    return paths;
  }, [activeDirty, file, fileEditing.hasPendingEdit, fileEditing.pendingPath]);
  const openFiles: OpenFiles = {
    paths: openPaths,
    activePath: newFileTabActive ? null : activePath,
    unsaved: unsavedPaths,
    pinned: previewPlacement === "pinned",
    busy: choosingFile || activeSavePending || Boolean(pendingLeave),
    select: handleSelectFile,
    close: handleCloseFile,
    release: (path, _action, run) => {
      const name = fileName(path);
      if (isCurrentPath(path)) {
        requestLeave({
          cancelReason: "renamed-file",
          targetLabel: `renaming ${name}`,
          discardLabel: "Discard & rename",
          saveLabel: "Save & rename",
          run,
        });
      } else if (unsavedPaths.has(path)) setCreateError(`${name} has unsaved changes. Save or discard them first.`);
      else run();
    },
    openCreated: (path) => handleOpenPath(path, true),
    choose: bar && onChooseFile && !bar.upload ? () => void chooseFile() : undefined,
    createElsewhere,
  };
  const renameFile = bar?.onRename
    ? (path: string) => openFiles.release(path, "rename", () => bar.onRename?.(path))
    : undefined;
  const chosen = (run: () => void) => () => {
    setMenuOpen(false);
    run();
  };
  const barEdit: EditStep | null = !displayedFile || loading || error || versionPreview || (isPdfFile && !activeDirty) ||
    ((fileType === "image" || fileType === "video") && !seatedEditor) ? null : {
    editing: activeEditing,
    dirty: activeDirty,
    opening: activeOpening,
    saving: activeSavePending || activeValidating,
    asking: activeConfirmingSave,
    disabled: editDisabled,
    title: editTitle,
    readOnly: staticReadOnlyReason,
    chosenBeside: way !== null,
    direct: direct || (markdownHere && activeDirty),
    onEdit: beginEditing,
    onDone: requestReadMode,
    onSave: () => savePressed(),
    onDiscard: discardEdits,
  };
  const barComments = displayedFile && !versionPreview && !loading && !error
    ? isPdfFile ? pdfComments && { label: "Comments", ...pdfComments } : reviewAvailable
      ? { label: reviewLabel, count: 0, shown: reviewing, toggle: toggleReview }
      : file && onToggleComments
        ? {
            // The column may stand open from another file: while writing, a press leads to where one can comment.
            label: "Comments", count: commentCount, shown: commentsOpen && way !== "write",
            toggle: way === "write" || (way === "read" && !commentsOpen)
              ? () => leadToComments(commentsOpen ? () => undefined : onToggleComments)
              : onToggleComments,
          }
        : null
    : null;
  // Send stays in sight as long as a comment waits: under the comments, or above the file while they are shut.
  const sendBar = !loading && !error && !versionPreview && displayedFile ? ownershipBar : null;
  const barMenu = bar ? (
    <>
      {activeDirty ? (
        <>
          <MenuRow onSelect={chosen(discardEdits)} disabled={activeSavePending || activeValidating}>Discard the changes</MenuRow>
          {!isPdfFile && !isBinarySeated && editorUndoRef.current ? (
            <MenuRow onSelect={() => editorUndoRef.current?.undo()} note="Ctrl Z">Undo the last change</MenuRow>
          ) : null}
          <hr />
        </>
      ) : null}
      {displayedFile && !loading && !error ? (
        <>
          {way ? (
            <MenuRow onSelect={chosen(() => turnTo(way !== "text" ? "text" : markdownWritable ? "write" : "read"))}
              disabled={fileEditing.savePending} note={way === "write" ? WAY_KEYS : null}>
              {way === "text" ? "Back to the page" : markdownWritable ? "Edit as plain text" : "Show as plain text"}
            </MenuRow>
          ) : null}
          {hasPreviewMode && !way ? showingPreview && !reviewing
            ? <MenuRow onSelect={chosen(requestSourceView)}>Show the text</MenuRow>
            : <MenuRow onSelect={chosen(requestPreviewView)} disabled={fileEditing.savePending || fileEditing.opening}>Show the page</MenuRow>
            : null}
          {tableFile ? (
            <MenuRow onSelect={chosen(() => setActiveViewMode(showingTable ? "source" : "preview"))} disabled={!table}
              title={table ? undefined : tableProblem ?? "The file is too large for a table."}>
              {showingTable ? "Show the text" : "Show the table"}
            </MenuRow>
          ) : null}
          {barComments && !bar.pane.wide ? (
            <MenuRow onSelect={chosen(barComments.toggle)} pressed={barComments.shown} note={barComments.count || ""}>{barComments.label}</MenuRow>
          ) : null}
          {!versionPreview && file && fileComments?.path === file.path && fileComments.marks.length > 0 ? (
            <MenuRow onSelect={chosen(() => fileComments.onFocus({ kind: "changes", path: file.path }))}>Changes to this commented file</MenuRow>
          ) : null}
          {!versionPreview && file && onOpenFileVersions && hasFileVersions?.(file.path) ? (
            <MenuRow onSelect={chosen(() => onOpenFileVersions(file.path))} pressed={versionHistoryOpen}>Earlier versions</MenuRow>
          ) : null}
          <MenuRow onSelect={chosen(() => findInText?.())} disabled={!findInText} note="Ctrl F"
            title={findInText ? undefined : "Find works in the text of a file"}>Find in the file</MenuRow>
          <hr />
        </>
      ) : null}
      {activePath && renameFile ? (
        <MenuRow onSelect={chosen(() => renameFile(activePath))} disabled={browsingBlocked} note="F2">Rename</MenuRow>
      ) : null}
      <MenuRow onSelect={chosen(() => barKeys.current?.path())} note="Ctrl L">Full path</MenuRow>
      {activePath ? (
        <>
          <MenuRow onSelect={chosen(() => void navigator.clipboard?.writeText(activePath).catch(() => undefined))}>Copy the path</MenuRow>
          <MenuRow onSelect={chosen(filesRail.onUp)} disabled={browsingBlocked}>Show in the list</MenuRow>
          {onOpenDefault ? <MenuRow onSelect={chosen(() => void onOpenDefault(activePath))}>Open in another program</MenuRow> : null}
        </>
      ) : null}
      {onOpenInMockupsAction ? <MenuRow onSelect={chosen(onOpenInMockupsAction)}>Open in Mock-ups</MenuRow> : null}
      {onExportPdfAction ? <MenuRow onSelect={chosen(onExportPdfAction)}>Export as PDF</MenuRow> : null}
      {createElsewhere ? (
        <MenuRow onSelect={chosen(createElsewhere)} disabled={openFiles.busy}>New file in another folder…</MenuRow>
      ) : null}
      {displayedFile && !versionPreview && ownerControl ? (
        <><hr /><div className="files-menu-owner"><span>Owner</span>{ownerControl}</div></>
      ) : null}
      {activePath && syncedPaths?.has(activePath) && onRemoveFromContext ? (
        <MenuRow onSelect={chosen(() => void onRemoveFromContext(activePath))}>Remove from the agent's files</MenuRow>
      ) : null}
      {placementOptions ? (
        <>
          <hr />
          <div className="files-menu-choice" role="radiogroup" aria-label="Where files open">
            <span>Where files open</span>
            {placementOptions.map((option) => (
              <button key={option.id} type="button" role="radio" aria-checked={option.selected} aria-label={option.label}
                title={option.label} onClick={option.onSelect}>{PLACEMENT_WORDS[option.id] ?? option.label}</button>
            ))}
          </div>
        </>
      ) : null}
      {activePath ? (
        <><hr /><MenuRow onSelect={chosen(() => handleCloseFile(activePath))} note="Ctrl W">Close the file</MenuRow></>
      ) : null}
      {displayedFile && !loading && !error ? (
        <p>
          {displayedFile.binary ? null : `${displayedFile.lines} lines, ${displayedFile.tokens} tokens. `}
          {displayedFile.truncated ? "Only the beginning is shown. " : null}
          {cursorPosition && !showingPreview && !showingTable ? `Line ${cursorPosition.line}, column ${cursorPosition.column}. ` : null}
          {activeEditing && !isPdfFile
            ? !isBinarySeated && fileEditing.writer === "session" ? "Saves through this chat." : "Saves to the file on disk."
            : staticReadOnlyReason ? `Read-only: ${staticReadOnlyReason}` : null}
        </p>
      ) : null}
    </>
  ) : null;
  const fileTabs = bar ? null : (
      <OpenFileTabs
        compact={Boolean(closeDrawer)}
        paths={openPaths}
        activePath={railBrowsing ? null : activePath}
        filesRail={filesRail}
        pinned={previewPlacement === "pinned"}
        treeOpen={treeOpen}
        onBrowseFiles={onBrowseFiles}
        browsingBlocked={browsingBlocked}
        onToggleTree={onToggleTree}
        onSelectFile={handleSelectFile}
        onCloseFile={handleCloseFile}
        onCreateFile={onCreateFile && onOpenPath ? () => void createFile() : undefined}
        creatingFileDisabled={choosingFile || activeSavePending || Boolean(pendingLeave)}
        onNewTab={handleNewTab}
        syncedPaths={syncedPaths}
        readingPaths={readingPaths}
        onRemoveFromContext={onRemoveFromContext}
        hasFileVersions={hasFileVersions}
        onPrefetchFileVersions={onPrefetchFileVersions}
        onOpenFileVersions={handleOpenFileVersions}
        trailingTools={inlineMode && !railBrowsing ? (
          <>
            {!loading && !error && displayedFile ? modeSwitch : null}
            <div className="file-editor-trigger" ref={setToolsHost} />
            {compactTools ? <FileActions>{compactTools}</FileActions> : null}
          </>
        ) : hasFrameHeader ? compactTools : null}
      />
  );

  const outline = useMemo(
    () =>
      displayedFile &&
      !displayedFile.binary &&
      !isPdfFile &&
      !seatedEditor?.wholeScreen?.leftTab
        ? extractFileOutline(displayedFile.path, shownText)
        : null,
    [displayedFile, isPdfFile, seatedEditor?.wholeScreen?.leftTab, shownText],
  );
  // Follow the heading at the top of the Markdown reading/page view via
  // IntersectionObserver (no timers, no per-scroll-event listeners).
  // CodeMirror virtualizes and decorates only visible ranges, so keep a
  // MutationObserver syncing observed headings as the viewport updates and
  // match by source line (never by positional index on a partial DOM).
  useEffect(() => {
    if (
      !wholeScreenActive ||
      !markdownHere ||
      way === "text" ||
      !outline?.items.length ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const viewer = viewerRef.current;
    if (!viewer) return;

    const outlineItems = outline.items;
    const outlineLines = new Set(outlineItems.map((item) => item.line));
    const itemsByLabel = new Map<string, FileOutlineItem[]>();
    for (const item of outlineItems) {
      const list = itemsByLabel.get(item.label) ?? [];
      list.push(item);
      itemsByLabel.set(item.label, list);
    }

    const normalizeHeading = (el: HTMLElement) =>
      (el.textContent?.trim() ?? "").replace(/^#{1,6}\s+/, "");

    let activeRoot: HTMLElement | null = null;
    let isPreviewRoot = false;
    let io: IntersectionObserver | null = null;
    const observedLines = new Map<HTMLElement, number>();
    const visible = new Set<HTMLElement>();
    const passed = new Set<HTMLElement>();

    const recomputeActiveLine = () => {
      const ordered = [...observedLines.entries()].sort((a, b) => a[1] - b[1]);
      if (ordered.length === 0) return;
      for (const [el, line] of ordered) {
        if (visible.has(el)) {
          setActiveOutlineLine(line);
          return;
        }
      }
      for (let i = ordered.length - 1; i >= 0; i -= 1) {
        if (passed.has(ordered[i][0])) {
          setActiveOutlineLine(ordered[i][1]);
          return;
        }
      }
      // All mounted headings sit below the tracking band (for example,
      // CodeMirror unmounted the active heading above the viewport and
      // pre-rendered the next heading below it): keep the preceding outline
      // entry active until the next heading reaches the tracking band.
      const firstMountedLine = ordered[0][1];
      let preceding: number | null = null;
      for (const item of outlineItems) {
        if (item.line < firstMountedLine) preceding = item.line;
        else break;
      }
      setActiveOutlineLine(preceding ?? firstMountedLine);
    };

    const resolveHeadings = (
      root: HTMLElement,
      preview: boolean,
    ): Map<HTMLElement, number> => {
      const headings = [
        ...root.querySelectorAll<HTMLElement>(
          preview
            ? "h1, h2, h3, h4, h5, h6"
            : ".cm-line.lens-md-heading, .cm-line.lens-md-h1, .cm-line.lens-md-h2, .cm-line.lens-md-h3",
        ),
      ];
      const next = new Map<HTMLElement, number>();
      const seenByLabel = new Map<string, number>();
      headings.forEach((el, index) => {
        const rawSourceLine = el.getAttribute("data-source-line");
        if (rawSourceLine !== null) {
          const parsed = Number(rawSourceLine);
          if (Number.isInteger(parsed) && outlineLines.has(parsed)) {
            next.set(el, parsed);
            return;
          }
        }
        const label = normalizeHeading(el);
        const candidates = itemsByLabel.get(label);
        if (candidates && candidates.length === 1) {
          next.set(el, candidates[0].line);
          return;
        }
        if (preview && candidates && candidates.length > 1) {
          const occ = seenByLabel.get(label) ?? 0;
          seenByLabel.set(label, occ + 1);
          const match = candidates[occ];
          if (match) {
            next.set(el, match.line);
            return;
          }
        }
        if (preview && headings.length === outlineItems.length) {
          next.set(el, outlineItems[index].line);
        }
      });
      return next;
    };

    const sync = () => {
      const previewRoot = viewer.querySelector<HTMLElement>(".markdown-file-preview");
      const editorRoot = viewer.querySelector<HTMLElement>(".cm-editor.lens-md-written .cm-scroller");
      const root = previewRoot ?? editorRoot;
      const preview = Boolean(previewRoot);
      if (!root) return;

      if (root !== activeRoot || preview !== isPreviewRoot || !io) {
        io?.disconnect();
        observedLines.clear();
        visible.clear();
        passed.clear();
        activeRoot = root;
        isPreviewRoot = preview;
        io = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const el = entry.target as HTMLElement;
              if (!observedLines.has(el)) continue;
              const rootTop = entry.rootBounds?.top ?? 0;
              if (entry.isIntersecting) {
                visible.add(el);
                passed.delete(el);
              } else {
                visible.delete(el);
                if (entry.boundingClientRect.top <= rootTop + 1) {
                  passed.add(el);
                } else {
                  passed.delete(el);
                }
              }
            }
            recomputeActiveLine();
          },
          { root, rootMargin: "0px 0px -75% 0px", threshold: 0 },
        );
      }

      const current = resolveHeadings(root, preview);
      for (const el of [...observedLines.keys()]) {
        if (!current.has(el)) {
          io.unobserve(el);
          observedLines.delete(el);
          visible.delete(el);
          passed.delete(el);
        }
      }
      for (const [el, line] of current) {
        const had = observedLines.has(el);
        observedLines.set(el, line);
        if (!had) {
          io.observe(el);
        }
      }
    };

    sync();
    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(() => {
        sync();
      });
      mo.observe(viewer, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "data-source-line"],
      });
    }
    return () => {
      mo?.disconnect();
      io?.disconnect();
    };
  }, [displayedFile?.path, markdownHere, outline, way, wholeScreenActive]);
  const handleSelectOutlineItem = useCallback(
    (item: FileOutlineItem) => {
      setActiveOutlineLine(item.line);
      if (!displayedFile) return;
      if (markdownHere && way !== "text") {
        const container = viewerRef.current;
        if (container) {
          const byLine = container.querySelector<HTMLElement>(
            `[data-source-line="${item.line}"]`,
          );
          if (byLine) {
            byLine.scrollIntoView({ behavior: "smooth", block: "start" });
            return;
          }
          const headings = [
            ...container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
          ];
          const items = outline?.items ?? [];
          const outlineIndex = items.findIndex((entry) => entry.id === item.id);
          const sameLabelBefore =
            outlineIndex >= 0
              ? items
                  .slice(0, outlineIndex)
                  .filter((entry) => entry.label === item.label).length
              : 0;
          const matchingHeadings = headings.filter(
            (el) => el.textContent?.trim() === item.label,
          );
          const match =
            matchingHeadings[sameLabelBefore] ??
            (outlineIndex >= 0 ? headings[outlineIndex] : undefined) ??
            matchingHeadings[0];
          if (match) {
            match.scrollIntoView({ behavior: "smooth", block: "start" });
            return;
          }
        }
      }
      setOutlineLineFocus({
        path: displayedFile.path,
        line: item.line,
        nonce: Date.now(),
      });
    },
    [displayedFile, markdownHere, outline, way],
  );
  const canHostWholeScreenComments = Boolean(
    file && !isPdfFile && onToggleComments && !versionPreview && !loading && !error,
  );
  const prevCommentsPaneRef = useRef(false);
  useEffect(() => {
    if (!commentsRightHosted) {
      prevCommentsPaneRef.current = Boolean(commentsPane);
      return;
    }
    const hasPane = Boolean(commentsPane);
    const wasOpen = prevCommentsPaneRef.current;
    prevCommentsPaneRef.current = hasPane;
    if (
      hasPane &&
      !wasOpen &&
      !(wholeScreenRight.open && wholeScreenRight.activeTabId === "comments")
    ) {
      wholeScreenRight.openTab("comments");
    }
  }, [commentsPane, commentsRightHosted, wholeScreenRight]);
  const wholeScreenCommentsShowing =
    commentsRightHosted &&
    wholeScreenRight.open &&
    wholeScreenRight.activeTabId === "comments";
  const fileBar = bar ? (
      <FileBar
        path={newFileTabActive ? null : activePath}
        wide={bar.pane.wide}
        listShown={bar.pane.shown}
        listIsPage={bar.pane.place === "page"}
        hideListToggle={filesLeftHosted}
        blocked={browsingBlocked}
        onToggleList={filesRail!.onShowAllFiles}
        walk={bar.walk}
        onFind={bar.onFind}
        onNew={bar.onNew ? () => bar.onNew?.(createElsewhere) : undefined}
        onOpenPath={bar.onOpenPath}
        onSubmitPath={(path) => {
          const typed = typedPath(path);
          if (!typed) return "Enter an absolute path.";
          filesRail!.onSubmitFolderPath(typed);
          return null;
        }}
        editingPath={editingPath}
        onEditingPath={setEditingPath}
        ways={way ? (
          <WayButton way={way} next={ways.next} locked={editBlockReason} disabled={fileEditing.savePending} onChoose={turnTo} />
        ) : null}
        edit={barEdit}
        editButton={editModeButton}
        comments={commentsRightHosted ? null : barComments}
        toolsSeat={setToolsHost}
        menu={barMenu}
        menuOpen={menuOpen}
        onMenuOpen={setMenuOpen}
      />
  ) : null;

  const viewer = (
    <div
      className="file-viewer file-preview"
      data-version-preview={versionPreview ? "true" : "false"}
      data-file-editing={activeEditing ? "true" : "false"}
      data-files-rail={filesRail && !bar ? "true" : undefined}
      data-files-bar={bar ? "" : undefined}
      data-files-browsing={railBrowsing ? "true" : undefined}
      ref={viewerRef}
    >
      {closeDrawer ? (
        <div className="files-rail-head phone-file-head">
          <div data-phone-drawer-header="files">
            <PhoneFileName key={drawerPath} path={drawerPath} folder={railBrowsing} />
            {!railBrowsing && !loading && !error && displayedFile ? modeSwitch : null}
            <Popover open={optionsOpen} onOpenChange={setOptionsOpen}>
              <PopoverTrigger asChild>
                <IconButton type="button" variant="ghost" aria-label="File options">
                  <Ellipsis size={18} />
                </IconButton>
              </PopoverTrigger>
              <PopoverContent className="phone-file-options" align="end" aria-label="File options"
                collisionPadding={8} onOpenAutoFocus={(event) => event.preventDefault()}>
                <AddressBar
                  ariaLabel={railBrowsing ? "Folder path" : "File path"}
                  errorMessage="Enter an absolute path."
                  initialValue={drawerPath}
                  onSubmit={(path) => {
                    setOptionsOpen(false);
                    if (railBrowsing && filesRail) filesRail.onSubmitFolderPath(path);
                    else handleOpenPath(path);
                  }}
                  placeholder={railBrowsing ? "Folder or file path" : "File path"}
                  submitLabel={railBrowsing ? "Open path" : "Open file path"}
                  validate={isAbsolutePath}
                />
                {!railBrowsing && displayedFile && !versionPreview ? ownerControl : null}
                {!railBrowsing && staticReadOnlyReason ? (
                  <span className="file-readonly-reason">Read-only · {staticReadOnlyReason}</span>
                ) : null}
                <div className="phone-file-actions" onClick={() => setOptionsOpen(false)}>
                  {!railBrowsing && compactTools}
                  {filesRail && (
                    <>
                      {!railBrowsing && (
                        <Button variant="ghost" disabled={browsingBlocked} onClick={filesRail.onShowAllFiles}>
                          <List size={16} /> All files
                        </Button>
                      )}
                      <Button variant="ghost" disabled={filesRail.upDisabled} onClick={filesRail.onUp}>
                        <ArrowLeft size={16} /> {filesRail.upLabel}
                      </Button>
                    </>
                  )}
                  {onCreateFile && onOpenPath && (
                    <Button variant="ghost" disabled={choosingFile || activeSavePending || Boolean(pendingLeave)}
                      onClick={() => void createFile()}>
                      <FilePlus size={16} /> New file
                    </Button>
                  )}
                  {!railBrowsing && activePath && (
                    <Button variant="ghost" onClick={() => handleCloseFile(activePath)}>
                      <X size={16} /> Close file
                    </Button>
                  )}
                </div>
              </PopoverContent>
            </Popover>
            <IconButton type="button" variant="ghost" aria-label="Close Files drawer" onClick={closeDrawer}>
              <X size={18} />
            </IconButton>
          </div>
          {fileTabs}
        </div>
      ) : bar ? null : filesRail ? (
        <div className="files-rail-head" data-pinned={pathStripPinned ? "true" : "false"}>
          {fileTabs}
          <div className="files-path-strip" data-pinned={pathStripPinned ? "true" : "false"}>
            <AddressBar
              key={railBrowsing
                ? `folder:${pathStripPath}`
                : newFileTabActive ? "new-file-tab" : `${pathStripPath || "empty-file-path"}:${addressResetCount}`}
              ariaLabel={railBrowsing ? "Folder path" : "File path"}
              autoFocus={newFileTabActive && !railBrowsing}
              copiedLabel={railBrowsing ? "Folder path copied" : "File path copied"}
              copyLabel={railBrowsing ? "Copy folder path" : "Copy file path"}
              errorMessage="Enter an absolute path."
              initialValue={pathStripPath}
              onOpenDefault={railBrowsing ? undefined : onOpenDefault}
              onSubmit={railBrowsing ? filesRail.onSubmitFolderPath : handleOpenPath}
              openDefaultLabel="Open file in default application"
              placeholder={railBrowsing ? "Folder or file path" : "File path"}
              submitLabel={railBrowsing ? "Open path" : "Open file path"}
              validate={isAbsolutePath}
              trailing={
                <>
                  {!railBrowsing && !versionPreview && displayedFile && ownerControl ? (
                    <div className="files-path-strip-owner">{ownerControl}</div>
                  ) : null}
                  <IconButton
                    aria-label={pathStripPinned ? "Unpin path bar" : "Pin path bar"}
                    aria-pressed={pathStripPinned}
                    className="files-path-strip-pin"
                    onClick={togglePathStripPinned}
                    title={pathStripPinned ? "Unpin path bar" : "Pin path bar"}
                    type="button"
                    variant="ghost"
                  >
                    {pathStripPinned ? <PinOff size={13} /> : <Pin size={13} />}
                  </IconButton>
                </>
              }
            />
          </div>
        </div>
      ) : showHoverAddressBar ? (
        <div
          className="files-pane-head"
          data-address-bar-visible={paneAddressBarRevealed ? "true" : "false"}
          onMouseEnter={() => setPaneHeadHovered(true)}
          onMouseLeave={() => setPaneHeadHovered(false)}
        >
          {fileTabs}
          <div
            className="files-path-strip files-pane-path-strip"
            data-pinned="false"
            data-revealed={paneAddressBarRevealed ? "true" : "false"}
            onFocus={() => setPanePathFocused(true)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setPanePathFocused(false);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setPanePathFocused(false);
                setPaneHeadHovered(false);
                setFrameRowHovered(false);
                setAddressResetCount((count) => count + 1);
                if (document.activeElement instanceof HTMLElement) {
                  document.activeElement.blur();
                }
              }
            }}
          >
            <AddressBar
              key={`${activePath ?? displayedFile?.path ?? "empty-file-path"}:${addressResetCount}`}
              ariaKeyShortcuts="Control+L Meta+L"
              ariaLabel="File path"
              copiedLabel="File path copied"
              copyLabel="Copy file path"
              errorMessage="Enter an absolute path."
              initialValue={activePath ?? file?.path ?? ""}
              onOpenDefault={onOpenDefault}
              onSubmit={(nextPath) => {
                setPanePathFocused(false);
                setPaneHeadHovered(false);
                setFrameRowHovered(false);
                if (document.activeElement instanceof HTMLElement) {
                  document.activeElement.blur();
                }
                handleOpenPath(nextPath);
              }}
              openDefaultLabel="Open file in default application"
              placeholder="File path"
              submitLabel="Open file path"
              validate={isAbsolutePath}
            />
          </div>
        </div>
      ) : fileTabs}
      {filesRail?.allFilesPane ? (
        // Stays mounted once shown, so the tree keeps its open folders.
        <div className="files-rail-all" aria-label="All files" role="region" hidden={!railBrowsing}>
          {filesRail.allFilesPane}
        </div>
      ) : null}
      {createError ? <p className="file-create-error" role="status">{createError}</p> : null}
      {showAddressBar ? (
        <AddressBar
          key={
            newFileTabActive
              ? "new-file-tab"
              : `${activePath ?? "empty-file-path"}:${addressResetCount}`
          }
          ariaLabel="File path"
          autoFocus={newFileTabActive}
          copiedLabel="File path copied"
          copyLabel="Copy file path"
          errorMessage="Enter an absolute path."
          initialValue={activePath ?? file?.path ?? ""}
          onOpenDefault={onOpenDefault}
          onSubmit={handleOpenPath}
          openDefaultLabel="Open file in default application"
          placeholder="File path"
          submitLabel="Open file path"
          validate={isAbsolutePath}
        />
      ) : null}
      {!closeDrawer && !bar && !loading &&
      !error &&
      displayedFile &&
      ((!inlineMode && !isPdfFile) || Boolean(staticReadOnlyReason) || (!hasFrameHeader && Boolean(placementControl))) ? (
        <div
          className="file-mode-bar"
          data-file-mode={activeEditing ? "edit" : "read"}
          data-file-readonly={staticReadOnlyReason || activeOpenError ? "true" : "false"}
        >
          <div className="file-mode-controls">
            {!inlineMode && modeSwitch}
            {!hasFrameHeader && reviewAvailable && (
              <button type="button" className="file-mode-option file-review-toggle" aria-label={reviewLabel}
                aria-pressed={reviewing} title={reviewLabel}
                onClick={() =>
                  setReviewOpenByPath((current) => ({
                    ...current,
                    [displayedFile.path]: !reviewing,
                  }))
                }>
                <MessageSquareDashed className="file-mode-glyph" aria-hidden="true" />
                {reviewKind === "html" ? reviewLabel : null}
              </button>
            )}
            {!hasFrameHeader && hasPreviewMode ? (
              <div className="file-mode-switch" role="group" aria-label="View format">
                <button
                  type="button"
                  className="file-mode-option file-preview-mode-toggle"
                  aria-pressed={showingPreview && !reviewing}
                  aria-label={showingPreview ? "Preview" : "Switch to preview"}
                  disabled={fileEditing.editing && (fileEditing.savePending || fileEditing.opening)}
                  onClick={requestPreviewView}
                  title={showingPreview ? "Previewing rendered file" : "Switch to preview"}
                >
                  <FileText className="file-mode-glyph" aria-hidden="true" />
                  <span>Preview</span>
                </button>
                <button
                  type="button"
                  className="file-mode-option file-preview-mode-toggle"
                  aria-pressed={!showingPreview}
                  aria-label={showingPreview ? "Switch to source view" : "Source view"}
                  onClick={requestSourceView}
                  title={showingPreview ? "Switch to source view" : "Viewing source"}
                >
                  <Code2 className="file-mode-glyph" aria-hidden="true" />
                  <span>Source</span>
                </button>
              </div>
            ) : null}
          </div>
          <div className="file-mode-meta">
            {staticReadOnlyReason && !reviewing ? (
              <span className="file-readonly-reason" title={staticReadOnlyReason}>
                <Lock className="file-mode-glyph" aria-hidden="true" />
                <span>Read-only · {staticReadOnlyReason}</span>
              </span>
            ) : null}
            {!hasFrameHeader && !versionPreview && ownerControl && !inFilesRail ? (
              <div className="file-mode-owner">{ownerControl}</div>
            ) : null}
            {!hasFrameHeader && placementControl ? (
              <div className="file-mode-placement">{placementControl}</div>
            ) : null}
            {!hasFrameHeader && onExportPdfAction ? (
              <button
                type="button"
                className="file-mode-option file-export-pdf-toggle"
                onClick={onExportPdfAction}
                title="Export PDF"
              >
                <Download className="file-mode-glyph" aria-hidden="true" />
                <span>Export PDF</span>
              </button>
            ) : null}
            {!hasFrameHeader && onSeatedOpenDefaultAction ? (
              <button
                type="button"
                className="file-mode-option file-open-default-toggle"
                onClick={onSeatedOpenDefaultAction}
                title="Open file in default application"
              >
                <ExternalLink className="file-mode-glyph" aria-hidden="true" />
                <span>Open in app</span>
              </button>
            ) : null}
            {!hasFrameHeader && !versionPreview && file && onOpenFileVersions && hasFileVersions?.(file.path) ? (
              <button
                type="button"
                className="file-mode-option file-versions-toggle"
                aria-pressed={versionHistoryOpen}
                aria-label="File versions"
                onClick={() => onOpenFileVersions(file.path)}
                title="File versions"
              >
                <History className="file-mode-glyph" aria-hidden="true" />
                <span>Versions</span>
              </button>
            ) : null}
            {!hasFrameHeader && !versionPreview && file && onToggleComments ? (
              <button
                type="button"
                className="file-mode-option file-comments-toggle"
                aria-pressed={commentsOpen}
                aria-label={
                  commentCount > 0
                    ? `Comments (${commentCount})`
                    : "Comments"
                }
                onClick={onToggleComments}
                title={commentsOpen ? "Hide comments" : "Show comments"}
              >
                <MessageSquare className="file-mode-glyph" aria-hidden="true" />
                <span>Comments</span>
                {commentCount > 0 ? (
                  <span className="file-comments-count">{commentCount}</span>
                ) : null}
              </button>
            ) : null}
            {!hasFrameHeader && !versionPreview && file && fileComments?.path === file.path && fileComments.marks.length > 0 ? (
              <IconButton
                aria-label="Changes to this commented file"
                className="file-comments-changes-toggle"
                onClick={() => fileComments.onFocus({ kind: "changes", path: file.path })}
                title="Changes to this commented file"
                type="button"
                variant="ghost"
              >
                <History className="file-preview-mode-glyph" />
              </IconButton>
            ) : null}
          </div>
        </div>
      ) : null}
      {bar && ((commentsPane && !commentsRightHosted) || wholeScreenCommentsShowing) ? null : sendBar}
      {versionPreview && onBackToCurrentVersion && onToggleVersionCompare && onBeginVersionRestore && onCancelVersionRestore && onConfirmVersionRestore ? (
        <FileVersionPreviewBar
          preview={versionPreview}
          compare={versionCompare}
          confirmingRestore={versionRestoreConfirmation}
          restorePending={versionRestorePending}
          onBack={onBackToCurrentVersion}
          onCompare={onToggleVersionCompare}
          onBeginRestore={onBeginVersionRestore}
          onCancelRestore={onCancelVersionRestore}
          onConfirmRestore={onConfirmVersionRestore}
        />
      ) : null}
      {/* Pane-local: an earlier visit's unsaved text stays recoverable whatever
          file (or none) is shown now. It has no editor and no Save. */}
      {fileEditing.retiredDrafts.map((kept) => (
        <div className="file-edit-bar" data-retired-draft={kept.path} key={kept.id} role="status">
          <div className="file-edit-label">
            <Pencil aria-hidden="true" size={13} />
            <span>
              Unsaved text for {kept.name} from an earlier visit (another chat or pane) is kept.
              It cannot be saved from here.
            </span>
          </div>
          <div className="file-edit-actions">
            <Button
              aria-label="Discard kept text"
              disabled={kept.pending}
              onClick={() => fileEditing.discardRetired(kept.id)}
              title={kept.pending ? "Its save is still in progress" : undefined}
              size="xs"
              variant="ghost"
            >
              Discard
            </Button>
            <Button
              aria-label="Copy kept text"
              onClick={() => void navigator.clipboard?.writeText(kept.text)}
              size="xs"
              variant="primary"
            >
              Copy text
            </Button>
          </div>
        </div>
      ))}
      <FromLine key={`typed ${file?.path}`}>{typed !== null && fileEditing.typedRefused && !fileEditing.diskChoice ? (
        <TypedTextStrip reason={activeOpenError} text={typed} onDiscard={discardEdits} onRetry={fileEditing.retryTyped} />
      ) : null}</FromLine>
      {links}
      <FromLine key={`error ${file?.path}`}>{!versionPreview && !activeEditing && activeOpenError && typed === null && file ? (
        <div className="file-readonly-banner" role="alert">
          <div className="file-readonly-banner-label">
            <Lock aria-hidden="true" size={13} />
            <span>{activeOpenError}</span>
          </div>
          <Button
            aria-label="Dismiss notice"
            onClick={activeEditor.dismissOpenError}
            size="xs"
            variant="ghost"
          >
            Dismiss
          </Button>
        </div>
      ) : null}</FromLine>
      <FromLine key={`disk ${file?.path}`}>{!isBinarySeated && !fileEditing.editing && fileEditing.diskChoice && file ? (
        <div className="file-edit-bar" role="status">
          <div className="file-edit-label">
            <Pencil aria-hidden="true" size={13} />
            <span>{fileEditing.diskChoice}</span>
          </div>
          <div className="file-edit-actions">
            <Button onClick={fileEditing.dismissDiskChoice} size="xs" variant="ghost">
              Not now
            </Button>
            <Button
              onClick={() => void fileEditing.editOnDisk()}
              size="xs"
              title={`Edit ${fileName(file.path)} and save it straight to disk, without the chat`}
              variant="primary"
            >
              Edit on disk
            </Button>
          </div>
        </div>
      ) : null}</FromLine>
      {isBinarySeated && binaryEditing.editing && file && (!bar || needsAnswer) ? (
        <FileEditBar
          confirmingSave={binaryEditing.confirmingSave}
          confirmSubtitle={binaryEditing.confirmSubtitle}
          dirty={binaryEditing.dirty}
          editCount={binaryEditing.editCount}
          error={binaryEditing.saveError}
          validationError={binaryEditing.validationError}
          validating={binaryEditing.validating}
          fileName={fileName(file.path)}
          savePending={binaryEditing.savePending}
          writer="workspace"
          busy={binaryEditing.opening}
          pendingLeave={pendingLeave}
          onKeepEditing={handleKeepEditing}
          onDiscardAndLeave={() => void handleDiscardAndLeave()}
          onSaveAndLeave={() => void handleSaveAndLeave()}
          onCancel={() => void binaryEditing.discard()}
          onCancelSave={handleCancelSave}
          onConfirmSave={() => void binaryEditing.confirmSave()}
          onRequestSave={() => void binaryEditing.requestSave()}
          onRetryValidate={() => void binaryEditing.retryValidate()}
        />
      ) : activeEditing && file && !isBinarySeated && ((!isPdfFile && !bar) || needsAnswer) ? (
        <FileEditBar
          confirmingSave={activeConfirmingSave}
          confirmSubtitle={!isPdfFile && fileEditing.changedOnDisk ? "It changed on disk since you opened it." : null}
          dirty={activeDirty}
          error={activeError}
          fileName={fileName(file.path)}
          savePending={activeSavePending}
          writer={isPdfFile ? "workspace" : fileEditing.writer}
          busy={activeOpening}
          pendingLeave={pendingLeave}
          onKeepEditing={handleKeepEditing}
          onDiscardAndLeave={() => void handleDiscardAndLeave()}
          onSaveAndLeave={() => void handleSaveAndLeave()}
          onChooseWorkspaceSave={
            !isPdfFile && fileEditing.canChooseWorkspaceSave
              ? () => void fileEditing.chooseWorkspaceSave()
              : undefined
          }
          onCancel={() => (isPdfFile ? pdfEditing.cancel() : fileEditing.cancel())}
          onCancelSave={handleCancelSave}
          onConfirmSave={() => void (isPdfFile ? pdfEditing.confirmSave() : fileEditing.confirmSave())}
          onRequestSave={() => (isPdfFile ? pdfEditing.requestSave() : fileEditing.requestSave())}
          onUndo={
            !isPdfFile && editorUndoRef.current
              ? () => editorUndoRef.current?.undo()
              : undefined
          }
          canUndo={
            !isPdfFile && Boolean(editorUndoRef.current?.canUndo() || activeDirty)
          }
        />
      ) : null}
      {htmlPreviewPlan?.hasRemoteContent && displayedFile ? (
        <div className="file-html-remote-bar" role="status">
          <div className="file-html-remote-label">
            <Lock aria-hidden="true" size={13} />
            <span>
              {htmlAllowRemote
                ? "Remote images allowed for this file"
                : "Remote content blocked in preview"}
            </span>
          </div>
          <div className="file-html-remote-actions">
            {htmlAllowRemote ? (
              <Button
                onClick={() =>
                  setAllowedRemoteHtmlByPath((current) => ({
                    ...current,
                    [displayedFile.path]: false,
                  }))
                }
                size="xs"
                variant="ghost"
              >
                Block remote
              </Button>
            ) : (
              <Button
                onClick={() =>
                  setAllowedRemoteHtmlByPath((current) => ({
                    ...current,
                    [displayedFile.path]: true,
                  }))
                }
                size="xs"
                variant="secondary"
              >
                Allow for this file
              </Button>
            )}
          </div>
        </div>
      ) : null}
      <div
        className="file-preview-body"
        data-file-tree-open={sidePaneOpen ? "true" : "false"}
        data-left-pane-open={treePane ? "true" : "false"}
        data-comments-pane-open={!bar && Boolean(commentsPane) ? "true" : "false"}
        data-version-history-open={versionHistoryOpen ? "true" : "false"}
      >
        {treePane}
        {treeResizeHandle}
        <div className="file-preview-main">
          {mainContent}
          {bar?.pane.wide && activeEditing && cursorPosition && (!way || way === "text") ? (
            <span className="files-cursor">Line {cursorPosition.line}, column {cursorPosition.column}</span>
          ) : null}
        </div>
        {bar || commentsRightHosted ? null : commentsResizeHandle}
        {bar || commentsRightHosted ? null : commentsPane}
      </div>
      <LocalhostTracker entries={localhostEntries} />
      {!closeDrawer && (!bar || (seatedEditor && seatedStatus)) && status}
    </div>
  );
  return (
    <OpenFilesContext.Provider value={openFiles}>
      {wholeScreenActive && outline ? (
        <WholeScreenLeftTab id="outline" label="Outline" Icon={ListTree} order={1}>
          <FileOutlineRail
            outline={outline}
            activeLine={activeOutlineLine ?? cursorPosition?.line ?? null}
            onSelect={handleSelectOutlineItem}
          />
        </WholeScreenLeftTab>
      ) : null}
      {canHostWholeScreenComments ? (
        <WholeScreenRightTab
          id="comments"
          label="Comments"
          badge={commentCount > 0 ? commentCount : null}
          order={0}
        >
          <div className="files-comments files-comments-hosted">
            {commentsPane}
            {commentsFoot}
            {sendBar}
          </div>
        </WholeScreenRightTab>
      ) : null}
      {bar ? (
        <ListPane
          pane={bar.pane}
          bar={fileBar}
          list={bar.list}
          listName="file tree"
          aside={
            commentsPane && !commentsRightHosted ? (
              <div className="files-comments">
                {commentsPane}
                {commentsFoot}
                {sendBar}
              </div>
            ) : null
          }
          asideName="Comments"
          onAsideClose={onToggleComments}
        >
          {viewer}
        </ListPane>
      ) : viewer}
    </OpenFilesContext.Provider>
  );
}

function FilePreviewStatus({
  file,
  fileType = "code",
  cursor = null,
  editing = false,
  override = null,
}: {
  file: WorkspaceFileReadResult | null;
  fileType?: FileDomainType;
  cursor?: { line: number; column: number } | null;
  editing?: boolean;
  override?: SeatedFileEditorStatus | null;
}) {
  const hasOverride = Boolean(override && (override.left || override.right));
  const extLabel = file ? (fileExtension(file.path) || fileType) : "";
  return (
    <div
      className="file-preview-status-bar"
      data-seated-status={hasOverride ? "true" : undefined}
      aria-live="polite"
    >
      {hasOverride && override ? (
        <>
          <span className="file-preview-status-left">{override.left ?? ""}</span>
          <span className="file-preview-status-right">{override.right ?? ""}</span>
        </>
      ) : file ? (
        <>
          <span className="file-preview-status-left" title={file.path}>
            {file.path}
          </span>
          <span className="file-preview-status-right">
            {extLabel ? <span>{extLabel}</span> : null}
            <span>
              {file.lines} lines · {file.tokens} tokens
              {file.truncated ? " · truncated" : ""}
              {file.binary ? " · binary preview" : ""}
            </span>
            {cursor ? (
              <span>
                Ln {cursor.line}, Col {cursor.column}
              </span>
            ) : null}
            <span>{editing ? "Edit" : "Read"}</span>
          </span>
        </>
      ) : (
        <span>No file</span>
      )}
    </div>
  );
}

function PhoneFileName({ path, folder }: { path: string; folder: boolean }) {
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 1500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setNotice("Path copied");
    } catch {
      setNotice("Copy failed");
    }
  };
  const name = path ? fileName(path) : "Files";
  return (
    <button
      type="button"
      className="phone-file-name"
      aria-label={path ? folder ? "Copy folder path" : "Copy file path" : "Files"}
      aria-live="polite"
      title={path}
      disabled={!path}
      onClick={copy}
    >
      {notice || (name.length > 12 ? (
        <><span>{name.slice(0, -7)}</span>{name.slice(-7)}</>
      ) : <span>{name}</span>)}
    </button>
  );
}

function fileTabMark(path: string) {
  const route = contentTypeFor(path);
  switch (typeof route === "string" ? null : route.fileType) {
    case "image": return FileImage;
    case "markdown": return BookOpen;
    case "presentation": return Presentation;
    case "code":
    case "html": return FileCode2;
  }
  return FileText;
}

// Keep the active tab and close target reachable even in a narrow split.
function FileActions({ children }: { children: ReactNode }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  useLayoutEffect(() => {
    const strip = anchor.current?.closest(".file-preview-tabs");
    if (!strip || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCollapsed(entry.contentRect.width < 480);
    });
    observer.observe(strip);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={anchor} className="file-actions-seat">
      {collapsed ? (
        <Popover>
          <PopoverTrigger asChild>
            <IconButton type="button" aria-label="File actions" variant="ghost">
              <Ellipsis size={15} />
            </IconButton>
          </PopoverTrigger>
          <PopoverContent align="end" className="file-actions-popover" aria-label="File actions">
            {children}
          </PopoverContent>
        </Popover>
      ) : children}
    </div>
  );
}

function OpenFileTabs({
  compact = false,
  paths,
  activePath,
  filesRail,
  pinned = false,
  treeOpen,
  onBrowseFiles,
  browsingBlocked,
  onToggleTree,
  onSelectFile,
  onCloseFile,
  onNewTab,
  onCreateFile,
  creatingFileDisabled,
  syncedPaths,
  readingPaths,
  onRemoveFromContext,
  hasFileVersions,
  onPrefetchFileVersions,
  onOpenFileVersions,
  trailingTools,
}: {
  compact?: boolean;
  paths: readonly string[];
  activePath: string | null;
  filesRail?: FilesRailControls;
  pinned?: boolean;
  treeOpen: boolean;
  onBrowseFiles?: () => void;
  browsingBlocked: boolean;
  onToggleTree: () => void;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  onNewTab?: () => void;
  onCreateFile?: () => void;
  creatingFileDisabled: boolean;
  syncedPaths?: Set<string>;
  readingPaths?: Set<string>;
  onRemoveFromContext?: (path: string) => Promise<void>;
  hasFileVersions?: (path: string) => boolean;
  onPrefetchFileVersions?: (path: string) => void;
  onOpenFileVersions?: (path: string) => void;
  trailingTools?: ReactNode;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tab = stripRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!tab) return;
    // The close control is a sibling of the label and can otherwise remain clipped.
    const shell = tab.closest<HTMLElement>(".file-preview-tab-shell") ?? tab;
    const reveal = () => shell.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    // Reader actions may arrive after the restored file, narrowing the strip.
    const list = tab.closest(".file-preview-tab-list");
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    observer.observe(shell);
    return () => observer.disconnect();
  }, [activePath, paths.length]);
  const hasContextMenu = Boolean(
    (syncedPaths && onRemoveFromContext) || onOpenFileVersions,
  );
  const items: TabStripItem[] = paths.map((path) => {
    const inContext = Boolean(syncedPaths?.has(path));
    const isReading = Boolean(readingPaths?.has(path));
    const showPinnedBadge = pinned && path === activePath;
    const Mark = fileTabMark(path);
    const label = (
      <>
        <Mark size={14} aria-hidden="true" />
        {(inContext || isReading) ? (
          <span
            aria-label={isReading ? "Agent is reading" : "In agent context"}
            className={isReading ? "file-context-eye file-context-eye--reading" : "file-context-eye"}
            title={isReading ? "Agent is reading" : "In agent context"}
          >
            <Eye size={10} aria-hidden="true" />
          </span>
        ) : null}
        <span>{fileName(path)}</span>
        {showPinnedBadge ? (
          <span className="lens-file-tab-pinned-badge">Pinned</span>
        ) : null}
      </>
    );
    const action = (
      <IconButton
        aria-label={`Close ${fileName(path)}`}
        className="file-preview-tab-close"
        onClick={(event) => {
          event.stopPropagation();
          onCloseFile(path);
        }}
        title={`Close ${fileName(path)}`}
        type="button"
        variant="ghost"
      >
        <X size={12} />
      </IconButton>
    );
    const item: TabStripItem = {
      action: compact ? undefined : action,
      className: "file-preview-tab lens-button",
      id: path,
      label: compact ? <span>{fileName(path)}</span> : label,
      shellClassName: "file-preview-tab-shell",
      title: path,
    };
    if (!hasContextMenu) {
      return item;
    }
    const synced = Boolean(syncedPaths?.has(path));
    const canRemoveFromContext = Boolean(synced && onRemoveFromContext);
    const canOpenVersions = Boolean(hasFileVersions?.(path));
    if (!canRemoveFromContext && !canOpenVersions) {
      return item;
    }
    return {
      ...item,
      wrap: (node) => (
        <ContextMenu
          key={path}
          onOpenChange={(open) => {
            if (open) onPrefetchFileVersions?.(path);
          }}
        >
          <ContextMenuTrigger asChild>{node}</ContextMenuTrigger>
          <ContextMenuContent>
            {canRemoveFromContext ? (
              <ContextMenuItem
                variant="destructive"
                onSelect={() => void onRemoveFromContext?.(path)}
              >
                Remove from context
              </ContextMenuItem>
            ) : null}
            {canRemoveFromContext && canOpenVersions ? <ContextMenuSeparator /> : null}
            {canOpenVersions ? (
              <ContextMenuItem onSelect={() => onOpenFileVersions?.(path)}>
                File versions…
              </ContextMenuItem>
            ) : null}
          </ContextMenuContent>
        </ContextMenu>
      ),
    };
  });

  if (compact) {
    if (paths.length === 0 || (paths.length === 1 && activePath)) return null;
    return (
      <div ref={stripRef} className="phone-file-tabs">
        <TabStrip activeId={activePath} ariaLabel="Open files" items={items}
          onSelect={onSelectFile} onClose={onCloseFile} />
      </div>
    );
  }

  return (
    <div ref={stripRef} className="file-preview-tabs lens-tab-strip" aria-label="Open files">
      <div className="file-preview-tab-leading">
        {filesRail ? (
          <>
            <IconButton
              aria-label={filesRail.upLabel}
              className="files-rail-up"
              disabled={filesRail.upDisabled}
              onClick={filesRail.onUp}
              title={filesRail.upLabel}
              type="button"
              variant="ghost"
            >
              <ArrowLeft size={14} />
            </IconButton>
            <Button
              aria-label="All files"
              aria-pressed={filesRail.browsing}
              className="files-rail-all-files"
              data-active={filesRail.browsing ? "true" : "false"}
              disabled={browsingBlocked && !filesRail.browsing}
              onClick={filesRail.onShowAllFiles}
              size="xs"
              title={browsingBlocked && !filesRail.browsing ? "Finish the current file action first" : "All files"}
              type="button"
              variant={filesRail.browsing ? "primary" : "ghost"}
            >
              <FolderTree className="file-preview-mode-glyph" aria-hidden="true" />
              <span>All files</span>
            </Button>
          </>
        ) : null}
        {onCreateFile && !filesRail ? (
          <Button size="xs" type="button" variant="ghost" onClick={onCreateFile} disabled={creatingFileDisabled}>
            <FilePlus className="file-preview-mode-glyph" aria-hidden="true" />
            New file
          </Button>
        ) : null}
        {filesRail ? null : onBrowseFiles ? (
          <Button
            aria-label="Browse Files"
            disabled={browsingBlocked}
            title={browsingBlocked ? "Finish the current file action first" : "Browse Files"}
            onClick={onBrowseFiles}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Folders className="file-preview-mode-glyph" aria-hidden="true" />
            Files
          </Button>
        ) : (
          <IconButton
            aria-pressed={treeOpen}
            aria-label={treeOpen ? "Hide file tree" : "Show file tree"}
            className="file-preview-tree-toggle"
            onClick={onToggleTree}
            title={treeOpen ? "Hide file tree" : "Show file tree"}
            type="button"
            variant="ghost"
          >
            <PanelLeft className="file-preview-mode-glyph" />
          </IconButton>
        )}
      </div>
      <TabStrip
        activeId={activePath}
        ariaLabel="Open files"
        className="file-preview-tab-list"
        items={items}
        onSelect={onSelectFile}
        onClose={onCloseFile}
        trailingAction={
          <>
            <IconButton
              aria-label="New file tab"
              className="file-preview-new-tab"
              onClick={onNewTab}
              title="New file tab"
              type="button"
              variant="ghost"
            >
              <Plus size={14} />
            </IconButton>
            {filesRail && onCreateFile ? (
              <IconButton
                aria-label="New file"
                className="files-rail-new-file"
                disabled={creatingFileDisabled}
                onClick={onCreateFile}
                title="New file"
                type="button"
                variant="ghost"
              >
                <FilePlus size={14} />
              </IconButton>
            ) : null}
          </>
        }
      />
      {trailingTools ? (
        <div className="file-preview-tab-actions">{trailingTools}</div>
      ) : null}
    </div>
  );
}

function FileVersionCompare({
  current,
  historical,
}: {
  current: WorkspaceFileReadResult;
  historical: WorkspaceFileReadResult;
}) {
  return (
    <div className="file-version-compare" aria-label="Compare file versions">
      <section>
        <header>Current</header>
        <Suspense fallback={<LoadingPlaceholder className="code-editor-loading" label="Loading current file…" />}>
          <CodeMirrorViewer contents={current.contents} path={current.path} />
        </Suspense>
      </section>
      <section>
        <header>Earlier version</header>
        <Suspense fallback={<LoadingPlaceholder className="code-editor-loading" label="Loading earlier version…" />}>
          <CodeMirrorViewer contents={historical.contents} path={historical.path} />
        </Suspense>
      </section>
    </div>
  );
}

function MarkdownFilePreview({
  contents,
  contentHash,
  documentPath,
  projectRoot,
  comments,
}: {
  contents: string;
  contentHash?: string | null;
  documentPath: string;
  projectRoot: string | null;
  comments?: FileReaderComments | null;
}) {
  const tables = useContext(ReadingTablesContext);
  if (comments) {
    return (
      <FileCommentMarks
        path={comments.path}
        contents={contents}
        contentHash={contentHash}
        marks={comments.marks}
        focus={comments.focus}
        onFocus={comments.onFocus}
        readOnly={comments.readOnly}
        scrollClassName="markdown-file-preview markdown-body"
      >
        <SourceMappedMarkdown
          markdown={contents}
          documentPath={documentPath}
          workspaceRoot={projectRoot}
          webLinkTarget="external"
        />
      </FileCommentMarks>
    );
  }
  return (
    <div className="markdown-file-preview markdown-body">
      {tables ? (
        <SourceMappedMarkdown markdown={contents} documentPath={documentPath} workspaceRoot={projectRoot} webLinkTarget="external" />
      ) : (
        <StreamdownMarkdown
          content={contents}
          documentPath={documentPath}
          workspaceRoot={projectRoot}
          webLinkTarget="external"
          plugins={{ math: katexMathPlugin }}
        />
      )}
    </div>
  );
}

function HtmlFilePreview({
  plan,
  path,
  projectRoot,
}: {
  plan: HtmlPreviewImagePlan;
  path: string;
  projectRoot: string | null;
}) {
  const runtime = useLensRuntimeOptional();
  const artifacts = runtime?.artifacts ?? null;
  const contents = plan.originalContents;
  const allowRemote = plan.allowRemote;
  const [resolved, setResolved] = useState<{
    path: string;
    contents: string;
    projectRoot: string | null;
    allowRemote: boolean;
    html: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const latestInputRef = useRef({ path, contents, projectRoot, allowRemote });
  latestInputRef.current = { path, contents, projectRoot, allowRemote };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (plan.pendingPaths.length === 0) {
      generationRef.current += 1;
      return;
    }

    const generation = ++generationRef.current;
    const capturedPath = path;
    const capturedContents = contents;
    const capturedProjectRoot = projectRoot;
    const capturedAllowRemote = allowRemote;
    let cancelled = false;

    void resolveHtmlPreviewImages(plan, capturedProjectRoot, artifacts).then((html) => {
      if (cancelled || !mountedRef.current) return;
      if (generationRef.current !== generation) return;
      if (
        latestInputRef.current.path !== capturedPath ||
        latestInputRef.current.contents !== capturedContents ||
        latestInputRef.current.projectRoot !== capturedProjectRoot ||
        latestInputRef.current.allowRemote !== capturedAllowRemote
      ) {
        return;
      }
      setResolved({
        path: capturedPath,
        contents: capturedContents,
        projectRoot: capturedProjectRoot,
        allowRemote: capturedAllowRemote,
        html,
      });
    });

    return () => {
      cancelled = true;
      generationRef.current += 1;
    };
  }, [plan, path, contents, projectRoot, allowRemote, artifacts]);

  const resolvedMatchesCurrent =
    resolved !== null &&
    resolved.path === path &&
    resolved.contents === contents &&
    resolved.projectRoot === projectRoot &&
    resolved.allowRemote === allowRemote;

  const srcDoc =
    plan.pendingPaths.length === 0
      ? plan.html
      : resolvedMatchesCurrent
        ? resolved.html
        : undefined;

  return (
    <iframe
      className="html-file-preview"
      sandbox=""
      srcDoc={srcDoc}
      title={`${fileName(path)} HTML preview`}
    />
  );
}

function RoutedPreviewStub({ fileType }: { fileType: FileDomainType }) {
  const copy = stubCopy(fileType);
  return (
    <div className="routed-preview-stub">
      <strong>{copy.title}</strong>
      <span>{copy.body}</span>
    </div>
  );
}

function LocalhostTracker({ entries }: { entries: LocalhostTrackerEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="localhost-tracker" aria-label="Localhost tracker">
      <strong>Localhost tracker</strong>
      <div className="localhost-tracker-list">
        {entries.map((entry) => (
          <div className="localhost-tracker-row" key={entry.port}>
            <span className="localhost-tracker-port">:{entry.port}</span>
            <span>{entry.owner}</span>
            <span>{entry.purpose}</span>
            {entry.pid ? <span>pid {entry.pid}</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function isFilesRoute(route: ContentRoute): route is Extract<ContentRoute, { domain: "files" }> {
  return typeof route !== "string";
}

function isStubPreviewType(fileType: FileDomainType): boolean {
  return (
    fileType === "document" ||
    fileType === "spreadsheet" ||
    fileType === "presentation"
  );
}

function stubCopy(fileType: FileDomainType): { title: string; body: string } {
  switch (fileType) {
    case "document":
      return { title: "Document preview", body: "Univer Docs / officecli viewer pending" };
    case "spreadsheet":
      return { title: "Spreadsheet preview", body: "Univer Sheets editor pending" };
    case "presentation":
      return { title: "Presentation preview", body: "Univer Slides / officecli viewer pending" };
    default:
      return { title: "Preview", body: "preview pending" };
  }
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function fileExtension(path: string): string {
  const name = fileName(path);
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return extension ? extension.toUpperCase() : "TXT";
}

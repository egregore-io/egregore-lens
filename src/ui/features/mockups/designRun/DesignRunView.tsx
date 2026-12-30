import { saveComment } from "@/ui/features/comments/Discussion";
import { useResolvedFold } from "@/ui/features/comments/ResolvedFold";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/ui/design/primitives";
import { isLayoutResizeActive, subscribeLayoutResizeActive } from "@/ui/workbench/routing/panelDragSignals";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { createPortal } from "react-dom";
import { ApproveTicketField, type ApproveTicketPicker } from "./ApproveTicketField";
import {
  ArrowLeft,
  Bell,
  Calendar,
  ChartBar,
  Check,
  Clock,
  Columns2,
  Eye,
  FileText,
  Folder,
  GitBranch,
  GitFork,
  Hand,
  Hash,
  History,
  Home,
  Inbox,
  LayoutGrid,
  LayoutTemplate,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  Minus,
  Monitor,
  Pencil,
  MousePointer2,
  Plus,
  Redo2,
  Search,
  Send,
  Settings,
  Smartphone,
  Undo2,
  User,
  Users,
  Wallet,
} from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import {
  useWholeScreenLeftHosted,
  useWholeScreenRightControls,
  useWholeScreenRightHosted,
  WholeScreenLeftTab,
  WholeScreenRightTab,
} from "@/ui/workbench/wholeScreen";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { MockupReviewHost } from "../MockupReviewHost";
import { MobileMockupFrame } from "../MobileMockupFrame";
import {
  addChange,
  arrangeChange,
  changeMarks,
  emptyDraft,
  engineOps,
  readDraft,
  redo as redoDraft,
  revert as revertOp,
  revertSection,
  subscribeDrafts,
  undo as undoDraft,
  writeDraft,
  type EditDraft,
  type EditOp,
  type ElementInfo,
  type Swatch,
} from "../elementEdit/elementEditModel";
import { EditPanel, lensSwatches, PhoneEditBar, PhoneEditSheet } from "../elementEdit/EditInspector";
import { DraftBadge, PhoneChangeList, SavedBar, SaveSheetBody, SendSheetBody, UnsavedBar } from "../elementEdit/EditBars";
import { buildSendMessage, editFileName, editSendKey, saveEditVersion, type SavedEdit } from "../elementEdit/elementEditSave";
import type { MockupEditSpec } from "../MobileMockupFrame";
import { useRunNotes, type RunNote } from "./designRunNotes";
import { WaitingNotes } from "./WaitingNotes";
import { LeaderOverlay, measureLink, NotesDock, type DockLayout } from "./DockedNotes";
import { withOwnerLead } from "@/ui/features/comments/CommentMentions";
import type { MockupHeaderState } from "../mockupHeader";
import { BoardPreviewRenderer, previewKey, rememberPageHeight, useBoardPreview } from "./boardPreviews";
import {
  boardFor,
  boardTitle,
  compareOther,
  directionRevisions,
  orderedRevisions,
  resolveSelection,
  revisionChip,
  revisionOptionLabel,
  revisionCoverage,
  revisionParent,
  runDirection,
  runRevision,
  selectBoard,
  selectRevision,
  structuredBoardWidth,
  type DesignRunManifest,
  type DesignRunRevision,
  type DesignRunSelection,
} from "./designRunModel";
import { flowLayout, flowZoomCamera, lineage, type FlowMoves } from "./designRunFlow";
import { readMoves, saveMoves } from "./flowMoves";
import "./designRun.css";

// Design Runs one to one. Sample data and simulated actions in the approved
// mock-up become the run's manifest and Lens's own review, edit and approval operations.

const SCREEN_ICONS: Record<string, typeof Home> = {
  Home, Users, Hash, Bell, Wallet, Clock, LayoutTemplate, Settings, Search, Inbox,
  MessageSquare, FileText, Folder, Calendar, ChartBar, User,
};

export type DesignRunTool = "look" | "pan" | "note" | "edit";

/** the smallest Canvas tile that holds the board's note card (300 px wide) and its text box. */
export const NOTE_CARD_FIT = { width: 320, height: 220 };
export type DesignRunMode = "canvas" | "structured";

export type DesignRunViewProps = {
  run: DesignRunManifest;
  root: string;
  /** False while nobody can see the pane. */
  onScreen?: boolean;
  /** The link the pane opened: the run's manifest path. */
  manifestPath: string;
  /** A one-shot exact target from a deep link; `version` names a review version of that board (G8). */
  target: (Partial<DesignRunSelection> & { version?: number }) | null;
  /** The last valid selection for this pane and run. */
  lastSelection: DesignRunSelection | null;
  onSelectionChange: (selection: DesignRunSelection) => void;
  /** Called once an exact target was applied (or found missing): the link is consumed. */
  onTargetConsumed?: () => void;
  mode: DesignRunMode;
  onModeChange: (mode: DesignRunMode) => void;
  warning?: string | null;
  sourceAgent?: string | null;
  /** Board entries that cannot be shown and why; other boards stay usable (7.2). */
  broken?: Readonly<Record<string, string>>;
  /** Revisions with an approval on record (C47 N3 through the ticket). */
  approved?: ReadonlySet<string>;
  /** Revisions whose approval no longer matches their current scope (a later edit). */
  superseded?: ReadonlySet<string>;
  /** The header's Approve flow (6.1); absent means approval is unavailable here. */
  /** expectedHash: the scope hash the sheet showed; the host refuses when the scope changed since. */
  /** `ticket` is the ticket the sheet showed (the picker's value), so approval records on exactly it. */
  onApprove?: (revision: string, expectedHash?: string, ticket?: string | null) => Promise<void>;
  /** The approval scope hash of a revision as it is now (shown in the Approve sheet, then checked on submit). */
  scopeHash?: (revision: string) => Promise<string>;
  /** A review edit, undo, redo or board save changed a board's review versions: re-check approvals. */
  onReviewChange?: () => void;
  approveUnavailable?: string;
  /**
   * G5 (Operator): a run that names no ticket chooses one in the Approve sheet, from the project's
   * current tickets. Choosing re-reads that ticket fresh before Approve is enabled.
   */
  ticketPicker?: ApproveTicketPicker;
  /** A newer generation: taken in at once, unless it lacks the page someone works on. */
  newer?: DesignRunManifest | null;
  onAdoptNewer?: () => void;
  /** Branch from selected (4.1): resolves with the created revision once the run shows it. */
  onBranch?: (fromRevision: string, name: string) => Promise<string>;
  /**
   * false for a plain mock-up folder read at open time. Branching writes a revision into
   * the folder, so its controls are not shown; nothing is written to such a folder.
   */
  canBranch?: boolean;
  /** Approvals and reopens on record, oldest first; an approval stays listed after a reopen (6.2). */
  approvalHistory?: readonly { revision: string; kind: "approved" | "reopened"; at: string }[];
  /** Lines for Run history, newest last (6.2 adds approvals). */
  history?: string[];
  /**
   * G1 (Operator): a run has one header, Lens's pane header. The run publishes what drew in its
   * own header bar (title, navigator, view switch, Notes, Approve, run options) for the host to
   * draw with its own header controls.
   */
  onHeaderChange?: (header: DesignRunHeader | null) => void;
  /** read the run again now (a saved edit adds a page to the folder). */
  onRunRefresh?: () => void;
};

/** What the host's pane header shows for a run (G1, decided by Operator). */
export type DesignRunHeader = Readonly<{
  title: string;
  ticket: string | null;
  navOpen: boolean;
  mode: DesignRunMode;
  openNotes: number;
  notesOpen: boolean;
  approved: boolean;
  branchLabel: string;
  onToggleNav: () => void;
  onMode: (mode: DesignRunMode) => void;
  onToggleNotes: () => void;
  onApprove: () => void;
  onHistory: () => void;
  onBranch: () => void;
}>;

type Sheet =
  | { kind: "history" }
  | { kind: "approve" }
  | { kind: "missing" }
  | { kind: "branch" }
  | { kind: "save" }
  | { kind: "send" }
  | null;

const isTyping = (target: EventTarget | null) =>
  target instanceof Element &&
  ((target instanceof HTMLElement && target.isContentEditable) ||
    Boolean(target.closest("input, textarea, select, [contenteditable=true], [contenteditable=plaintext-only]")));

/** The size of a place. While an edge is dragged or the window changes its size it keeps the last one: every
 * change draws the whole run anew, all its pictures too. It is measured once when the edge is let go. */
function useSize<T extends HTMLElement>(): [RefObject<T>, { width: number; height: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setSize((before) => {
      const { clientWidth: width, clientHeight: height } = element;
      return before.width === width && before.height === height ? before : { width, height };
    });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (!isLayoutResizeActive()) measure(); });
    observer.observe(element);
    const rested = subscribeLayoutResizeActive((active) => { if (!active) measure(); });
    return () => {
      observer.disconnect();
      rested();
    };
  }, []);
  return [ref, size];
}

function Btn(props: {
  act: string;
  label: string;
  icon?: ReactNode;
  className?: string;
  text?: string | null;
  disabled?: boolean;
  onClick?: () => void;
  pressed?: boolean;
  role?: "tab";
  selected?: boolean;
}) {
  const text = props.text === undefined ? props.label : props.text;
  return (
    <button
      type="button"
      data-act={props.act}
      className={`dr-b ${props.className ?? "dr-btn"}`}
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.pressed}
      role={props.role}
      aria-selected={props.role ? Boolean(props.selected) : undefined}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.icon}
      {text ? <span>{text}</span> : null}
    </button>
  );
}

const Icon = (props: { act: string; label: string; icon: ReactNode; active?: boolean; onClick?: () => void; disabled?: boolean }) => (
  <Btn act={props.act} label={props.label} icon={props.icon} text={null} disabled={props.disabled}
    className={`dr-icon${props.active ? " is-active" : ""}`} pressed={props.active} onClick={props.onClick} />
);

function Letter({ run, rev, short }: { run: DesignRunManifest; rev: DesignRunRevision; short?: boolean }) {
  return <span className="dr-letter">{short ? runDirection(run, rev).letter : revisionChip(rev)}</span>;
}

export function DesignRunView(props: DesignRunViewProps) {
  const { run } = props;
  const canBranch = props.canBranch ?? true;
  const approved = props.approved ?? new Set<string>();
  // The selection rule runs when the run opens or a new link arrives. Retiring a consumed link
  // (target becomes null) never re-runs it, so the reviewer stays on the linked board.
  const lastResolved = useRef<ReturnType<typeof resolveSelection> | null>(null);
  const resolved = useMemo(() => {
    if (!props.target && lastResolved.current) return lastResolved.current;
    return (lastResolved.current = resolveSelection(run, props.target, props.lastSelection));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.id, props.target]);
  const [sel, setSelState] = useState<DesignRunSelection>(resolved.selection);
  const [missing, setMissing] = useState(resolved.missingTarget);
  const onTargetConsumed = props.onTargetConsumed;
  useEffect(() => {
    setSelState(resolved.selection);
    setMissing(resolved.missingTarget);
    setSheet(resolved.missingTarget ? { kind: "missing" } : null);
    if (resolved.source === "target") {
      // Store the exact board for this pane first, then retire the link (a reload restores it).
      onSelectionChange(resolved.selection);
      onTargetConsumed?.();
    }
  }, [resolved]); // eslint-disable-line react-hooks/exhaustive-deps
  // A newer manifest keeps the selection when it is still valid (a reviewer is never moved).
  const current = runRevision(run, sel.revision) && boardFor(runRevision(run, sel.revision)!, sel) ? sel : run.default;
  const onSelectionChange = props.onSelectionChange;
  useEffect(() => {
    if (!missing) onSelectionChange(current);
  }, [current, missing, onSelectionChange]);

  const [rootRef, pane] = useSize<HTMLDivElement>();
  const [stageRef, stageSize] = useSize<HTMLDivElement>();
  const narrow = pane.width > 0 && pane.width <= 885;
  const compact = pane.width > 0 && pane.width <= 540;
  const [nav, setNav] = useState(true);
  const [notesOpen, setNotesOpen] = useState(false);
  const leftHosted = useWholeScreenLeftHosted("mockups");
  const rightHosted = useWholeScreenRightHosted("notes");
  const rightControls = useWholeScreenRightControls();
  const wasNarrow = useRef<boolean | null>(null);
  useEffect(() => {
    if (!pane.width) return;
    if (wasNarrow.current !== narrow) setNav(!narrow);
    wasNarrow.current = narrow;
  }, [narrow, pane.width]);

  const mode = props.mode;
  const [focus, setFocus] = useState(false);
  const [compare, setCompare] = useState(false);
  const [other, setOther] = useState<string | null>(null);
  const [tool, setTool] = useState<DesignRunTool>("look");
  const [pendingPick, setPendingPick] = useState<{ revision: string; x: number; y: number; serial: number } | null>(null);
  useEffect(() => {
    if (tool !== "note" && tool !== "edit") setPendingPick(null);
  }, [tool]);
  // Zoom and camera per view (plan 3.3: switching views keeps each view's zoom).
  const [zoom, setZoom] = useState<Record<"map" | "board", number>>({ map: 1, board: 1 });
  const [camera, setCamera] = useState({ dx: 0, dy: 0 });
  const [sheet, setSheet] = useState<Sheet>(resolved.missingTarget ? { kind: "missing" } : null);
  const sheetOpener = useRef<HTMLElement | null>(null);
  const sheetOpen = sheet !== null;
  const sheetWasOpen = useRef(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const wasOpen = sheetWasOpen.current;
    sheetWasOpen.current = sheetOpen;
    if (sheetOpen) {
      if (!sheetOpener.current) {
        const active = document.activeElement;
        // The opener may be in the pane header, outside the run (G1).
        sheetOpener.current = active instanceof HTMLElement && active !== document.body ? active : null;
      }
      const dialog = document.querySelector<HTMLElement>(".dr-sheet");
      if (dialog && !dialog.contains(document.activeElement)) {
        dialog.querySelector<HTMLElement>("textarea, input")?.focus();
      }
      return;
    }
    if (!wasOpen) return;
    const opener = sheetOpener.current;
    sheetOpener.current = null;
    if (opener?.isConnected) opener.focus();
    else root?.focus();
  }, [sheetOpen, sheet?.kind]); // eslint-disable-line react-hooks/exhaustive-deps
  const [toast, setToast] = useState<string | null>(null);
  const [host, setHost] = useState<MockupHeaderState | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const notify = useCallback((message: string) => {
    window.clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = window.setTimeout(() => setToast(null), 2600);
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  // 7.1 focus return: a closed drawer or sheet hands focus back to the control that opened it.
  const returnFocus = (label: string) => window.requestAnimationFrame(() => {
    const scope = rootRef.current?.closest(".lens-surface-frame") ?? document;
    (scope.querySelector<HTMLElement>(`button[aria-label="${label}"]`) ?? rootRef.current)?.focus();
  });

  const map = mode === "canvas" && !focus && !compare;
  const zoomKey = map ? "map" : "board";
  const rev = runRevision(run, current.revision)!;
  const viewport = run.viewports.find((v) => v.id === current.viewport)!;
  const phone = viewport.kind === "phone";
  const screen = run.screens.find((s) => s.id === current.screen)!;
  const revisions = orderedRevisions(run);
  // G10 (Operator): Compare also lists review versions ("C2 · Agent cards · revision 1") when a board has more than one.
  const [otherVersion, setOtherVersion] = useState<number | null>(null);
  const otherRev = otherVersion !== null && other === current.revision ? current.revision : compareOther(run, current.revision, other);
  const resetCamera = () => {
    setZoom((z) => ({ ...z, [zoomKey]: 1 }));
    setCamera({ dx: 0, dy: 0 });
  };

  const setSel = useCallback((next: DesignRunSelection) => {
    setMissing(null);
    setSelState(next);
  }, []);
  const chooseRevision = (id: string, reveal = true) => {
    if (other === id) setOther(current.revision);
    setSel(selectRevision(run, current, id));
    // never moves the camera for a click on a board itself, so a second tap lands on it.
    if (reveal) requestReveal();
  };
  const chooseScreen = (id: string) => {
    setSel(selectBoard(run, current, { screen: id }));
    resetCamera();
    requestReveal();
    if (narrow) setNav(false);
  };
  const viewports = { desktop: run.viewports.find((v) => v.kind === "desktop"), phone: run.viewports.find((v) => v.kind === "phone") };
  const chooseViewport = (kind: "desktop" | "phone") => {
    const target = viewports[kind];
    if (!target) return;
    setSel(selectBoard(run, current, { viewport: target.id }));
    resetCamera();
    requestReveal();
  };

  // Host review state of the live board drives tools, notes and undo (5.x).
  const selectTool = (next: DesignRunTool) => {
    // Pressing Note while it is already on keeps Note on; Look/Select or Escape leaves it.
    const value = next === "note" ? "note" : tool === next ? "look" : next;
    if (narrow) setNotesOpen(false);
    // a Canvas tile too small for the note card notes in Focus on that board instead.
    if (value === "note" && map && !tileFitsNote()) {
      enterFocus(undefined, "note");
      return;
    }
    // Edit works on one board at its size, the inspector beside it (edit-element design 1a).
    if (value === "edit" && map) {
      enterFocus(undefined, "edit");
      return;
    }
    setTool(value);
  };
  const lastToolSync = useRef<{ host: MockupHeaderState | null; tool: DesignRunTool }>({ host: null, tool });
  useEffect(() => {
    if (!host) {
      lastToolSync.current = { host: null, tool };
      return;
    }
    const prev = lastToolSync.current;
    // Push tool -> host only when DesignRunView changed tool (or a new board mounted).
    // When host switches canvasMode on its own (e.g. N key or Go on writing), mirror it instead of fighting back to Look.
    const toolChanged = prev.tool !== tool;
    const hostChanged = prev.host !== host;
    if (toolChanged || (prev.host === null && tool !== "look")) {
      lastToolSync.current = { host, tool };
      if (tool === "note" && (host.canvasMode !== "note" || host.editingText)) host.onSelectNote?.();
      else if (tool !== "note" && (host.canvasMode !== "look" || host.editingText)) host.onSelectLook?.();
      return;
    }
    if (hostChanged) {
      lastToolSync.current = { host, tool };
      if (host.canvasMode === "note" && !host.editingText && tool === "look") {
        lastToolSync.current = { host, tool: "note" };
        setTool("note");
      } else if (host.canvasMode === "look" && tool === "note") {
        lastToolSync.current = { host, tool: "look" };
        setTool("look");
      }
    }
  }, [tool, host]);

  const enterFocus = (revision?: string, keepTool: DesignRunTool = "look") => {
    if (revision) chooseRevision(revision);
    setFocus(true);
    setCompare(false);
    if (mode === "structured") {
      setNav(false);
      setNotesOpen(false);
    }
    setTool(keepTool);
    setZoom((z) => ({ ...z, board: 1 }));
  };
  const exitView = () => {
    setFocus(false);
    setCompare(false);
    if (mode === "structured" && !narrow) setNav(true);
    setTool("look");
    setZoom((z) => ({ ...z, board: 1 }));
    requestReveal();
  };
  const toggleCompare = () => {
    const next = !compare;
    setCompare(next);
    setFocus(false);
    setTool("look");
    setZoom((z) => ({ ...z, board: 1 }));
  };
  const setMode = (next: DesignRunMode) => {
    props.onModeChange(next);
    setFocus(false);
    setCompare(false);
    setTool("look");
    if (!narrow) setNav(true);
    requestReveal();
  };
  const adjust = (value: number) => {
    if (!map) {
      setZoom((z) => ({ ...z, board: Math.max(0.48, Math.min(3.6, value)) }));
      return;
    }
    // The buttons and keys zoom around the chosen version while it is in view, else the middle.
    const next = clampMap(value);
    const tile = layout.tiles.find((t) => t.revision === current.revision);
    const middle = { x: stageSize.width / 2, y: stageSize.height / 2 };
    const at = tile ? { x: layout.originX + camera.dx + tile.x + layout.tileWidth / 2, y: layout.originY + camera.dy + tile.y + layout.tileHeight / 2 } : middle;
    const seen = at.x > 0 && at.y > 0 && at.x < stageSize.width && at.y < stageSize.height;
    setCamera(flowZoomCamera(layout, layoutAt(next), camera, seen ? at : middle));
    setZoom((z) => ({ ...z, map: next }));
    requestReveal();
  };

  // Canvas geometry (draw).
  const boardSize = { width: viewport.width, height: viewport.height };
  // G9 (Operator): every revision keeps its tile; one without this board shows "Not in C3" in its frame.
  const tiles = revisions;
  const artboards = revisions.filter((r) => boardFor(r, current)).length;
  const parents = useMemo(() => Object.fromEntries(tiles.map((r) => [r.id, revisionParent(run, r)])), [run]); // eslint-disable-line react-hooks/exhaustive-deps
  // A direction the person dragged stays where it was put; undo steps back through the moves.
  const [moves, setMoves] = useState<{ now: FlowMoves; done: FlowMoves[]; undone: FlowMoves[] }>(() => ({ now: readMoves(run.id), done: [], undone: [] }));
  const settleMoves = (next: typeof moves) => {
    setMoves(next);
    saveMoves(run.id, next.now);
  };
  // On the canvas undo is about the directions, except while editing a mock-up.
  const undoesMoves = map && tool !== "edit";
  const undoMove = () => {
    const last = moves.done.at(-1);
    if (last) settleMoves({ now: last, done: moves.done.slice(0, -1), undone: [...moves.undone, moves.now] });
  };
  const redoMove = () => {
    const next = moves.undone.at(-1);
    if (next) settleMoves({ now: next, done: [...moves.done, moves.now], undone: moves.undone.slice(0, -1) });
  };
  const layoutAt = useCallback((value: number) => flowLayout({
    directions: run.directions.map((d) => ({ id: d.id, revisions: directionRevisions(run, d.id).map((r) => r.id) })),
    parents,
    width: stageSize.width || 800,
    height: stageSize.height || 600,
    board: { width: viewport.width, height: viewport.height },
    compact,
    zoom: value,
    moved: moves.now,
  }), [moves.now, run, parents, stageSize.width, stageSize.height, viewport.width, viewport.height, compact]);
  const layout = useMemo(() => layoutAt(zoom.map), [layoutAt, zoom.map]);
  // The chosen version's whole line, back to the first idea, stands out.
  const line = useMemo(() => lineage(current.revision, parents), [current.revision, parents]);
  // How far in the map goes: a tile as large as its board, however small the whole flow stands.
  const deepest = useMemo(() => Math.max(3.6, viewport.width / layoutAt(1).tileWidth), [layoutAt, viewport.width]);
  const clampMap = (value: number) => Math.max(0.48, Math.min(deepest, value));
  const two = compare && stageSize.width >= 630;
  const boardWidth = structuredBoardWidth(stageSize.width || 800, boardSize, { compact, two, zoom: zoom.board });
  const scale = map ? layout.scale : boardWidth / boardSize.width;
  // whether the selected Canvas tile can hold the note card (300 px wide, ReviewLayer.css).
  const tileFitsNote = () => layout.tileWidth >= NOTE_CARD_FIT.width && layout.tileHeight >= NOTE_CARD_FIT.height;

  // Keep the selected board in view (reveal).
  const boardRef = useRef<HTMLDivElement | null>(null);
  const reveal = useCallback(() => {
    if (!map) return;
    const tile = boardRef.current?.querySelector<HTMLElement>(`[data-r="${CSS.escape(current.revision)}"]`);
    const stage = stageRef.current;
    if (!tile || !stage) return;
    const b = tile.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    if (b.left < s.left || b.right > s.right || b.top < s.top + 35 || b.bottom > s.bottom - 65) {
      setCamera((c) => ({ dx: c.dx + s.left + s.width / 2 - b.left - b.width / 2, dy: c.dy + s.top + s.height / 2 - b.top - b.height / 2 }));
    }
  }, [map, current.revision, stageRef]);
  // reveals only after an action (revision, screen, viewport, view, exit, fit), never on open.
  // The reveal waits until the stage has been measured at its current size, so a view or width
  // change never centres on stale positions.
  const [revealPending, setRevealPending] = useState(false);
  const requestReveal = () => setRevealPending(true);
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!revealPending || !stage || !stageSize.width) return;
    if (stage.clientWidth !== stageSize.width || stage.clientHeight !== stageSize.height) return;
    setRevealPending(false);
    reveal();
  }, [revealPending, stageSize.width, stageSize.height, layout]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pan by dragging the background; the wheel is below.
  // A direction is dragged by its name instead.
  const drag = useRef<{ x: number; y: number; dx: number; dy: number; id: number; moved: boolean; lane?: string; from?: FlowMoves; now?: FlowMoves } | null>(null);
  const [dragging, setDragging] = useState(false);
  const suppressClick = useRef(false);
  const onPointerDown = (event: ReactPointerEvent) => {
    if (!map || tool === "edit" || tool === "note") return;
    if ((event.target as Element).closest("button, .dr-label")) return;
    const lane = tool === "look" && event.pointerType !== "touch" && event.button === 0
      ? (event.target as Element).closest<HTMLElement>("[data-lane]")?.dataset.lane : undefined;
    if (lane && layout.unit > 0) {
      const at = moves.now[lane] ?? { x: 0, y: 0 };
      drag.current = { x: event.clientX, y: event.clientY, dx: at.x, dy: at.y, id: event.pointerId, moved: false, lane, from: moves.now };
      return;
    }
    drag.current = { x: event.clientX, y: event.clientY, dx: camera.dx, dy: camera.dy, id: event.pointerId, moved: false };
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId || !map) return;
    // Let go where the stage could not hear it: the drag ended there.
    if (event.buttons === 0) {
      endDrag();
      return;
    }
    const x = event.clientX - d.x;
    const y = event.clientY - d.y;
    if (!d.moved && Math.hypot(x, y) < 5) return;
    // Held from the first real move, so letting go outside the stage still ends it; a plain
    // click keeps its own target.
    if (!d.moved) event.currentTarget.setPointerCapture?.(event.pointerId);
    d.moved = true;
    suppressClick.current = true;
    setDragging(true);
    if (d.lane) {
      if (!(layout.unit > 0)) return;
      const now = { ...d.from, [d.lane]: { x: d.dx + x / layout.unit, y: d.dy + y / layout.unit } };
      d.now = now;
      setMoves((m) => ({ ...m, now }));
      return;
    }
    setCamera({ dx: d.dx + x, dy: d.dy + y });
  };
  // The drag itself knows where it ended; the last move may not have been drawn yet.
  const endDrag = (cancelled = false) => {
    const d = drag.current;
    if (d?.now && cancelled) setMoves((m) => ({ ...m, now: d.from! }));
    else if (d?.now) settleMoves({ now: d.now, done: [...moves.done, d.from!].slice(-50), undone: [] });
    drag.current = null;
    setDragging(false);
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 80);
  };
  // (Operator): the wheel zooms. Canvas: a plain wheel or a pinch (ctrlKey wheel) zooms around the
  // cursor; Shift+wheel and a sideways two-finger swipe pan. Focus: a plain wheel scrolls the page as
  // before; Ctrl/⌘+wheel or a pinch zooms the board around the cursor. Never while typing in a note
  // or text edit, and never over the note card (it scrolls itself). The board's own page is a
  // sandboxed iframe, so a wheel over it scrolls the mock-up and never reaches here.
  const wheelView = useRef({ zoom, camera });
  wheelView.current = { zoom, camera };
  const focusAnchor = useRef<{ scroller: HTMLElement; ratio: number; x: number; y: number } | null>(null);
  const onWheel = (event: WheelEvent, stage: HTMLElement) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".review-note-card, .review-picker, .dr-sheet, .dr-notes") || isTyping(document.activeElement)) return;
    const pinch = event.ctrlKey || event.metaKey;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1;
    const deltaX = event.deltaX * unit;
    const deltaY = event.deltaY * unit;
    const box = stage.getBoundingClientRect();
    const point = { x: event.clientX - box.left, y: event.clientY - box.top };
    // A pinch sends small deltas; a mouse notch with Ctrl/⌘ sends ~100. Cap a step at ~1.28× (pinch)
    // or ~1.25× (wheel) so one notch never jumps to the clamp.
    const factor = Math.exp(pinch ? -Math.max(-25, Math.min(25, deltaY)) * 0.01 : -Math.max(-150, Math.min(150, deltaY)) * 0.0015);
    if (map) {
      event.preventDefault();
      const { zoom: z, camera: c } = wheelView.current;
      if (!pinch && (event.shiftKey || Math.abs(deltaX) > Math.abs(deltaY))) {
        const next = event.shiftKey && !deltaX ? { dx: c.dx - deltaY, dy: c.dy } : { dx: c.dx - deltaX, dy: c.dy - deltaY };
        wheelView.current = { zoom: z, camera: next };
        setCamera(next);
        return;
      }
      const value = clampMap(z.map * factor);
      if (value === z.map) return;
      const next = flowZoomCamera(layoutAt(z.map), layoutAt(value), c, point);
      wheelView.current = { zoom: { ...z, map: value }, camera: next };
      setZoom((prev) => ({ ...prev, map: value }));
      setCamera(next);
      return;
    }
    if (!pinch || compare) return;
    event.preventDefault();
    const z = wheelView.current.zoom;
    const value = Math.max(0.48, Math.min(3.6, z.board * factor));
    if (value === z.board) return;
    // The board's scroller keeps the point under the cursor once the new width is drawn.
    let scroller: HTMLElement | null = target instanceof HTMLElement ? target : target?.parentElement ?? null;
    while (scroller && scroller !== stage && !(scroller.scrollHeight > scroller.clientHeight || scroller.scrollWidth > scroller.clientWidth)) {
      scroller = scroller.parentElement;
    }
    const width = structuredBoardWidth(stageSize.width || 800, boardSize, { compact, two: false, zoom: z.board });
    const nextWidth = structuredBoardWidth(stageSize.width || 800, boardSize, { compact, two: false, zoom: value });
    if (scroller && scroller !== stage) {
      const at = scroller.getBoundingClientRect();
      focusAnchor.current = { scroller, ratio: nextWidth / width, x: event.clientX - at.left, y: event.clientY - at.top };
    }
    wheelView.current = { ...wheelView.current, zoom: { ...z, board: value } };
    setZoom((prev) => ({ ...prev, board: value }));
  };
  const wheelHandler = useRef(onWheel);
  wheelHandler.current = onWheel;
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const listener = (event: WheelEvent) => wheelHandler.current(event, stage);
    stage.addEventListener("wheel", listener, { passive: false });
    return () => stage.removeEventListener("wheel", listener);
  }, [stageRef]);
  useLayoutEffect(() => {
    const anchor = focusAnchor.current;
    focusAnchor.current = null;
    if (!anchor?.scroller.isConnected) return;
    anchor.scroller.scrollLeft = (anchor.scroller.scrollLeft + anchor.x) * anchor.ratio - anchor.x;
    anchor.scroller.scrollTop = (anchor.scroller.scrollTop + anchor.y) * anchor.ratio - anchor.y;
  }, [zoom.board]);

  // Click and double-click (or double-tap) on a board (targetClick).
  const lastClick = useRef<{ r: string; at: number } | null>(null);
  const onTileClick = (revision: string, point: { x: number; y: number } | null = null, second = false) => {
    if (suppressClick.current || tool === "pan") return;
    // Shift+click takes a second version and compares: the earlier one stands on the left.
    if (second && map && tool === "look" && revision !== current.revision) {
      const order = revisions.map((r) => r.id);
      const later = order.indexOf(revision) > order.indexOf(current.revision) ? revision : current.revision;
      const earlier = later === revision ? current.revision : revision;
      setSel(selectRevision(run, current, later));
      setOther(earlier);
      setOtherVersion(null);
      setCompare(true);
      setZoom((z) => ({ ...z, board: 1 }));
      return;
    }
    // under Note or Edit text, a click on another board's picture makes that board live and
    // picks at the same point there, so the first pick is not lost.
    if ((tool === "note" || tool === "edit") && revision !== current.revision && point && runRevision(run, revision) &&
        boardFor(runRevision(run, revision)!, current)) {
      setPendingPick({ revision, x: point.x, y: point.y, serial: Date.now() });
    }
    if (map) {
      const now = performance.now();
      const prev = lastClick.current;
      if (prev?.r === revision && now - prev.at < 460) {
        lastClick.current = null;
        chooseRevision(revision, false);
        enterFocus();
        return;
      }
      lastClick.current = { r: revision, at: now };
    }
    chooseRevision(revision, false);
  };

  // 7.1: entering or leaving focus/compare unmounts the control that had keyboard focus. Hand it
  // to Return (on entry) or the selected board (on exit) so Escape and Tab keep working.
  const viewMounted = useRef(false);
  useLayoutEffect(() => {
    if (!viewMounted.current) {
      viewMounted.current = true;
      return;
    }
    const root = rootRef.current;
    const active = document.activeElement;
    if (!root || (active && active !== document.body && root.contains(active))) return;
    if (active && active !== document.body) return;
    const next = map
      ? root.querySelector<HTMLElement>(".dr-tile.is-selected")
      : root.querySelector<HTMLElement>('.dr-head [data-act="exit"]');
    (next ?? root).focus({ preventScroll: true });
  }, [map]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keys: Esc unwinds sheet → tool → notes → focus/compare. N, T, V, H, 0, +, −; Enter focuses.
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") {
      // 7.1: a narrow pane's open drawer also closes with Escape, and focus returns to its toggle.
      if (sheet) setSheet(null);
      else if (tool === "edit" && phoneSheet) setPhoneSheet(null);
      else if (tool === "edit" && editInfo) selectElement(null);
      else if (picked || replying) {
        clearCentring();
        setPicked(null);
        setReplying(null);
        setPhonePeek(null);
      } else if (tool !== "look") setTool("look");
      else if (rightHosted && rightControls.open) {
        rightControls.close();
      } else if (notesOpen) {
        setNotesOpen(false);
        returnFocus("Notes");
      } else if (narrow && nav && !leftHosted) {
        setNav(false);
        returnFocus("Navigator");
      } else if (focus || compare) exitView();
      else return;
      event.preventDefault();
      return;
    }
    // Ctrl+Z and Ctrl+Shift+Z step through the unsaved changes; up and down widen or narrow.
    if (undoesMoves && !sheet && !isTyping(event.target) && (event.ctrlKey || event.metaKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      const back = key === "z" && !event.shiftKey;
      const forth = key === "y" || (key === "z" && event.shiftKey);
      if ((back && moves.done.length) || (forth && moves.undone.length)) {
        if (back) undoMove();
        else redoMove();
        event.preventDefault();
        return;
      }
    }
    if (tool === "edit" && !sheet && !isTyping(event.target)) {
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === "z" || key === "y")) {
        if (key === "y" || event.shiftKey) editRedo();
        else editUndo();
        event.preventDefault();
        return;
      }
      if (editInfo && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        const next = event.key === "ArrowUp" ? editInfo.parent : editInfo.firstChild;
        if (next) selectElement({ selector: next });
        event.preventDefault();
        return;
      }
    }
    if (sheet || isTyping(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
    // Enter and Space act on a focused board only; on a button they stay the button's own keys.
    const tile = map ? (event.target as Element).closest?.<HTMLElement>(".dr-tile") : null;
    if (event.key === "Enter" || event.key === " ") {
      if (!tile?.dataset.r || (event.target as Element).closest("button")) return;
      if (event.key === "Enter") enterFocus(tile.dataset.r);
      else chooseRevision(tile.dataset.r, false);
      event.preventDefault();
      return;
    }
    const keys: Record<string, () => void> = {
      n: () => selectTool("note"),
      t: () => selectTool("edit"),
      e: () => selectTool("edit"),
      v: () => selectTool("look"),
      h: () => map && selectTool("pan"),
      "0": () => resetCamera(),
      "+": () => adjust(zoom[zoomKey] * 1.25),
      "=": () => adjust(zoom[zoomKey] * 1.25),
      "-": () => adjust(zoom[zoomKey] * 0.8),
    };
    const action = keys[event.key];
    if (action) {
      action();
      event.preventDefault();
    }
  };

  // A branch selects its new revision once the run shows it, comparing against its parent.
  const [pendingRevision, setPendingRevision] = useState<string | null>(null);
  useEffect(() => {
    if (!pendingRevision) return;
    const created = runRevision(run, pendingRevision);
    if (!created) return;
    setPendingRevision(null);
    setOther(revisionParent(run, created));
    setSel(selectRevision(run, current, created.id));
    setCompare(false);
    setFocus(false);
    setTool("look");
    if (!narrow) setNav(true);
    resetCamera();
    requestReveal();
  }, [pendingRevision, run]); // eslint-disable-line react-hooks/exhaustive-deps

  // A newer run is taken in at once, whatever tool is on: its versions are in the list, and the
  // page on screen stays as it is. Only a run without that page waits until nobody works on it.
  const { newer, onAdoptNewer } = props;
  const working = tool === "note" || tool === "edit";
  const shownEntry = boardFor(rev, current)?.entry;
  const newerRev = newer ? runRevision(newer, current.revision) : undefined;
  const takesPageAway = Boolean(newer) && (newerRev ? boardFor(newerRev, current)?.entry : undefined) !== shownEntry;
  useEffect(() => {
    if (!newer || !onAdoptNewer || sheet || (working && takesPageAway)) return;
    const known = new Set(run.revisions.map((r) => r.id));
    const added = newer.revisions.filter((r) => !known.has(r.id)).map((r) => r.label);
    onAdoptNewer();
    if (added.length) notify(`${listJoin(added)} published`);
  }, [newer, onAdoptNewer, working, takesPageAway, sheet, run.revisions, notify]);
  // On the canvas more versions make the whole flow smaller: the page that is worked on keeps its
  // place and size.
  const drawn = useRef({ run, layout });
  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = { run, layout };
    if (before.run === run || before.run.id !== run.id || !map || !working) return;
    const was = before.layout.tiles.find((t) => t.revision === current.revision);
    const value = zoom.map * (before.layout.tileWidth / layout.tileWidth);
    const after = layoutAt(value);
    const now = after.tiles.find((t) => t.revision === current.revision);
    if (!was || !now) return;
    setZoom((z) => ({ ...z, map: value }));
    setCamera((c) => ({
      dx: c.dx + before.layout.originX + was.x - after.originX - now.x,
      dy: c.dy + before.layout.originY + was.y - after.originY - now.y,
    }));
  }, [run, layout]); // eslint-disable-line react-hooks/exhaustive-deps

  // 5.1: the run's notes from the review store, per board file (no second store).
  const runtime = useLensRuntimeOptional();
  const reviewApi = runtime?.comments?.review;
  const commentsPort = useRuntimeCommentsPort();
  const { notes, edited, refresh: refreshNotes, accept: acceptNoteFile, shownVersion } = useRunNotes(run, props.root, props.onScreen);
  // G8 (Operator): a link's review version opens that version of the board when it exists; one the
  // board does not have is "Not in this run", like any missing target, and never falls back silently.
  // HOLD r2: the linked version stays across views (Canvas pictures, Compare) until the reviewer
  // explicitly chooses the latest (the board's version select, or "Review latest" in Approve).
  type LinkedVersion = { path: string; version: number; latest: number; sourceHash: string; texts: { key: string; text: string }[] };
  const [linkedVersion, setLinkedVersion] = useState<LinkedVersion | null>(null);
  useEffect(() => {
    const version = props.target?.version;
    if (resolved.source !== "target" || !version) return;
    const rev = runRevision(run, resolved.selection.revision);
    const board = rev ? boardFor(rev, resolved.selection) : undefined;
    if (!board) return;
    const path = `${props.root}/${board.entry}`;
    let live = true;
    const notFound = () => {
      if (!live) return;
      setMissing({ ...resolved.selection, version } as Partial<DesignRunSelection>);
      setSheet({ kind: "missing" });
    };
    if (!reviewApi) {
      if (version === 1) setLinkedVersion({ path, version, latest: 1, sourceHash: "", texts: [] });
      else notFound();
      return;
    }
    reviewApi.open(path).then((file) => {
      if (!live) return;
      const shown = file.versions.find((v) => v.number === version);
      if (shown || (version === 1 && !file.versions.length)) {
        setLinkedVersion({
          path, version, latest: file.versions.at(-1)?.number ?? 1, sourceHash: shown?.source_hash ?? "",
          texts: Object.entries(shown?.texts ?? {}).map(([key, text]) => ({ key, text })),
        });
      } else notFound();
    }, notFound);
    return () => {
      live = false;
    };
  }, [resolved]); // eslint-disable-line react-hooks/exhaustive-deps
  const onReviewChange = props.onReviewChange;
  const lastVersions = useRef<Record<string, number>>({});
  const onBoardFile = useCallback((path: string, file: { versions: { number: number }[] }) => {
    acceptNoteFile(path, file as never);
    // A board save that adds a review version (an edit made on the board) re-checks approvals too.
    const newest = file.versions.at(-1)?.number ?? 0;
    const before = lastVersions.current[path];
    lastVersions.current[path] = newest;
    if (before !== undefined && newest !== before) onReviewChange?.();
  }, [acceptNoteFile, onReviewChange]);
  // A board's picture shows the version on screen: the linked one when a link named it, else the newest.
  const pictureVersion = (path: string) => linkedVersion?.path === path && linkedVersion.version < linkedVersion.latest
    ? { review: { version: linkedVersion.version, sourceHash: linkedVersion.sourceHash }, texts: linkedVersion.texts }
    : shownVersion(path);
  const hostVersion = host?.version;
  useEffect(() => {
    if (linkedVersion && hostVersion === linkedVersion.latest && hostVersion !== linkedVersion.version) setLinkedVersion(null);
  }, [hostVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  // The scope hash the Approve sheet shows; submit passes it and the host refuses a changed scope.
  const [sheetScope, setSheetScope] = useState<{ revision: string; hash: string } | null>(null);
  const scopeHashOf = useRef(props.scopeHash);
  scopeHashOf.current = props.scopeHash;
  const hasScopeHash = Boolean(props.scopeHash);
  useEffect(() => {
    setSheetScope(null);
    if (sheet?.kind !== "approve" || !scopeHashOf.current) return;
    let live = true;
    const revision = current.revision;
    scopeHashOf.current(revision).then((hash) => live && setSheetScope({ revision, hash }), () => undefined);
    return () => {
      live = false;
    };
  }, [sheet?.kind, current.revision, hasScopeHash]);
  const [compareVersions, setCompareVersions] = useState<Record<string, { number: number; texts: Record<string, string> }[]>>({});
  const comparePaths = compare
    ? [...new Set(revisions.map((r) => boardFor(r, current)).filter(Boolean).map((b) => `${props.root}/${b!.entry}`))].join("\n")
    : "";
  useEffect(() => {
    if (!comparePaths || !reviewApi) return;
    let live = true;
    void Promise.all(comparePaths.split("\n").map((path) => reviewApi.open(path).then(
      (file) => [path, file.versions.map((v) => ({ number: v.number, texts: v.texts ?? {} }))] as const,
      () => [path, []] as const,
    ))).then((rows) => {
      if (live) setCompareVersions(Object.fromEntries(rows));
    });
    return () => {
      live = false;
    };
  }, [comparePaths, reviewApi]);
  const openNotes = notes.filter((n) => !n.resolved).length;
  const [openRequest, setOpenRequest] = useState<{ id: string; path: string; serial: number } | null>(null);
  const locate = (note: RunNote, thread: boolean) => {
    const board = note.boards.find((b) => b.viewport === current.viewport) ?? note.boards[0]!;
    setSel(board);
    resetCamera();
    requestReveal();
    if (thread) {
      enterFocus();
      setOpenRequest({ id: note.threadId, path: note.path, serial: Date.now() });
    }
    if (narrow) setNotesOpen(false);
  };
  const resolvedFold = useResolvedFold(props.root);
  const resolveNote = async (note: RunNote) => {
    try {
      await (note.resolved ? commentsPort?.reopenThread(note.threadId) : commentsPort?.closeThread(note.threadId));
      if (replying === note.threadId) setReplying(null);
      await refreshNotes();
      // Open again, it stands among the open ones and is the one in sight.
      if (note.resolved && !compact) {
        setPicked(note.threadId);
        scrollListTo(note.threadId);
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not update the note.");
    }
  };

  // (docked-notes design, variant A): the dock links each note to its spot. Hover or focus
  // lights a note; a click on a note or its pin selects it until Esc or a click elsewhere.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [railed, setRailed] = useState(false);
  const [hot, setHotState] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [replying, setReplying] = useState<string | null>(null);
  const [revealReq, setRevealReq] = useState<{ id: string; serial: number } | null>(null);
  const [phonePeek, setPhonePeek] = useState<string | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const cueHeld = useRef(false);
  const setHot = useCallback((id: string | null) => {
    window.clearTimeout(hoverTimer.current);
    if (id) setHotState(id);
    // Leaving a note waits a moment, so the pointer can reach its edge cue.
    else hoverTimer.current = window.setTimeout(() => {
      if (!cueHeld.current) setHotState(null);
    }, 220);
  }, []);
  useEffect(() => () => {
    window.clearTimeout(hoverTimer.current);
    for (const timer of centreTimers.current) window.clearTimeout(timer);
  }, []);
  const noteById = (id: string | null) => (id ? notes.find((n) => n.threadId === id) ?? null : null);
  const liveBoardPath = boardFor(rev, current) ? `${props.root}/${boardFor(rev, current)!.entry}` : null;
  const dockLayout: DockLayout = compact ? (phonePeek ? "peek" : "sheet") : railed ? "rail" : "panel";
  const linkedId = (() => {
    const id = compact ? phonePeek : hot ?? picked;
    const n = noteById(id);
    return n && !n.resolved ? n.threadId : null;
  })();
  // Reveal requests retire after a while, so a later re-arm of the board does not scroll back.
  useEffect(() => {
    if (!revealReq) return;
    const timer = window.setTimeout(() => setRevealReq((r) => (r === revealReq ? null : r)), 4000);
    return () => window.clearTimeout(timer);
  }, [revealReq]);
  const scrollListTo = (id: string) => window.requestAnimationFrame(() => {
    const list = listRef.current;
    const card = list?.querySelector<HTMLElement>(`[data-note-card="${CSS.escape(id)}"]`);
    if (!list || !card) return;
    const top = card.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    list.scrollTop = Math.max(0, top - list.clientHeight / 2 + card.offsetHeight / 2);
  });
  // Centre a live board's spot in the visible stage by scrolling the board's own scrollers
  // (never the sandboxed page itself; its picker centres the element in the page).
  const centreLive = (id: string, axis: "both" | "x" = "both") => {
    const body = bodyRef.current;
    const m = body ? measureLink(body, id, narrow) : null;
    if (!m) return;
    const stage = stageRef.current;
    let dx = m.point.x - (m.free.left + m.free.width / 2);
    let dy = axis === "both" ? m.point.y - (m.free.top + m.free.height / 2) : 0;
    if (m.panelLeft !== null && stage) {
      const s = stage.getBoundingClientRect();
      dx = m.point.x - (s.left + (m.panelLeft - s.left) / 2);
    }
    for (let el = m.pin.parentElement; el && el !== stage && (dx || dy); el = el.parentElement) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowX + style.overflowY) && (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight)) {
        const beforeX = el.scrollLeft;
        const beforeY = el.scrollTop;
        el.scrollLeft += dx;
        el.scrollTop += dy;
        dx -= el.scrollLeft - beforeX;
        dy -= el.scrollTop - beforeY;
      }
    }
  };
  // Each centring replaces the last: stepping quickly between notes never lets an earlier note's
  // pending pass pull the board back.
  const centreTimers = useRef<number[]>([]);
  const clearCentring = () => {
    for (const timer of centreTimers.current) window.clearTimeout(timer);
    centreTimers.current = [];
  };
  const centreLater = (id: string) => {
    clearCentring();
    centreTimers.current = [180, 520, 1100].map((wait) => window.setTimeout(() => centreLive(id), wait));
  };
  // Off-screen spot: one click pans at the current zoom so it sits in the middle of the visible
  // stage. It never zooms out by itself.
  const panTo = (id: string) => {
    const body = bodyRef.current;
    const m = body ? measureLink(body, id, narrow) : null;
    if (!m) return;
    if (map && m.fold) {
      // Below a Canvas picture's first screen: open that board in Focus and scroll to the spot.
      if (m.revision) chooseRevision(m.revision, false);
      enterFocus();
      setRevealReq({ id, serial: Date.now() });
      centreLater(id);
      return;
    }
    if (map) {
      const v = m.free;
      const dx = v.left + v.width / 2 - m.point.x;
      const dy = v.top + v.height / 2 - m.point.y;
      setCamera((c) => ({ dx: c.dx + dx, dy: c.dy + dy }));
      return;
    }
    setRevealReq({ id, serial: Date.now() });
    centreLater(id);
  };
  const isOff = (id: string) => {
    const body = bodyRef.current;
    const m = body ? measureLink(body, id, narrow) : null;
    return Boolean(m?.geo.off);
  };
  // Phone: tapping a note folds the sheet to a bar, opens its board and zooms to the spot.
  const openNotesList = () => notes.filter((n) => !n.resolved);
  const phoneJump = (note: RunNote) => {
    const board = note.boards.find((b) => b.viewport === current.viewport) ?? note.boards[0]!;
    setSel(board);
    if (map) enterFocus();
    setZoom((z) => ({ ...z, board: Math.max(z.board, 1.8) }));
    setPicked(note.threadId);
    setPhonePeek(note.threadId);
    setReplying(null);
    setRevealReq({ id: note.threadId, serial: Date.now() });
    const list = openNotesList();
    const index = list.findIndex((n) => n.threadId === note.threadId);
    if (index >= 0) notify(`Note ${index + 1} of ${list.length}`);
    centreLater(note.threadId);
  };
  const pickNote = (note: RunNote) => {
    if (compact) {
      phoneJump(note);
      return;
    }
    setPicked(note.threadId);
    if (!note.resolved && isOff(note.threadId)) panTo(note.threadId);
  };
  // A pin on the board selects its note: the dock opens if closed and scrolls to it.
  const pickPin = (id: string) => {
    const note = noteById(id);
    if (!note) return;
    if (rightHosted) {
      rightControls.openTab("notes");
    } else if (!notesOpen) {
      setNotesOpen(true);
      if (narrow) setNav(false);
    }
    setPicked(id);
    setHotState(null);
    if (compact) setPhonePeek(null);
    scrollListTo(id);
  };
  const sendReply = async (note: RunNote, body: string, files: readonly AttachmentRef[]) => {
    if (!commentsPort) {
      notify("Replies are unavailable in this window.");
      throw new Error("unavailable");
    }
    try {
      if (note.resolved) await commentsPort.reopenThread(note.threadId);
      // the file owner's @name leads a saved reply (the live board knows its owner).
      const owner = note.path === liveBoardPath && host?.ownerLabel ? { label: host.ownerLabel } : null;
      await saveComment(commentsPort, note.threadId, withOwnerLead(body, owner), files);
      await refreshNotes();
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not save the reply.");
      throw error;
    }
  };
  const stepNote = (delta: number) => {
    const list = openNotesList();
    if (!list.length) return;
    const index = list.findIndex((n) => n.threadId === phonePeek);
    phoneJump(list[(index + delta + list.length) % list.length]!);
  };
  // Esc or a click anywhere but a note, a pin or the cue clears the selection.
  const onBodyPointerDown = (event: ReactPointerEvent) => {
    if (!picked || compact) return;
    const target = event.target as Element;
    if (target.closest("[data-note-card], [data-rail-chip], .dr-pin, [data-review-pin], .dr-cue, .dr-peek")) return;
    clearCentring();
    setPicked(null);
    setReplying(null);
  };
  // Hovering a pin lights its note too (the same link, in reverse).
  const onStageOver = (event: ReactMouseEvent) => {
    const pin = (event.target as Element).closest<HTMLElement>(".dr-pin[data-note], [data-review-pin]");
    if (!pin || compact) return;
    const id = pin.dataset.note ?? pin.dataset.reviewPin ?? null;
    if (id && noteById(id)) setHot(id);
  };
  const onStageOut = (event: ReactMouseEvent) => {
    const pin = (event.target as Element).closest(".dr-pin[data-note], [data-review-pin]");
    if (pin && !pin.contains(event.relatedTarget as Node | null)) setHot(null);
  };
  // A live board's pin selects its note in the dock instead of opening the board's floating card.
  const onStageClickCapture = (event: ReactMouseEvent) => {
    const pin = (event.target as Element).closest<HTMLElement>("[data-review-pin]");
    const id = pin?.dataset.reviewPin;
    if (!id || !noteById(id) || pin.closest(".review-floating-card-slot")) return;
    event.stopPropagation();
    event.preventDefault();
    pickPin(id);
  };
  useEffect(() => {
    if (!notesOpen) {
      setHotState(null);
      setPhonePeek(null);
      setReplying(null);
    }
  }, [notesOpen]);
  useEffect(() => {
    if (!compact) setPhonePeek(null);
  }, [compact]);
  // (edit-element design): Edit selects an element and changes it in place. The changes are a
  // per-board draft (option 6) previewed in the page; Save writes a new version file beside it.
  const [, setDraftTick] = useState(0);
  useEffect(() => subscribeDrafts(() => setDraftTick((n) => n + 1)), []);
  const editPath = liveBoardPath;
  const draft: EditDraft = editPath ? readDraft(editPath) : emptyDraft;
  const [editInfo, setEditInfo] = useState<ElementInfo | null>(null);
  const [editFailed, setEditFailed] = useState<ReadonlySet<string>>(new Set());
  const [selectReq, setSelectReq] = useState<{ serial: number; selector?: string; key?: string } | null>(null);
  const [hotOp, setHotOp] = useState<EditOp | null>(null);
  const [fromNote, setFromNote] = useState<RunNote | null>(null);
  const noteSelector = useRef<string | null>(null);
  const [phoneSheet, setPhoneSheet] = useState<null | "edit" | "list">(null);
  type Saved = SavedEdit & { from: string; fromRevision: string; ops: EditOp[]; sent: string | null };
  const [savedEdit, setSavedEdit] = useState<Saved | null>(null);
  const [pendingEntry, setPendingEntry] = useState<string | null>(null);
  const [sendAfter, setSendAfter] = useState(false);
  const [sendExtra, setSendExtra] = useState("");
  const [markNote, setMarkNote] = useState(true);
  const [busy, setBusy] = useState(false);
  const lensColours = useMemo<Swatch[]>(() => lensSwatches(), []);
  const editing = tool === "edit";
  useEffect(() => {
    if (editing) return;
    setEditInfo(null);
    setSelectReq(null);
    setHotOp(null);
    setFromNote(null);
    setPhoneSheet(null);
  }, [editing]);
  useEffect(() => {
    // Another board: its own draft and selection.
    setEditInfo(null);
    setEditFailed(new Set());
    setHotOp(null);
  }, [editPath]);
  const setDraft = (next: EditDraft) => {
    if (!editPath) return;
    writeDraft(editPath, next);
  };
  const viewName = `${viewport.kind} ${viewport.width}`;
  const changeCtx = {
    viewport: viewName,
    ...(fromNote && editInfo && editInfo.selector === noteSelector.current
      // The note's own words, without the owner's lead @name (adds it to every note).
      ? { note: { number: fromNote.number, text: fromNote.body.replace(/^\s*@[\w.-]+\s+/, ""), threadId: fromNote.threadId } } : {}),
  };
  const onInspect = useCallback((info: ElementInfo | null, failed: string[]) => {
    setEditInfo(info);
    setEditFailed(new Set(failed));
    if (info && noteSelector.current === "") noteSelector.current = info.selector;
  }, []);
  // A whole number that only increases: the guest applies each request once (Electron checks it is an integer).
  const selectSerial = useRef(Date.now());
  const selectElement = (target: { selector?: string; key?: string } | null) => {
    selectSerial.current += 1;
    setSelectReq({ serial: selectSerial.current, ...(target ?? {}) });
    if (!target) setEditInfo(null);
  };
  const change = (op: EditOp) => {
    setDraft(addChange(draft, op));
    setSavedEdit(null);
  };
  const editUndo = () => {
    const last = draft.ops.at(-1);
    if (!last) return;
    setDraft(undoDraft(draft));
    notify(`Undid: ${last.what} ${last.how.charAt(0).toLowerCase()}${last.how.slice(1)}`);
  };
  const editRedo = () => {
    const last = draft.undone.at(-1);
    if (!last) return;
    setDraft(redoDraft(draft));
    notify(`Redid: ${last.what} ${last.how.charAt(0).toLowerCase()}${last.how.slice(1)}`);
  };
  const editSpec = useMemo<MockupEditSpec | null>(() => editing && editPath ? {
    on: true,
    ops: engineOps(draft),
    select: selectReq,
    marks: changeMarks(draft),
    hot: hotOp && draft.ops.some((op) => op.id === hotOp.id) ? hotOp.selector : null,
  } : null, [editing, editPath, draft, selectReq, hotOp]);
  const arrangeOp = (info: ElementInfo, kind: "remove" | "duplicate") => arrangeChange(info, kind, changeCtx);
  const editFromNote = (note: RunNote) => {
    const board = note.boards.find((b) => b.viewport === current.viewport) ?? note.boards[0]!;
    setSel(board);
    setFromNote(note);
    noteSelector.current = "";
    if (!narrow) setRailed(true);
    if (map) enterFocus(undefined, "edit");
    else setTool("edit");
    selectElement(note.key ? { key: note.key } : null);
  };
  const sourceName = editPath ? editPath.split("/").pop() ?? editPath : "";
  const folderName = props.root.split("/").pop() ?? props.root;
  const editName = editFileName(sourceName, run.revisions.flatMap((r) => r.boards.map((b) => b.entry))).name;
  const ownerName = host?.ownerLabel ?? null;
  const byName = host?.operatorName ?? "Operator";
  const sendEdits = async (saved: Saved, extra: string, mark: boolean) => {
    const send = host?.sendToOwner;
    if (!send) throw new Error("Sending to an agent is unavailable in this window.");
    const text = buildSendMessage({ by: byName, title: saved.sourcePath.split("/").pop() ?? saved.sourcePath, saved, ops: saved.ops, extra });
    const owner = await send(text, editSendKey(saved.savedPath));
    const note = saved.ops.find((op) => op.note)?.note;
    // The message has the note's own words. What else was written there and not sent would be lost with it.
    const { unsent = [], comments = [] } = (note && noteById(note.threadId)) ?? {};
    if (mark && note && comments.slice(1).some(({ id }) => unsent.includes(id))) {
      notify("The note stays open: a comment there was not sent.");
    } else if (mark && note && commentsPort) {
      try {
        await commentsPort.appendComment(note.threadId, `Answered by ${saved.savedPath.split("/").pop()} (edit ${saved.number}).`);
        await commentsPort.closeThread(note.threadId);
        await refreshNotes();
      } catch (error) {
        notify(error instanceof Error ? error.message : "Sent, but the note was not marked answered.");
      }
    }
    setSavedEdit((now) => (now && now.savedPath === saved.savedPath ? { ...now, sent: owner } : now));
    notify(`Sent to @${owner}`);
  };
  const saveEdits = async (andSend: boolean) => {
    const workspace = runtime?.workspace;
    if (!editPath || !workspace?.readFile || !workspace.readTree || !workspace.saveBinaryFileCopy || !reviewApi?.content) {
      throw new Error("Saving is unavailable in this window.");
    }
    const ops = draft.ops;
    const saved = await saveEditVersion({
      workspace: workspace as never, content: reviewApi.content, sourcePath: editPath,
      shown: host?.sourceHash ? { version: host.version, sourceHash: host.sourceHash } : null, draft, savedBy: byName, owner: ownerName,
    });
    const record: Saved = { ...saved, from: rev.label, fromRevision: rev.id, ops, sent: null };
    writeDraft(editPath, emptyDraft);
    setSavedEdit(record);
    setPendingEntry(saved.savedPath.split("/").pop() ?? null);
    selectElement(null);
    notify(`New version saved beside ${sourceName}${saved.changedSince ? `. ${sourceName} itself has changed since; that is not in it` : ""}`);
    props.onRunRefresh?.();
    if (andSend) {
      try {
        await sendEdits(record, "", true);
      } catch (error) {
        notify(`Saved, not sent: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  // The saved version opens on the board once the run lists it ("edit N" under its version).
  useEffect(() => {
    if (!pendingEntry) return;
    const created = run.revisions.find((r) => r.boards.some((b) => b.entry === pendingEntry));
    if (!created) return;
    setPendingEntry(null);
    setSel(selectRevision(run, current, created.id));
  }, [pendingEntry, run]); // eslint-disable-line react-hooks/exhaustive-deps
  const ticket = run.ticket;
  const isApproved = approved.has(current.revision);

  // G1 (Operator): no header bar; the host's pane header draws these with its own controls.
  const headerActions = useRef<Omit<DesignRunHeader, "title" | "ticket" | "navOpen" | "mode" | "openNotes" | "notesOpen" | "approved" | "branchLabel"> | null>(null);
  headerActions.current = {
    onToggleNav: () => {
      setNav(!nav);
      if (narrow) setNotesOpen(false);
    },
    onMode: (next) => setMode(next),
    onToggleNotes: () => {
      if (rightHosted) {
        rightControls.toggle();
      } else {
        setNotesOpen(!notesOpen);
        if (narrow) setNav(false);
      }
    },
    onApprove: () => setSheet({ kind: "approve" }),
    onHistory: () => setSheet({ kind: "history" }),
    onBranch: () => setSheet({ kind: "branch" }),
  };
  const { onHeaderChange } = props;
  const branchLabel = `Branch from ${rev.label}`;
  useEffect(() => {
    if (!onHeaderChange) return;
    const act = <K extends keyof NonNullable<typeof headerActions.current>>(key: K) =>
      ((...args: unknown[]) => (headerActions.current![key] as (...a: unknown[]) => void)(...args)) as NonNullable<typeof headerActions.current>[K];
    onHeaderChange({
      title: run.title, ticket: ticket ?? null, navOpen: nav, mode, openNotes, notesOpen: rightHosted ? rightControls.open : notesOpen, approved: isApproved, branchLabel,
      onToggleNav: act("onToggleNav"), onMode: act("onMode"), onToggleNotes: act("onToggleNotes"),
      onApprove: act("onApprove"), onHistory: act("onHistory"), onBranch: act("onBranch"),
    });
  }, [onHeaderChange, run.title, ticket, nav, mode, openNotes, notesOpen, rightHosted, rightControls.open, isApproved, branchLabel]);
  useEffect(() => () => onHeaderChange?.(null), [onHeaderChange]);

  const navigatorContent = (
    <aside className="dr-aside" aria-label="Navigator">
      <div className="dr-sidebody">
        <div className="dr-between dr-cap">Screens</div>
        {run.screens.map((s) => {
          const ScreenIcon = SCREEN_ICONS[s.icon ?? ""] ?? LayoutTemplate;
          return (
            <Btn key={s.id} act={`page:${s.id}`} label={s.label} icon={<ScreenIcon aria-hidden />}
              className={`dr-line${s.id === current.screen ? " is-active" : ""}`} onClick={() => chooseScreen(s.id)} />
          );
        })}
        <div className="dr-between dr-cap">Directions {canBranch ? <Icon act="branch" label="New direction" icon={<Plus aria-hidden />} onClick={() => setSheet({ kind: "branch" })} /> : null}</div>
        {run.directions.map((direction) => {
          const revs = directionRevisions(run, direction.id);
          const newest = revs.filter((r) => !r.edit).at(-1) ?? revs[0];
          if (!newest) return null;
          const open = direction.id === rev.direction;
          // Newest on top; a saved edit stays right under the version it came from.
          const listed = revs.filter((r) => !r.edit || !revs.some((v) => v.id === r.edit!.of)).reverse()
            .flatMap((r) => [r, ...revs.filter((e) => e.edit?.of === r.id && e.id !== r.id)]);
          const pick = (id: string) => {
            chooseRevision(id);
            if (narrow) setNav(false);
          };
          return (
            <div key={direction.id}>
              <button type="button" data-act={`rev:${newest.id}`} aria-expanded={revs.length > 1 ? open : undefined}
                className={`dr-b dr-line dr-way${open ? " is-active" : ""}`} onClick={() => pick(newest.id)}>
                <Letter run={run} rev={newest} short />
                <span className="dr-grow dr-clip">{direction.name}</span>
                {revs.length === 1 && approved.has(newest.id) ? <Check aria-hidden /> : null}
                {revs.length > 1 ? <small>{revs.length}</small> : null}
              </button>
              {open && revs.length > 1 ? (
                <div className="dr-indent">
                  {listed.map((r) => r.edit ? (
                    // a saved edit, "edit N" under the version it came from.
                    <button key={r.id} type="button" data-act={`rev:${r.id}`}
                      className={`dr-b dr-line ee-navedit${r.id === current.revision ? " is-active" : ""}`}
                      onClick={() => pick(r.id)}>
                      <span className="ee-navchip">e{r.edit.number}</span>
                      <span className="ee-navtext"><b>edit {r.edit.number}</b>
                        {r.edit.changes ? <small>{r.edit.changes} change{r.edit.changes === 1 ? "" : "s"}{r.edit.by ? ` · ${r.edit.by}` : ""}</small> : null}</span>
                      {savedEdit && r.boards.some((b) => `${props.root}/${b.entry}` === savedEdit.savedPath) ? <span className="ee-new">New</span> : null}
                    </button>
                  ) : (
                    <button key={r.id} type="button" data-act={`rev:${r.id}`} title={r.title} aria-label={`${r.label} · ${r.title}`}
                      className={`dr-b dr-line${r.id === current.revision ? " is-active" : ""}`}
                      onClick={() => pick(r.id)}>
                      <b>{r.label}</b><span className="dr-grow dr-clip">{r.title}</span>
                      {approved.has(r.id) ? <Check aria-hidden /> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      <div className="dr-sidebody dr-sideend">
        <Btn act="history" label="Version history" icon={<History aria-hidden />} className="dr-line" onClick={() => setSheet({ kind: "history" })} />
      </div>
      {canBranch ? (
        <div className="dr-sidefoot">
          <Btn act="branch" label={`Branch from ${rev.label}`} icon={<GitFork aria-hidden />} className="dr-line" onClick={() => setSheet({ kind: "branch" })} />
        </div>
      ) : null}
    </aside>
  );
  const navigator = nav && !leftHosted ? navigatorContent : null;

  const revisionSelect = (pick: "left" | "right", value: string, onChange: (id: string) => void, withVersions = false) => (
    <select className="dr-select" data-pick={pick} aria-label={`Select ${pick} revision`} value={value}
      onChange={(event) => onChange(event.target.value)}>
      {revisions.flatMap((r) => {
        const versions = withVersions ? versionsOf(r) : [];
        return versions.length > 1
          ? versions.map((v) => <option key={`${r.id}@${v.number}`} value={`${r.id}@${v.number}`}>{`${revisionOptionLabel(run, r)} · v${v.number}`}</option>)
          : [<option key={r.id} value={r.id}>{revisionOptionLabel(run, r)}</option>];
      })}
    </select>
  );
  const stateToggle = screen.states.length > 1 ? (
    <Btn act="empty" label={screen.states.find((s) => s.id === current.state)?.label ?? ""} className="dr-btn"
      onClick={() => {
        const index = screen.states.findIndex((s) => s.id === current.state);
        setSel(selectBoard(run, current, { state: screen.states[(index + 1) % screen.states.length]!.id }));
        resetCamera();
      }} />
  ) : null;
  const versionsOf = (r: DesignRunRevision) => {
    const b = boardFor(r, current);
    return b ? compareVersions[`${props.root}/${b.entry}`] ?? [] : [];
  };
  const otherVersions = versionsOf(runRevision(run, otherRev)!);
  const leftVersion = otherVersions.length > 1
    ? (otherVersion !== null && otherVersions.some((v) => v.number === otherVersion) ? otherVersion : otherVersions.at(-1)!.number)
    : null;
  const leftValue = leftVersion !== null ? `${otherRev}@${leftVersion}` : otherRev;
  // "· N text changes": text runs that differ between the two boards shown (the live side shows its newest version).
  const textChanges = (() => {
    const left = otherVersions.length ? (otherVersions.find((v) => v.number === leftVersion) ?? otherVersions.at(-1)!) : null;
    // The live side counts the version it actually shows: the linked one, else the newest.
    const liveBoardPath = boardFor(rev, current) ? `${props.root}/${boardFor(rev, current)!.entry}` : "";
    const rightVersions = versionsOf(rev);
    const right = (linkedVersion?.path === liveBoardPath ? rightVersions.find((v) => v.number === linkedVersion.version) : undefined)
      ?? rightVersions.at(-1) ?? null;
    if (!left && !right) return null;
    const a = left?.texts ?? {};
    const b = right?.texts ?? {};
    return new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => a[k] !== b[k])).size;
  })();
  const head = (
    <div className="dr-head">
      {focus || compare ? <Icon act="exit" label={`Return to ${mode}`} icon={<ArrowLeft aria-hidden />} onClick={exitView} /> : null}
      <select className="dr-select" data-pick="page" aria-label="Screen" value={current.screen}
        onChange={(event) => chooseScreen(event.target.value)}>
        {run.screens.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>
      {stateToggle}
      <span className="dr-vline" />
      {compare ? (
        <>
          {revisionSelect("left", leftValue, (value) => {
            const [id, v] = value.split("@") as [string, string | undefined];
            const version = v ? Number(v) : null;
            if (id === current.revision && version === null) chooseRevision(otherRev);
            setOther(id);
            setOtherVersion(version);
          }, true)}
          <small>vs{textChanges !== null ? ` · ${textChanges} text change${textChanges === 1 ? "" : "s"}` : ""}</small>
        </>
      ) : null}
      {compare || !map
        ? revisionSelect("right", current.revision, chooseRevision)
        : <span className="dr-muted dr-desk">{artboards} artboard{artboards === 1 ? "" : "s"}</span>}
      <span className="dr-grow" />
      {viewports.desktop ? <Icon act="desktop" label="Desktop" icon={<Monitor aria-hidden />} active={!phone} onClick={() => chooseViewport("desktop")} /> : null}
      {viewports.phone ? <Icon act="phone" label="Phone" icon={<Smartphone aria-hidden />} active={phone} onClick={() => chooseViewport("phone")} /> : null}
      <span className="dr-vline" />
      {canBranch ? <Icon act="branch" label={`Branch from ${rev.label}`} icon={<GitFork aria-hidden />} onClick={() => setSheet({ kind: "branch" })} /> : null}
      <Btn act="compare" label="Compare" icon={<Columns2 aria-hidden />} className={`dr-btn${compare ? " is-active" : ""}`}
        text={pane.width < 670 || compare ? null : "Compare"} pressed={compare} onClick={toggleCompare} />
    </div>
  );

  const label = (r: DesignRunRevision, withFocus: boolean) => (
    <div className="dr-label" data-act={`rev:${r.id}`} onClick={() => chooseRevision(r.id)}>
      <Letter run={run} rev={r} />
      <b className="dr-clip dr-grow">{map && !r.edit ? r.title : boardTitle(run, r)}</b>
      {edited.has(`${props.root}/${boardFor(r, current)?.entry}`) ? <span title="Edited"><Pencil aria-hidden /></span> : null}
      {approved.has(r.id) ? <span className="dr-live"><Check aria-hidden /></span> : null}
      {withFocus ? (
        <Icon act={`board-focus/${r.id}`} label={`Focus ${r.label}`} icon={<Maximize2 aria-hidden />}
          onClick={() => enterFocus(r.id)} />
      ) : null}
    </div>
  );

  const liveBoard = (r: DesignRunRevision, displayWidth: number, withFocus: boolean, inTile = false) => {
    const board = boardFor(r, current)!;
    const path = `${props.root}/${board.entry}`;
    const problem = props.broken?.[board.entry];
    if (problem) {
      // G9: the board's frame with the reason; no guest is created.
      const height = Math.round((displayWidth * viewport.height) / viewport.width);
      return (
        <div className="dr-scroller"><div className="dr-compare" style={{ width: displayWidth }}>
          <div className="dr-tile is-selected" style={{ width: displayWidth, height }}>
            {inTile ? null : label(r, withFocus)}
            <div className="dr-frame"><p className="dr-missing" role="alert">{problem}</p></div>
          </div>
        </div></div>
      );
    }
    return (
      <MockupReviewHost
        key={linkedVersion?.path === path ? `${path}#v${linkedVersion.version}` : path}
        {...(linkedVersion?.path === path ? { initialVersion: linkedVersion.version } : {})}
        path={path}
        name={`${r.label} · ${screen.label}`}
        inSurfaceFrame
        initialCanvasMode={tool === "note" ? "note" : "look"}
        initialReviewTool="note"
        // 's Notes panel lists the run's notes; the board's own notes panel stays closed (one list).
        initialNotesOpen={false}
        onHeaderChange={setHost}
        onFileChange={onBoardFile}
        sourceAgent={props.sourceAgent ?? null}
        board={{ width: viewport.width, height: viewport.height, displayWidth }}
        boardLabel={inTile ? undefined : label(r, withFocus)}
        elementEdit={path === editPath && editSpec ? {
          edit: editSpec,
          onInspect,
          // Phone: a small bar above the tapped element (edit-element design 7).
          editBar: compact && editInfo && !phoneSheet ? {
            rect: editInfo.rect,
            // Edit opens the sheet and asks the page to bring the element above it.
            node: <PhoneEditBar info={editInfo} onEdit={() => {
              setPhoneSheet("edit");
              selectElement({ selector: editInfo.selector });
            }}
              onParent={() => editInfo.parent && selectElement({ selector: editInfo.parent })}
              onDuplicate={() => change(arrangeOp(editInfo, "duplicate"))}
              onRemove={() => change(arrangeOp(editInfo, "remove"))} />,
          } : null,
        } : null}
        openNoteRequest={openRequest && openRequest.path === path ? openRequest : null}
        pickAt={inTile && pendingPick && pendingPick.revision === r.id ? pendingPick : null}
        onPickAtDone={() => setPendingPick(null)}
        linkedNoteId={linkedId}
        linkPulse={compact}
        revealNote={revealReq}
      />
    );
  };

  // Only versions in or near view ask for their picture; one far off keeps its empty frame.
  const near = (t: { x: number; y: number }) => {
    const x = layout.originX + camera.dx + t.x;
    const y = layout.originY + camera.dy + t.y;
    const margin = 240;
    return x + layout.tileWidth > -margin && y + layout.tileHeight > -margin
      && x < (stageSize.width || 800) + margin && y < (stageSize.height || 600) + margin;
  };
  let stageBody: ReactNode;
  if (map) {
    stageBody = (
      <div ref={boardRef} className={`dr-board${layout.tileWidth < 150 ? " is-far" : ""}`} style={{ left: layout.originX, top: layout.originY, transform: `translate(${camera.dx}px, ${camera.dy}px)` }}>
        {layout.frames.map((f) => {
          const direction = run.directions.find((d) => d.id === f.direction)!;
          const count = directionRevisions(run, direction.id).length;
          const on = direction.id === rev.direction;
          return (
            <div key={f.direction} className={`dr-lane${on ? " is-on" : ""}`} style={{ left: f.x, top: f.y, width: f.width, height: f.height }}>
              <div className="dr-lane-name" data-lane={direction.id} title="Drag to move this direction. Double-click puts it back."
                onDoubleClick={() => {
                  if (!moves.now[direction.id]) return;
                  const { [direction.id]: _, ...rest } = moves.now;
                  settleMoves({ now: rest, done: [...moves.done, moves.now].slice(-50), undone: [] });
                }}>
                <span className="dr-letter" aria-hidden>{direction.letter}</span>
                <b className="dr-clip">{direction.name}</b>
                {count > 1 ? <small>{count} versions</small> : null}
              </div>
            </div>
          );
        })}
        <svg className="dr-wires" width="1" height="1" aria-hidden>
          {[...layout.wires].sort((a, b) => Number(line.has(a.to)) - Number(line.has(b.to))).map((w) => (
            <g key={`${w.from}-${w.to}`} className={line.has(w.to) && line.has(w.from) ? "is-line" : undefined}>
              <path className="dr-wire" d={w.d} />
              <path className="dr-tip" d="M-8.5-5L-1.5 0L-8.5 5" transform={`translate(${w.tip.x} ${w.tip.y}) rotate(${w.tip.turn})`} />
            </g>
          ))}
        </svg>
        {layout.tiles.map((t) => {
          const r = runRevision(run, t.revision)!;
          return (
            <PreviewTile key={t.revision} run={run} rev={r} root={props.root} sel={current}
              selected={t.revision === current.revision} inLine={line.has(t.revision)} near={near(t)} x={t.x} y={t.y} width={layout.tileWidth} height={layout.tileHeight}
              viewport={viewport} label={label(r, true)} onClick={(point, second) => onTileClick(t.revision, point, second)}
              problem={props.broken?.[boardFor(r, current)?.entry ?? ""]}
              shown={boardFor(r, current) ? pictureVersion(`${props.root}/${boardFor(r, current)!.entry}`) : null}
              pins={notes.filter((n) => !n.resolved && n.boards.some((b) => b.revision === r.id && b.screen === current.screen && b.state === current.state && b.viewport === current.viewport))}
              linkedId={linkedId}
              // a pin selects its note in the dock (Reply and Resolve sit in the docked card).
              onPin={(n) => pickPin(n.threadId)}
              live={t.revision === current.revision && (tool === "note" || tool === "edit")
                ? liveBoard(r, layout.tileWidth, false, true) : undefined} />
          );
        })}
      </div>
    );
  } else {
    const pair = compare ? runRevision(run, otherRev) : null;
    const boardHeight = Math.round(boardWidth / (viewport.width / viewport.height));
    stageBody = pair ? (
      // compare: the other board and the selected one side by side (stacked below 630 px),
      // matched by screen, state and viewport, at one shared zoom. Both stay interactive.
      <div className="dr-scroller">
        <div className="dr-compare" style={{ width: two ? boardWidth * 2 + 24 : boardWidth }}>
          <CompareBoard run={run} rev={pair} root={props.root} sel={current} width={boardWidth} height={boardHeight}
            viewport={viewport} label={label(pair, true)} version={leftVersion} />
          <div className="dr-live-board" data-paired="" style={{ width: boardWidth, height: boardHeight }}>
            {liveBoard(rev, boardWidth, true)}
          </div>
        </div>
      </div>
    ) : (
      <div className="dr-scroller dr-scroller-live">
        <div className="dr-live-board">{liveBoard(rev, boardWidth, true)}</div>
      </div>
    );
  }

  // the phone picks on a tap, so the hint says so; it steps aside once a note card or sheet is open.
  const touch = typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-mobile");
  const float = (tool === "note" || (tool === "edit" && !editInfo && !draft.ops.length && !draft.undone.length && !savedEdit)) && !sheet
    ? <div className="dr-float">{tool === "note"
      ? (touch ? "Tap a spot to comment" : "Select a spot to comment")
      : (touch ? "Tap an element to edit it" : <>Click an element to edit it · <kbd>↑</kbd> <kbd>↓</kbd> wider or narrower · <kbd>Esc</kbd> stops</>)}</div>
    : map ? (
      <div className="dr-canvasmeta">
        <span className="dr-path"><GitBranch aria-hidden /><b className="dr-clip">{runDirection(run, rev).name} / {rev.label}</b></span>
        <span className="dr-grow" />
        <span className="dr-desk">Drag to pan · Double-click to focus</span>
        <span className="dr-compact">Double-tap to focus</span>
      </div>
    ) : null;

  // the bar at the top of the stage: unsaved changes, the saved version, or a draft to come back to.
  const stageBar = editing && !compact && (draft.ops.length || draft.undone.length) ? (
    <UnsavedBar draft={draft} failed={editFailed} sourceName={sourceName} hot={hotOp?.id ?? null}
      onHover={setHotOp} onRevert={(op) => setDraft(revertOp(draft, op.id))} onRedo={editRedo}
      onDiscard={() => {
        setDraft(emptyDraft);
        notify(`Discarded. ${sourceName} shows as it is.`);
      }}
      onSave={() => setSheet({ kind: "save" })} />
  ) : savedEdit && !(editing && draft.ops.length) ? (
    <SavedBar name={savedEdit.savedPath.split("/").pop() ?? ""} from={savedEdit.from} owner={ownerName} sent={savedEdit.sent}
      onCompare={() => {
        setOther(savedEdit.fromRevision);
        setCompare(true);
        setFocus(false);
        setTool("look");
      }}
      onSend={() => setSheet({ kind: "send" })} onClose={() => setSavedEdit(null)} />
  ) : !editing && draft.ops.length ? (
    <DraftBadge count={draft.ops.length} onResume={() => selectTool("edit")} />
  ) : compact && editing && draft.ops.length && !phoneSheet ? (
    <div className="ee-dirtywrap is-phone">
      <button type="button" className="ee-dirty ee-draft" data-act="review-edits" onClick={() => setPhoneSheet("list")}>
        <i className="ee-dot" aria-hidden /><b>{draft.ops.length} unsaved</b><span className="ee-lk">Review</span>
      </button>
    </div>
  ) : null;
  const inspector = editing && !compact ? (
    <EditPanel info={editInfo} draft={draft} ctx={changeCtx} lens={lensColours}
      fromNote={fromNote ? { number: fromNote.number, text: fromNote.body } : null} count={draft.ops.length}
      onChange={change} onRevertSection={(section) => editInfo && setDraft(revertSection(draft, editInfo.selector, section))}
      onSelect={(selector) => selectElement({ selector })}
      onClose={() => setTool("look")}
      onBackToNotes={() => {
        setTool("look");
        setRailed(false);
        setNotesOpen(true);
      }}
      onSave={() => setSheet({ kind: "save" })} />
  ) : null;
  const phoneEdit = editing && compact && phoneSheet === "edit" && editInfo ? (
    <PhoneEditSheet info={editInfo} draft={draft} ctx={changeCtx} lens={lensColours} count={draft.ops.length}
      onChange={change} onRevertSection={(section) => setDraft(revertSection(draft, editInfo.selector, section))}
      onSelect={(selector) => selectElement({ selector })} onClose={() => setPhoneSheet(null)}
      onUndo={editUndo} canUndo={draft.ops.length > 0} onReview={() => setPhoneSheet("list")}
      onSave={() => setSheet({ kind: "save" })} />
  ) : editing && compact && phoneSheet === "list" ? (
    <PhoneChangeList draft={draft} failed={editFailed} sourceName={sourceName} editName={editName}
      onRevert={(op) => setDraft(revertOp(draft, op.id))} onUndo={editUndo} onRedo={editRedo}
      onDiscard={() => {
        setDraft(emptyDraft);
        setPhoneSheet(null);
      }}
      onSave={() => setSheet({ kind: "save" })} onClose={() => setPhoneSheet(null)} />
  ) : null;

  const dock = (
    <div className="dr-bottom">
      <div className="dr-dock" role="toolbar" aria-label="Tools">
        {([
          ["look", map ? "Select" : "Look", map ? <MousePointer2 aria-hidden /> : <Eye aria-hidden />],
          ...(map ? [["pan", "Pan", <Hand aria-hidden key="h" />]] : []),
          ["note", "Note", <MessageSquarePlus aria-hidden />],
          ["edit", "Edit", <Pencil aria-hidden />],
        ] as [DesignRunTool, string, ReactNode][]).map(([k, t, i]) => (
          <Btn key={k} act={k} label={t} icon={i} className={tool === k ? "is-active" : ""} pressed={tool === k}
            onClick={() => selectTool(k)} />
        ))}
        <span className="dr-vline" />
        <Btn act="undo" label="Undo" icon={<Undo2 aria-hidden />} text={null} className="" disabled={undoesMoves ? !moves.done.length : !editing || !draft.ops.length} onClick={undoesMoves ? undoMove : editUndo} />
        <Btn act="redo" label="Redo" icon={<Redo2 aria-hidden />} text={null} className="" disabled={undoesMoves ? !moves.undone.length : !editing || !draft.undone.length} onClick={undoesMoves ? redoMove : editRedo} />
      </div>
      <div className="dr-zoom" role="group" aria-label="Zoom">
        <Icon act="minus" label="Zoom out" icon={<Minus aria-hidden />} onClick={() => adjust(zoom[zoomKey] * 0.8)} />
        <Btn act="fit" label="Fit to pane" className="dr-pct" text={`${Math.round(scale * 100)}%`}
          onClick={() => {
            resetCamera();
            requestReveal();
          }} />
        <Icon act="plus" label="Zoom in" icon={<Plus aria-hidden />} onClick={() => adjust(zoom[zoomKey] * 1.25)} />
        <Icon act={focus || compare ? "exit" : "focus"} label={map ? `Focus ${rev.label}` : "Toggle focus"}
          icon={focus || compare ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
          onClick={() => (focus || compare ? exitView() : enterFocus())} />
      </div>
    </div>
  );

  const history = props.history ?? [
    ...defaultHistory(run),
    ...(props.approvalHistory
      ? props.approvalHistory.map((e) => `${e.kind === "approved" ? "Approved" : "Reopened"} ${runRevision(run, e.revision)?.label ?? e.revision}`)
      : [...approved].map((id) => `Approved ${runRevision(run, id)?.label ?? "revision"}`)),
    ...[...(props.superseded ?? [])].map((id) => `${runRevision(run, id)?.label ?? "Revision"} changed after approval · In review again`),
  ];
  const sheetBody = (() => {
    if (!sheet) return null;
    const close = () => setSheet(null);
    const frame = (title: string, body: ReactNode, action?: ReactNode) => (
      <ModalDialog title={title} onClose={close} closeOnOverlayMouseDown bodyClassName="dr-sheet" footer={action}
        formProps={{ onSubmit: (event) => event.preventDefault() }}>
        {body}
      </ModalDialog>
    );
    if (sheet.kind === "history") {
      return frame("Version history", <div className="dr-log">{history.slice().reverse().map((line, i) => <div key={i}>{line}</div>)}</div>);
    }
    if (sheet.kind === "approve") {
      const open = notes.filter((n) => !n.resolved && n.boards.some((b) => b.revision === rev.id)).length;
      const coverage = revisionCoverage(run, rev);
      // HOLD r2 (Sender): an approval covers a revision's latest review versions. While a link shows an
      // older version, the sheet refuses and routes to the latest for review instead.
      const livePath = boardFor(rev, current) ? `${props.root}/${boardFor(rev, current)!.entry}` : "";
      const historical = linkedVersion && linkedVersion.path === livePath && linkedVersion.version < linkedVersion.latest ? linkedVersion : null;
      if (historical) {
        return frame(`Review ${rev.label} · ${runDirection(run, rev).name}`, (
          <p>You're viewing {rev.label} v{historical.version}. Its latest is v{historical.latest}, and an approval covers the latest only. Review v{historical.latest} first, then approve it.</p>
        ), (
          <Button variant="primary" type="submit" onClick={() => {
            setLinkedVersion(null);
            close();
          }}>Review latest (v{historical.latest})</Button>
        ));
      }
      return frame(`Review ${rev.label} · ${runDirection(run, rev).name}`, (
        <>
          <p>Approve {coverage.sheetText} at {coverage.sizes}? {open} open notes stay attached.</p>
          {coverage.gaps.length ? <small>Not in {rev.label}: {coverage.gaps.join("; ")}. The approval covers only what {rev.label} has.</small> : null}
          {!run.ticket || props.ticketPicker ? <ApproveTicketField picker={props.ticketPicker} /> : null}
          {props.approveUnavailable ? <small>{props.approveUnavailable}</small> : null}
        </>
      ), (
        <Button variant="primary" type="submit" disabled={!props.onApprove || (Boolean(props.scopeHash) && !sheetScope)}
          onClick={async () => {
            if (!props.onApprove) return;
            try {
              const reopening = isApproved;
              await props.onApprove(rev.id, sheetScope?.revision === rev.id ? sheetScope.hash : undefined, props.ticketPicker ? props.ticketPicker.value : undefined);
              close();
              notify(reopening ? `Reopened ${rev.label}` : `Approved ${rev.label} · ${coverage.screensText}, ${coverage.sizesShort}`);
            } catch (error) {
              notify(error instanceof Error ? error.message : "Could not record approval.");
            }
          }}>{isApproved ? "Reopen review" : "Approve"}</Button>
      ));
    }
    if (sheet.kind === "save") {
      const notesHere = notes.filter((n) => n.path === editPath && !n.resolved).length;
      return frame("Save as new version", (
        <SaveSheetBody count={draft.ops.length} editName={editName} folder={folderName} sourceName={sourceName} notes={notesHere}
          owner={ownerName} sendAfter={sendAfter} onSendAfter={setSendAfter} />
      ), (
        <>
          <Button variant="ghost" onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" data-act="confirm-save" disabled={busy || !draft.ops.length} onClick={async () => {
            setBusy(true);
            try {
              close();
              setPhoneSheet(null);
              await saveEdits(sendAfter);
            } catch (error) {
              notify(error instanceof Error ? error.message : "Could not save the new version.");
            } finally {
              setBusy(false);
            }
          }}><Check aria-hidden />Save as new version</Button>
        </>
      ));
    }
    if (sheet.kind === "send" && savedEdit) {
      const owner = ownerName ?? "owner";
      return frame(`Send to @${owner}`, (
        <SendSheetBody owner={owner} ops={savedEdit.ops} note={savedEdit.ops.find((op) => op.note)?.note ?? null}
          extra={sendExtra} onExtra={setSendExtra} markNote={markNote} onMarkNote={setMarkNote} />
      ), (
        <>
          <Button variant="ghost" onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" data-act="confirm-send" disabled={busy} onClick={async () => {
            setBusy(true);
            try {
              await sendEdits(savedEdit, sendExtra, markNote);
              setSendExtra("");
              close();
            } catch (error) {
              notify(`Not sent: ${error instanceof Error ? error.message : String(error)}`);
            } finally {
              setBusy(false);
            }
          }}><Send aria-hidden />Send</Button>
        </>
      ));
    }
    if (sheet.kind === "branch" && canBranch) {
      const count = run.screens.length;
      const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
      return frame(`Branch from ${rev.label}`, (
        <>
          <p>Start a new direction with a copy of {count === 1 ? "this screen" : `these ${words[count] ?? count} screens`} and their current text. Review notes stay with the original.</p>
          <label>Direction name<input name="direction" required maxLength={28} placeholder="Quiet rail" autoFocus /></label>
        </>
      ), (
        <Button variant="primary" type="submit" disabled={!props.onBranch}
          onClick={async (event) => {
            const form = event.currentTarget.form;
            const name = (form?.elements.namedItem("direction") as HTMLInputElement | null)?.value.trim() ?? "";
            if (!name || !props.onBranch) return;
            try {
              const created = await props.onBranch(rev.id, name);
              close();
              setPendingRevision(created);
            } catch (error) {
              notify(error instanceof Error ? error.message : "Could not create the branch.");
            }
          }}>Create branch</Button>
      ));
    }
    if (sheet.kind === "missing" && missing) {
      return frame("Not in this mock-up", (
        <p>{describeTarget(run, missing)} isn't in {run.title}. Choose a revision in the navigator, or open the published default.</p>
      ), (
        <Button variant="primary" type="submit" onClick={() => {
          setSel(run.default);
          onTargetConsumed?.();
          close();
        }}>Open {runRevision(run, run.default.revision)?.label ?? "default"}</Button>
      ));
    }
    return null;
  })();

  const notesDockNode = (hosted: boolean) => (
    <NotesDock run={run} resolvedFold={resolvedFold} sourceAgent={props.sourceAgent} onSent={refreshNotes} notes={notes} current={current} layout={hosted ? "panel" : editing && !compact ? "rail" : dockLayout}
      hosted={hosted}
      livePath={map ? null : liveBoardPath} hot={compact ? null : hot} picked={picked} replying={replying}
      owner={host?.ownerControl} ownerLabel={host?.ownerLabel ?? null} listRef={listRef}
      waiting={<WaitingNotes notes={notes} islandPath={host ? liveBoardPath : null} sourceAgent={props.sourceAgent ?? null}
        labelOf={(n) => runRevision(run, n.boards[0]?.revision ?? "")?.label ?? ""} onSent={refreshNotes} />}
      onHover={(id) => !compact && setHot(id)}
      onPick={pickNote}
      onLocate={(n) => locate(n, false)}
      onReply={(id) => {
        setReplying(id);
        if (id) setPicked(id);
      }}
      onSend={sendReply}
      onResolve={resolveNote}
      onClose={() => {
        if (hosted) {
          rightControls.close();
        } else {
          setNotesOpen(false);
          returnFocus("Notes");
        }
      }}
      onCollapse={() => setRailed(true)}
      onExpand={() => {
        setRailed(false);
        if (editing) {
          setTool("look");
          if (hosted) rightControls.openTab("notes");
          else setNotesOpen(true);
        }
      }}
      onEditElement={editFromNote}
      noPeek={editing && !compact}
      onNewNote={() => {
        if (tool === "note") {
          if (narrow && !hosted) setNotesOpen(false);
        } else selectTool("note");
      }}
      onStep={stepNote}
      onList={() => setPhonePeek(null)} />
  );

  return (
    <div ref={rootRef} className="dr" data-testid="design-run" onKeyDown={onKeyDown} tabIndex={-1}>
      <WholeScreenLeftTab id="mockups" label="Mock-ups" Icon={LayoutGrid}>
        {navigatorContent}
      </WholeScreenLeftTab>
      <WholeScreenRightTab id="notes" label="Notes" badge={openNotes}>
        {notesDockNode(true)}
      </WholeScreenRightTab>
      {props.warning ? <p className="dr-warning" role="status">{props.warning}</p> : null}
      <div className="dr-body" ref={bodyRef} onPointerDownCapture={onBodyPointerDown}>
        {/* the docked Notes overlay a narrow pane with no scrim, so the board stays visible. */}
        {narrow && nav && !leftHosted ? <div data-act="clear" className="dr-scrim" onClick={() => {
          setNav(false);
          setNotesOpen(false);
        }} /> : null}
        {navigator}
        <main className="dr-main">
          {head}
          <div ref={stageRef} className={`dr-stage${map ? " is-map" : ""}${dragging ? " is-dragging" : ""}`} data-tool={tool}
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={() => endDrag()} onPointerCancel={() => endDrag(true)}
            onMouseOver={onStageOver} onMouseOut={onStageOut} onClickCapture={onStageClickCapture}>
            {stageBody}
            {float}
            {stageBar}
          </div>
          {dock}
        </main>
        {inspector}
        {!rightHosted && (notesOpen || (editing && !compact)) ? notesDockNode(false) : null}
        {!rightHosted && (notesOpen || editing) && !compact ? (
          <LeaderOverlay bodyRef={bodyRef} linked={linkedId} note={noteById(linkedId)} overlay={narrow}
            onCue={(id) => {
              cueHeld.current = false;
              setPicked(id);
              panTo(id);
            }}
            onCueHover={(inside) => {
              cueHeld.current = inside;
              if (!inside) setHot(null);
              else window.clearTimeout(hoverTimer.current);
            }}
            onCovered={(id, dx) => {
              if (map) setCamera((c) => ({ dx: c.dx - dx, dy: c.dy }));
              else centreLive(id, "x");
            }} />
        ) : null}
      </div>
      {phoneEdit}
      {sheetBody ? createPortal(sheetBody, document.body) : null}
      {toast ? <div className="dr-toast" role="status">{toast}</div> : null}
      <BoardPreviewRenderer />
    </div>
  );
}

function describeTarget(run: DesignRunManifest, target: Partial<DesignRunSelection>): string {
  const rev = target.revision ? runRevision(run, target.revision) : null;
  const screen = target.screen ? run.screens.find((s) => s.id === target.screen) : null;
  const version = (target as { version?: number }).version;
  const parts = [rev?.label ?? target.revision, screen?.label ?? target.screen, target.state, target.viewport,
    version ? `v${version}` : null].filter(Boolean);
  return parts.length ? `The linked board (${parts.join(" · ")})` : "The linked board";
}

function defaultHistory(run: DesignRunManifest): string[] {
  const groups = new Map<string, DesignRunRevision[]>();
  for (const r of orderedRevisions(run)) {
    const key = r.publishedAt ?? "";
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const lines: string[] = [];
  for (const revs of groups.values()) {
    const branched = revs.filter((r) => runDirection(run, r).from && directionRevisions(run, r.direction)[0]?.id === r.id);
    for (const r of branched) {
      const from = runRevision(run, runDirection(run, r).from!.revision);
      lines.push(`Branched ${r.label} · ${runDirection(run, r).name} from ${from?.label ?? "an earlier revision"}`);
    }
    const published = revs.filter((r) => !branched.includes(r)).map((r) => r.label);
    if (published.length) lines.push(`Published ${listJoin(published)}`);
  }
  return lines;
}

function listJoin(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

type ServedBoard = { url: string; partition: string } | { error: string } | null;

/** A compare side: its own sandboxed guest, CSS-scaled at zoom 1, interactive, no review layer. */
function CompareBoard(props: {
  run: DesignRunManifest;
  rev: DesignRunRevision;
  root: string;
  sel: DesignRunSelection;
  width: number;
  height: number;
  viewport: { width: number; height: number };
  label: ReactNode;
  /** G10: this review version of the board (the newest when absent). */
  version?: number | null;
}) {
  const board = boardFor(props.rev, props.sel);
  const path = board ? `${props.root}/${board.entry}` : null;
  const [served, setServed] = useState<ServedBoard>(null);
  const wanted = props.version ?? null;
  // The compare side shows its own file's saved text edits, like the live board (5.3). It is served
  // at its newest review version, as the live board is; the edits are applied by the desktop picker
  // or, on the phone, by the frame (MobileMockupFrame texts).
  const reviewApi = useLensRuntimeOptional()?.comments?.review;
  const [texts, setTexts] = useState<{ key: string; text: string }[]>([]);
  const [shown, setShown] = useState<{ path: string; version?: { version: number; sourceHash: string } } | null>(null);
  useEffect(() => {
    setTexts([]);
    setShown(null);
    if (!path) return;
    if (!reviewApi) {
      setShown({ path });
      return;
    }
    let live = true;
    reviewApi.open(path).then((file) => {
      if (!live) return;
      const latest = (wanted !== null ? file.versions.find((v) => v.number === wanted) : undefined) ?? file.versions.at(-1);
      setTexts(Object.entries(latest?.texts ?? {}).map(([key, text]) => ({ key, text })));
      setShown(latest && file.versions.length > 1
        ? { path, version: { version: latest.number, sourceHash: latest.source_hash } }
        : { path });
    }, () => live && setShown({ path }));
    return () => {
      live = false;
    };
  }, [path, reviewApi, wanted]);
  const servedKey = shown ? `${shown.path}|${shown.version?.version ?? ""}|${shown.version?.sourceHash ?? ""}` : "";
  useEffect(() => {
    setServed(null);
    const bridge = window.lensElectron;
    if (!shown || !bridge?.mockupOpen) return;
    let live = true;
    let token: string | null = null;
    const input = shown.version ? { filePath: shown.path, review: shown.version } : { filePath: shown.path };
    bridge.mockupOpen(input).then(
      (result) => {
        if (!result) return;
        token = result.token;
        if (live) setServed({ url: result.url, partition: result.partition });
        else void bridge.mockupClose?.(result.token);
      },
      (error: unknown) => live && setServed({ error: error instanceof Error ? error.message : "Could not display this board." }),
    );
    return () => {
      live = false;
      if (token) void bridge.mockupClose?.(token);
    };
  }, [servedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const scale = props.width / props.viewport.width;
  const [guestId, setGuestId] = useState<number | null>(null);
  useEffect(() => {
    const bridge = window.lensElectron;
    if (guestId === null || !bridge?.mockupPick) return;
    void bridge.mockupPick({ webContentsId: guestId, picking: false, targets: [], ...(texts.length ? { texts } : {}) }).catch(() => undefined);
  }, [guestId, texts]);
  return (
    <div className="dr-tile" data-r={props.rev.id} style={{ width: props.width, height: props.height }}>
      {props.label}
      <div className="dr-frame">
        {!board ? (
          // G9: the matching board is missing; reselect with the left picker.
          <p className="dr-missing">Not in {props.rev.label}</p>
        ) : served && "url" in served && served.partition === "lens-mobile" ? (
          // Phone: the browser has no guest; the board's page is drawn in a sandboxed frame at its size.
          <div className="dr-compare-guest" aria-label={`${props.rev.label} · compare`}
            style={{ width: props.viewport.width, height: props.viewport.height, transform: `scale(${scale})` }}>
            <MobileMockupFrame url={served.url} name={`${props.rev.label} · compare`} texts={texts} />
          </div>
        ) : served && "url" in served ? (
          <webview
            aria-label={`${props.rev.label} · compare`}
            allowpopups={false}
            partition={served.partition}
            src={served.url}
            className="dr-compare-guest"
            style={{ width: props.viewport.width, height: props.viewport.height, transform: `scale(${scale})` }}
            ref={(element: (HTMLElement & { setZoomFactor?: (f: number) => void; getWebContentsId?: () => number }) | null) => {
              element?.addEventListener("dom-ready", () => {
                try {
                  element.setZoomFactor?.(1);
                  setGuestId(element.getWebContentsId?.() ?? null);
                } catch {
                  // Detached.
                }
              });
            }}
          />
        ) : served && "error" in served ? <p className="dr-missing" role="alert">{served.error}</p> : null}
      </div>
    </div>
  );
}

function PreviewTile(props: {
  run: DesignRunManifest;
  rev: DesignRunRevision;
  root: string;
  sel: DesignRunSelection;
  selected: boolean;
  /** The chosen version grew from this one. */
  inLine?: boolean;
  /** In or close to view. A picture already taken stays; a new one is only made when near. */
  near?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  viewport: { width: number; height: number };
  label: ReactNode;
  /** point: where on the board picture it was clicked, as fractions of the frame. */
  onClick: (point: { x: number; y: number } | null, second?: boolean) => void;
  still?: boolean;
  /** The live review guest replaces the picture (Note and Edit on the selected map board). */
  live?: ReactNode;
  pins?: RunNote[];
  onPin?: (note: RunNote) => void;
  /** the note the dock links to: its element is outlined and its pin lit. */
  linkedId?: string | null;
  problem?: string;
  /** the board's newest review version with its saved text edits; the picture shows it. */
  shown?: { review: { version: number; sourceHash: string }; texts: { key: string; text: string }[] } | null;
}) {
  const board = boardFor(props.rev, props.sel);
  const path = board ? `${props.root}/${board.entry}` : null;
  const shownKey = props.shown ? `${props.shown.review.version}:${props.shown.review.sourceHash}` : "";
  const request = useMemo(() => path && !props.problem
    ? {
      key: previewKey(path, props.shown?.review, props.viewport.width, props.viewport.height),
      path,
      ...(props.shown ? { review: props.shown.review, texts: props.shown.texts } : {}),
      width: props.viewport.width,
      height: props.viewport.height,
    }
    : null, [path, props.viewport.width, props.viewport.height, shownKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const near = props.near ?? true;
  const picture = useBoardPreview(request, near);
  // on the phone the picture is the page itself; its picker reports the page height pins need.
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  useEffect(() => {
    if (!near || !picture.html || !request) return;
    let port: MessagePort | undefined;
    const connect = (event: MessageEvent) => {
      if (port || !frameRef.current || event.source !== frameRef.current.contentWindow ||
          event.data !== "lens-mockup-picker" || event.ports.length !== 1) return;
      port = event.ports[0]!;
      port.onmessage = ({ data }) => {
        if (data?.type === "viewport" && Number.isFinite(data.height) && data.height >= 1 && data.height <= 1_000_000) {
          rememberPageHeight(request.key, data.height);
        }
      };
    };
    window.addEventListener("message", connect);
    return () => {
      window.removeEventListener("message", connect);
      if (port) port.onmessage = null;
      port?.close();
    };
  }, [near, picture.html, request?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className={`dr-tile${props.selected ? " is-selected" : ""}${props.inLine ? " is-line" : ""}`} data-r={props.rev.id} tabIndex={0}
      aria-label={`${props.rev.label} · ${boardTitle(props.run, props.rev)}`}
      style={props.still ? { width: props.width, height: props.height } : { left: props.x, top: props.y, width: props.width, height: props.height }}
      onClick={(event) => {
        if ((event.target as Element).closest("button")) return;
        const frame = (event.currentTarget as HTMLElement).querySelector(".dr-frame")?.getBoundingClientRect();
        const point = frame && frame.width > 0 && frame.height > 0
          && event.clientX >= frame.left && event.clientX <= frame.right && event.clientY >= frame.top && event.clientY <= frame.bottom
          ? { x: (event.clientX - frame.left) / frame.width, y: (event.clientY - frame.top) / frame.height }
          : null;
        props.onClick(point, event.shiftKey);
      }}>
      {props.label}
      {props.live ? <div className="dr-frame dr-frame-live">{props.live}</div> : <div className="dr-frame">
        <div className="dr-art" style={{ inset: 0, width: "100%", height: "100%" }}>
          {/* Far off, neither the picture nor a page is mounted; both are kept and come back at once. */}
          {!near ? null : picture.src ? <img alt="" src={picture.src} draggable={false} /> : picture.html ? (
            // Phone: the board's own page at its viewport size, scaled to the tile and inert.
            <iframe ref={frameRef} title={`${props.rev.label} preview`} tabIndex={-1} sandbox="allow-scripts" referrerPolicy="no-referrer"
              className="dr-art-frame" srcDoc={picture.html}
              style={{ width: props.viewport.width, height: props.viewport.height, transform: `scale(${props.width / props.viewport.width})` }} />
          ) : null}
          {props.problem ? <p className="dr-missing" role="alert">{props.problem}</p> : null}
          {!board ? <p className="dr-missing">Not in {props.rev.label}</p> : null}
        </div>
      </div>}
      {!props.live && picture.pageHeight ? (props.pins ?? []).map((n) => {
        // places a pin at 65% across and 60% down the noted element, kept inside the board.
        const [x, y, w, h] = n.rect;
        const ratio = picture.pageHeight! / props.viewport.height;
        const top = (y + h * 0.6) * ratio;
        const linked = props.linkedId === n.threadId;
        // a spot below the picture's first screen has no pin; the dock's line ends at a cue.
        if (top > 1) return <span key={n.threadId} className="dr-fold" data-note={n.threadId} aria-hidden />;
        const spotTop = y * ratio;
        return (
          <span key={n.threadId} className="dr-pin-group">
            <span className={`dr-spot${linked ? " is-linked" : ""}`} data-note={n.threadId} aria-hidden
              style={{ left: `${100 * x}%`, top: `${100 * spotTop}%`, width: `${100 * w}%`, height: `${100 * Math.min(h * ratio, 1 - spotTop)}%` }} />
            <button type="button" className={`dr-pin${linked ? " is-linked" : ""}`} data-note={n.threadId} aria-label={`Note ${n.number}`} title={n.body}
              style={{ left: `${100 * Math.max(0.02, Math.min(0.9, x + w * 0.65))}%`, top: `${100 * Math.max(0.1, Math.min(0.98, top))}%` }}
              onClick={(event) => {
                event.stopPropagation();
                props.onPin?.(n);
              }}>{n.number}</button>
          </span>
        );
      }) : null}
    </div>
  );
}

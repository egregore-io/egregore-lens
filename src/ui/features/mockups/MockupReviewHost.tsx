import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageSquarePlus, MousePointer2 } from "lucide-react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { useLensRuntimeOptional } from "@/runtime";
import type { ReviewFile, ReviewMark, ReviewVersion as StoredVersion } from "@/runtime/types/reviews";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useOperatorIdentity } from "@/stores/extensions/operatorIdentity";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { canSend, resolveCommentRecipients, sendThrough } from "@/ui/features/comments/sendComment";
import { reviewEntryAuthor } from "@/ui/features/explorer/review/reviewAuthor";
import { ReviewLayer } from "@/ui/features/explorer/review/ReviewLayer";
import {
  buildReviewMentionControl,
  REVIEW_MENTION_HINT,
  reviewNoteSentTo,
  reviewSendRoutes,
} from "@/ui/features/explorer/review/reviewMentions";
import type { ReviewAnchor, ReviewNote } from "@/ui/features/explorer/review/reviewTypes";
import { sendWaitingReviewNotes } from "@/ui/features/explorer/review/sendReviewNote";
import { reviewSnapshotItems } from "@/ui/features/explorer/review/sendReviewSnapshot";
import { MockupCanvas } from "./MockupCanvas";
import type { MockupEditSpec } from "./MobileMockupFrame";
import type { ElementInfo } from "./elementEdit/elementEditModel";
import { MockupCompareView, type ComparePane } from "./MockupCompareView";
import type { MockupHeaderState, MockupHeaderVersionOption } from "./mockupHeader";
import { countChangedTextRuns, useSiblingMockupVersions } from "./mockupVersions";
import { useMockupOwner } from "./useMockupOwner";
import { withOwnerLead } from "@/ui/features/comments/CommentMentions";

// T-332 (C47 N1): review a mock-up with the file review's own store and layer. Notes, replies,
// resolve, keep, delete and text edits go through comments.review exactly as Files does; only the
// canvas differs (the live mock-up, served by Lens). T-1172 (C47 N2): notes go to the mock-up's
// owner. T-1035 slice 1: Save never sends; the page's one Send island sends. T-981 (Operator 12-10):
// each waiting note goes to the owner plus the agents it @mentions, one ordinary Nexus send each,
// the note's text only (no screenshot).

const LATEST_VERSION_HINT = "Switch to the latest version to send.";

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 1.6;
const ZOOM_STEP = 0.2;

export type MockupReviewHostProps = Readonly<{
  path: string;
  name: string;
  inSurfaceFrame?: boolean;
  initialNotesOpen?: boolean;
  initialCanvasMode?: "look" | "note";
  initialReviewTool?: "note" | "edit";
  onReviewStateChange?: (state: {
    notesOpen: boolean;
    canvasMode: "look" | "note";
    reviewTool: "note" | "edit";
  }) => void;
  onHeaderChange?: (state: MockupHeaderState | null) => void;
  onSelectPath?: (path: string) => void;
  /** Every review file this host reads or saves (a run's Notes panel counts from it at once). */
  onFileChange?: (path: string, file: ReviewFile) => void;
  /** The agent whose chat message opened the mock-up: its default owner (T-1172). */
  sourceAgent?: string | null;
  /** A design run board (C47 R): constant viewport size, V2 label, its guest reported for previews. */
  board?: { width: number; height: number; displayWidth: number };
  boardLabel?: ReactNode;
  onGuest?: (guestId: number | null) => void;
  /** C47 R: Edit text picks go to the design run's V2 sheet with the shown review version. */
  /** Open one note from a design run's Notes panel. */
  openNoteRequest?: { id: string; serial: number } | null;
  /** G8: open this review version first (a run link's `version`); the latest otherwise. */
  initialVersion?: number;
  /** T-1574: pick at this point (fractions of the board) once this board is live. */
  pickAt?: { x: number; y: number; serial: number } | null;
  onPickAtDone?: () => void;
  onEditPick?: (pick: { anchor: ReviewAnchor; original: string; current: string; version: number; path: string }) => void;
  /** T-1765: a design run's docked note linked to this board (outline its element, light its pin). */
  linkedNoteId?: string | null;
  linkPulse?: boolean;
  /** T-1765: centre this note's element in the board without opening its card. */
  revealNote?: { id: string; serial: number } | null;
  /** T-1773: Edit (an element) on this board: the change set the page previews and its reports. */
  elementEdit?: {
    edit: MockupEditSpec | null;
    onInspect: (info: ElementInfo | null, failed: string[]) => void;
    editBar?: { rect: [number, number, number, number]; node: ReactNode } | null;
  } | null;
}>;

type Served =
  | { status: "loading" }
  | { status: "ready"; hash: string; url: string; partition: string }
  | { status: "error"; hash: string; message: string };

export function mockupNoteView(
  mark: ReviewMark,
  original: StoredVersion | undefined,
  shown: StoredVersion,
  operatorName?: string | null,
): ReviewNote {
  const [x, y, width, height] = mark.rect;
  const changed =
    original?.source_hash !== shown.source_hash ||
    (mark.key != null && original?.texts[mark.key] !== shown.texts[mark.key]);
  const addressed = mark.addressed_version !== null && mark.addressed_version <= shown.number;
  return {
    id: mark.thread.id,
    number: mark.number,
    version: mark.version,
    anchor: { page: mark.page, x, y, width, height, key: mark.key ?? undefined, quote: mark.quote ?? undefined },
    entries: mark.entries.map((e) => ({
      ...reviewEntryAuthor(e.author, operatorName),
      body: e.body,
      time: formatRelativeTime(e.created_at),
    })),
    resolved: mark.thread.state === "closed",
    state: addressed ? "ready" : mark.working ? "working" : mark.sent ? "sent" : "unsent",
    addressedVersion: mark.addressed_version ?? undefined,
    outdated: changed && !addressed && (mark.kept_version ?? 0) < shown.number,
    agent: mark.agent ?? undefined,
    sentTo: reviewNoteSentTo(mark.entries),
    sendable: false,
  };
}

/** Open a pinned review snapshot or an unversioned sibling on the Lens host. */
function useServedVersion(
  path: string,
  hash: string | undefined,
  version?: number,
  sourceHash?: string,
): Served | null {
  const [served, setServed] = useState<Served | null>(null);
  useEffect(() => {
    if (!hash) {
      setServed(null);
      return;
    }
    const bridge = window.lensElectron;
    if (!bridge?.mockupOpen) {
      setServed({ status: "error", hash, message: "Mock-ups open in the Lens desktop app." });
      return;
    }
    let live = true;
    let token: string | null = null;
    setServed({ status: "loading" });
    const input = version === undefined || sourceHash === undefined
      ? { filePath: path }
      : { filePath: path, review: { version, sourceHash } };
    bridge.mockupOpen(input)
      .then(
        (result) => {
          if (!result) return;
          if (live) {
            token = result.token;
            setServed({ status: "ready", hash, url: result.url, partition: result.partition });
          } else void bridge.mockupClose?.(result.token);
        },
        (error: unknown) => {
          if (live) setServed({ status: "error", hash, message: humanErrorMessage(error, "Could not display mock-up.") });
        },
      );
    return () => {
      live = false;
      if (token) void bridge.mockupClose?.(token);
    };
  }, [path, hash, version, sourceHash]);
  return served;
}

type CompareTarget =
  | { kind: "stored"; path: string; version: number; sourceHash: string; hash: string }
  | { kind: "sibling"; path: string; hash: string };

function servedToPaneFields(
  servedState: Served | null,
  expectedHash: string,
): Pick<ComparePane, "status" | "url" | "partition" | "errorMessage"> {
  if (servedState?.status === "ready" && servedState.hash === expectedHash) {
    return { status: "ready", url: servedState.url, partition: servedState.partition };
  }
  if (servedState?.status === "error" && servedState.hash === expectedHash) {
    return { status: "error", url: null, partition: null, errorMessage: servedState.message };
  }
  return { status: "loading", url: null, partition: null };
}

export function MockupReviewHost(props: MockupReviewHostProps) {
  return <MockupReviewVisit key={props.path} {...props} />;
}

function MockupReviewVisit({
  path,
  name,
  inSurfaceFrame,
  initialNotesOpen = false,
  initialCanvasMode = "note",
  initialReviewTool = "note",
  onReviewStateChange,
  onHeaderChange,
  onSelectPath,
  onFileChange,
  sourceAgent = null,
  board,
  boardLabel,
  onGuest,
  onEditPick,
  openNoteRequest,
  initialVersion,
  pickAt = null,
  onPickAtDone,
  linkedNoteId = null,
  linkPulse = false,
  revealNote = null,
  elementEdit = null,
}: MockupReviewHostProps) {
  const api = useLensRuntimeOptional()?.comments.review;
  const port = useRuntimeCommentsPort();
  const siblings = useSiblingMockupVersions(path);
  const [file, setFile] = useState<ReviewFile | null>(null);
  const [readError, setReadError] = useState("");
  const [chosenVersion, setChosenVersion] = useState<number | null>(initialVersion ?? null);
  const [editingVersion, setEditingVersion] = useState<number | null>(null);
  const [canvasMode, setCanvasMode] = useState<"look" | "note">(initialCanvasMode);
  const [reviewTool, setReviewTool] = useState<"note" | "edit">(initialReviewTool);
  const [notesOpen, setNotesOpen] = useState(initialNotesOpen);
  const onReviewStateChangeRef = useRef(onReviewStateChange);
  onReviewStateChangeRef.current = onReviewStateChange;
  useEffect(() => {
    onReviewStateChangeRef.current?.({ notesOpen, canvasMode, reviewTool });
  }, [notesOpen, canvasMode, reviewTool]);
  const [comparing, setComparing] = useState(false);
  const [compareLeftId, setCompareLeftId] = useState<string | null>(null);
  const [compareRightId, setCompareRightId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [fitZoom, setFitZoom] = useState(true);
  const [sending, setSending] = useState(false);
  const sendOperation = useRef<object | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const onHeaderChangeRef = useRef(onHeaderChange);
  onHeaderChangeRef.current = onHeaderChange;
  const onSelectPathRef = useRef(onSelectPath);
  onSelectPathRef.current = onSelectPath;
  const canvasModeRef = useRef(canvasMode);
  canvasModeRef.current = canvasMode;
  const reviewToolRef = useRef(reviewTool);
  reviewToolRef.current = reviewTool;
  const comparingRef = useRef(comparing);
  comparingRef.current = comparing;
  const exitCompare = useCallback(() => {
    setComparing(false);
    setCompareLeftId(null);
    setCompareRightId(null);
  }, []);
  const enterLook = useCallback(() => {
    if (comparingRef.current) exitCompare();
    setCanvasMode("look");
    setReviewTool("note");
  }, [exitCompare]);
  const enterNote = useCallback(() => {
    if (comparingRef.current) exitCompare();
    setCanvasMode("note");
    setReviewTool("note");
  }, [exitCompare]);
  const handleToolChange = (next: "note" | "edit") => {
    setCanvasMode("note");
    setReviewTool(next);
  };
  const onZoomOut = useCallback(() => {
    setFitZoom(false);
    setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 10) / 10));
  }, []);
  const onZoomIn = useCallback(() => {
    setFitZoom(false);
    setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 10) / 10));
  }, []);
  const onZoomReset = useCallback(() => {
    setFitZoom(false);
    setZoom(1);
  }, []);
  const onZoomFit = useCallback(() => {
    setFitZoom(true);
    setZoom(1);
  }, []);
  const handleZoomChange = useCallback((next: number) => {
    setFitZoom(false);
    setZoom(next);
  }, []);
  const onToggleNotes = useCallback(() => {
    if (comparingRef.current) {
      exitCompare();
      setNotesOpen(true);
      return;
    }
    setNotesOpen((open) => !open);
  }, [exitCompare]);
  const onToggleEditText = useCallback(() => {
    if (comparingRef.current) {
      exitCompare();
      setChosenVersion(null);
      setCanvasMode("note");
      setReviewTool("edit");
      return;
    }
    if (reviewToolRef.current === "edit" && canvasModeRef.current === "note") {
      setCanvasMode("note");
      setReviewTool("note");
    } else {
      setChosenVersion(null);
      setCanvasMode("note");
      setReviewTool("edit");
    }
  }, [exitCompare]);
  const onToggleCompare = useCallback(() => {
    if (comparingRef.current) {
      exitCompare();
      return;
    }
    setCanvasMode("note");
    setReviewTool("note");
    setNotesOpen(false);
    setComparing(true);
  }, [exitCompare]);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (comparingRef.current) return;
    if (event.nativeEvent.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (
      target instanceof Element &&
      ((target instanceof HTMLElement && target.isContentEditable) ||
        Boolean(target.closest("input, textarea, select, [contenteditable=true], [contenteditable=plaintext-only]")))
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "v") {
      event.preventDefault();
      event.stopPropagation();
      enterLook();
    } else if (key === "n") {
      enterNote();
    }
  };
  const generation = useRef(0);
  const reading = useRef(0);
  const canonical = useRef(path);
  const operator = useOperatorIdentity({ projectId: file?.project_id ?? null });
  const snapshotItems = useMemo(() => (file ? reviewSnapshotItems(file.marks) : []), [file]);
  const owner = useMockupOwner({ path, file, sourceAgent, hasDrafts: snapshotItems.length > 0 });
  const { project, standalone, delivery } = owner;
  // Send reads the delivery current at the click, never one captured while typing.
  const deliveryNow = useRef(delivery);
  deliveryNow.current = delivery;
  // @mentions offer the same recipients Files offers for this file (its project, or the roster).
  const mentionControl = useMemo(
    () => buildReviewMentionControl(delivery?.targets ?? [], delivery?.projectManagerLinkId ?? null),
    [delivery],
  );
  const ownerControl = owner.chip;
  // T-1773: Send to the owner. The same resolution and Nexus send a note's Send uses (T-981): the
  // file owner by its stored id against the delivery current at the click, one ordinary DM.
  const sendToOwner = useCallback(async (text: string, key: string) => {
    const now = deliveryNow.current;
    if (!now) throw new Error("Agent delivery is unavailable.");
    const addressing = resolveCommentRecipients(now, "");
    const owner = addressing.recipients.find((recipient) => recipient.role === "owner");
    if (!owner) throw new Error(addressing.unreachable[0]?.reason ?? "This mock-up has no owner to send to. Choose one in Notes.");
    const outcome = await sendThrough(now, owner.target, { text, key });
    if (outcome.status !== "accepted") throw new Error(outcome.reason);
    return owner.target.label;
  }, []);

  const fileChanged = useRef(onFileChange);
  fileChanged.current = onFileChange;
  const publish = useCallback((next: ReviewFile) => {
    canonical.current = next.path;
    setFile(next);
    setReadError("");
    fileChanged.current?.(path, next);
  }, [path]);
  const refresh = useCallback(async () => {
    if (!api) return;
    const mine = ++generation.current;
    reading.current++;
    try {
      const next = await api.open(path);
      if (mine === generation.current) publish(next);
    } catch (error) {
      if (mine === generation.current) setReadError(humanErrorMessage(error, "Could not open mock-up review."));
    } finally {
      reading.current--;
    }
  }, [api, path, publish]);
  useEffect(() => {
    void refresh();
    const stop = port?.subscribe((event) => {
      if (event.subjectKind === null || (event.subjectKind === "file_mark" && event.subjectKey === canonical.current))
        void refresh();
    });
    // Edits to the file and replies from another Lens window arrive without a local event.
    const timer = window.setInterval(() => {
      if (!document.hidden && !reading.current) void refresh();
    }, 4500);
    return () => {
      generation.current++;
      stop?.();
      window.clearInterval(timer);
    };
  }, [port, refresh]);

  const latest = file?.versions.at(-1)?.number;
  const latestRef = useRef<number | undefined>(latest);
  latestRef.current = latest;
  const editingVersionRef = useRef<number | null>(editingVersion);
  editingVersionRef.current = editingVersion;
  const handleEditingVersion = useCallback(
    (next: number | null) => {
      setEditingVersion(next);
      if (next === null) setChosenVersion((prev) => (prev === latest ? null : prev));
    },
    [latest],
  );
  const selectVersion = useCallback((number: number) => {
    setReviewTool((current) => (current === "edit" ? "note" : current));
    setCompareLeftId(null);
    setCompareRightId(null);
    const currentLatest = latestRef.current;
    const currentEditing = editingVersionRef.current;
    setChosenVersion(
      number === currentLatest && (currentEditing === null || currentEditing === number) ? null : number,
    );
  }, []);
  const selected = chosenVersion ?? editingVersion ?? latest;
  const shown = file?.versions.find((v) => v.number === selected);
  const primaryHash = shown ? `${shown.number}:${shown.source_hash}` : undefined;
  const served = useServedVersion(path, primaryHash, shown?.number, shown?.source_hash);

  const hasStoredVersions = (file?.versions.length ?? 0) > 1;
  const hasSiblingVersions = !hasStoredVersions && siblings.length > 1;
  const canCompare = hasStoredVersions || hasSiblingVersions;

  useEffect(() => {
    if (!canCompare) {
      setComparing(false);
      setCompareLeftId(null);
      setCompareRightId(null);
    }
  }, [canCompare]);

  const comparePair = useMemo(() => {
    if (hasStoredVersions && file && shown) {
      const versions = file.versions;
      const shownIdx = versions.findIndex((v) => v.number === shown.number);
      const isEarliest = shownIdx <= 0;
      const options = versions.map((v) => ({ id: String(v.number), label: `v${v.number}` }));
      const defaultLeft = isEarliest ? versions[0]! : versions[shownIdx - 1]!;
      const defaultRight = isEarliest ? versions[versions.length - 1]! : shown;
      const leftVer = (compareLeftId ? versions.find((v) => String(v.number) === compareLeftId) : undefined) ?? defaultLeft;
      const rightVer = (compareRightId ? versions.find((v) => String(v.number) === compareRightId) : undefined) ?? defaultRight;
      const leftTarget: CompareTarget | null =
        leftVer.number === shown.number
          ? null
          : { kind: "stored", path, version: leftVer.number, sourceHash: leftVer.source_hash, hash: `${leftVer.number}:${leftVer.source_hash}` };
      const rightTarget: CompareTarget | null =
        rightVer.number === shown.number
          ? null
          : { kind: "stored", path, version: rightVer.number, sourceHash: rightVer.source_hash, hash: `${rightVer.number}:${rightVer.source_hash}` };
      return {
        leftTarget,
        rightTarget,
        leftMeta: { label: `v${leftVer.number}`, caption: leftVer.author, selectedId: String(leftVer.number), onSelectId: (id: string) => setCompareLeftId(id) },
        rightMeta: { label: `v${rightVer.number}`, caption: rightVer.author, selectedId: String(rightVer.number), onSelectId: (id: string) => setCompareRightId(id) },
        options,
        changedCount: countChangedTextRuns(leftVer.texts, rightVer.texts),
      };
    }
    if (hasSiblingVersions) {
      const currentIdx = Math.max(0, siblings.findIndex((s) => s.isCurrent));
      const isEarliest = currentIdx === 0;
      const options = siblings.map((s) => ({ id: s.path, label: s.tag }));
      const defaultLeft = isEarliest ? siblings[0]! : siblings[currentIdx - 1]!;
      const defaultRight = isEarliest ? siblings[siblings.length - 1]! : siblings[currentIdx]!;
      const leftSibling = (compareLeftId ? siblings.find((s) => s.path === compareLeftId) : undefined) ?? defaultLeft;
      const rightSibling = (compareRightId ? siblings.find((s) => s.path === compareRightId) : undefined) ?? defaultRight;
      const leftTarget: CompareTarget | null =
        leftSibling.path === path ? null : { kind: "sibling", path: leftSibling.path, hash: `sibling:${leftSibling.path}` };
      const rightTarget: CompareTarget | null =
        rightSibling.path === path ? null : { kind: "sibling", path: rightSibling.path, hash: `sibling:${rightSibling.path}` };
      return {
        leftTarget,
        rightTarget,
        leftMeta: { label: leftSibling.tag, caption: leftSibling.label, selectedId: leftSibling.path, onSelectId: (id: string) => setCompareLeftId(id) },
        rightMeta: { label: rightSibling.tag, caption: rightSibling.label, selectedId: rightSibling.path, onSelectId: (id: string) => setCompareRightId(id) },
        options,
        changedCount: 0,
      };
    }
    return null;
  }, [hasStoredVersions, hasSiblingVersions, file, shown, siblings, path, compareLeftId, compareRightId]);

  const compareLeftTarget = comparePair?.leftTarget ?? null;
  const compareRightTarget = comparePair?.rightTarget ?? null;
  const compareLeftServed = useServedVersion(
    compareLeftTarget?.path ?? path,
    comparing && compareLeftTarget ? compareLeftTarget.hash : undefined,
    compareLeftTarget?.kind === "stored" ? compareLeftTarget.version : undefined,
    compareLeftTarget?.kind === "stored" ? compareLeftTarget.sourceHash : undefined,
  );
  const compareRightServed = useServedVersion(
    compareRightTarget?.path ?? path,
    comparing && compareRightTarget ? compareRightTarget.hash : undefined,
    compareRightTarget?.kind === "stored" ? compareRightTarget.version : undefined,
    compareRightTarget?.kind === "stored" ? compareRightTarget.sourceHash : undefined,
  );

  const headerVersions = api && port && file ? file.versions : null;
  const headerVersion = headerVersions && shown ? shown.number : null;
  const currentSibling = hasSiblingVersions ? siblings.find((s) => s.isCurrent) : undefined;
  const versionLabel = headerVersion !== null ? (currentSibling?.tag ?? `v${headerVersion}`) : undefined;
  const sourceHash = shown?.source_hash;
  const versionOptions = useMemo<readonly MockupHeaderVersionOption[] | undefined>(() => {
    if (!hasSiblingVersions) return undefined;
    return siblings.map((sibling) => ({
      id: sibling.path,
      label: sibling.tag,
      selected: sibling.isCurrent,
      onSelect: () => onSelectPathRef.current?.(sibling.path),
    }));
  }, [hasSiblingVersions, siblings]);
  const openNotes = file ? file.marks.filter((m) => m.thread.state !== "closed").length : 0;
  const editingText = reviewTool === "edit" && canvasMode === "note";
  const comparePanes = useMemo(() => {
    if (!comparing || !comparePair) return null;
    const primaryFields = servedToPaneFields(served, primaryHash ?? "");
    const leftFields = comparePair.leftTarget
      ? servedToPaneFields(compareLeftServed, comparePair.leftTarget.hash)
      : primaryFields;
    const rightFields = comparePair.rightTarget
      ? servedToPaneFields(compareRightServed, comparePair.rightTarget.hash)
      : primaryFields;
    const left: ComparePane = {
      ...leftFields,
      ...comparePair.leftMeta,
      options: comparePair.options,
    };
    const right: ComparePane = {
      ...rightFields,
      ...comparePair.rightMeta,
      options: comparePair.options,
    };
    return { left, right, changedCount: comparePair.changedCount };
  }, [comparing, comparePair, served, primaryHash, compareLeftServed, compareRightServed]);

  useEffect(() => {
    const notify = onHeaderChangeRef.current;
    if (!notify) return;
    if (!headerVersions || headerVersion === null) {
      notify(null);
      return;
    }
    notify({
      versions: headerVersions,
      version: headerVersion,
      ...(versionLabel ? { versionLabel } : {}),
      ...(sourceHash ? { sourceHash } : {}),
      ...(versionOptions ? { versionOptions } : {}),
      openNotes,
      notesOpen: comparing ? false : notesOpen,
      editingText: comparing ? false : editingText,
      canvasMode,
      canCompare,
      comparing,
      zoom,
      fitZoom,
      ...(ownerControl ? { ownerControl } : {}),
      ...(owner.target?.label ? { ownerLabel: owner.target.label } : {}),
      ...(operator?.name ? { operatorName: operator.name } : {}),
      sendToOwner,
      onVersionChange: selectVersion,
      onSelectLook: enterLook,
      onSelectNote: enterNote,
      onToggleCompare,
      onToggleEditText,
      onToggleNotes,
      onZoomOut,
      onZoomIn,
      onZoomReset,
      onZoomFit,
    });
  }, [
    headerVersions,
    headerVersion,
    versionLabel,
    sourceHash,
    versionOptions,
    openNotes,
    notesOpen,
    editingText,
    canvasMode,
    canCompare,
    comparing,
    zoom,
    fitZoom,
    ownerControl,
    owner.target?.label,
    operator?.name,
    sendToOwner,
    selectVersion,
    enterLook,
    enterNote,
    onToggleCompare,
    onToggleEditText,
    onToggleNotes,
    onZoomOut,
    onZoomIn,
    onZoomReset,
    onZoomFit,
  ]);

  useEffect(
    () => () => {
      onHeaderChangeRef.current?.(null);
    },
    [],
  );

  if (!api || !port)
    return (
      <p className="mockups-empty" role="alert">
        Notes on mock-ups are unavailable in this window.
      </p>
    );
  const retry = (
    <button className="review-retry" onClick={() => void refresh()} type="button">
      Retry
    </button>
  );
  if (!file || !shown)
    return (
      <div className="mockups-empty" role={readError ? "alert" : "status"}>
        {readError || "Opening mock-up…"} {readError && retry}
      </div>
    );
  const markFor = (id: string) => {
    const mark = file.marks.find((m) => m.thread.id === id);
    if (!mark) throw new Error("This note is no longer available.");
    return mark;
  };
  const saved = (next: ReviewFile) => {
    ++generation.current;
    publish(next);
  };
  const historical = shown.number !== latest;
  // As in Files' standalone mode, a mock-up in no project sends only its own notes, never ones
  // saved under some project's link.
  const sendableIds = new Set(
    snapshotItems
      .filter(({ mark }) => mark.thread.project_id === (standalone ? null : project))
      .map(({ mark }) => mark.thread.id),
  );
  const notes = file.marks.map((mark) => ({
    ...mockupNoteView(
      mark,
      file.versions.find(
        (v) =>
          v.number === (mark.kept_version && mark.kept_version <= shown.number ? mark.kept_version : mark.version),
      ),
      shown,
      operator?.name,
    ),
    sendable: sendableIds.has(mark.thread.id),
  }));
  const ready = served?.status === "ready" && served.hash === `${shown.number}:${shown.source_hash}` ? served : null;
  const target = owner.target;
  const waitingItems = snapshotItems.filter(({ mark }) => sendableIds.has(mark.thread.id));
  const routing = reviewSendRoutes(waitingItems, ({ mark }) => mark.thread.id, ({ entry }) => entry.body, delivery);
  let sendUnavailable: string | undefined;
  if (!canSend(port)) sendUnavailable = "Agent delivery is unavailable";
  else if (!project && !standalone) sendUnavailable = "Choose a project to send notes";
  else if (!delivery) sendUnavailable = "Agent delivery is unavailable";
  else if (owner.ownership.saving) sendUnavailable = "Saving file owner…";
  else if (delivery.loading || owner.ownership.loading) sendUnavailable = "Loading recipients…";
  else if (waitingItems.length && routing.unrouted.length === waitingItems.length) {
    sendUnavailable =
      delivery.unavailableReason ||
      (delivery.targets.length ? "Choose a file owner" : "No agents available for this mock-up.");
  }
  if (historical) sendUnavailable = LATEST_VERSION_HINT;
  else if (sending) sendUnavailable = "Sending notes…";

  return (
    <div className="review-host mockups-review" onKeyDownCapture={handleKeyDown} ref={host}>
      {!inSurfaceFrame && ownerControl ? <div className="mockups-owner-row">{ownerControl}</div> : null}
      {readError && (
        <div className="review-error" role="alert">
          {readError} {retry}
        </div>
      )}
      {file.sidecar_error && (
        <div className="review-error" role="status">
          Saved in Lens · sidecar pending. {file.sidecar_error} {retry}
        </div>
      )}
      {comparePanes ? (
        <MockupCompareView
          changedCount={comparePanes.changedCount}
          left={comparePanes.left}
          onExit={exitCompare}
          right={comparePanes.right}
          zoom={zoom}
        />
      ) : (
        <ReviewLayer
        openNoteRequest={openNoteRequest}
        mockupDock={inSurfaceFrame ? (ready?.partition === "lens-mobile" ? "phone" : "desktop") : undefined}
        notesOperator={operator?.name}
        fileName={name}
        kind="html"
        versions={file.versions}
        version={shown.number}
        onVersionChange={selectVersion}
        onEditingVersion={handleEditingVersion}
        notes={notes}
        tool={reviewTool}
        onToolChange={handleToolChange}
        toolInactive={canvasMode === "look"}
        recipientLabel={target?.label}
        deliveryDisabledReason={sendUnavailable}
        hideToolbar={Boolean(inSurfaceFrame)}
        zoom={zoom}
        onZoomChange={handleZoomChange}
        notesLayout={inSurfaceFrame ? "floating" : "rail"}
        notesOpen={notesOpen}
        onNotesOpenChange={setNotesOpen}
        hideFloatingCardWhenNotesOpen={true}
        mentions={mentionControl}
        mentionHint={REVIEW_MENTION_HINT}
        renderCanvas={(controls) =>
          ready ? (
            <MockupCanvas
              key={ready.url}
              {...controls}
              path={path}
              name={name}
              url={ready.url}
              partition={ready.partition}
              texts={shown.texts}
              picking={canvasMode === "note"}
              board={board}
              boardLabel={boardLabel}
              pickAt={pickAt}
              onPickAtDone={onPickAtDone}
              linkedNoteId={linkedNoteId}
              linkPulse={linkPulse}
              reveal={revealNote}
              edit={elementEdit?.edit ?? null}
              onInspect={elementEdit?.onInspect}
              editBar={elementEdit?.editBar ?? null}
              onGuest={onGuest}
              onEditPick={onEditPick ? (pick) => onEditPick({ ...pick, version: shown.number, path }) : undefined}
              overlay={
                inSurfaceFrame ? undefined : (
                  <div aria-label="Canvas tool" className="mockups-island mockups-tools-island" role="group">
                    <button
                      aria-pressed={canvasMode === "look"}
                      className="mockups-tool-button"
                      onClick={enterLook}
                      title="Look and interact with the mock-up (V)"
                      type="button"
                    >
                      <MousePointer2 aria-hidden size={14} />
                      Look
                    </button>
                    <button
                      aria-pressed={canvasMode === "note"}
                      className="mockups-tool-button"
                      onClick={enterNote}
                      title="Pick an element to add a note (N)"
                      type="button"
                    >
                      <MessageSquarePlus aria-hidden size={14} />
                      Note
                    </button>
                  </div>
                )
              }
            />
          ) : (
            <p className="mockups-empty" role={served?.status === "error" ? "alert" : "status"}>
              {served?.status === "error" ? served.message : "Opening mock-up…"}
            </p>
          )
        }
        onCreateNote={async (anchor, body) => {
          const next = await api.note({
            path,
            version: shown.number,
            page: anchor.page,
            rect: [anchor.x, anchor.y, anchor.width, anchor.height],
            key: anchor.key,
            quote: anchor.quote,
            // T-981: the owner's @name leads the note unless the text already mentions them.
            body: withOwnerLead(body, target),
            project_id: project ?? undefined,
          });
          saved(next);
          if (!next.created_thread_id) throw new Error("Saved note has no discussion ID.");
          return next.created_thread_id;
        }}
        onReply={async (id, body) => {
          // T-1035 slice 1: a reply is saved like a note and waits for Send.
          if (markFor(id).thread.state === "closed") await port.reopenThread(id);
          try {
            // T-981 r2 (C47 N1): the owner's @name leads a saved reply, as it leads a new note.
            await port.appendComment(id, withOwnerLead(body, target));
          } finally {
            await refresh();
          }
        }}
        onResolve={async (id, resolved) => {
          await (resolved ? port.closeThread(id) : port.reopenThread(id));
          await refresh();
        }}
        onKeep={async (id) => saved(await api.keep(path, id, shown.number))}
        onDelete={async (id) => saved(await api.remove(path, id))}
        onSaveEdits={async (edits) => {
          saved(await api.edit({ path, version: shown.number, edits }));
          setChosenVersion(null);
        }}
        sendRoutes={routing.routes}
        onSend={async (ids) => {
          if (sendUnavailable || !canSend(port)) throw new Error(sendUnavailable ?? "Agent delivery is unavailable");
          if (sendOperation.current) throw new Error("A send is already running.");
          const notes = waitingItems
            .filter(({ mark }) => ids.includes(mark.thread.id))
            .map(({ mark }) => ({ threadId: mark.thread.id, number: mark.number }));
          if (!notes.length) throw new Error("Nothing new to send.");
          const operation = {};
          const version = shown.number;
          sendOperation.current = operation;
          setSending(true);
          try {
            // A note is sent against the newest version, the one shown.
            const current = await api.open(path);
            const newest = current.versions.at(-1);
            if (newest?.number !== version || newest.hash !== shown.hash) {
              saved(current);
              throw new Error(LATEST_VERSION_HINT);
            }
            // T-981 (Operator 12-10): each note to its owner plus whom it mentions, resolved now.
            return await sendWaitingReviewNotes({
              port,
              notes,
              deliveryNow: () => deliveryNow.current,
              entryFor: ({ threadId }) => api.sendEntry(path, threadId, version),
            });
          } finally {
            if (sendOperation.current === operation) sendOperation.current = null;
            if (host.current?.isConnected) {
              setSending(false);
              await refresh();
            }
          }
        }}
        />
      )}
    </div>
  );
}

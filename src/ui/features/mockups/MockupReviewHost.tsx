import { cloneElement, type ComponentProps, type ReactElement } from "react";
import { VersionSlides } from "./VersionSlides";
import { PageComing } from "@/ui/design/patterns/layout";
import { saveComment } from "@/ui/features/comments/Discussion";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageSquarePlus, MousePointer2 } from "lucide-react";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { Answer, SharedRead } from "@/lib/sharedReads";
import { useLensRuntimeOptional } from "@/runtime";
import { useOnScreen } from "@/ui/design/utils/useOnScreen";
import { joinReview } from "@/ui/features/explorer/review/sharedReview";
import type { ReviewFile, ReviewMark, ReviewVersion as StoredVersion } from "@/runtime/types/reviews";
import { shownFile } from "@/ui/features/explorer/review/shownFile";
import { commentEntryView, wireAttachments } from "@/ports/comments/commentEntries";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useOperatorIdentity } from "@/stores/extensions/operatorIdentity";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { canSend, resolveCommentRecipients, sendThrough } from "@/ui/features/comments/sendComment";
import { reviewEntryAuthor } from "@/ui/features/explorer/review/reviewAuthor";
import { ReviewCopyNotice } from "@/ui/features/explorer/review/ReviewCopyNotice";
import { ReviewLayer } from "@/ui/features/explorer/review/ReviewLayer";
import { ReviewNoteDraftContext } from "@/ui/features/explorer/review/reviewDraftContext";
import { useReviewNoteDrafts } from "@/ui/features/explorer/review/reviewNoteDrafts";
import {
  buildReviewMentionControl,
  REVIEW_MENTION_HINT,
  reviewNoteSentTo,
  reviewSendRoutes,
} from "@/ui/features/explorer/review/reviewMentions";
import type { ReviewAnchor, ReviewNote } from "@/ui/features/explorer/review/reviewTypes";
import { reviewNotesOf, sendReviewNoteAgain, sendWaitingReviewNotes } from "@/ui/features/explorer/review/sendReviewNote";
import { reviewSnapshotItems, unsentReviewIds } from "@/ui/features/explorer/review/sendReviewSnapshot";
import { MockupCanvas } from "./MockupCanvas";
import type { MockupEditSpec } from "./MobileMockupFrame";
import type { ElementInfo } from "./elementEdit/elementEditModel";
import { MockupCompareView, type ComparePane } from "./MockupCompareView";
import type { MockupHeaderState, MockupHeaderVersionOption } from "./mockupHeader";
import { countChangedTextRuns, useSiblingMockupVersions } from "./mockupVersions";
import { useMockupOwner } from "./useMockupOwner";
import { sendBlocked } from "./sendBlocked";
import { useWholeScreenActive, useWholeScreenRightControls } from "@/ui/workbench/wholeScreen";

// (C47 N1): review a mock-up with the file review's own store and layer. Notes, replies,
// resolve, keep, delete and text edits go through comments.review exactly as Files does; only the
// canvas differs (the live mock-up, served by Lens). (C47 N2): notes go to the mock-up's
// owner. slice 1: Save never sends; the page's one Send island sends.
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
  /** The agent whose chat message opened the mock-up: its default owner. */
  sourceAgent?: string | null;
  /** A design run board (C47 R): constant viewport size, label, its guest reported for previews. */
  board?: { width: number; height: number; displayWidth: number };
  boardLabel?: ReactNode;
  onGuest?: (guestId: number | null) => void;
  /** C47 R: Edit text picks go to the design run's sheet with the shown review version. */
  /** Open one note from a design run's Notes panel. */
  openNoteRequest?: { id: string; serial: number } | null;
  /** G8: open this review version first (a run link's `version`); the latest otherwise. */
  initialVersion?: number;
  /** pick at this point (fractions of the board) once this board is live. */
  pickAt?: { x: number; y: number; serial: number } | null;
  onPickAtDone?: () => void;
  onEditPick?: (pick: { anchor: ReviewAnchor; original: string; current: string; version: number; path: string }) => void;
  /** a design run's docked note linked to this board (outline its element, light its pin). */
  linkedNoteId?: string | null;
  linkPulse?: boolean;
  /** centre this note's element in the board without opening its card. */
  revealNote?: { id: string; serial: number } | null;
  /** Edit (an element) on this board: the change set the page previews and its reports. */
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
    projectId: mark.thread.project_id ?? null,
    version: mark.version,
    anchor: { page: mark.page, x, y, width, height, key: mark.key ?? undefined, quote: mark.quote ?? undefined },
    entries: mark.entries.map((e) => ({
      ...reviewEntryAuthor(e.author, operatorName),
      body: e.body,
      time: formatRelativeTime(e.created_at),
      comment: commentEntryView(e),
    })),
    resolved: mark.thread.state === "closed",
    closedAt: mark.thread.closed_at,
    unsent: unsentReviewIds(mark.entries),
    state: addressed ? "ready" : mark.working ? "working" : mark.sent ? "sent" : "unsent",
    addressedVersion: mark.addressed_version ?? undefined,
    resend: mark.resend,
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
  file?: ReviewFile | null,
): Served | null {
  const fileId = file?.file_id;
  const projectId = file?.project_id ?? null;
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
      : { filePath: path, review: { version, sourceHash, ...(fileId && { fileId, projectId }) } };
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
  }, [path, hash, version, sourceHash, fileId, projectId]);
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

const nothing = () => undefined;
/** The page of a version that is only seen while the next one comes. */
const onlySeen = (page: ReactElement) => cloneElement(page as ReactElement<ComponentProps<typeof MockupCanvas>>, {
  picking: false, notes: [], draftAnchor: null, overlay: undefined, editBar: null, edit: null, pickAt: null,
  onPageCount: nothing, onAnchor: nothing, onMissingNotes: undefined, onDraftMissing: undefined, onTextEditActive: undefined,
  onGuest: undefined, onInspect: undefined, onEditPick: undefined, onPickAtDone: undefined,
});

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
  // A note that is half written stays when the page is shown anew (a design run between Canvas, focus and
  // Structured), and through a restart.
  const noteDrafts = useReviewNoteDrafts(path);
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
  const wholeScreen = useWholeScreenActive();
  const drawerNotes = wholeScreen && !board;
  const rightControls = useWholeScreenRightControls();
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
  const host = useRef<HTMLDivElement | null>(null);
  const { ref: seen, onScreen } = useOnScreen();
  const pane = useCallback((element: HTMLDivElement | null) => {
    host.current = element;
    seen(element);
  }, [seen]);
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
      if (drawerNotes) rightControls.openTab("notes");
      else setNotesOpen(true);
      return;
    }
    if (drawerNotes) rightControls.toggle();
    else setNotesOpen((open) => !open);
  }, [drawerNotes, exitCompare, rightControls]);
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
  const latestRef = useRef<number | undefined>(undefined);
  const shownNumberRef = useRef<number | undefined>(undefined);
  const chosenVersionRef = useRef<number | null>(chosenVersion);
  chosenVersionRef.current = chosenVersion;
  const hasElementEdit = Boolean(elementEdit?.edit);
  const elementEditActiveRef = useRef(hasElementEdit);
  elementEditActiveRef.current = hasElementEdit;
  const prevElementEditActiveRef = useRef(hasElementEdit);
  const prevCanvasModeRef = useRef(canvasMode);
  const parkDraftRef = useRef<(() => void) | null>(null);
  const autoPinnedRef = useRef(false);
  const prevEditingVersionRef = useRef<number | null>(null);
  const editingVersionRef = useRef<number | null>(editingVersion);
  editingVersionRef.current = editingVersion;
  const working = useRef(false);
  working.current = canvasMode === "note" || Boolean(elementEdit?.edit) || editingVersionRef.current !== null;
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
  // Send to the owner. The same resolution and Nexus send a note's Send uses: the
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
    setFile(next);
    setReadError("");
    fileChanged.current?.(path, next);
  }, [path]);
  const opened = useRef<string | null>(null);
  const joined = useRef<SharedRead<ReviewFile> | null>(null);
  const got = useCallback((answer: Answer<ReviewFile>) => {
    if ("error" in answer) {
      setReadError(humanErrorMessage(answer.error, "Could not open mock-up review."));
      return;
    }
    // A version made elsewhere is in the list at once; the page someone works on stays the one shown.
    const before = latestRef.current;
    if (before !== undefined && answer.value.versions.at(-1)?.number !== before && working.current) {
      const pinTarget = editingVersionRef.current ?? shownNumberRef.current ?? before;
      setChosenVersion((chosen) => {
        if (chosen !== null) return chosen;
        autoPinnedRef.current = true;
        return pinTarget;
      });
    }
    publish(answer.value);
  }, [publish]);
  const refresh = useCallback(async () => { await joined.current?.fresh(); }, []);
  useEffect(() => {
    if (!api || !onScreen) return;
    // Opened by the person: from here on the path means the file that it names now.
    if (opened.current !== path) api.reopen?.(path);
    opened.current = path;
    const read = joined.current = joinReview(api, port, path, got, true);
    return () => {
      read.leave();
      joined.current = null;
    };
  }, [api, port, path, onScreen, got]);

  const latest = file?.versions.at(-1)?.number;
  latestRef.current = latest;
  const handleEditingVersion = useCallback((next: number | null) => {
    const prev = prevEditingVersionRef.current;
    prevEditingVersionRef.current = next;
    editingVersionRef.current = next;
    setEditingVersion(next);
    // Resuming a parked draft from another version brings that draft's own version into view.
    if (next !== null && next !== prev && chosenVersionRef.current !== null && chosenVersionRef.current !== next) {
      autoPinnedRef.current = false;
      setChosenVersion(null);
      return;
    }
    // Release an automatic pin only when real layer work ends (and no element edit is active),
    // never on a replayed null when latest changes. Manual version choices stay untouched.
    if (prev !== null && next === null && !elementEditActiveRef.current) {
      if (autoPinnedRef.current) {
        autoPinnedRef.current = false;
        setChosenVersion(null);
      } else {
        setChosenVersion((chosen) => (chosen === latestRef.current ? null : chosen));
      }
    }
  }, []);
  useEffect(() => {
    const wasEditing = prevElementEditActiveRef.current;
    prevElementEditActiveRef.current = hasElementEdit;
    if (wasEditing && !hasElementEdit && autoPinnedRef.current && editingVersionRef.current === null && canvasModeRef.current !== "note") {
      autoPinnedRef.current = false;
      setChosenVersion(null);
    }
  }, [hasElementEdit]);
  useEffect(() => {
    const wasMode = prevCanvasModeRef.current;
    prevCanvasModeRef.current = canvasMode;
    if (wasMode === "note" && canvasMode === "look" && autoPinnedRef.current && editingVersionRef.current === null && !elementEditActiveRef.current) {
      autoPinnedRef.current = false;
      setChosenVersion(null);
    }
  }, [canvasMode]);
  const selectVersion = useCallback((number: number) => {
    if (number !== shownNumberRef.current) {
      parkDraftRef.current?.();
      editingVersionRef.current = null;
    }
    autoPinnedRef.current = false;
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
  shownNumberRef.current = shown?.number;
  const primaryHash = shown ? `${shown.number}:${shown.source_hash}` : undefined;
  const served = useServedVersion(path, primaryHash, shown?.number, shown?.source_hash, file);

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
    file,
  );
  const compareRightServed = useServedVersion(
    compareRightTarget?.path ?? path,
    comparing && compareRightTarget ? compareRightTarget.hash : undefined,
    compareRightTarget?.kind === "stored" ? compareRightTarget.version : undefined,
    compareRightTarget?.kind === "stored" ? compareRightTarget.sourceHash : undefined,
    file,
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
      <div className={readError ? "mockups-empty" : "mockups-coming"} ref={seen} role={readError ? "alert" : undefined}>
        {readError ? <>{readError} {retry}</> : <PageComing shape="cards" label="Opening mock-up…" />}
      </div>
    );
  const markFor = (id: string) => {
    const mark = file.marks.find((m) => m.thread.id === id);
    if (!mark) throw new Error("This note is no longer available.");
    return mark;
  };
  const saved = (next: ReviewFile) => {
    joined.current?.put(next);
    publish(next);
  };
  const historical = shown.number !== latest;
  // As in Files' standalone mode, a mock-up in no project sends only its own notes, never ones
  // saved under some project's link.
  const waitingItems = snapshotItems.filter(({ mark }) => mark.thread.project_id === (standalone ? null : project));
  const sendableIds = new Set(waitingItems.map(({ mark }) => mark.thread.id));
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
  const routing = reviewSendRoutes(waitingItems, ({ mark }) => mark.thread.id, ({ entry }) => entry.body, delivery);
  let sendUnavailable = sendBlocked({
    owner, reachable: canSend(port), waiting: waitingItems.length, unrouted: routing.unrouted.length,
  });
  if (historical) sendUnavailable = LATEST_VERSION_HINT;
  else if (sending) sendUnavailable = "Sending notes…";

  const sendAlone = async <T,>(send: () => Promise<T>): Promise<T> => {
    if (sendOperation.current) throw new Error("A send is already running.");
    const operation = {};
    sendOperation.current = operation;
    setSending(true);
    try {
      return await send();
    } finally {
      if (sendOperation.current === operation) sendOperation.current = null;
      if (host.current?.isConnected) {
        setSending(false);
        await refresh();
      }
    }
  };

  return (
    <div className="review-host mockups-review" onKeyDownCapture={handleKeyDown} ref={pane}>
      {!inSurfaceFrame && ownerControl ? <div className="mockups-owner-row">{ownerControl}</div> : null}
      {readError && (
        <div className="review-error" role="alert">
          {readError} {retry}
        </div>
      )}
      {latest !== undefined && shown.number < latest && canvasMode === "note" && (
        <div className="review-bar" role="status">
          <span>v{latest} is ready — you&apos;re still on v{shown.number} until this note is saved.</span>
        </div>
      )}
      <ReviewCopyNotice file={file} retry={retry} onReplace={api.replaceCopy && ((former) =>
        void api.replaceCopy?.(path, former).then(saved, (error) => setReadError(humanErrorMessage(error, "Could not replace the copy."))))} />
      {comparePanes ? (
        <MockupCompareView
          changedCount={comparePanes.changedCount}
          left={comparePanes.left}
          onExit={exitCompare}
          right={comparePanes.right}
          zoom={zoom}
        />
      ) : (
        <ReviewNoteDraftContext.Provider value={noteDrafts}>
        <ReviewLayer
        parkDraftRef={parkDraftRef}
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
        notesInWholeScreenDrawer={drawerNotes}
        hideFloatingCardWhenNotesOpen={true}
        draftPlace={path}
        mentions={mentionControl}
        mentionHint={REVIEW_MENTION_HINT}
        renderCanvas={(controls) =>
          <VersionSlides id={ready?.url ?? null} at={shown.number} failed={served?.status === "error"} still={onlySeen} otherwise={
            <p className="mockups-empty" role={served?.status === "error" ? "alert" : "status"}>
              {served?.status === "error" ? served.message : "Opening mock-up…"}
            </p>
          }>{ready ? (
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
          ) : null}</VersionSlides>
        }
        onCreateNote={async (anchor, body, files) => {
          if (editingVersionRef.current !== null && editingVersionRef.current !== shown.number) {
            throw new Error(`Switch back to v${editingVersionRef.current} to save this note on the version it was placed on.`);
          }
          const next = await api.note({
            path,
            ...shownFile(file),
            version: shown.number,
            page: anchor.page,
            rect: [anchor.x, anchor.y, anchor.width, anchor.height],
            key: anchor.key,
            quote: anchor.quote,
            body,
            project_id: project ?? undefined,
            ...wireAttachments(files),
          });
          saved(next);
          if (!next.created_thread_id) throw new Error("Saved note has no discussion ID.");
          return next.created_thread_id;
        }}
        onReply={async (id, body, files) => {
          if (markFor(id).thread.state === "closed") await port.reopenThread(id);
          try {
            await saveComment(port, id, body, files);
          } finally {
            await refresh();
          }
        }}
        onResolve={async (id, resolved) => {
          await (resolved ? port.closeThread(id) : port.reopenThread(id));
          await refresh();
        }}
        onKeep={async (id) => saved(await api.keep(path, id, shown.number))}
        onSendAgain={async (id) => {
          if (sendUnavailable || !canSend(port)) throw new Error(sendUnavailable ?? "Agent delivery is unavailable");
          const mark = file.marks.find((m) => m.thread.id === id);
          if (!mark) throw new Error("This note is no longer available.");
          await sendAlone(() => sendReviewNoteAgain({
            api, port, path, note: { threadId: id, number: mark.number }, delivery,
          }));
        }}
        onDelete={async (id) => saved(await api.remove(path, id))}
        onSaveEdits={async (edits) => {
          saved(await api.edit({ path, ...shownFile(file), version: shown.number, edits }));
          setChosenVersion(null);
        }}
        sendRoutes={routing.routes}
        peerWarning={routing.peerWarning}
        onSend={async (ids) => {
          if (sendUnavailable || !canSend(port)) throw new Error(sendUnavailable ?? "Agent delivery is unavailable");
          const notes = reviewNotesOf(waitingItems.filter(({ mark }) => ids.includes(mark.thread.id)));
          if (!notes.length) throw new Error("Nothing new to send.");
          const version = shown.number;
          return await sendAlone(async () => {
            // A note is sent against the newest version, the one shown.
            const current = await api.open(path);
            const newest = current.versions.at(-1);
            if (newest?.number !== version || newest.hash !== shown.hash) {
              saved(current);
              throw new Error(LATEST_VERSION_HINT);
            }
            // each note to its owner plus whom it mentions, as shown at the click.
            return await sendWaitingReviewNotes({
              port,
              notes,
              delivery,
              entryFor: ({ threadId, entryId }) => api.sendEntry(path, threadId, version, entryId),
            });
          });
        }}
        />
        </ReviewNoteDraftContext.Provider>
      )}
    </div>
  );
}

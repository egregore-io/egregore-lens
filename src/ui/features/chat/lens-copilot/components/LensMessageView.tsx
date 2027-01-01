import { useTouchedTurn } from "../../rows/touchedTurn";
import { UNFOLDING, type Unfolding } from "@/ui/design/motion/unfolding";
import {
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  isLayoutResizeActive,
  isMovementActive,
  subscribeLayoutResizeActive,
  subscribeMovementActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { flushSync } from "react-dom";
import { elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import { observeVirtualElementOffset } from "@/lib/observeVirtualElementOffset";
import { ChevronDown } from "lucide-react";
import { AssistantTextPreview } from "@/ui/features/chat/AssistantTextPreview";
import { renderCodexTurn } from "@/ui/features/chat/history/CodexTurnRenderer";
import type { CodexTurn } from "@/ui/features/chat/history/types";
import {
  emptyToolLayoutState,
  updateToolLayoutSet,
} from "@/ui/features/chat/history/toolLayoutHelpers";
import type { ToolLayoutState } from "@/ui/features/chat/history/types";
import type { ToolCallGroup } from "@/lib/types";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import { useChatVersion } from "@/ui/features/chat/versions/chatVersion";
import { renderVersionTurn } from "@/ui/features/chat/versions/renderVersionTurn";
import { useArrangedTurns } from "@/ui/features/chat/versions/useArrangedTurns";
import { ChatEndPlace } from "@/ui/features/chat/ChatEndPlace";
import { chatRowsToRenderableTurns } from "../adapters/chatRowsToRenderableTurns";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import { turnMarks } from "./turnMarks";
import {
  BOTTOM_UP_PAGE_STEP,
  VIRTUALIZE_THRESHOLD,
  chatScrollThreadKey,
  computeInitialScreenfulTurnCount,
  flatTurnsToRender,
  isNearBottom,
  measureRenderedVirtualRows,
  scheduleSettledLayoutMeasure,
  shouldVirtualizeTurns,
  sliceBottomUpTurns,
} from "./messageViewLogic";
import {
  BOTTOM_ROUNDING_PX,
  createChatScrollController,
  type ChatScrollController,
  type ChatScrollMode,
} from "./chatScrollPhysics";
import { surfaceUserActionError } from "@/stores/userActions";
import {
  ChatReadingPeers,
  ChatReadingScope,
  carryReadingPosition,
  forgetReadingPosition,
  holdsRow,
  moveReadingPosition,
  rowsBefore,
  messagePlace,
  readingKey,
  readingPosition,
  rememberReadingPosition,
  turnAnchor,
  type ReadThrough,
} from "./chatReadingPosition";
import {
  expectedTurnHeight,
  lastColumnWidth,
  lastViewportHeight,
  rememberColumnWidth,
  rememberTurnHeight,
  rememberViewportHeight,
  turnHeights,
} from "./turnHeights";
import { useChatRowReveal } from "../revealChatRow";

// Eagerly warm the Markdown renderer chunk as soon as the chat view module
// loads so cold opens paint settled Markdown instead of flashing fallback text.
void import("@/ui/features/chat/rendering/StreamdownMarkdown").catch(() => undefined);

export type LensMessageViewProps = {
  revealingTranscript?: boolean;
  /** One sees how the chat stood before, and not yet these rows. */
  underStill?: boolean;
  viewModel: LensChatViewModel;
  bottomOcclusionPx?: number;
  topOcclusionPx?: number;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
};

const LOAD_BEFORE_PX = 160;
/** So many pages are fetched to come back to where one read. */
const MAX_PAGES_BACK = 24;
/** Older rows are asked for so many views before the reader is at the top. */
const LOAD_AHEAD_VIEWS = 2;
const DRAWN_AHEAD_VIEWS = 1.5;
const DRAWN_AHEAD_FIRST_PAINT_VIEWS = 0.25;
const MIN_CONTENT_WIDTH_PX = 320;
/** Between two turns that are all drawn; see lens-copilot.css. */
const TURN_GAP_PX = 12;
/** A line of work has opened by then. */
const REVEAL_OPENED_MS = 260;
type RewindSnapshotStatus = "checking" | "available" | "unavailable";

const EMPTY_ROWS: LensChatViewModel["rows"] = [];

/** When provisional words began, and what the chat held then. */
type PreviewStart = { key: string; at: number; rows: ReadonlySet<string> };

/** The place of the first message that came after the words began; the end when none did.
 * A message that was there and only got another id is older than they are. */
function firstMessageAfter(rows: LensChatViewModel["rows"], began: PreviewStart | null): number {
  const at = began ? rows.findIndex(row => row.kind === "message" && row.role === "user" &&
    row.timestamp >= began.at && !began.rows.has(row.id)) : -1;
  return at < 0 ? rows.length : at;
}

function lastOwnMessage(rows: LensChatViewModel["rows"]): string | null {
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at]!;
    if (row.kind === "message" && row.role === "user") return row.id;
  }
  return null;
}

export function LensMessageView({
  revealingTranscript = false,
  underStill = false,
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  bottomOcclusionPx = 0,
  topOcclusionPx = 0,
  viewModel,
}: LensMessageViewProps) {
  // Land at the bottom when the THREAD identity changes (new session/chat), not
  // on every row-key change — two sessions can share a first-row shape, and
  // hydration can swap rows without changing the first key.
  const threadKey = chatScrollThreadKey({
    chatId: viewModel.chatId,
    sessionId: viewModel.sessionId,
  });
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  useTouchedTurn(scrollEl);
  const rowReveal = useChatRowReveal();
  const [toolLayout, setToolLayout] = useState<ToolLayoutState>(() =>
    emptyToolLayoutState(),
  );
  const [minimizedAuxiliaryRows, setMinimizedAuxiliaryRows] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [contentWidth, setContentWidth] = useState(() => {
    const saved = lastColumnWidth(threadKey);
    if (saved) return saved;
    if (typeof document === "undefined") return 720;
    const rawWidth =
      document.documentElement?.hasAttribute("data-lens-phone") &&
      typeof window !== "undefined" &&
      window.innerWidth > 0
        ? window.innerWidth
        : (document.documentElement?.clientWidth ?? 0);
    const width = Math.round(rawWidth);
    return width > 0 ? Math.max(MIN_CONTENT_WIDTH_PX, Math.min(720, width)) : 720;
  });
  const [viewportHeight, setViewportHeight] = useState(() => {
    const saved = lastViewportHeight(threadKey);
    if (saved) return saved;
    if (typeof document === "undefined") return 0;
    const rawHeight =
      document.documentElement?.hasAttribute("data-lens-phone") &&
      typeof window !== "undefined" &&
      window.innerHeight > 0
        ? window.innerHeight
        : (document.documentElement?.clientHeight ?? 0);
    return Math.max(0, Math.round(rawHeight));
  });
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [rewindSnapshotStatus, setRewindSnapshotStatus] =
    useState<RewindSnapshotStatus>("unavailable");
  // Pinned-to-bottom intent captured from scroll events BEFORE rows grow, so a
  // large streaming chunk doesn't read a stale "far from bottom" height.
  const pinnedRef = useRef(true);
  // The reader's last gesture went toward the end. Only a gesture the other
  // way, or a jump elsewhere, takes that back: no time and no change of height.
  /** The heading somebody pressed last, until what it opens has unfolded. */
  const pressedHeading = useRef<Element | null>(null);
  /** The turn in which something is unfolding or folding right now. */
  const foldedTurn = useRef<string | null>(null);
  const towardEndRef = useRef<{ height: number; viewport: number; byPointer?: boolean } | null>(null);
  const fingerDownRef = useRef(false);
  const lastScroll = useRef({ top: 0, height: 0, viewport: 0 });
  const wasHiddenRef = useRef(false);
  const seenOutgoingIdsRef = useRef<Set<string> | null>(null);
  const scrollControllerRef = useRef<ChatScrollController | null>(null);
  const initialSettleUntilRef = useRef(0);
  const inFlightRef = useRef(viewModel.inFlight);
  inFlightRef.current = viewModel.inFlight;
  const knownTurnKeysRef = useRef<{ threadKey: string; keys: Set<string>; primed: boolean }>({
    threadKey: "",
    keys: new Set(),
    primed: false,
  });
  const paginationReadyRef = useRef(false);
  const paginationRequestRef = useRef(false);
  const checkPaginationRef = useRef<((options?: {
    userIntent?: boolean;
    fresh?: boolean;
    measured?: { scrollHeight: number; clientHeight: number; scrollTop: number };
  }) => void) | null>(null);
  const pendingPrependRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    turnCount: number;
    totalTurnCount: number;
    source: "local" | "remote";
    /** The rows are in, and the place of the reader is being put back. */
    settling?: boolean;
    /** The read is over. If it brought nothing, the reader goes on without it. */
    over?: boolean;
  } | null>(null);
  const pendingRevealRowIdRef = useRef<string | null>(null);
  // The single inner content wrapper for both the flat and virtual paths; its
  // height growth is the stick-to-bottom signal (see the ResizeObserver below).
  const contentRef = useRef<HTMLDivElement | null>(null);

  const peers = useContext(ChatReadingPeers);
  const positionKey = useContext(ChatReadingScope) ?? readingKey(viewModel);
  const [detached, setDetached] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const readThroughRef = useRef<ReadThrough | undefined>(undefined);
  const tail = viewModel.messages.at(-1);
  const tailRef = useRef(tail);
  const topInsetRef = useRef(topOcclusionPx);
  const topPaddingRef = useRef(24 + Math.max(0, Math.ceil(topOcclusionPx)));
  useLayoutEffect(() => {
    tailRef.current = tail;
    topInsetRef.current = topOcclusionPx;
  }, [tail, topOcclusionPx]);
  // Not with every bit of an answer that comes in: reading a style makes the browser lay out the page.
  useLayoutEffect(() => {
    const computed = scrollEl ? Number.parseFloat(window.getComputedStyle(scrollEl).paddingTop) : Number.NaN;
    topPaddingRef.current =
      Number.isFinite(computed) && computed > 0
        ? computed
        : 24 + Math.max(0, Math.ceil(topOcclusionPx));
  }, [scrollEl, topOcclusionPx]);
  const version = useChatVersion();
  // Somebody came back to the place they had read. Until they move themselves it stays that place: what
  // is drawn above it gets its real height bit by bit, and every such change scrolls the list.
  const comesBack = useRef(false);
  /** Where the list itself last scrolled to: that is no move of the reader. */
  const ownTop = useRef(-1);
  const remember = useCallback(() => {
    if (scrollEl && !pinnedRef.current && !pendingPrependRef.current?.settling && !comesBack.current) {
      // Until the reader is back at the place from another version, that place stays known.
      const saved = readingPosition(positionKey);
      if (saved && saved.version !== version) return;
      rememberReadingPosition(positionKey, scrollEl, topInsetRef.current, readThroughRef.current, version);
    }
  }, [positionKey, scrollEl, version]);
  const follow = useCallback((enabled: boolean) => {
    towardEndRef.current = null;
    if (enabled) comesBack.current = false;
    if (pinnedRef.current === enabled) return;
    pinnedRef.current = enabled;
    setDetached(!enabled);
    if (enabled) {
      forgetReadingPosition(positionKey);
      setRestoring(false);
      if (scrollEl && peers) for (const sync of peers) sync(scrollEl);
    } else {
      const last = tailRef.current;
      readThroughRef.current = last && { id: last.id, timestamp: last.timestamp };
      remember();
    }
  }, [positionKey, remember, peers, scrollEl]);
  // At the end after a gesture toward it: follow again, also when the view got
  // there by coasting, a growing answer or an address bar that slid away. Under
  // a resting finger only the finger moves the reader, never the layout; a
  // press on the scroller may be a drag of its bar, whichever way.
  const followAtEnd = useCallback(() => {
    if (!scrollEl || pinnedRef.current || !towardEndRef.current || towardEndRef.current.byPointer ||
        fingerDownRef.current || pendingPrependRef.current || scrollEl.clientHeight <= 0 ||
        !isNearBottom(scrollEl.scrollHeight, scrollEl.scrollTop, scrollEl.clientHeight, BOTTOM_ROUNDING_PX)) return;
    follow(true);
  }, [follow, scrollEl]);

  // Rejoin when the reader returns, including a jump or a send that races
  // an older page. A rerender alone must not trigger a retry loop.
  // The chat's owner repeats a failed return on its own events, until it gets
  // there or the reader leaves the end again.
  const returning = useRef<{ positionKey: string; stop: (() => void) | void } | null>(null);
  /** The reader has pressed the button to the end: they may have it before the readers of other views. */
  const pressed = useRef(false);
  const [pressedTimes, setPressedTimes] = useState(0);
  const stopReturning = useCallback(() => {
    const current = returning.current;
    returning.current = null;
    current?.stop?.();
  }, []);
  useEffect(() => {
    const page = viewModel.pagination;
    // A press is for the messages that were missing then, not for some that will be later.
    if (!page?.hasAfter) pressed.current = false;
    if (detached || !page?.hasAfter || (returning.current && returning.current.positionKey !== positionKey)) stopReturning();
    if (detached || !page?.hasAfter || returning.current ||
        !pinnedRef.current || page.loadingBefore || !page.returnToLatest) return;
    returning.current = { positionKey, stop: undefined };
    returning.current.stop = page.returnToLatest(pressed.current);
    pressed.current = false;
  }, [detached, positionKey, pressedTimes, stopReturning, viewModel.pagination]);
  useEffect(() => stopReturning, [stopReturning]);
  const paginationRef = useRef(viewModel.pagination);
  paginationRef.current = viewModel.pagination;
  const canReadFurtherUp = Boolean(viewModel.pagination?.readFurtherUp);
  useEffect(() => {
    if (detached && canReadFurtherUp) return paginationRef.current?.readFurtherUp?.();
  }, [canReadFurtherUp, detached, positionKey]);

  // Defer large transcript row-array updates through React's concurrent scheduler
  // so 300-row hydrations time-slice cleanly without blocking input, while still
  // committing the full initial screenful in one atomic DOM commit.
  // Defer provisional text with its rows. Dropping it before the matching
  // transcript commit would leave an empty frame during concurrent rendering.
  const provisional = useContext(AssistantTextPreview);
  const preview = provisional?.chatId === viewModel.chatId ? provisional.text : null;
  const previewId = preview ? provisional!.id : null;
  // What the chat held when these words began. A message that comes later stands under them.
  const previewBegan = useRef<PreviewStart | null>(null);
  const previewKey = previewId === null ? null : `${threadKey}\n${previewId}`;
  if (previewKey !== null && previewBegan.current?.key !== previewKey) {
    previewBegan.current = { key: previewKey, at: Date.now(), rows: new Set(viewModel.rows.map(row => row.id)) };
  }
  const began = previewKey === null ? null : previewBegan.current;
  const liveViewInput = useMemo(
    () => ({
      threadKey,
      bootError: viewModel.bootError,
      inFlight: viewModel.inFlight,
      ready: viewModel.ready,
      rows: viewModel.rows,
      preview,
      began,
    }),
    [threadKey, viewModel.bootError, viewModel.inFlight, viewModel.ready, viewModel.rows, preview, began],
  );
  const laterViewInput = useDeferredValue(liveViewInput);
  // A message of the person leaves the queue in this drawing, so the chat shows it in the same one.
  const deferredViewInput = lastOwnMessage(laterViewInput.rows) === lastOwnMessage(liveViewInput.rows) ? laterViewInput : liveViewInput;
  const sameDeferredThread = deferredViewInput.threadKey === threadKey;
  // On chat switch, keep warm/initial pages (<= 100 rows) synchronous so a
  // seen chat never flashes EMPTY_ROWS ("Start with an instruction.") for one
  // frame before React flushes the deferred value.
  const activeRows = sameDeferredThread
    ? deferredViewInput.rows
    : viewModel.rows.length <= 100
      ? viewModel.rows
      : EMPTY_ROWS;
  const deferredRowsAligned = activeRows === viewModel.rows;

  const previewText = sameDeferredThread ? deferredViewInput.preview : null;
  const previewVisible = Boolean(previewText);
  const previewEnd = previewVisible ? firstMessageAfter(activeRows, deferredViewInput.began) : activeRows.length;
  const transcriptTurns = useMemo(
    () => {
      // A message start may paint before the first content delta. The
      // preview already occupies that space, including the control strip.
      const tailRow = activeRows[previewEnd - 1];
      const emptyStart = previewVisible && tailRow?.kind === "message" &&
        tailRow.role === "assistant" && !tailRow.renderKind && !tailRow.content;
      return chatRowsToRenderableTurns({
        bootError: sameDeferredThread ? deferredViewInput.bootError : viewModel.bootError,
        inFlight: !previewVisible && (sameDeferredThread ? deferredViewInput.inFlight : viewModel.inFlight),
        ready: sameDeferredThread ? deferredViewInput.ready : viewModel.ready,
        rows: emptyStart ? activeRows.filter(row => row !== tailRow) : activeRows,
      });
    },
    [
      activeRows,
      previewEnd,
      previewVisible,
      deferredViewInput.bootError,
      deferredViewInput.inFlight,
      deferredViewInput.ready,
      sameDeferredThread,
      viewModel.bootError,
      viewModel.inFlight,
      viewModel.ready,
    ],
  );

  const builtTurns = useMemo(() => {
    if (!previewText) return transcriptTurns;
    const shown: CodexTurn[] = transcriptTurns.filter(turn => turn.kind !== "empty");
    const after = activeRows[previewEnd]?.id;
    const at = after === undefined ? -1 : shown.findIndex(turn =>
      turn.kind === "turn" && turn.items.some(item => item.kind === "message" && item.item.id === after));
    shown.splice(at < 0 ? shown.length : at, 0, { kind: "preview", key: "assistant-preview", text: previewText });
    return shown;
  }, [activeRows, previewEnd, previewText, transcriptTurns]);
  const turns = useArrangedTurns({
    turns: builtTurns, version,
    inFlight: sameDeferredThread ? deferredViewInput.inFlight : viewModel.inFlight,
  });
  const replacingPreview = useRef(false);
  useLayoutEffect(() => {
    replacingPreview.current = previewVisible;
  }, [previewVisible]);

  // measure viewport height and render enough newest turns to
  // fill the first screenful in ONE commit (batches of 5 up to 20, falling back
  // to 20 when layout height is 0), pinned bottom-up, paging older turns on scroll-up.
  // Keep the initial turn limit monotonic per threadKey so viewport twitches
  // (e.g. phone chrome/drawer resize or +1 live row) never shrink 10 -> 5 -> 10.
  const clampLongUser = version !== "today";
  const initialScreenfulCount = useMemo(
    () => computeInitialScreenfulTurnCount(turns, viewportHeight, contentWidth, { clampLongUser }),
    [clampLongUser, contentWidth, turns, viewportHeight],
  );
  const latchedInitialLimitRef = useRef<{ threadKey: string; limit: number }>({
    threadKey,
    limit: 0,
  });
  if (latchedInitialLimitRef.current.threadKey !== threadKey) {
    latchedInitialLimitRef.current = { threadKey, limit: 0 };
  }
  const effectiveInitialCount =
    turns.length > 0
      ? Math.max(latchedInitialLimitRef.current.limit, initialScreenfulCount)
      : initialScreenfulCount;
  if (turns.length > 0 && effectiveInitialCount > latchedInitialLimitRef.current.limit) {
    latchedInitialLimitRef.current.limit = effectiveInitialCount;
  }
  const [turnWindow, setTurnWindow] = useState<{
    threadKey: string;
    limit: number;
    userExpanded: boolean;
  }>(() => ({
    threadKey,
    limit: effectiveInitialCount,
    userExpanded: false,
  }));
  // Keep the same first mounted turn through tail appends while reading.
  // Expanding in a layout effect would remove it for one commit, losing the
  // DOM node and allowing the browser to clamp scrollTop before restoration.
  const firstDrawn = useRef<{ threadKey: string; rowId?: string; limit: number } | null>(null);
  const firstId = detached && !restoring && firstDrawn.current?.threadKey === threadKey
    ? firstDrawn.current.rowId
    : undefined;
  const firstIndex = firstId ? turns.findIndex(turn => turnAnchor(turn) === firstId) : -1;
  const requestedLimit =
    turnWindow.threadKey === threadKey && turnWindow.userExpanded
      ? Math.max(effectiveInitialCount, turnWindow.limit)
      : effectiveInitialCount;
  // The window begins where it began while the reader follows the end: an older turn that came
  // in at the top when turns fold, or that left it when one arrives, would move what is read.
  const begins = version !== "today" && firstIndex < 0 && firstDrawn.current?.threadKey === threadKey &&
    firstDrawn.current.limit === requestedLimit && firstDrawn.current.rowId
    ? turns.findIndex(turn => turnAnchor(turn) === firstDrawn.current!.rowId)
    : -1;
  // A long chat draws only what is in view, so it holds all its turns from the start: nothing
  // has to come in piece by piece, or be drawn anew, while somebody scrolls.
  const wholeChat = useRef("");
  if (builtTurns.length > VIRTUALIZE_THRESHOLD || turns.length > VIRTUALIZE_THRESHOLD) wholeChat.current = threadKey;
  const whole = wholeChat.current === threadKey;
  const visibleTurnLimit = whole ? turns.length : firstIndex >= 0
    ? Math.max(requestedLimit, turns.length - firstIndex)
    : begins >= 0 && turns.length - begins <= Math.max(requestedLimit, VIRTUALIZE_THRESHOLD)
      ? turns.length - begins
      : requestedLimit;
  const {
    turns: visibleTurns,
    hiddenBeforeCount,
    startIndex: visibleStartIndex,
  } = useMemo(
    () => sliceBottomUpTurns(turns, visibleTurnLimit),
    [turns, visibleTurnLimit],
  );

  useLayoutEffect(() => {
    firstDrawn.current = { threadKey, rowId: visibleTurns[0] && turnAnchor(visibleTurns[0]), limit: requestedLimit };
  }, [requestedLimit, threadKey, visibleTurns]);

  // Track which turn keys were present on initial open/switch vs newly arriving
  // live turns so only newly appended messages animate in gently (zero initial flash).
  const enteringTurnKeys = useMemo(() => {
    const tracker = knownTurnKeysRef.current;
    if (tracker.threadKey !== threadKey) {
      tracker.threadKey = threadKey;
      tracker.keys = new Set();
      tracker.primed = false;
    }
    if (!activeRows.length) {
      return new Set<string>();
    }
    if (!tracker.primed) {
      for (const turn of turns) tracker.keys.add(turn.key);
      tracker.primed = true;
      return new Set<string>();
    }
    const fresh = new Set<string>();
    const tailKey = turns.at(-1)?.key;
    for (const turn of turns) {
      if (!tracker.keys.has(turn.key)) {
        tracker.keys.add(turn.key);
        // Only animate genuinely new tail arrivals (never older prepended turns).
        if (!revealingTranscript && !replacingPreview.current && turn.kind !== "preview" &&
            turn.key === tailKey && pendingPrependRef.current === null) {
          fresh.add(turn.key);
        }
      }
    }
    return fresh;
  }, [threadKey, turns, activeRows.length, revealingTranscript]);

  const measuredVirtualKeysRef = useRef<{ threadKey: string; keys: Set<string> }>({
    threadKey,
    keys: new Set(),
  });
  if (measuredVirtualKeysRef.current.threadKey !== threadKey) {
    measuredVirtualKeysRef.current = { threadKey, keys: new Set() };
  }
  const virtualize = whole ? scrollEl !== null : shouldVirtualizeTurns(visibleTurns.length, scrollEl);
  const [settledAheadThreadKey, setSettledAheadThreadKey] = useState<string | null>(null);
  const aheadExpanded = settledAheadThreadKey === threadKey;
  useEffect(() => {
    if (!virtualize || aheadExpanded) return;
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      setSettledAheadThreadKey(threadKey);
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      setSettledAheadThreadKey(threadKey);
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [aheadExpanded, threadKey, virtualize]);
  const flatTurns = virtualize ? [] : flatTurnsToRender(visibleTurns, scrollEl);
  const heights = turnHeights(JSON.stringify([threadKey, version, Math.round(contentWidth)]));
  // What the list has placed its turns by. It stays until a turn is measured: a better guess in
  // between would move everything below that turn, and nobody would make up for it.
  const placed = useRef({ heights, sizes: new Map<string, number>() });
  if (placed.current.heights !== heights) placed.current = { heights, sizes: new Map() };
  const recordMeasuredHeight = (
    targetHeights: Map<string, number>,
    key: string,
    height: number,
  ) => {
    if (!(height > 0)) return;
    rememberTurnHeight(targetHeights, key, height);
    if (placed.current.heights === targetHeights) {
      placed.current.sizes.set(key, height);
    }
  };
  const placedHeight = (index: number) => {
    const turn = visibleTurns[index]!;
    const { sizes } = placed.current;
    if (!sizes.has(turn.key)) sizes.set(turn.key, expectedTurnHeight(heights, turn, contentWidth, clampLongUser));
    return sizes.get(turn.key)!;
  };
  const drawnFlat = useRef(false);
  if (virtualize && drawnFlat.current && contentRef.current) {
    // The turns that were all drawn until now are still on the page: take over how high they are.
    for (const row of contentRef.current.querySelectorAll<HTMLElement>(":scope > .lens-copilot__turn[data-turn-key]")) {
      rememberTurnHeight(heights, row.dataset.turnKey!, row.getBoundingClientRect().height);
    }
  }
  drawnFlat.current = !virtualize;
  const rowsCountRef = useRef(activeRows.length);
  rowsCountRef.current = activeRows.length;
  const turnKeyAt = useCallback((index: number) => visibleTurns[index]?.key ?? index, [visibleTurns]);
  const turnKeyAtRef = useRef(turnKeyAt);
  turnKeyAtRef.current = turnKeyAt;
  // A drawn row that gets another height, as when its code is coloured, is told after the layout and before
  // the paint. The list moves its scroll place at once, so its rows have to move in the same picture.
  const [, redraw] = useReducer((times: number) => times + 1, 0);
  const heightTold = useRef(false);
  /** The chat has just got another width: until the next picture everything about it is drawn at once. */
  const rewraps = useRef(false);
  /** So long after another width its turns still get their new places. */
  const replacesUntil = useRef(0);
  const redrawWaits = useRef(false);
  const virtualizer = useVirtualizer({
    onChange: () => {
      if (!heightTold.current || redrawWaits.current) return;
      redrawWaits.current = true;
      queueMicrotask(() => {
        redrawWaits.current = false;
        // Avoid synchronous flushSync during mount or active movement so tab switches never stall.
        if (!mountedRef.current || (isMovementActive() && !rewraps.current)) redraw();
        else flushSync(redraw);
      });
    },
    // A zero count still subscribes to scroll and reads offsetWidth on mount.
    enabled: virtualize,
    count: virtualize ? visibleTurns.length : 0,
    getScrollElement: () => scrollEl,
    observeElementOffset: observeVirtualElementOffset,
    scrollToFn: (offset, options, instance) => {
      elementScroll(offset, options, instance);
      ownTop.current = scrollEl?.scrollTop ?? -1;
    },
    gap: TURN_GAP_PX,
    estimateSize: placedHeight,
    initialOffset: () => {
      const start = (to: number) => visibleTurns.slice(0, to).reduce((sum, _, index) => sum + placedHeight(index) + TURN_GAP_PX, 0);
      if (pinnedRef.current) return start(visibleTurns.length);
      const saved = readingPosition(positionKey);
      const index = saved ? visibleTurns.findIndex(turn => turnAnchor(turn) === saved.rowId) : -1;
      return index < 0 ? scrollEl?.scrollTop ?? 0 : Math.max(0, start(index) - saved!.offset);
    },
    // What comes in at the top does not move what is read. The end is followed further down, not here.
    anchorTo: "end",
    scrollEndThreshold: -1,
    overscan: 6,
    // Drawn beyond the view: as much as one can throw the list in a slow moment. Counted in rows it
    // would be far too much of long answers, and too little of short steps.
    rangeExtractor: ({ startIndex, endIndex, count }) => {
      const views = aheadExpanded ? DRAWN_AHEAD_VIEWS : DRAWN_AHEAD_FIRST_PAINT_VIEWS;
      const far = views * Math.max(viewportHeight, 600);
      let [from, to] = [startIndex, endIndex];
      for (let above = 0; from > 0 && above < far;) above += placedHeight(--from);
      for (let below = 0; to < count - 1 && below < far;) below += placedHeight(++to);
      return Array.from({ length: to - from + 1 }, (_, index) => from + index);
    },
    measureElement: (el, entry, list) => {
      const index = list.indexFromElement(el);
      // Rows that are just being put in are measured further down, once the list has scrolled to its place.
      if (!entry) return list.itemSizeCache.get(turnKeyAt(index)) ?? placedHeight(index);
      heightTold.current = true;
      queueMicrotask(() => { heightTold.current = false; });
      const height = entry.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
      const turn = visibleTurns[index];
      if (turn && height > 0) {
        recordMeasuredHeight(heights, turn.key, height);
        measuredVirtualKeysRef.current.keys.add(turn.key);
        if (el.hasAttribute("data-virtual-unmeasured")) {
          el.removeAttribute("data-virtual-unmeasured");
        }
      }
      return height;
    },
    getItemKey: turnKeyAt,
  });
  // While pinned to the bottom, scrollToBottom() owns scrollTop; letting
  // TanStack Virtual adjust scrollTop when overscan items above the viewport
  // change from their estimate mutates scrollTop without updating
  // lastScroll and falsely detaches the reader on cold refresh.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const folds = foldedTurn.current === String(item.key);
    if (folds) foldedTurn.current = null;
    // Something was pressed in this turn: it grows or shrinks below that, never above.
    if (pinnedRef.current || folds) return false;
    // Also a row that gets another height for the second time while somebody scrolls up: its end is what they see.
    // Account for top padding so items visible inside the top padding/occlusion band are not treated as above-viewport.
    return item.start + topPaddingRef.current < (instance.scrollOffset ?? 0);
  };
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;
  const virtualItems = virtualize ? virtualizer.getVirtualItems() : [];
  const virtualItemKeySignature = virtualize
    ? virtualItems.map((item) => String(item.key)).join(",")
    : "";
  const virtualTotalSize = virtualize ? virtualizer.getTotalSize() : 0;

  const viewOwnerId = useId();
  const reportVisibleTurnIds = viewModel.onVisibleTurnIdsChange;
  useEffect(() => {
    if (!reportVisibleTurnIds) return;
    const ids = new Set<string>();
    const activeItems = virtualize ? virtualizerRef.current.getVirtualItems() : [];
    const sourceTurns = virtualize
      ? activeItems
          .map((item) => visibleTurns[item.index])
          .filter((turn): turn is (typeof visibleTurns)[number] => Boolean(turn))
      : visibleTurns;
    for (const turn of sourceTurns) {
      if (turn.key) ids.add(turn.key);
      if (turn.kind !== "turn") continue;
      for (const entry of turn.items) {
        if (entry.kind === "message" || entry.kind === "auxiliary") {
          const itemId = entry.item.id;
          if (typeof itemId === "string" && itemId.trim()) ids.add(itemId.trim());
          const directTurnId = (entry.item as { bridgeTurnId?: string | null }).bridgeTurnId;
          if (typeof directTurnId === "string" && directTurnId.trim()) ids.add(directTurnId.trim());
          const metaTurnId =
            entry.kind === "message"
              ? (entry.item.metadata as { bridgeTurnId?: string | null } | undefined)?.bridgeTurnId
              : undefined;
          if (typeof metaTurnId === "string" && metaTurnId.trim()) ids.add(metaTurnId.trim());
        } else if (entry.kind === "tool-call-group") {
          for (const call of entry.item.calls) {
            if (typeof call.turnId === "string" && call.turnId.trim()) ids.add(call.turnId.trim());
            const meta = (call as { bridgeTurnId?: string | null }).bridgeTurnId;
            if (typeof meta === "string" && meta.trim()) ids.add(meta.trim());
          }
        }
      }
    }
    reportVisibleTurnIds(ids, viewOwnerId);
  }, [visibleTurns, virtualItemKeySignature, virtualize, reportVisibleTurnIds, viewOwnerId, viewModel.sessionId, viewModel.chatId]);

  useEffect(() => {
    if (!reportVisibleTurnIds) return;
    return () => {
      reportVisibleTurnIds(new Set(), viewOwnerId);
    };
  }, [reportVisibleTurnIds, viewOwnerId, viewModel.sessionId, viewModel.chatId]);

  // Another width, or another version of the chat: every turn is placed anew, the drawn ones by their real height.
  // Combine with unmeasured-row reads into ONE layout read phase before any DOM/virtualizer write,
  // and spread non-urgent offscreen updates across animation frames to keep drag-release short.
  const sizedFor = useRef(heights);
  useLayoutEffect(() => {
    if (sizedFor.current === heights) return;
    sizedFor.current = heights;
    if (!virtualize || !contentRef.current) return;
    if (!pinnedRef.current) comesBack.current = true;
    // The last turn gets another height too, but nothing has been written: whoever is at the end stays there,
    // without the glide that a growing answer has.
    replacesUntil.current = initialSettleUntilRef.current = performance.now() + 600;
    const capturedHeights = heights;
    let cancelled = false;
    let unsubMovement: (() => void) | null = null;

    const runSweep = () => {
      if (cancelled || !contentRef.current) return;
      if (sizedFor.current !== capturedHeights || placed.current.heights !== capturedHeights) {
        return;
      }
      const drawn = contentRef.current.querySelectorAll<HTMLElement>(":scope > [data-index]");
      const sizes: Array<readonly [string, number, HTMLElement]> = [];
      for (const row of drawn) {
        const key = row.dataset.turnKey!;
        const height = row.getBoundingClientRect().height;
        sizes.push([key, height, row]);
      }
      for (const [key, height, row] of sizes) {
        recordMeasuredHeight(capturedHeights, key, height);
        if (height > 0 && row.hasAttribute("data-virtual-unmeasured")) {
          measuredVirtualKeysRef.current.keys.add(key);
          row.removeAttribute("data-virtual-unmeasured");
        }
      }
      virtualizerRef.current.measure();
      if (!pinnedRef.current) return;
      replacesUntil.current = initialSettleUntilRef.current = performance.now() + 600;
    };

    // Defer the width/version row sweep while movement is active when ResizeObserver
    // is available; re-measure the current rows once movement settles.
    if (typeof ResizeObserver !== "undefined" && isMovementActive()) {
      unsubMovement = subscribeMovementActive((active) => {
        if (!active) {
          unsubMovement?.();
          unsubMovement = null;
          runSweep();
        }
      });
    } else {
      runSweep();
    }

    return () => {
      cancelled = true;
      unsubMovement?.();
    };
  }, [heights, virtualize, scrollEl]);

  // Every new row gets its real height before it is painted, also while somebody
  // scrolls: then nothing is seen in a wrong place and moved in the next frame.
  // A row that is exactly as high as expected is not kept in itemSizeCache, so
  // which ones were measured is noted here.
  useLayoutEffect(() => {
    if (!virtualize || !contentRef.current) return;
    const measureUnmeasured = () => {
      const content = contentRef.current;
      if (!content) return;
      const rows = content.querySelectorAll<HTMLElement>(
        ".lens-copilot__virtual-row[data-virtual-unmeasured]",
      );
      if (rows.length === 0) return;
      // Batch all layout reads before DOM attribute writes to avoid forced-reflow thrash.
      const measured: Array<{ row: HTMLElement; key: string; height: number; index: number }> = [];
      for (const row of rows) {
        const key = row.dataset.turnKey;
        if (!key) continue;
        const { height } = row.getBoundingClientRect();
        if (height > 0) measured.push({ row, key, height, index: Number(row.dataset.index) });
      }
      for (const { row, key, height, index } of measured) {
        measuredVirtualKeysRef.current.keys.add(key);
        const prior = heights.get(key);
        recordMeasuredHeight(heights, key, height);
        row.removeAttribute("data-virtual-unmeasured");
        if (prior === undefined || Math.abs(prior - height) > 0.5) {
          virtualizerRef.current.resizeItem(index, height);
        }
      }
    };
    // When ResizeObserver is active during a tab switch / movement, let it deliver
    // borderBoxSize heights asynchronously instead of forcing layout inside the click frame.
    if (typeof ResizeObserver !== "undefined" && isMovementActive()) {
      let unsub: (() => void) | null = null;
      unsub = subscribeMovementActive((active) => {
        if (!active) {
          unsub?.();
          unsub = null;
          measureUnmeasured();
        }
      });
      return () => {
        unsub?.();
      };
    }
    measureUnmeasured();
  }, [heights, virtualize, threadKey, virtualItemKeySignature, virtualTotalSize]);

  // A first answer can arrive whole. It is then read from its start, and the message
  // above it stays in place, however long its layout takes. What comes after that is
  // new content, and followed as usual: so is a first answer that streams.
  const opening = useRef({ before: "", landed: "", holds: false });
  const lastRow = activeRows.at(-1);
  const drawn = activeRows.length + ":" + (lastRow && "content" in lastRow ? lastRow.content.length : 0);
  useLayoutEffect(() => {
    const { before, landed } = opening.current;
    if (scrollEl?.closest('[data-opening-exchange="awaiting"]')) {
      opening.current = { before: drawn, landed: "", holds: false };
    } else if (before && !landed && drawn !== before) {
      opening.current = { before, landed: drawn, holds: true };
    } else if (landed && drawn !== landed) {
      opening.current.holds = false;
    }
  }, [drawn, scrollEl, viewModel]);
  const scrollToBottom = useCallback(
    (mode: ChatScrollMode = "instant") => {
      if (!scrollEl || activeRows.length === 0) return;
      if (opening.current.holds && scrollEl.scrollHeight > scrollEl.clientHeight) {
        opening.current.holds = false;
        follow(false);
        return;
      }
      const controller = scrollControllerRef.current;
      if (controller && mode !== "instant") {
        controller.scrollToBottom(mode);
        return;
      }
      controller?.cancel();
      // Both paths have a full-height wrapper. A virtual scrollToIndex would
      // keep reconciling on later frames, even after a reader scrolled away.
      // Read scrollHeight/clientHeight before writing scrollTop so we avoid a
      // write-then-read forced layout flush.
      const height = scrollEl.scrollHeight;
      const viewport = scrollEl.clientHeight;
      scrollEl.scrollTop = height;
      lastScroll.current = { top: Math.max(0, height - viewport), height, viewport };
    },
    [follow, scrollEl, activeRows.length],
  );

  const drawnWidth = useRef(contentWidth);
  drawnWidth.current = contentWidth;
  // Measure content width AND viewport height synchronously before first paint
  // (useLayoutEffect) so narrow panes/phones never flash at the 720px default
  // and the first screenful turn count matches the live viewport height.
  // Defer width re-measurement while a split drag is active, then flush once
  // when the drag finishes so transcripts never storm-rerender at 180 Hz.
  useLayoutEffect(() => {
    const column = contentRef.current;
    if (!scrollEl || !column) return;
    let pendingAfterDrag = false;
    const applyMeasured = (rawWidth: number, rawHeight: number) => {
      const nextWidth = Math.max(MIN_CONTENT_WIDTH_PX, Math.round(rawWidth));
      rememberColumnWidth(threadKey, nextWidth);
      setContentWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      const nextHeight = Math.max(0, Math.round(rawHeight));
      if (nextHeight > 0) {
        rememberViewportHeight(threadKey, nextHeight);
        setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      }
    };
    const measure = () => {
      applyMeasured(column.clientWidth, scrollEl.clientHeight);
    };
    const onResize = (entries?: ResizeObserverEntry[]) => {
      if (isLayoutResizeActive()) {
        pendingAfterDrag = true;
        return;
      }
      if (entries && entries.length > 0) {
        let sawColumn = false;
        let sawScroll = false;
        for (const entry of entries) {
          if (entry.target === column && entry.contentRect) {
            sawColumn = true;
            const nextWidth = Math.max(MIN_CONTENT_WIDTH_PX, Math.round(entry.contentRect.width));
            rememberColumnWidth(threadKey, nextWidth);
            if (mountedRef.current && nextWidth !== drawnWidth.current) {
              // Told after the layout and before the paint: in this same picture the last line stands where it stood.
              rewraps.current = true;
              requestAnimationFrame(() => { rewraps.current = false; });
              queueMicrotask(() => { if (mountedRef.current) flushSync(() => setContentWidth(nextWidth)); });
            } else setContentWidth((prev) => (prev === nextWidth ? prev : nextWidth));
          } else if (entry.target === scrollEl && entry.contentRect) {
            sawScroll = true;
            const nextHeight = Math.max(0, Math.round(entry.contentRect.height));
            if (nextHeight > 0) {
              rememberViewportHeight(threadKey, nextHeight);
              setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
            }
          }
        }
        if (sawColumn || sawScroll) return;
      }
      measure();
    };
    // Measure live column width and scroller height synchronously before first
    // paint so narrow/phone viewports never flash at window.innerHeight or
    // 720px default and jump once ResizeObserver delivers contentRect.
    if (column.clientWidth > 0 || scrollEl.clientHeight > 0 || typeof ResizeObserver === "undefined") {
      measure();
    }
    const observer = new ResizeObserver(onResize);
    observer.observe(column);
    observer.observe(scrollEl);
    const unsubDrag = subscribeLayoutResizeActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        measure();
      }
    });
    return () => {
      observer.disconnect();
      unsubDrag();
    };
  }, [scrollEl, threadKey]);

  // One long answer can take many pages. `canAutoFillBefore` is what bounds the rows that are held.
  const MAX_PINNED_AUTO_FILL_PAGES = 75;
  const pinnedAutoLoadRef = useRef<{ threadKey: string; count: number }>({
    threadKey,
    count: 0,
  });
  // A page can belong to one long answer and bring steps, but no turn and no row.
  const heldCount = viewModel.rows.reduce((sum, row) => sum + ("calls" in row && Array.isArray(row.calls) ? row.calls.length : 1), 0);
  const heldCountRef = useRef(heldCount);
  heldCountRef.current = heldCount;
  // A read that brought nothing, as when the way back to the end took its place, is asked for once more.
  const askedAgainRef = useRef<string | null>(null);

  // Pagination can re-evaluate on render. Follow intent cannot: a resize or
  // a rerender may put a detached reader exactly at the end temporarily.
  useEffect(() => {
    if (!scrollEl) return;
    const checkPagination = (options?: {
      userIntent?: boolean;
      fresh?: boolean;
      measured?: { scrollHeight: number; clientHeight: number; scrollTop: number };
    }) => {
      const isUserIntent = options?.userIntent === true;
      const measured = options?.measured;
      const bypassCache = isUserIntent || options?.fresh === true || measured !== undefined;
      const pagination = viewModel.pagination;
      const canExpandLocal = hiddenBeforeCount > 0;
      const canLoadRemote = Boolean(
        !canExpandLocal &&
          pagination?.hasBefore &&
          !pagination.loadingBefore &&
          !pagination.loadBeforeError,
      );
      if (
        restoring ||
        !deferredRowsAligned ||
        activeRows.length === 0 ||
        !paginationReadyRef.current ||
        (!canExpandLocal && !canLoadRemote) ||
        paginationRequestRef.current ||
        (!isUserIntent && (pendingPrependRef.current !== null || comesBack.current))
      ) {
        return;
      }
      // Fast path while pinned on an already-overflowing pane: skip reading
      // scrollHeight/clientHeight/scrollTop (forced layout) on every streaming update.
      if (
        !bypassCache &&
        pinnedRef.current &&
        lastScroll.current.height > lastScroll.current.viewport &&
        lastScroll.current.viewport > 0
      ) {
        pinnedAutoLoadRef.current = { threadKey, count: 0 };
        return;
      }
      const { scrollHeight, clientHeight, scrollTop } = measured ?? scrollEl;
      // A hidden pane is not a short page. Save its bounded fills for reveal.
      if (clientHeight <= 0) return;
      const isPinnedShortViewport =
        pinnedRef.current && scrollHeight <= clientHeight;
      if (!pinnedRef.current || scrollHeight > clientHeight) {
        pinnedAutoLoadRef.current = { threadKey, count: 0 };
      }
      if (
        (!isUserIntent && pinnedRef.current && scrollHeight > clientHeight) ||
        scrollTop > Math.max(LOAD_BEFORE_PX, clientHeight * LOAD_AHEAD_VIEWS)
      ) {
        return;
      }
      // Where the reader is now, before anything comes in.
      remember();
      if (canExpandLocal) {
        if (isUserIntent) follow(false);
        pendingPrependRef.current = {
          scrollHeight: scrollEl.scrollHeight,
          scrollTop: scrollEl.scrollTop,
          turnCount: visibleTurns.length,
          totalTurnCount: turns.length,
          source: "local",
        };
        setTurnWindow((prev) => ({
          threadKey,
          // Live replies can extend a detached reader's mounted window.
          limit: Math.max(visibleTurns.length, prev.threadKey === threadKey ? prev.limit : 0)
            + BOTTOM_UP_PAGE_STEP,
          userExpanded: true,
        }));
        return;
      }
      if (!pagination) return;
      // While anchored to the bottom of a dense transcript (e.g. Codex pages with
      // many tool/thinking records per visible bubble), never auto-loop loadBefore()
      // once the store is detached from the tail (`hasAfter`), near its row cap
      // (`canAutoFillBefore === false`), or past MAX_PINNED_AUTO_FILL_PAGES.
      // Explicit user-intent gestures (downward pull/swipe, wheel up, PageUp/ArrowUp
      // at the top) bypass the auto-fill cap under the single-flight guard so older
      // history is always reachable even when scrollHeight <= clientHeight.
      if (isPinnedShortViewport && !isUserIntent) {
        const tracker =
          pinnedAutoLoadRef.current.threadKey === threadKey
            ? pinnedAutoLoadRef.current
            : { threadKey, count: 0 };
        if (
          pagination.hasAfter === true ||
          pagination.canAutoFillBefore === false ||
          tracker.count >= MAX_PINNED_AUTO_FILL_PAGES
        ) {
          return;
        }
        pinnedAutoLoadRef.current = { threadKey, count: tracker.count + 1 };
      }
      if (isUserIntent) follow(false);
      paginationRequestRef.current = true;
      const pending: NonNullable<typeof pendingPrependRef.current> = {
        scrollHeight: scrollEl.scrollHeight,
        scrollTop: scrollEl.scrollTop,
        turnCount: visibleTurns.length,
        totalTurnCount: turns.length,
        source: "remote",
      };
      pendingPrependRef.current = pending;
      const heldBefore = heldCountRef.current;
      let failed = false;
      Promise.resolve(pagination.loadBefore())
        .catch((error) => {
          failed = true;
          pendingPrependRef.current = null;
          surfaceUserActionError(error, {
            action: "chat.history.loadBefore",
            area: "chat",
            message: (caught) => {
              const raw = caught instanceof Error ? caught.message : String(caught ?? "");
              return /gatewayerror\s*\(\s*http\s+\d+/i.test(raw)
                ? "Could not load earlier history."
                : raw
                  ? `Could not load earlier history. ${raw}`
                  : "Could not load earlier history.";
            },
          });
        })
        .finally(() => {
          paginationRequestRef.current = false;
          pending.over = true;
          // The rows of this read may have been drawn before it was over, and then nothing draws again.
          // Whoever follows the end has no place to be brought back to, and their pane may still be short.
          if (failed || !pinnedRef.current || (pendingPrependRef.current && pendingPrependRef.current !== pending)) return;
          pendingPrependRef.current = null;
          const grew = heldCountRef.current > heldBefore;
          if (!grew && askedAgainRef.current === threadKey) return;
          askedAgainRef.current = grew ? null : threadKey;
          checkPaginationRef.current?.({ fresh: true });
        });
    };
    const onScroll = () => checkPagination({ fresh: true });
    checkPaginationRef.current = checkPagination;
    checkPagination();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (checkPaginationRef.current === checkPagination) {
        checkPaginationRef.current = null;
      }
      scrollEl.removeEventListener("scroll", onScroll);
    };
  }, [
    activeRows.length,
    restoring,
    deferredRowsAligned,
    follow,
    hiddenBeforeCount,
    remember,
    scrollEl,
    threadKey,
    turns.length,
    viewModel.pagination,
    viewModel.rows.length,
    visibleTurns.length,
  ]);

  useLayoutEffect(() => {
    if (!scrollEl) return;
    lastScroll.current = { top: scrollEl.scrollTop, height: scrollEl.scrollHeight, viewport: scrollEl.clientHeight };
    towardEndRef.current = null;
    fingerDownRef.current = false;
    const goesTowardEnd = (byPointer = false) => {
      towardEndRef.current = { height: scrollEl.scrollHeight, viewport: scrollEl.clientHeight, byPointer };
    };
    let touchY: number | undefined;
    const applyUserScrollPosition = (scrollTop: number) => {
      const { scrollHeight, clientHeight } = scrollEl;
      const { top: previousTop, height, viewport } = lastScroll.current;
      const sameGeometry = height === scrollHeight && viewport === clientHeight;
      const subpixelUpwardDrift =
        sameGeometry && scrollTop < previousTop && scrollTop + 1 >= previousTop;
      lastScroll.current = {
        // Keep the upward baseline across <= 1px subpixel steps on fixed
        // geometry so repeated small upward moves accumulate and detach instead
        // of resetting the reference on every scroll event.
        top: subpixelUpwardDrift ? previousTop : scrollTop,
        height: scrollHeight,
        viewport: clientHeight,
      };
      if (scrollTop === previousTop) return;
      // What comes in later must not take the reader back to where they were when they asked for older rows.
      if (pendingPrependRef.current?.over && height === scrollHeight) pendingPrependRef.current = null;
      // Whoever reads on while older rows are on their way stays where they are by then.
      const pending = pendingPrependRef.current;
      if (pending && !pending.settling) Object.assign(pending, { scrollTop, scrollHeight });
      // Focus traversal, PageUp from a link and selecting text can scroll
      // without delivering a key or wheel event to this element. Accept an
      // upward move on unchanged geometry. Our own writes sync the baseline
      // above, and layout clamps change the document or viewport height.
      if (!isNearBottom(scrollHeight, scrollTop, clientHeight, BOTTOM_ROUNDING_PX)) {
        if (scrollTop + 1 < previousTop && height === scrollHeight && viewport === clientHeight) {
          // An easing frame can still be queued while a native gesture
          // moves us. Stop the chase before its next frame steals the scroll.
          if (controller.isProgrammaticActive()) controller.cancel();
          follow(false);
        }
      } else if (towardEndRef.current && scrollTop > previousTop &&
        scrollHeight === towardEndRef.current.height && clientHeight === towardEndRef.current.viewport) {
        follow(true);
      } else {
        followAtEnd();
      }
      remember();
      if (peers && !pinnedRef.current && !comesBack.current) for (const sync of peers) sync(scrollEl);
    };
    const controller = createChatScrollController({
      scrollEl,
      onSyncScrollTop: (top) => {
        lastScroll.current = { top, height: scrollEl.scrollHeight, viewport: scrollEl.clientHeight };
      },
    });
    scrollControllerRef.current = controller;
    let touchTriggeredPagination = false;
    const intent = (delta: number, fromTouch = false, byPointer = false) => {
      if (!delta) return;
      comesBack.current = false;
      controller.cancel();
      if (delta > 0) goesTowardEnd(byPointer);
      else towardEndRef.current = null;
      // Stop before the next ResizeObserver callback can undo the gesture.
      // At scrollTop === 0 on short content (scrollHeight <= clientHeight),
      // an explicit upward gesture (downward swipe / PageUp / ArrowUp) still
      // requests earlier history once per gesture under the single-flight guard.
      if (delta < 0) {
        if (scrollEl.scrollTop > 0) {
          follow(false);
        } else if (!fromTouch || !touchTriggeredPagination) {
          if (fromTouch) touchTriggeredPagination = true;
          checkPaginationRef.current?.({ userIntent: true });
        }
      }
    };
    // The browser scrolls. This only notes what the reader wants, so a busy page cannot hold the scrolling up.
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return;
      intent(event.deltaY);
      if (event.deltaY < 0 && scrollEl.scrollTop > 0 && scrollEl.scrollTop <= LOAD_BEFORE_PX) {
        checkPaginationRef.current?.({ userIntent: true });
      }
    };
    const touch = (event: TouchEvent) => {
      if (event.type === "touchstart") {
        controller.cancel();
        touchTriggeredPagination = false;
      } else if (event.type === "touchend" || event.type === "touchcancel") {
        touchTriggeredPagination = false;
      }
      const y = event.touches.length === 1 ? event.touches[0].clientY : undefined;
      if (event.type === "touchmove" && y !== undefined && touchY !== undefined) {
        intent(touchY - y, true);
      }
      touchY = y;
      fingerDownRef.current = event.touches.length > 0;
      if (event.type === "touchend" || event.type === "touchcancel") followAtEnd();
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      // After a click on plain text Chromium targets the body, but keeps
      // the selection anchor at the click. Scope keys to this pane only.
      const doc = scrollEl.ownerDocument;
      if (target === doc.body) {
        if (!scrollEl.contains(doc.getSelection()?.anchorNode ?? null)) return;
      } else if (!scrollEl.contains(target) ||
        target.closest("input, textarea, select, button, [contenteditable=true], [role=textbox]")) return;
      if (["End", "PageDown", "ArrowDown"].includes(event.key)) intent(1);
      if (["Home", "PageUp", "ArrowUp"].includes(event.key)) intent(-1);
      if (event.key === " ") intent(event.shiftKey ? -1 : 1);
    };
    const pointer = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.target === scrollEl && event.buttons === 1) {
        intent(1, false, true);
      }
    };
    const scroll = () => {
      const { scrollHeight, clientHeight, scrollTop } = scrollEl;
      if (clientHeight <= 0 && scrollHeight <= 0) {
        wasHiddenRef.current = true;
        return;
      }
      if (clientHeight <= 0) {
        wasHiddenRef.current = true;
        return;
      }
      if (wasHiddenRef.current) {
        // Browsers reset scrollTop to 0 while hidden via display: none; let the
        // reveal ResizeObserver re-measure and restore the pinned bottom.
        return;
      }
      if (rowsCountRef.current === 0) {
        lastScroll.current = { top: scrollTop, height: scrollHeight, viewport: clientHeight };
        return;
      }
      applyUserScrollPosition(scrollTop);
    };
    const heading = (event: MouseEvent) => {
      pressedHeading.current = event.target instanceof Element ? event.target.closest("[aria-expanded], summary") : null;
    };
    // Who opens something wants to read it: what they pressed stays where it is, also at the end of the
    // chat. Folded again, they are back at the end, and it follows as before. What opens by itself moves nobody.
    const unfolding = (event: Event) => {
      const place = event.target as Element;
      if (!pressedHeading.current || !place.parentElement?.contains(pressedHeading.current)) return;
      pressedHeading.current = null;
      foldedTurn.current = place.closest<HTMLElement>("[data-turn-key]")?.dataset.turnKey ?? null;
      if (!(event as Unfolding).detail.open) goesTowardEnd();
      else if (scrollEl.scrollHeight > scrollEl.clientHeight) {
        controller.cancel();
        follow(false);
      }
    };
    // Dragged, thrown or moved with a key: from now on it is the reader who moves. This has to be
    // known before the list draws for the new place, and so before any other listener.
    const moves = () => {
      const { top, height } = lastScroll.current;
      const { scrollTop, scrollHeight } = scrollEl;
      if (height === scrollHeight && scrollTop !== top && Math.abs(scrollTop - ownTop.current) > 1.5) comesBack.current = false;
    };
    const events = new AbortController();
    const passiveOpts = { passive: true, signal: events.signal };
    scrollEl.addEventListener("click", heading, { ...passiveOpts, capture: true });
    scrollEl.addEventListener(UNFOLDING, unfolding, passiveOpts);
    scrollEl.addEventListener("wheel", wheel, passiveOpts);
    scrollEl.addEventListener("touchstart", touch, passiveOpts);
    scrollEl.addEventListener("touchmove", touch, passiveOpts);
    scrollEl.addEventListener("touchend", touch, passiveOpts);
    scrollEl.addEventListener("touchcancel", touch, passiveOpts);
    scrollEl.ownerDocument.addEventListener("keydown", key, passiveOpts);
    scrollEl.addEventListener("pointerdown", pointer, passiveOpts);
    scrollEl.addEventListener("pointermove", pointer, passiveOpts);
    scrollEl.addEventListener("scroll", moves, { ...passiveOpts, capture: true });
    scrollEl.addEventListener("scroll", scroll, passiveOpts);
    return () => {
      events.abort();
      controller.dispose();
      if (scrollControllerRef.current === controller) {
        scrollControllerRef.current = null;
      }
    };
  }, [follow, followAtEnd, peers, remember, scrollEl, threadKey]);

  useEffect(() => {
    let cancelled = false;
    if (!viewModel.canRewind || !viewModel.sessionId) {
      setRewindSnapshotStatus("unavailable");
      return () => {
        cancelled = true;
      };
    }
    if (viewModel.inFlight) {
      setRewindSnapshotStatus("unavailable");
      return () => {
        cancelled = true;
      };
    }
    setRewindSnapshotStatus("checking");
    viewModel
      .listRewindSnapshots()
      .then((snapshots) => {
        if (cancelled) return;
        setRewindSnapshotStatus(snapshots.length > 0 ? "available" : "unavailable");
      })
      .catch((error) => {
        if (cancelled) return;
        setRewindSnapshotStatus("unavailable");
        surfaceUserActionError(error, {
          action: "rewind.snapshots",
          area: "chat",
          message: "Could not check rewind targets.",
        });
      });
    return () => {
      cancelled = true;
    };
    // Re-check after row count or in-flight state changes; future snapshot
    // producers may make rewind targets appear after a turn finishes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, viewModel.canRewind, viewModel.inFlight, viewModel.rows.length]);
  useLayoutEffect(() => {
    paginationReadyRef.current = false;
    paginationRequestRef.current = false;
    pendingPrependRef.current = null;
    pinnedAutoLoadRef.current = { threadKey, count: 0 };
    pendingRevealRowIdRef.current = null;
    wasHiddenRef.current = false;
    seenOutgoingIdsRef.current = null;
    initialSettleUntilRef.current = performance.now() + 600;
    scrollControllerRef.current?.cancel();
    setTurnWindow((prev) =>
      prev.threadKey === threadKey && prev.limit === initialScreenfulCount && !prev.userExpanded
        ? prev
        : { threadKey, limit: initialScreenfulCount, userExpanded: false },
    );
    const saved = readingPosition(positionKey);
    pinnedRef.current = !saved;
    readThroughRef.current = saved?.readThrough;
    setDetached(Boolean(saved));
    setRestoring(Boolean(saved));
    comesBack.current = Boolean(saved);
    // Drop cached turn heights from the previous thread before re-landing.
    // getItemKey already returns each turn's unique key (derived from row ids),
    // so different threads never reuse a key; measure() guarantees no stale cache.
    // Skip virtualizer.measure() when not virtualized, and let the adjacent
    // [threadKey, scrollEl, hasRows] layout effect perform the single scrollToBottom.
    if (virtualize) {
      virtualizer.measure();
    }
    // The initial null -> element ref update must not reset a just-landed link.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, positionKey]);

  // Do not arm top-edge pagination while the transcript is still empty on cold
  // refresh (chatRowsToRenderableTurns still emits 1 placeholder turn when
  // viewModel.rows is empty); otherwise the first hydrated page arrives at
  // scrollTop=0 with paginationReady=true, fires a spurious loadBefore(), and
  // hoists the viewport to the top of the hydrated page once loadBefore settles.
  const hasRows = activeRows.length > 0;
  useLayoutEffect(() => {
    paginationReadyRef.current = false;
    if (!scrollEl || !hasRows) return;
    initialSettleUntilRef.current = performance.now() + 600;
    if (pinnedRef.current) scrollToBottom("instant");
    const frame = window.requestAnimationFrame(() => {
      paginationReadyRef.current = true;
      checkPaginationRef.current?.({ fresh: true });
    });
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollEl, hasRows]);

  // A restored turn may live above the first screenful. Expand the window
  // around its stable first row before applying the saved intra-turn offset.
  const restorePosition = useCallback(() => {
    if (!scrollEl || pinnedRef.current || pendingPrependRef.current ||
        scrollEl.clientHeight <= 0) return false;
    let saved = readingPosition(positionKey);
    if (!saved) return false;
    // In another width the lines above the message wrap differently,
    // even within a single turn. Keep its offset in this viewport.
    if (saved.message && (saved.version !== version ||
        (saved.width && saved.width !== scrollEl.clientWidth))) {
      const found = messagePlace(scrollEl, saved.message.id);
      if (!found) return false;
      const carried = saved.width !== scrollEl.clientWidth
        ? { ...saved, width: scrollEl.clientWidth, message: {
            ...saved.message,
            offset: Math.max(-found.place.height + 1, Math.min(saved.message.offset, (scrollEl.clientHeight - topInsetRef.current) / 2)),
          } }
        : saved;
      saved = carryReadingPosition(positionKey, carried, found.turn, found.place, version);
    }
    const rowId = saved.rowId;
    const row = Array.from(scrollEl.querySelectorAll<HTMLElement>("[data-reading-row]"))
      .find(node => node.dataset.readingRow === rowId);
    if (!row) return false;
    const delta = row.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top
      - topInsetRef.current - saved.offset;
    if (Math.abs(delta) > 0.5) scrollEl.scrollTop += delta;
    lastScroll.current = { top: scrollEl.scrollTop, height: scrollEl.scrollHeight, viewport: scrollEl.clientHeight };
    setRestoring(false);
    return true;
  }, [scrollEl, positionKey, version]);
  // Another version, chosen while one reads further up: back to the same message.
  const [placeSought, setPlaceSought] = useState(0);
  useLayoutEffect(() => {
    if (!peers || !scrollEl) return;
    const sync = (origin: HTMLElement) => {
      if (origin === scrollEl || fingerDownRef.current) return;
      const saved = readingPosition(positionKey);
      scrollControllerRef.current?.cancel();
      pinnedRef.current = !saved;
      readThroughRef.current = saved?.readThrough;
      setDetached(Boolean(saved));
      if (saved) {
        if (!restorePosition()) {
          setRestoring(true);
          setPlaceSought(count => count + 1);
        }
      } else {
        setRestoring(false);
        scrollToBottom("instant");
      }
    };
    peers.add(sync);
    return () => { peers.delete(sync); };
  }, [peers, positionKey, restorePosition, scrollEl, scrollToBottom]);
  const pagesBack = useRef(0);
  const drawnAs = useRef(version);
  useLayoutEffect(() => {
    if (drawnAs.current === version) return;
    drawnAs.current = version;
    if (!pinnedRef.current && readingPosition(positionKey)) {
      setRestoring(true);
      comesBack.current = true;
    }
  }, [positionKey, version]);
  useLayoutEffect(() => {
    if (!restoring || !scrollEl || !deferredRowsAligned || !hasRows ||
        scrollEl.clientHeight <= 0 || restorePosition()) return;
    const saved = readingPosition(positionKey);
    const elsewhere = saved && saved.version !== version ? saved.message : undefined;
    const index = !saved ? -1 : turns.findIndex(turn => elsewhere ? holdsRow(turn, elsewhere.id) : turnAnchor(turn) === saved.rowId);
    const pages = viewModel.pagination;
    if (index < 0 && saved && (underStill || peers) && pages?.hasBefore && !pages.loadBeforeError && pagesBack.current < MAX_PAGES_BACK) {
      // One sees the place in the still. The page that holds it is fetched before the rows are seen.
      if (pages.loadingBefore || paginationRequestRef.current) return;
      pagesBack.current += 1;
      paginationRequestRef.current = true;
      Promise.resolve(pages.loadBefore())
        .catch(() => { pagesBack.current = MAX_PAGES_BACK; })
        .finally(() => {
          paginationRequestRef.current = false;
          if (mountedRef.current) setPlaceSought((count) => count + 1);
        });
    } else if (index < 0) {
      if (saved && saved.version !== version) forgetReadingPosition(positionKey);
      // A different retained window may no longer have the saved row.
      // Keep this reader detached without initiating unbounded history reads.
      setRestoring(false);
      comesBack.current = false;
    } else if (index < visibleStartIndex) {
      // A step above it too: at the top edge more would come in at once, and move what is read.
      setTurnWindow({ threadKey, limit: turns.length - index + BOTTOM_UP_PAGE_STEP, userExpanded: true });
    } else if (virtualize) {
      virtualizerRef.current.scrollToIndex(index - visibleStartIndex, { align: "start" });
    }
  }, [restoring, scrollEl, deferredRowsAligned, hasRows, restorePosition, positionKey,
      turns, threadKey, visibleStartIndex, virtualize, virtualItemKeySignature, version, placeSought, underStill, peers, viewModel.pagination]);

  /** Puts the message somebody reads back to where it stood, whatever came in around it. */
  const holdMessage = useCallback((): boolean => {
    const saved = readingPosition(positionKey);
    if (!scrollEl || !saved?.message) return false;
    const { id } = saved.message;
    const index = visibleTurns.findIndex(turn => holdsRow(turn, id));
    const found = messagePlace(scrollEl, id);
    if (found) carryReadingPosition(positionKey, saved, found.turn, found.place, version);
    else if (index >= 0) moveReadingPosition(positionKey, saved, turnAnchor(visibleTurns[index]!)!);
    else return false;
    comesBack.current = virtualize;
    if (!restorePosition() && virtualize && index >= 0) virtualizerRef.current.scrollToIndex(index, { align: "start" });
    return true;
  }, [positionKey, restorePosition, scrollEl, version, virtualize, visibleTurns]);
  // For the paging below: it measures, which draws again and makes a new holdMessage. As a dependency
  // that would run it again before the next frame, without end.
  const latestHoldMessage = useRef(holdMessage);
  latestHoldMessage.current = holdMessage;
  // The place is told by the turn at the top edge. Rows that come in between that and the message one
  // reads would push the message away: then the message tells the place. Opening a line does not count.
  const turnsBefore = useRef(visibleTurns);
  useLayoutEffect(() => {
    const before = turnsBefore.current;
    turnsBefore.current = visibleTurns;
    const saved = scrollEl && before !== visibleTurns && !pinnedRef.current && !restoring && !pendingPrependRef.current ? readingPosition(positionKey) : undefined;
    if (!saved?.message) return;
    const { id } = saved.message;
    const between = (list: typeof visibleTurns) => {
      const from = list.findIndex(turn => turnAnchor(turn) === saved.rowId);
      const to = list.findIndex(turn => holdsRow(turn, id));
      return { to, rows: from < 0 || to < 0 ? -1 : rowsBefore(list.slice(from, to + 1), id) };
    };
    const was = between(before), { to, rows } = between(visibleTurns);
    if (was.rows < 0 || to < 0 || was.rows === rows) return;
    holdMessage();
  }, [holdMessage, positionKey, restoring, scrollEl, visibleTurns]);

  const placeInList = useRef<{ rowId?: string; index: number }>({ index: -1 });
  useLayoutEffect(() => {
    if (!virtualize || restoring || pinnedRef.current) return;
    const saved = readingPosition(positionKey);
    const index = saved ? visibleTurns.findIndex(turn => turnAnchor(turn) === saved.rowId) : -1;
    const before = placeInList.current;
    placeInList.current = { rowId: saved?.rowId, index };
    // Turns came in above it, or left there. What the reader's own paging brings is placed below.
    if (index >= 0 && before.rowId === saved!.rowId && before.index >= 0 && before.index !== index && !pendingPrependRef.current) comesBack.current = true;
    if (!comesBack.current || restorePosition()) return;
    // The changes above have scrolled it out of what is drawn.
    if (index >= 0) virtualizerRef.current.scrollToIndex(index, { align: "start" });
  }, [positionKey, restorePosition, restoring, virtualItemKeySignature, virtualTotalSize, virtualize, visibleTurns]);

  // Whoever follows the end sees a growing last turn, or a new one, come in with a glide, as in a
  // short chat. Anything else that changes the height is above it, and is made up for at once.
  const lastPlace = useRef<{ key?: string; start: number; total: number }>({ start: 0, total: 0 });
  useLayoutEffect(() => {
    const before = lastPlace.current;
    // Its key changes with each step it gets, its first row does not.
    const name = (turn?: CodexTurn) => turn && (turnAnchor(turn) ?? turn.key);
    const index = visibleTurns.findIndex(turn => name(turn) === before.key);
    const start = virtualizerRef.current.measurementsCache[index]?.start;
    const last = virtualizerRef.current.measurementsCache[visibleTurns.length - 1];
    lastPlace.current = { key: name(visibleTurns.at(-1)), start: last?.start ?? 0, total: virtualTotalSize };
    if (!virtualize || !pinnedRef.current || !hasRows) return;
    if (start === before.start && virtualTotalSize >= before.total && performance.now() >= initialSettleUntilRef.current) return;
    scrollToBottom();
    // With another width the end is far from where it was. The list would hear of that only after the paint, and have
    // no rows there. A pane that is hidden or not laid out yet has no end: the list would draw its oldest rows.
    const list = virtualizerRef.current;
    if (!scrollEl || performance.now() >= replacesUntil.current || scrollEl.scrollHeight <= scrollEl.clientHeight) return;
    if (Math.abs(scrollEl.scrollTop - (list.scrollOffset ?? 0)) <= scrollEl.clientHeight) return;
    list.scrollOffset = scrollEl.scrollTop;
    redraw();
  }, [hasRows, scrollEl, scrollToBottom, virtualTotalSize, virtualize, visibleTurns]);

  // Hydrated transcripts can replace an entire virtual window at the same
  // row count, and Markdown/tool renderers can expand after the first ref
  // measurement. ResizeObserver tracks size changes without polling every
  // mounted row; here we only sweep genuinely unmeasured rows (or rows after
  // width/tool layout changes), and never while a tab/pane movement is active.
  const settledMeasureDepsRef = useRef({
    threadKey,
    contentWidth,
    toolLayout,
    minimizedAuxiliaryRows,
  });
  useLayoutEffect(() => {
    if (!virtualize) return;
    const prev = settledMeasureDepsRef.current;
    const layoutChanged =
      prev.threadKey === threadKey &&
      (prev.contentWidth !== contentWidth ||
        prev.toolLayout !== toolLayout ||
        prev.minimizedAuxiliaryRows !== minimizedAuxiliaryRows);
    settledMeasureDepsRef.current = {
      threadKey,
      contentWidth,
      toolLayout,
      minimizedAuxiliaryRows,
    };
    const measureMountedRows = () => {
      const content = contentRef.current;
      if (!content) return;
      // Under ResizeObserver every mounted row already reports size changes
      // via borderBoxSize; only sweep rows that are still unmeasured.
      const selector =
        typeof ResizeObserver === "undefined"
          ? ":scope > [data-index]"
          : ":scope > [data-index][data-virtual-unmeasured]";
      const rows = content.querySelectorAll<HTMLElement>(selector);
      if (rows.length > 0) {
        const byIndex = new Map<number, HTMLElement>();
        for (const row of rows) {
          const idx = Number(row.dataset.index);
          if (Number.isInteger(idx) && idx >= 0) byIndex.set(idx, row);
        }
        measureRenderedVirtualRows(rows, (index, size) => {
          const row = byIndex.get(index);
          const key = row?.dataset.turnKey;
          if (key) {
            measuredVirtualKeysRef.current.keys.add(key);
            recordMeasuredHeight(placed.current.heights, key, size);
          }
          if (row && row.hasAttribute("data-virtual-unmeasured")) {
            row.removeAttribute("data-virtual-unmeasured");
          }
          virtualizerRef.current.resizeItem(index, size);
        });
      }
      if (pinnedRef.current && performance.now() < initialSettleUntilRef.current) scrollToBottom();
    };
    let cancelled = false;
    let cancelFrames: (() => void) | null = null;
    let timeout: number | null = null;
    let unsubMovement: (() => void) | null = null;
    const schedule = () => {
      if (cancelled) return;
      if (typeof ResizeObserver !== "undefined" && isMovementActive()) {
        if (!unsubMovement) {
          unsubMovement = subscribeMovementActive((active) => {
            if (!active) {
              unsubMovement?.();
              unsubMovement = null;
              schedule();
            }
          });
        }
        return;
      }
      const needsSweep =
        typeof ResizeObserver === "undefined" ||
        layoutChanged ||
        Boolean(contentRef.current?.querySelector(":scope > [data-index][data-virtual-unmeasured]"));
      if (!needsSweep) return;
      cancelFrames = scheduleSettledLayoutMeasure(
        window.requestAnimationFrame,
        window.cancelAnimationFrame,
        measureMountedRows,
      );
      if (typeof ResizeObserver === "undefined") {
        timeout = window.setTimeout(measureMountedRows, 250);
      }
    };
    schedule();
    return () => {
      cancelled = true;
      cancelFrames?.();
      if (timeout !== null) window.clearTimeout(timeout);
      unsubMovement?.();
    };
  }, [
    contentWidth,
    minimizedAuxiliaryRows,
    scrollToBottom,
    threadKey,
    toolLayout,
    visibleTurns.length,
    virtualize,
  ]);

  // Rows that come in further up, while the last one stays, OR a whole window
  // replacement (previous last row gone on reload/hydration): whoever follows
  // the end sees the newest message at the bottom at once without gliding over older ones.
  const drawnRows = useRef({ last: "", count: 0 });
  const lastRowId = activeRows.at(-1)?.id ?? "";
  useLayoutEffect(() => {
    const before = drawnRows.current;
    drawnRows.current = { last: lastRowId, count: activeRows.length };
    if (!lastRowId || !pinnedRef.current) return;
    const prependedAbove = before.last === lastRowId && before.count < activeRows.length;
    const replacedWindow =
      before.last !== "" &&
      before.last !== lastRowId &&
      !activeRows.some((row) => row.id === before.last);
    if (!prependedAbove && !replacedWindow) return;
    initialSettleUntilRef.current = performance.now() + 600;
    scrollToBottom("instant");
  }, [activeRows, lastRowId, scrollToBottom]);

  // Expand the bottom-up window when loadBefore brings older turns.
  useLayoutEffect(() => {
    const pending = pendingPrependRef.current;
    if (pending?.source === "remote" && turns.length > pending.totalTurnCount) {
      setTurnWindow((cur) => {
        const curLimit =
          cur.threadKey === threadKey ? cur.limit : initialScreenfulCount;
        const target = Math.max(curLimit, turns.length);
        return cur.threadKey === threadKey && target === curLimit && cur.userExpanded
          ? cur
          : { threadKey, limit: target, userExpanded: true };
      });
    }
  }, [initialScreenfulCount, threadKey, turns]);

  // Prepending must not yank the reader to the newly inserted top. Restore
  // the same visual anchor after React and the virtualizer commit the page.
  useLayoutEffect(() => {
    const pending = pendingPrependRef.current;
    if (!scrollEl || !pending) return;
    if (!deferredRowsAligned) {
      return;
    }
    if (
      pending.source === "remote" &&
      (viewModel.pagination?.loadingBefore ||
        (visibleTurns.length <= pending.turnCount &&
          turns.length > pending.totalTurnCount) ||
        (!pending.over && turns.length <= pending.totalTurnCount))
    ) {
      return;
    }
    if (pinnedRef.current) {
      pendingPrependRef.current = null;
      scrollToBottom();
      return;
    }
    // A list that draws only a part has moved with what came in, and the reader may scroll on.
    pending.settling = !virtualize;
    const frame = window.requestAnimationFrame(() => {
      if (pendingPrependRef.current !== pending) return;
      if (pinnedRef.current) {
        pendingPrependRef.current = null;
        scrollToBottom();
        return;
      }
      pendingPrependRef.current = null;
      if (virtualize) {
        const message = readingPosition(positionKey)?.message;
        const place = message && messagePlace(scrollEl, message.id)?.place;
        const top = scrollEl.getBoundingClientRect().top + topInsetRef.current;
        if (place && Math.abs(place.top - top - message.offset) <= 1.5) return;
      }
      // The height tells how much came in, and not where: lines of steps grow together above, and answers come below.
      if (latestHoldMessage.current()) return;
      scrollEl.scrollTop =
        pending.scrollTop + (scrollEl.scrollHeight - pending.scrollHeight);
      lastScroll.current = { top: scrollEl.scrollTop, height: scrollEl.scrollHeight, viewport: scrollEl.clientHeight };
      remember();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    activeRows,
    deferredRowsAligned,
    remember,
    scrollEl,
    scrollToBottom,
    turns.length,
    viewModel.pagination?.loadingBefore,
    positionKey,
    virtualize,
    visibleTurns.length,
  ]);

  const handleToolGroupOpenChange = useCallback(
    (id: string, open: boolean) =>
      setToolLayout((previous) =>
        updateToolLayoutSet(previous, "openGroups", id, open),
      ),
    [],
  );

  // "Jump to message": scroll the turn holding the row into view and stop
  // following the tail, so the jump is not undone by the next growth.
  const scrollRevealedTurnIntoView = useCallback(
    (localIndex: number) => {
      if (virtualize) {
        virtualizerRef.current.scrollToIndex(localIndex, { align: "center" });
      } else {
        contentRef.current?.children[localIndex]?.scrollIntoView?.({
          block: "center",
        });
      }
    },
    [virtualize],
  );
  useLayoutEffect(() => {
    // Subscribe before ReferenceLanding runs its passive effect. On first
    // mount the scroller ref may not have produced a state update yet.
    return rowReveal.subscribe((rowId) => {
      const index = turns.findIndex(
        (turn) =>
          turn.kind === "turn" &&
          turn.items.some(
            (item) =>
              item.kind !== "thinking" &&
              item.item.id === rowId,
          ),
      );
      if (index < 0) return;
      const work = turns[index]!.kind === "turn" ? turns[index]!.work : undefined;
      if (work) {
        // The row is inside a line of work: open it, then go to the row itself.
        handleToolGroupOpenChange(work.id, true);
        const row = () => scrollEl?.querySelector(`[data-chat-row-id="${CSS.escape(rowId)}"]`)?.scrollIntoView?.({ block: "center" });
        window.setTimeout(row, REVEAL_OPENED_MS);
      }
      scrollControllerRef.current?.cancel();
      pendingPrependRef.current = null;
      follow(false);
      setRestoring(false);
      comesBack.current = false;
      forgetReadingPosition(positionKey);
      if (index < visibleStartIndex) {
        pendingRevealRowIdRef.current = rowId;
        const neededLimit = turns.length - index;
        setTurnWindow((cur) => ({
          threadKey,
          limit: Math.max(
            cur.threadKey === threadKey ? cur.limit : initialScreenfulCount,
            neededLimit,
          ),
          userExpanded: true,
        }));
        return;
      }
      scrollRevealedTurnIntoView(index - visibleStartIndex);
    });
  }, [
    follow,
    handleToolGroupOpenChange,
    positionKey,
    rowReveal,
    scrollEl,
    scrollRevealedTurnIntoView,
    threadKey,
    turns,
    visibleStartIndex,
  ]);
  useLayoutEffect(() => {
    const rowId = pendingRevealRowIdRef.current;
    if (!rowId || !scrollEl) return;
    const index = turns.findIndex(
      (turn) =>
        turn.kind === "turn" &&
        turn.items.some(
          (item) => item.kind !== "thinking" && item.item.id === rowId,
        ),
    );
    if (index < 0 || index < visibleStartIndex) return;
    pendingRevealRowIdRef.current = null;
    scrollRevealedTurnIntoView(index - visibleStartIndex);
  }, [scrollEl, scrollRevealedTurnIntoView, turns, visibleStartIndex]);

  // Re-pin and scroll to the bottom whenever the operator submits a new local
  // outgoing message in this pane (e.g. after mobile keyboard/DPR unpin).
  // Run in passive useEffect so smooth scroll measurement never forces a
  // synchronous layout flush inside the Send click commit.
  useEffect(() => {
    const currentSentIds = new Set<string>();
    for (const msg of viewModel.messages) {
      if (msg.role === "user" && msg.metadata?.outgoingStatus === "sent") {
        currentSentIds.add(msg.id);
      }
    }
    if (seenOutgoingIdsRef.current === null || restoring) {
      seenOutgoingIdsRef.current = currentSentIds;
      return;
    }
    let hasNewLocalSend = false;
    for (const id of currentSentIds) {
      if (!seenOutgoingIdsRef.current.has(id)) {
        hasNewLocalSend = true;
        break;
      }
    }
    seenOutgoingIdsRef.current = currentSentIds;
    if (!hasNewLocalSend) return;
    pendingPrependRef.current = null;
    // Whoever sends wants to be at the end, as with a press.
    pressed.current = paginationRef.current?.hasAfter === true;
    if (pressed.current && pinnedRef.current) {
      stopReturning();
      setPressedTimes((times) => times + 1);
    }
    follow(true);
    scrollToBottom("smooth");
    const frame = window.requestAnimationFrame(() => {
      if (pinnedRef.current) scrollToBottom("smooth");
    });
    return () => window.cancelAnimationFrame(frame);
  }, [follow, restoring, scrollToBottom, stopReturning, threadKey, viewModel.messages]);

  // Stick to the bottom on ANY content-height growth — new turns AND streaming
  // tokens that grow the last row WITHOUT changing its key (a [lastKey, inFlight]
  // dep would miss intra-row token growth, since the key is stable and inFlight
  // stays true). A ResizeObserver on the single content wrapper is the growth
  // signal for both the flat and virtual paths (mirrors CopilotKit's total-size
  // growth detection). It scrolls only when the user was pinned before the growth.
  const prevOcclusionRef = useRef({
    bottom: bottomOcclusionPx,
    top: topOcclusionPx,
  });
  useLayoutEffect(() => {
    if (
      prevOcclusionRef.current.bottom === bottomOcclusionPx &&
      prevOcclusionRef.current.top === topOcclusionPx
    ) {
      return;
    }
    prevOcclusionRef.current = {
      bottom: bottomOcclusionPx,
      top: topOcclusionPx,
    };
    if (pinnedRef.current) scrollToBottom();
  }, [bottomOcclusionPx, scrollToBottom, topOcclusionPx]);

  useEffect(() => {
    const content = contentRef.current;
    if ((!content && !scrollEl) || typeof ResizeObserver === "undefined") return;
    let pendingAfterDrag = false;
    let revealFrame: number | null = null;
    const handleResize = () => {
      if (scrollEl && scrollEl.clientHeight <= 0) {
        wasHiddenRef.current = true;
        return;
      }
      // A newly visible or reflowed pane may fit the entire page without
      // producing a scroll event. Reuse the same bounded pagination guard.
      if (pinnedRef.current && scrollEl && scrollEl.scrollHeight <= scrollEl.clientHeight) {
        checkPaginationRef.current?.({
          measured: {
            scrollHeight: scrollEl.scrollHeight,
            clientHeight: scrollEl.clientHeight,
            scrollTop: scrollEl.scrollTop,
          },
        });
      }
      if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        if (virtualize) {
          if (contentRef.current) {
            const mountedRows = contentRef.current.querySelectorAll<HTMLElement>(
              ":scope > .lens-copilot__virtual-row[data-index]",
            );
            const revealed: Array<{ row: HTMLElement; key: string; height: number }> = [];
            for (const row of mountedRows) {
              const key = row.dataset.turnKey;
              if (!key) continue;
              const { height } = row.getBoundingClientRect();
              if (height > 0) revealed.push({ row, key, height });
            }
            for (const { row, key, height } of revealed) {
              measuredVirtualKeysRef.current.keys.add(key);
              recordMeasuredHeight(placed.current.heights, key, height);
              if (row.hasAttribute("data-virtual-unmeasured")) {
                row.removeAttribute("data-virtual-unmeasured");
              }
            }
          }
          virtualizerRef.current.measure();
        }
        // Its row may not be drawn yet, in a chat that was hidden while its version changed.
        if (!pinnedRef.current && !restorePosition()) setPlaceSought((count) => count + 1);
        if (pinnedRef.current) {
          scrollToBottom("instant");
          if (revealFrame !== null) window.cancelAnimationFrame(revealFrame);
          revealFrame = window.requestAnimationFrame(() => {
            revealFrame = null;
            if (pinnedRef.current) scrollToBottom("instant");
          });
        }
        return;
      }
      followAtEnd();
      if (!pinnedRef.current) restorePosition();
      if (pinnedRef.current) {
        const settling = performance.now() < initialSettleUntilRef.current;
        if (settling) {
          scrollToBottom("instant");
        } else if (inFlightRef.current) {
          scrollToBottom("stream");
        } else {
          scrollToBottom("smooth");
        }
      }
    };
    const observer = new ResizeObserver(() => {
      if (isLayoutResizeActive()) {
        pendingAfterDrag = true;
        return;
      }
      handleResize();
    });
    if (content) observer.observe(content);
    if (scrollEl) observer.observe(scrollEl);
    const unsubDrag = subscribeLayoutResizeActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        handleResize();
        if (pinnedRef.current) {
          checkPaginationRef.current?.({ fresh: true });
        }
      }
    });
    return () => {
      observer.disconnect();
      unsubDrag();
      if (revealFrame !== null) window.cancelAnimationFrame(revealFrame);
    };
  }, [followAtEnd, restorePosition, scrollEl, scrollToBottom, virtualize]);

  const offersEditing = viewModel.offersHistory ?? viewModel.canBranch ?? viewModel.canRewind;
  const canBranch = viewModel.canBranch ?? viewModel.canRewind;
  const historyActionsDisabled = !canBranch || viewModel.inFlight;
  // What the chat cannot do comes first: stopping the turn would not help then.
  const historyActionsDisabledReason = !canBranch
    ? (viewModel.branchDisabledReason ??
      "History actions are unavailable for this chat")
    : viewModel.inFlight
      ? "Stop the running turn before branching this conversation"
      : undefined;
  const rewindDisabled =
    !viewModel.canRewind ||
    viewModel.inFlight ||
    rewindSnapshotStatus !== "available";
  const rewindDisabledReason = !viewModel.canRewind
    ? (viewModel.rewindDisabledReason ?? "Rewind is unavailable for this chat")
    : viewModel.inFlight
      ? "Stop the running turn before undoing"
      : rewindSnapshotStatus === "checking"
        ? "Checking rewind target"
        : rewindSnapshotStatus === "unavailable"
          ? "No rewind target is available for this turn yet"
          : undefined;

  const viewModelRef = useRef(viewModel);
  viewModelRef.current = viewModel;

  const branchFromMessage = useCallback(
    (messageOrdinal: number, messageId: string) =>
      viewModelRef.current.branchFromMessage(messageOrdinal, messageId),
    [],
  );
  const editMessage = useCallback(
    (messageOrdinal: number, messageId: string, content: string) =>
      viewModelRef.current.editMessage(messageOrdinal, messageId, content),
    [],
  );
  const inspectAuxiliary = useCallback(
    (sessionId: string) => viewModelRef.current.inspectAuxiliary(sessionId),
    [],
  );
  const handleAuxiliaryMinimizedChange = useCallback(
    (id: string, minimized: boolean) =>
      setMinimizedAuxiliaryRows((previous) => {
        const next = new Set(previous);
        if (minimized) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  const handleToolCallOpenChange = useCallback(
    (id: string, open: boolean) =>
      setToolLayout((previous) =>
        updateToolLayoutSet(previous, "openCalls", id, open),
      ),
    [],
  );
  const handleToolCallRawChange = useCallback(
    (id: string, raw: boolean) =>
      setToolLayout((previous) =>
        updateToolLayoutSet(previous, "rawCalls", id, raw),
      ),
    [],
  );

  const undoFromMessage = useCallback(
    async (messageOrdinal: number) => {
      try {
        await viewModelRef.current.undoFromMessage(messageOrdinal);
      } catch (error) {
        surfaceUserActionError(error, {
          action: "rewind.undo",
          area: "chat",
          message: "Could not rewind this turn.",
        });
      }
    },
    [],
  );

  // "Expand all" is scoped to ONE group: it opens that group plus every
  // call inside it — never the whole transcript.
  const isToolGroupFullyOpen = useCallback(
    (group: ToolCallGroup) =>
      toolLayout.openGroups.has(group.id) &&
      group.calls.every((call) => toolLayout.openCalls.has(call.id)),
    [toolLayout],
  );
  const toggleAllInToolGroup = useCallback((group: ToolCallGroup) => {
    setToolLayout((previous) => {
      const fullyOpen =
        previous.openGroups.has(group.id) &&
        group.calls.every((call) => previous.openCalls.has(call.id));
      const openGroups = new Set(previous.openGroups);
      const openCalls = new Set(previous.openCalls);
      if (fullyOpen) {
        openGroups.delete(group.id);
        for (const call of group.calls) openCalls.delete(call.id);
      } else {
        openGroups.add(group.id);
        for (const call of group.calls) openCalls.add(call.id);
      }
      return { ...previous, openGroups, openCalls };
    });
  }, []);

  const loadFullBlock = useCallback(
    (blockId: string) =>
      viewModelRef.current.loadFullBlock
        ? viewModelRef.current.loadFullBlock(blockId)
        : Promise.resolve(false),
    [],
  );

  const renderTurn = useCallback(
    (turn: (typeof turns)[number]) => {
      const options = {
        assistantMarkdownComponents,
        assistantMarkdownTransform,
        contentWidth,
        minimizedAuxiliaryRows,
        onAuxiliaryMinimizedChange: handleAuxiliaryMinimizedChange,
        onBranchFromMessage: branchFromMessage,
        branchDisabled: historyActionsDisabled,
        branchDisabledReason: historyActionsDisabledReason,
        onEditFromMessage: offersEditing ? editMessage : undefined,
        onInspectAuxiliary: inspectAuxiliary,
        onLoadFullBlock: viewModel.loadFullBlock ? loadFullBlock : undefined,
        onToolCallOpenChange: handleToolCallOpenChange,
        onToolCallRawChange: handleToolCallRawChange,
        onToolGroupOpenChange: handleToolGroupOpenChange,
        onToggleAllToolGroups: toggleAllInToolGroup,
        isToolGroupFullyOpen,
        onUndoFromMessage: undoFromMessage,
        panelDragging: false,
        rewindDisabled,
        rewindDisabledReason,
        toolLayout,
        turn,
      };
      return version === "today" ? renderCodexTurn(options) : renderVersionTurn({ ...options, version });
    },
    [
      version,
      assistantMarkdownComponents,
      assistantMarkdownTransform,
      branchFromMessage,
      contentWidth,
      editMessage,
      offersEditing,
      handleAuxiliaryMinimizedChange,
      handleToolCallOpenChange,
      handleToolCallRawChange,
      handleToolGroupOpenChange,
      inspectAuxiliary,
      loadFullBlock,
      viewModel.loadFullBlock,
      minimizedAuxiliaryRows,
      toolLayout,
      isToolGroupFullyOpen,
      toggleAllInToolGroup,
      historyActionsDisabled,
      historyActionsDisabledReason,
      undoFromMessage,
      rewindDisabled,
      rewindDisabledReason,
    ],
  );

  return (
    <>
      <div
        ref={setScrollEl}
        className="lens-copilot__messages"
        data-lens-copilot-messages
        data-phone-scroll=""
        data-chat-reading-anchor={peers ? "true" : undefined}
        data-transcript-deferred={deferredRowsAligned ? undefined : "true"}
        data-transcript-detached={detached ? "true" : undefined}
        data-transcript-restoring={restoring ? "true" : undefined}
      >
        {viewModel.pagination?.loadBeforeError ? (
          <div className="lens-copilot__earlier-error" role="alert" data-earlier-history-error>
            <span>{viewModel.pagination.loadBeforeError}</span>
            <button
              type="button"
              className="lens-chat-quiet-button"
              disabled={viewModel.pagination.loadingBefore}
              onClick={() => {
                const retry =
                  viewModel.pagination?.retryLoadBefore ?? viewModel.pagination?.loadBefore;
                void retry?.();
              }}
            >
              Try again
            </button>
          </div>
        ) : null}
        <div
          ref={contentRef}
          className="lens-copilot__column"
          style={
            virtualize
              ? {
                  blockSize: virtualizer.getTotalSize(),
                  position: "relative",
                  inlineSize: "100%",
                }
              : undefined
          }
        >
          {virtualize
            ? virtualItems.map((item) => {
                const turn = visibleTurns[item.index];
                const measured =
                  virtualizer.itemSizeCache.has(item.key) ||
                  measuredVirtualKeysRef.current.keys.has(turn.key) ||
                  heights.has(turn.key);
                const entering = enteringTurnKeys.has(turn.key);
                return (
                  <div
                    key={turn.key}
                    data-index={item.index}
                    data-turn-key={turn.key}
                    data-reading-row={turnAnchor(turn)}
                    data-virtual-unmeasured={measured ? undefined : "true"}
                    className="lens-copilot__virtual-row"
                    ref={virtualizer.measureElement}
                    style={{
                      position: "absolute",
                      insetBlockStart: 0,
                      insetInlineStart: 0,
                      inlineSize: "100%",
                      transform: `translateY(${item.start}px)`,
                    }}
                  >
                    <div
                      className="lens-copilot__turn"
                      {...turnMarks(turn)}
                      data-turn-enter={entering ? "true" : undefined}
                    >
                      {renderTurn(turn)}
                    </div>
                  </div>
                );
              })
            : flatTurns.map((turn) => (
                <div
                  key={turn.key}
                  data-turn-key={turn.key}
                  data-reading-row={turnAnchor(turn)}
                  className="lens-copilot__turn"
                  {...turnMarks(turn)}
                  data-turn-enter={enteringTurnKeys.has(turn.key) ? "true" : undefined}
                >
                  {renderTurn(turn)}
                </div>
              ))}
        </div>
        <ChatEndPlace working={viewModel.inFlight} />
      </div>
      {(detached || (viewModel.pagination?.hasAfter && (viewModel.pagination.heldByReader || viewModel.pagination.waitingMessages))) && (
        <JumpToLatest
          key={threadKey}
          messages={viewModel.messages}
          start={detached || !tail ? readThroughRef.current : tail}
          waiting={viewModel.pagination?.hasAfter ? viewModel.pagination.waitingMessages ?? 0 : 0}
          onJump={() => {
            pressed.current = viewModel.pagination?.hasAfter === true;
            stopReturning();
            setPressedTimes((times) => times + 1);
            follow(true);
            scrollToBottom("smooth");
          }}
        />
      )}
    </>
  );
}

/** Mounted only while detached. Count new message identities after the saved
 * tail, never a prepend, a tool event or a revision to an existing bubble. */
function JumpToLatest({ messages, start, waiting, onJump }: {
  /** New messages that are not among `messages`. */
  waiting: number;
  start?: ReadThrough;
  messages: LensChatViewModel["messages"];
  onJump(): void;
}) {
  const unread = waiting + useMemo(() => {
    if (!start) return messages.length;
    const anchor = messages.findIndex(message => message.id === start.id);
    const ids = new Set<string>();
    for (let i = messages.length - 1; i > anchor; --i) {
      const message = messages[i]!;
      if (anchor < 0 && message.timestamp <= start.timestamp) continue;
      if (message.id !== start.id) ids.add(message.id);
    }
    return ids.size;
  }, [messages, start]);
  const title = unread ? `Jump to latest · ${unread} new message${unread === 1 ? "" : "s"}` : "Jump to latest";
  return (
    <button
      type="button"
      className="lens-copilot__latest"
      data-lens-jump-to-latest
      aria-label={title}
      title={title}
      onClick={onJump}
    >
      <ChevronDown size={15} aria-hidden />
      {unread > 0 && <span>{unread}</span>}
    </button>
  );
}

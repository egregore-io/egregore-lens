import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  isPanelDragActive,
  subscribePanelDragActive,
} from "@/ui/workbench/routing/panelDragSignals";
import { useVirtualizer } from "@tanstack/react-virtual";
import { observeVirtualElementOffset } from "@/lib/observeVirtualElementOffset";
import { ChevronDown } from "lucide-react";
import { renderCodexTurn } from "@/ui/features/chat/history/CodexTurnRenderer";
import {
  emptyToolLayoutState,
  updateToolLayoutSet,
} from "@/ui/features/chat/history/toolLayoutHelpers";
import type { ToolLayoutState } from "@/ui/features/chat/history/types";
import type { ToolCallGroup } from "@/lib/types";
import type { AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
import { chatRowsToRenderableTurns } from "../adapters/chatRowsToRenderableTurns";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";
import {
  BOTTOM_UP_PAGE_STEP,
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
  createChatScrollController,
  type ChatScrollController,
  type ChatScrollMode,
} from "./chatScrollPhysics";
import { surfaceUserActionError } from "@/stores/userActions";
import { useChatRowReveal } from "../revealChatRow";

// Eagerly warm the Markdown renderer chunk as soon as the chat view module
// loads so cold opens paint settled Markdown instead of flashing fallback text.
void import("@/ui/features/chat/rendering/StreamdownMarkdown").catch(() => undefined);

export type LensMessageViewProps = {
  viewModel: LensChatViewModel;
  bottomOcclusionPx?: number;
  topOcclusionPx?: number;
  assistantMarkdownComponents?: AssistantMarkdownComponents;
  assistantMarkdownTransform?: (content: string) => string;
};

const BOTTOM_ROUNDING_PX = 4;
const LOAD_BEFORE_PX = 160;
const MIN_CONTENT_WIDTH_PX = 320;
type RewindSnapshotStatus = "checking" | "available" | "unavailable";

const EMPTY_ROWS: LensChatViewModel["rows"] = [];

export function LensMessageView({
  assistantMarkdownComponents,
  assistantMarkdownTransform,
  bottomOcclusionPx = 0,
  topOcclusionPx = 0,
  viewModel,
}: LensMessageViewProps) {
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const rowReveal = useChatRowReveal();
  const [toolLayout, setToolLayout] = useState<ToolLayoutState>(() =>
    emptyToolLayoutState(),
  );
  const [minimizedAuxiliaryRows, setMinimizedAuxiliaryRows] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [contentWidth, setContentWidth] = useState(() => {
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
    if (typeof document === "undefined") return 0;
    const rawHeight =
      document.documentElement?.hasAttribute("data-lens-phone") &&
      typeof window !== "undefined" &&
      window.innerHeight > 0
        ? window.innerHeight
        : (document.documentElement?.clientHeight ?? 0);
    return Math.max(0, Math.round(rawHeight));
  });
  const [rewindSnapshotStatus, setRewindSnapshotStatus] =
    useState<RewindSnapshotStatus>("unavailable");
  // Pinned-to-bottom intent captured from scroll events BEFORE rows grow, so a
  // large streaming chunk doesn't read a stale "far from bottom" height.
  const pinnedRef = useRef(true);
  const lastScrollTop = useRef(0);
  const lastScrollHeight = useRef(0);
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
  const [detached, setDetached] = useState(false);
  const follow = useCallback((enabled: boolean) => {
    if (pinnedRef.current === enabled) return;
    pinnedRef.current = enabled;
    setDetached(!enabled);
  }, []);
  const paginationReadyRef = useRef(false);
  const paginationRequestRef = useRef(false);
  const checkPaginationRef = useRef<((options?: { userIntent?: boolean }) => void) | null>(null);
  const pendingPrependRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    turnCount: number;
    totalTurnCount: number;
    source: "local" | "remote";
  } | null>(null);
  const pendingRevealRowIdRef = useRef<string | null>(null);
  // The single inner content wrapper for both the flat and virtual paths; its
  // height growth is the stick-to-bottom signal (see the ResizeObserver below).
  const contentRef = useRef<HTMLDivElement | null>(null);

  // Land at the bottom when the THREAD identity changes (new session/chat), not
  // on every row-key change — two sessions can share a first-row shape, and
  // hydration can swap rows without changing the first key.
  const threadKey = chatScrollThreadKey({
    chatId: viewModel.chatId,
    sessionId: viewModel.sessionId,
  });

  // Defer large transcript row-array updates through React's concurrent scheduler
  // so 300-row hydrations time-slice cleanly without blocking input, while still
  // committing the full initial screenful in one atomic DOM commit.
  const liveViewInput = useMemo(
    () => ({
      threadKey,
      bootError: viewModel.bootError,
      inFlight: viewModel.inFlight,
      ready: viewModel.ready,
      rows: viewModel.rows,
    }),
    [threadKey, viewModel.bootError, viewModel.inFlight, viewModel.ready, viewModel.rows],
  );
  const deferredViewInput = useDeferredValue(liveViewInput);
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

  const turns = useMemo(
    () =>
      chatRowsToRenderableTurns({
        bootError: sameDeferredThread ? deferredViewInput.bootError : viewModel.bootError,
        inFlight: sameDeferredThread ? deferredViewInput.inFlight : viewModel.inFlight,
        ready: sameDeferredThread ? deferredViewInput.ready : viewModel.ready,
        rows: activeRows,
      }),
    [
      activeRows,
      deferredViewInput.bootError,
      deferredViewInput.inFlight,
      deferredViewInput.ready,
      sameDeferredThread,
      viewModel.bootError,
      viewModel.inFlight,
      viewModel.ready,
    ],
  );

  // measure viewport height and render enough newest turns to
  // fill the first screenful in ONE commit (batches of 5 up to 20, falling back
  // to 20 when layout height is 0), pinned bottom-up, paging older turns on scroll-up.
  // Keep the initial turn limit monotonic per threadKey so viewport twitches
  // (e.g. phone chrome/drawer resize or +1 live row) never shrink 10 -> 5 -> 10.
  const initialScreenfulCount = useMemo(
    () => computeInitialScreenfulTurnCount(turns, viewportHeight, contentWidth),
    [contentWidth, turns, viewportHeight],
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
  const visibleTurnLimit =
    turnWindow.threadKey === threadKey && turnWindow.userExpanded
      ? Math.max(effectiveInitialCount, turnWindow.limit)
      : effectiveInitialCount;
  const {
    turns: visibleTurns,
    hiddenBeforeCount,
    startIndex: visibleStartIndex,
  } = useMemo(
    () => sliceBottomUpTurns(turns, visibleTurnLimit),
    [turns, visibleTurnLimit],
  );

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
        if (turn.key === tailKey && pendingPrependRef.current === null) {
          fresh.add(turn.key);
        }
      }
    }
    return fresh;
  }, [threadKey, turns, activeRows.length]);

  const measuredVirtualKeysRef = useRef<{ threadKey: string; keys: Set<string> }>({
    threadKey,
    keys: new Set(),
  });
  if (measuredVirtualKeysRef.current.threadKey !== threadKey) {
    measuredVirtualKeysRef.current = { threadKey, keys: new Set() };
  }
  const virtualize = shouldVirtualizeTurns(visibleTurns.length, scrollEl);
  const flatTurns = virtualize ? [] : flatTurnsToRender(visibleTurns, scrollEl);
  const rowsCountRef = useRef(activeRows.length);
  rowsCountRef.current = activeRows.length;
  const virtualizer = useVirtualizer({
    // A zero count still subscribes to scroll and reads offsetWidth on mount.
    enabled: virtualize,
    count: virtualize ? visibleTurns.length : 0,
    getScrollElement: () => scrollEl,
    observeElementOffset: observeVirtualElementOffset,
    estimateSize: () => 240,
    initialOffset: () =>
      pinnedRef.current ? visibleTurns.length * 240 : (scrollEl?.scrollTop ?? 0),
    overscan: 6,
    measureElement: (el) => el?.getBoundingClientRect().height ?? 0,
    getItemKey: (index) => visibleTurns[index]?.key ?? index,
  });
  // While pinned to the bottom, scrollToBottom() owns scrollTop; letting
  // TanStack Virtual adjust scrollTop when overscan items above the viewport
  // change from their 240px estimate mutates scrollTop without updating
  // lastScrollTop and falsely detaches the reader on cold refresh.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (pinnedRef.current) return false;
    return (
      item.start < (instance.scrollOffset ?? 0) &&
      (!instance.itemSizeCache.has(item.key) || instance.scrollDirection !== "backward")
    );
  };
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;
  const virtualItems = virtualize ? virtualizer.getVirtualItems() : [];
  const virtualItemKeySignature = virtualize
    ? virtualItems.map((item) => String(item.key)).join(",")
    : "";
  const virtualTotalSize = virtualize ? virtualizer.getTotalSize() : 0;

  // TanStack Virtual skips populating itemSizeCache when a newly mounted row's
  // actual height equals estimateSize (240px, delta === 0). Mark every mounted
  // row with a positive measured height before paint so exact-240px rows never
  // stay hidden under data-virtual-unmeasured="true".
  useLayoutEffect(() => {
    if (!virtualize || !contentRef.current) return;
    const rows = contentRef.current.querySelectorAll<HTMLElement>(
      ".lens-copilot__virtual-row[data-virtual-unmeasured]",
    );
    // Batch all layout reads before DOM attribute writes to avoid forced-reflow thrash.
    const measured: Array<{ row: HTMLElement; key: string }> = [];
    for (const row of rows) {
      const key = row.dataset.turnKey;
      if (!key) continue;
      if (row.getBoundingClientRect().height > 0) {
        measured.push({ row, key });
      }
    }
    for (const { row, key } of measured) {
      measuredVirtualKeysRef.current.keys.add(key);
      row.removeAttribute("data-virtual-unmeasured");
    }
  }, [virtualize, threadKey, virtualItemKeySignature, virtualTotalSize]);

  const scrollToBottom = useCallback(
    (mode: ChatScrollMode = "instant") => {
      if (!scrollEl || activeRows.length === 0) return;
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
      const maxTop = Math.max(0, height - scrollEl.clientHeight);
      scrollEl.scrollTop = height;
      lastScrollTop.current = maxTop;
      lastScrollHeight.current = height;
    },
    [scrollEl, activeRows.length],
  );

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
      const nextWidth = Math.max(MIN_CONTENT_WIDTH_PX, rawWidth);
      setContentWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      const nextHeight = Math.max(0, Math.round(rawHeight));
      if (nextHeight > 0) {
        setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      }
    };
    const measure = () => {
      applyMeasured(column.clientWidth, scrollEl.clientHeight);
    };
    const onResize = (entries?: ResizeObserverEntry[]) => {
      if (isPanelDragActive()) {
        pendingAfterDrag = true;
        return;
      }
      if (entries && entries.length > 0) {
        let sawColumn = false;
        let sawScroll = false;
        for (const entry of entries) {
          if (entry.target === column && entry.contentRect) {
            sawColumn = true;
            const nextWidth = Math.max(MIN_CONTENT_WIDTH_PX, entry.contentRect.width);
            setContentWidth((prev) => (prev === nextWidth ? prev : nextWidth));
          } else if (entry.target === scrollEl && entry.contentRect) {
            sawScroll = true;
            const nextHeight = Math.max(0, Math.round(entry.contentRect.height));
            if (nextHeight > 0) {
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
    const unsubDrag = subscribePanelDragActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        measure();
      }
    });
    return () => {
      observer.disconnect();
      unsubDrag();
    };
  }, [scrollEl]);

  const MAX_PINNED_AUTO_FILL_PAGES = 2;
  const pinnedAutoLoadRef = useRef<{ threadKey: string; count: number }>({
    threadKey,
    count: 0,
  });

  // Pagination can re-evaluate on render. Follow intent cannot: a resize or
  // a rerender may put a detached reader exactly at the end temporarily.
  useEffect(() => {
    if (!scrollEl) return;
    const checkPagination = (options?: { userIntent?: boolean }) => {
      const isUserIntent = options?.userIntent === true;
      const pagination = viewModel.pagination;
      const canExpandLocal = hiddenBeforeCount > 0;
      const canLoadRemote = Boolean(
        !canExpandLocal && pagination?.hasBefore && !pagination.loadingBefore,
      );
      if (
        !deferredRowsAligned ||
        activeRows.length === 0 ||
        !paginationReadyRef.current ||
        (!canExpandLocal && !canLoadRemote) ||
        paginationRequestRef.current ||
        (!isUserIntent && pendingPrependRef.current !== null)
      ) {
        return;
      }
      const { scrollHeight, clientHeight, scrollTop } = scrollEl;
      const isPinnedShortViewport =
        pinnedRef.current && scrollHeight <= clientHeight;
      if (!pinnedRef.current || scrollHeight > clientHeight) {
        pinnedAutoLoadRef.current = { threadKey, count: 0 };
      }
      if (
        (!isUserIntent && pinnedRef.current && scrollHeight > clientHeight) ||
        scrollTop > LOAD_BEFORE_PX
      ) {
        return;
      }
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
          limit:
            (prev.threadKey === threadKey
              ? prev.limit
              : initialScreenfulCount) + BOTTOM_UP_PAGE_STEP,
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
      pendingPrependRef.current = {
        scrollHeight: scrollEl.scrollHeight,
        scrollTop: scrollEl.scrollTop,
        turnCount: visibleTurns.length,
        totalTurnCount: turns.length,
        source: "remote",
      };
      Promise.resolve(pagination.loadBefore())
        .catch((error) => {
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
        });
    };
    const onScroll = () => checkPagination();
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
    deferredRowsAligned,
    follow,
    hiddenBeforeCount,
    initialScreenfulCount,
    scrollEl,
    threadKey,
    turns.length,
    viewModel.pagination,
    viewModel.rows.length,
    visibleTurns.length,
  ]);

  useLayoutEffect(() => {
    if (!scrollEl) return;
    lastScrollTop.current = scrollEl.scrollTop;
    lastScrollHeight.current = scrollEl.scrollHeight;
    let towardEnd: { until: number; height: number; viewport: number } | undefined;
    let touchY: number | undefined;
    const applyUserScrollPosition = (scrollTop: number, previousTop: number) => {
      const { scrollHeight, clientHeight } = scrollEl;
      const previousHeight = lastScrollHeight.current;
      lastScrollHeight.current = scrollHeight;
      if (!isNearBottom(scrollHeight, scrollTop, clientHeight, BOTTOM_ROUNDING_PX)) {
        // While pinned at the bottom, a browser-emitted downward scrollTop shift
        // during content/occlusion expansion (e.g. lazy Markdown hydration before
        // ResizeObserver runs) is not an upward user scroll-away.
        const isGrowthAnchorShift =
          pinnedRef.current &&
          previousTop > 0 &&
          scrollTop > previousTop &&
          previousHeight > 0 &&
          scrollHeight > previousHeight;
        if (!isGrowthAnchorShift) {
          follow(false);
        }
      } else if (
        towardEnd && scrollTop > previousTop && performance.now() < towardEnd.until &&
        scrollHeight === towardEnd.height && clientHeight === towardEnd.viewport
      ) {
        follow(true);
        towardEnd = undefined;
      }
    };
    const controller = createChatScrollController({
      scrollEl,
      contentEl: () => contentRef.current,
      onSyncScrollTop: (top) => {
        lastScrollTop.current = top;
      },
      onUserDetach: () => follow(false),
      onUserWheelScroll: (nextTop, deltaPx) => {
        if (deltaPx > 0) {
          towardEnd = {
            until: performance.now() + 900,
            height: scrollEl.scrollHeight,
            viewport: scrollEl.clientHeight,
          };
        } else if (deltaPx < 0) {
          towardEnd = undefined;
        }
        const previousTop = lastScrollTop.current;
        if (nextTop === previousTop) return;
        lastScrollTop.current = nextTop;
        applyUserScrollPosition(nextTop, previousTop);
      },
    });
    scrollControllerRef.current = controller;
    let touchTriggeredPagination = false;
    const intent = (delta: number, fromTouch = false) => {
      if (!delta) return;
      controller.cancel();
      // A touch flick may coast after lift-off. Let the gesture carry over
      // only on the same geometry; a late image can move the anchor too.
      towardEnd = delta > 0 ? {
        until: performance.now() + 750,
        height: scrollEl.scrollHeight,
        viewport: scrollEl.clientHeight,
      } : undefined;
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
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      if (event.deltaY) {
        towardEnd = event.deltaY > 0 ? {
          until: performance.now() + 900,
          height: scrollEl.scrollHeight,
          viewport: scrollEl.clientHeight,
        } : undefined;
        if (event.deltaY < 0 && scrollEl.scrollTop <= LOAD_BEFORE_PX) {
          checkPaginationRef.current?.({ userIntent: true });
        }
      }
      controller.onWheel(event);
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
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.target !== scrollEl) return;
      if (["End", "PageDown", "ArrowDown"].includes(event.key)) intent(1);
      if (["Home", "PageUp", "ArrowUp"].includes(event.key)) intent(-1);
      if (event.key === " ") intent(event.shiftKey ? -1 : 1);
    };
    const pointer = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.target === scrollEl && event.buttons === 1) intent(1);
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
        lastScrollTop.current = scrollTop;
        return;
      }
      // Browser scroll events can arrive after the content has already
      // grown again. A changed distance from the end is not a scroll.
      const previousTop = lastScrollTop.current;
      if (scrollTop === previousTop) return;
      lastScrollTop.current = scrollTop;
      if (controller.isProgrammaticActive()) {
        return;
      }
      applyUserScrollPosition(scrollTop, previousTop);
    };
    const events = new AbortController();
    const passiveOpts = { passive: true, signal: events.signal };
    scrollEl.addEventListener("wheel", wheel, { passive: false, signal: events.signal });
    scrollEl.addEventListener("touchstart", touch, passiveOpts);
    scrollEl.addEventListener("touchmove", touch, passiveOpts);
    scrollEl.addEventListener("touchend", touch, passiveOpts);
    scrollEl.addEventListener("touchcancel", touch, passiveOpts);
    scrollEl.addEventListener("keydown", key, passiveOpts);
    scrollEl.addEventListener("pointerdown", pointer, passiveOpts);
    scrollEl.addEventListener("pointermove", pointer, passiveOpts);
    scrollEl.addEventListener("scroll", scroll, passiveOpts);
    return () => {
      events.abort();
      controller.dispose();
      if (scrollControllerRef.current === controller) {
        scrollControllerRef.current = null;
      }
    };
  }, [follow, scrollEl, threadKey]);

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
    follow(true);
    // Drop cached turn heights from the previous thread before re-landing.
    // getItemKey already returns each turn's unique key (derived from row ids),
    // so different threads never reuse a key; measure() guarantees no stale cache.
    // Skip virtualizer.measure() when not virtualized, and let the adjacent
    // [threadKey, scrollEl, hasRows] layout effect perform the single scrollToBottom.
    if (virtualize) {
      virtualizer.measure();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollEl]);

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
      checkPaginationRef.current?.();
    });
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollEl, hasRows]);

  // Keep a pinned virtualized scroller clamped to the bottom synchronously
  // whenever measured item heights grow or shrink total size, updating
  // lastScrollTop before the browser dispatches a shrink-clamp scroll event.
  useLayoutEffect(() => {
    if (virtualize && pinnedRef.current && hasRows) {
      scrollToBottom();
    }
  }, [hasRows, scrollToBottom, virtualTotalSize, virtualize]);

  // Hydrated transcripts can replace an entire virtual window at the same
  // row count, and Markdown/tool renderers can expand after the first ref
  // measurement. A browser resize happened to repair the stale 240px
  // estimates; schedule the same re-measure deterministically after paint and
  // after renderer layout settles so tall adjacent turns never collide.
  useLayoutEffect(() => {
    if (!virtualize) return;
    const measureMountedRows = () => {
      const content = contentRef.current;
      if (!content) return;
      measureRenderedVirtualRows(
        content.querySelectorAll<HTMLElement>(":scope > [data-index]"),
        (index, size) => virtualizerRef.current.resizeItem(index, size),
      );
      if (pinnedRef.current) scrollToBottom();
    };
    const cancelFrames = scheduleSettledLayoutMeasure(
      window.requestAnimationFrame,
      window.cancelAnimationFrame,
      measureMountedRows,
    );
    // Streamdown is lazy-loaded on a cold boot. Its resolved Markdown can land
    // after two frames without changing the turn count, so take one bounded
    // post-chunk measurement as well.
    const timeout = window.setTimeout(measureMountedRows, 250);
    return () => {
      cancelFrames();
      window.clearTimeout(timeout);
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

  // Keep newly prepended remote pages visible (expanding the bottom-up window
  // when loadBefore brings older turns) and prevent detached readers from losing
  // their top turn when live messages arrive at the tail.
  const prevTurnMetaRef = useRef<{
    threadKey: string;
    count: number;
    lastKey: string | undefined;
  }>({
    threadKey,
    count: turns.length,
    lastKey: turns.at(-1)?.key,
  });
  useLayoutEffect(() => {
    const prev = prevTurnMetaRef.current;
    const lastKey = turns.at(-1)?.key;
    prevTurnMetaRef.current = { threadKey, count: turns.length, lastKey };
    if (prev.threadKey !== threadKey) return;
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
      return;
    }
    if (
      !pinnedRef.current &&
      hiddenBeforeCount > 0 &&
      turns.length > prev.count &&
      lastKey !== prev.lastKey
    ) {
      const addedAtTail = turns.length - prev.count;
      setTurnWindow((cur) => ({
        threadKey,
        limit:
          (cur.threadKey === threadKey ? cur.limit : initialScreenfulCount) +
          addedAtTail,
        userExpanded: cur.threadKey === threadKey ? cur.userExpanded : false,
      }));
    }
  }, [hiddenBeforeCount, threadKey, turns]);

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
          turns.length > pending.totalTurnCount))
    ) {
      return;
    }
    if (pinnedRef.current) {
      pendingPrependRef.current = null;
      scrollToBottom();
      return;
    }
    virtualizer.measure();
    const frame = window.requestAnimationFrame(() => {
      if (pinnedRef.current) {
        pendingPrependRef.current = null;
        scrollToBottom();
        return;
      }
      scrollEl.scrollTop =
        pending.scrollTop + (scrollEl.scrollHeight - pending.scrollHeight);
      lastScrollTop.current = scrollEl.scrollTop;
      pendingPrependRef.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    activeRows,
    deferredRowsAligned,
    scrollEl,
    scrollToBottom,
    turns.length,
    viewModel.pagination?.loadingBefore,
    virtualizer,
    visibleTurns.length,
  ]);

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
  useEffect(() => {
    if (!scrollEl) return;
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
      follow(false);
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
    if (seenOutgoingIdsRef.current === null) {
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
    follow(true);
    scrollToBottom("smooth");
    const frame = window.requestAnimationFrame(() => {
      if (pinnedRef.current) scrollToBottom("smooth");
    });
    return () => window.cancelAnimationFrame(frame);
  }, [follow, scrollToBottom, threadKey, viewModel.messages]);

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
    if (!content && !scrollEl) return;
    let pendingAfterDrag = false;
    let revealFrame: number | null = null;
    const observer = new ResizeObserver(() => {
      if (isPanelDragActive()) {
        pendingAfterDrag = true;
        return;
      }
      if (scrollEl && scrollEl.clientHeight <= 0) {
        wasHiddenRef.current = true;
        return;
      }
      if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        if (virtualize) {
          virtualizerRef.current.measure();
        }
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
    });
    if (content) observer.observe(content);
    if (scrollEl) observer.observe(scrollEl);
    const unsubDrag = subscribePanelDragActive((active) => {
      if (!active && pendingAfterDrag) {
        pendingAfterDrag = false;
        if (pinnedRef.current) scrollToBottom();
      }
    });
    return () => {
      observer.disconnect();
      unsubDrag();
      if (revealFrame !== null) window.cancelAnimationFrame(revealFrame);
    };
  }, [scrollEl, scrollToBottom, virtualize]);

  const canBranch = viewModel.canBranch ?? viewModel.canRewind;
  const historyActionsDisabled = !canBranch || viewModel.inFlight;
  const historyActionsDisabledReason = viewModel.inFlight
    ? "Stop the running turn before branching this conversation"
    : !canBranch
      ? (viewModel.branchDisabledReason ??
        "History actions are unavailable for this chat")
      : undefined;
  const rewindDisabled =
    !viewModel.canRewind ||
    viewModel.inFlight ||
    rewindSnapshotStatus !== "available";
  const rewindDisabledReason = viewModel.inFlight
    ? "Stop the running turn before undoing"
    : !viewModel.canRewind
      ? (viewModel.rewindDisabledReason ?? "Rewind is unavailable for this chat")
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
  const handleToolGroupOpenChange = useCallback(
    (id: string, open: boolean) =>
      setToolLayout((previous) =>
        updateToolLayoutSet(previous, "openGroups", id, open),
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

  const renderTurn = useCallback(
    (turn: (typeof turns)[number]) =>
      renderCodexTurn({
        assistantMarkdownComponents,
        assistantMarkdownTransform,
        contentWidth,
        minimizedAuxiliaryRows,
        onAuxiliaryMinimizedChange: handleAuxiliaryMinimizedChange,
        onBranchFromMessage: branchFromMessage,
        branchDisabled: historyActionsDisabled,
        branchDisabledReason: historyActionsDisabledReason,
        onEditFromMessage: editMessage,
        onInspectAuxiliary: inspectAuxiliary,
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
      }),
    [
      assistantMarkdownComponents,
      assistantMarkdownTransform,
      branchFromMessage,
      contentWidth,
      editMessage,
      handleAuxiliaryMinimizedChange,
      handleToolCallOpenChange,
      handleToolCallRawChange,
      handleToolGroupOpenChange,
      inspectAuxiliary,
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
      >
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
                  measuredVirtualKeysRef.current.keys.has(turn.key);
                const entering = enteringTurnKeys.has(turn.key);
                return (
                  <div
                    key={turn.key}
                    data-index={item.index}
                    data-turn-key={turn.key}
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
                  className="lens-copilot__turn"
                  data-turn-enter={enteringTurnKeys.has(turn.key) ? "true" : undefined}
                >
                  {renderTurn(turn)}
                </div>
              ))}
        </div>
      </div>
      {detached && (
        <JumpToLatest
          key={threadKey}
          messages={viewModel.messages}
          onJump={() => {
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
function JumpToLatest({ messages, onJump }: {
  messages: LensChatViewModel["messages"];
  onJump(): void;
}) {
  const [start] = useState(() => {
    const tail = messages.at(-1);
    return tail && { id: tail.id, timestamp: tail.timestamp };
  });
  const unread = useMemo(() => {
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

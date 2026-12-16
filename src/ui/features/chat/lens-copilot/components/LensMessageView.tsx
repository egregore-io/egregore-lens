import {
  useCallback,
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
  chatScrollThreadKey,
  flatTurnsToRender,
  isNearBottom,
  measureRenderedVirtualRows,
  scheduleSettledLayoutMeasure,
  shouldVirtualizeTurns,
} from "./messageViewLogic";
import { surfaceUserActionError } from "@/stores/userActions";
import { useChatRowReveal } from "../revealChatRow";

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
  const [contentWidth, setContentWidth] = useState(720);
  const [rewindSnapshotStatus, setRewindSnapshotStatus] =
    useState<RewindSnapshotStatus>("unavailable");
  // Pinned-to-bottom intent captured from scroll events BEFORE rows grow, so a
  // large streaming chunk doesn't read a stale "far from bottom" height.
  const pinnedRef = useRef(true);
  const lastScrollTop = useRef(0);
  const wasHiddenRef = useRef(false);
  const seenOutgoingIdsRef = useRef<Set<string> | null>(null);
  const [detached, setDetached] = useState(false);
  const follow = useCallback((enabled: boolean) => {
    if (pinnedRef.current === enabled) return;
    pinnedRef.current = enabled;
    setDetached(!enabled);
  }, []);
  const paginationReadyRef = useRef(false);
  const paginationRequestRef = useRef(false);
  const checkPaginationRef = useRef<(() => void) | null>(null);
  const pendingPrependRef = useRef<{
    scrollHeight: number;
    scrollTop: number;
    turnCount: number;
  } | null>(null);
  // The single inner content wrapper for both the flat and virtual paths; its
  // height growth is the stick-to-bottom signal (see the ResizeObserver below).
  const contentRef = useRef<HTMLDivElement | null>(null);

  const turns = useMemo(
    () =>
      chatRowsToRenderableTurns({
        bootError: viewModel.bootError,
        inFlight: viewModel.inFlight,
        ready: viewModel.ready,
        rows: viewModel.rows,
      }),
    [viewModel.bootError, viewModel.inFlight, viewModel.ready, viewModel.rows],
  );

  const virtualize = shouldVirtualizeTurns(turns.length, scrollEl);
  const flatTurns = virtualize ? [] : flatTurnsToRender(turns, scrollEl);
  const rowsCountRef = useRef(viewModel.rows.length);
  rowsCountRef.current = viewModel.rows.length;
  const virtualizer = useVirtualizer({
    count: virtualize ? turns.length : 0,
    getScrollElement: () => scrollEl,
    observeElementOffset: observeVirtualElementOffset,
    estimateSize: () => 240,
    overscan: 6,
    measureElement: (el) => el?.getBoundingClientRect().height ?? 0,
    getItemKey: (index) => turns[index]?.key ?? index,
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
  const virtualTotalSize = virtualize ? virtualizer.getTotalSize() : 0;

  const scrollToBottom = useCallback(() => {
    if (!scrollEl || viewModel.rows.length === 0) return;
    // Both paths have a full-height wrapper. A virtual scrollToIndex would
    // keep reconciling on later frames, even after a reader scrolled away.
    scrollEl.scrollTop = scrollEl.scrollHeight;
    lastScrollTop.current = scrollEl.scrollTop;
  }, [scrollEl, viewModel.rows.length]);

  // Responsive content width for renderCodexTurn — measure the centered reading
  // column, not the full scroll pane, so turns lay out at the width the user sees
  // instead of stretching to span the whole pane.
  // T-648: Defer width re-measurement while a split drag is active, then flush once
  // when the drag finishes so transcripts never storm-rerender at 180 Hz.
  useEffect(() => {
    const column = contentRef.current;
    if (!scrollEl || !column) return;
    let pendingAfterDrag = false;
    const measure = () => {
      const next = Math.max(MIN_CONTENT_WIDTH_PX, column.clientWidth);
      setContentWidth((prev) => (prev === next ? prev : next));
    };
    const onResize = () => {
      if (isPanelDragActive()) {
        pendingAfterDrag = true;
        return;
      }
      measure();
    };
    measure();
    const observer = new ResizeObserver(onResize);
    observer.observe(column);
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

  // Pagination can re-evaluate on render. Follow intent cannot: a resize or
  // a rerender may put a detached reader exactly at the end temporarily.
  useEffect(() => {
    if (!scrollEl) return;
    const onScroll = () => {
      const pagination = viewModel.pagination;
      if (
        viewModel.rows.length === 0 ||
        !paginationReadyRef.current ||
        !pagination?.hasBefore ||
        pagination.loadingBefore ||
        paginationRequestRef.current ||
        (pinnedRef.current && scrollEl.scrollHeight > scrollEl.clientHeight) ||
        scrollEl.scrollTop > LOAD_BEFORE_PX
      ) {
        return;
      }
      paginationRequestRef.current = true;
      pendingPrependRef.current = {
        scrollHeight: scrollEl.scrollHeight,
        scrollTop: scrollEl.scrollTop,
        turnCount: turns.length,
      };
      Promise.resolve(pagination.loadBefore())
        .catch((error) => {
          pendingPrependRef.current = null;
          surfaceUserActionError(error, {
            action: "chat.history.loadBefore",
            area: "chat",
            message: "Could not load earlier history.",
          });
        })
        .finally(() => {
          paginationRequestRef.current = false;
        });
    };
    checkPaginationRef.current = onScroll;
    onScroll();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (checkPaginationRef.current === onScroll) {
        checkPaginationRef.current = null;
      }
      scrollEl.removeEventListener("scroll", onScroll);
    };
  }, [scrollEl, turns.length, viewModel.pagination, viewModel.rows.length]);

  // Land at the bottom when the THREAD identity changes (new session/chat), not
  // on every row-key change — two sessions can share a first-row shape, and
  // hydration can swap rows without changing the first key.
  const threadKey = chatScrollThreadKey({
    chatId: viewModel.chatId,
    sessionId: viewModel.sessionId,
  });

  useLayoutEffect(() => {
    if (!scrollEl) return;
    lastScrollTop.current = scrollEl.scrollTop;
    let towardEnd: { until: number; height: number; viewport: number } | undefined;
    let touchY: number | undefined;
    const intent = (delta: number) => {
      if (!delta) return;
      // A touch flick may coast after lift-off. Let the gesture carry over
      // only on the same geometry; a late image can move the anchor too.
      towardEnd = delta > 0 ? {
        until: performance.now() + 750,
        height: scrollEl.scrollHeight,
        viewport: scrollEl.clientHeight,
      } : undefined;
      // Stop before the next ResizeObserver callback can undo the gesture.
      if (delta < 0 && scrollEl.scrollTop > 0) follow(false);
    };
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) intent(event.deltaY);
    };
    const touch = (event: TouchEvent) => {
      const y = event.touches.length === 1 ? event.touches[0].clientY : undefined;
      if (event.type === "touchmove" && y !== undefined && touchY !== undefined) intent(touchY - y);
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
      if (!isNearBottom(scrollHeight, scrollTop, clientHeight, BOTTOM_ROUNDING_PX)) {
        follow(false);
      } else if (
        towardEnd && scrollTop > previousTop && performance.now() < towardEnd.until &&
        scrollHeight === towardEnd.height && clientHeight === towardEnd.viewport
      ) {
        follow(true);
        towardEnd = undefined;
      }
    };
    const events = new AbortController();
    const opts = { passive: true, signal: events.signal };
    scrollEl.addEventListener("wheel", wheel, opts);
    scrollEl.addEventListener("touchstart", touch, opts);
    scrollEl.addEventListener("touchmove", touch, opts);
    scrollEl.addEventListener("keydown", key, opts);
    scrollEl.addEventListener("pointerdown", pointer, opts);
    scrollEl.addEventListener("pointermove", pointer, opts);
    scrollEl.addEventListener("scroll", scroll, opts);
    return () => events.abort();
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
    wasHiddenRef.current = false;
    seenOutgoingIdsRef.current = null;
    follow(true);
    // Drop cached turn heights from the previous thread before re-landing.
    // getItemKey already returns each turn's unique key (derived from row ids),
    // so different threads never reuse a key; measure() guarantees no stale cache.
    virtualizer.measure();
    scrollToBottom();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadKey, scrollEl]);

  // Do not arm top-edge pagination while the transcript is still empty on cold
  // refresh (chatRowsToRenderableTurns still emits 1 placeholder turn when
  // viewModel.rows is empty); otherwise the first hydrated page arrives at
  // scrollTop=0 with paginationReady=true, fires a spurious loadBefore(), and
  // hoists the viewport to the top of the hydrated page once loadBefore settles.
  const hasRows = viewModel.rows.length > 0;
  useLayoutEffect(() => {
    paginationReadyRef.current = false;
    if (!scrollEl || !hasRows) return;
    if (pinnedRef.current) scrollToBottom();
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
    turns.length,
    virtualize,
  ]);

  // Prepending must not yank the reader to the newly inserted top. Restore
  // the same visual anchor after React and the virtualizer commit the page.
  useLayoutEffect(() => {
    const pending = pendingPrependRef.current;
    if (!scrollEl || !pending) return;
    if (
      turns.length <= pending.turnCount &&
      viewModel.pagination?.loadingBefore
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
  }, [scrollEl, scrollToBottom, turns.length, viewModel.pagination?.loadingBefore, virtualizer]);

  // "Jump to message": scroll the turn holding the row into view and stop
  // following the tail, so the jump is not undone by the next growth.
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
      if (virtualize) {
        virtualizerRef.current.scrollToIndex(index, { align: "center" });
      } else {
        contentRef.current?.children[index]?.scrollIntoView?.({ block: "center" });
      }
    });
  }, [follow, rowReveal, scrollEl, turns, virtualize]);

  // Re-pin and scroll to the bottom whenever the operator submits a new local
  // outgoing message in this pane (e.g. after mobile keyboard/DPR unpin).
  useLayoutEffect(() => {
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
    scrollToBottom();
    const frame = window.requestAnimationFrame(() => {
      if (pinnedRef.current) scrollToBottom();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [follow, scrollToBottom, threadKey, viewModel.messages]);

  // Stick to the bottom on ANY content-height growth — new turns AND streaming
  // tokens that grow the last row WITHOUT changing its key (a [lastKey, inFlight]
  // dep would miss intra-row token growth, since the key is stable and inFlight
  // stays true). A ResizeObserver on the single content wrapper is the growth
  // signal for both the flat and virtual paths (mirrors CopilotKit's total-size
  // growth detection). It scrolls only when the user was pinned before the growth.
  useLayoutEffect(() => {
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
          scrollToBottom();
          if (revealFrame !== null) window.cancelAnimationFrame(revealFrame);
          revealFrame = window.requestAnimationFrame(() => {
            revealFrame = null;
            if (pinnedRef.current) scrollToBottom();
          });
        }
        return;
      }
      if (pinnedRef.current) scrollToBottom();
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
  // call inside it — never the whole transcript (Owner, 2026-07-05).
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
            ? virtualizer.getVirtualItems().map((item) => (
                <div
                  key={turns[item.index].key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: "absolute",
                    insetBlockStart: 0,
                    insetInlineStart: 0,
                    inlineSize: "100%",
                    transform: `translateY(${item.start}px)`,
                  }}
                >
                  <div className="lens-copilot__turn">
                    {renderTurn(turns[item.index])}
                  </div>
                </div>
              ))
            : flatTurns.map((turn) => (
                <div key={turn.key} className="lens-copilot__turn">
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
            scrollToBottom();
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

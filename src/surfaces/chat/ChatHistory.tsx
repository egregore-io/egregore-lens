import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronRight, Eye, Minus } from "lucide-react";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import type { ChatStreamItem, ToolCallChip } from "@/lib/types";
import type { RewindSnapshotMeta } from "@/lib/ipc";
import { recordPerfTrace } from "@/dev/perfTrace";
import { measurePretextMarkdownHeight } from "@/components/PretextMarkdown";
import { measureLineStats, prepareWithSegments } from "@chenglou/pretext";
import { ChatTurn } from "./ChatTurn";
import { ToolCallGroupRow } from "./ToolCallGroupRow";
import {
  estimateSpecialChatRenderHeight,
  isNonForkableRenderRoute,
} from "./rendering/chatRenderRegistry";

const OVERSCAN_PX = 1600;
const ACTIVE_SCROLL_OVERSCAN_PX = 2600;
const HEIGHT_WIDTH_EPSILON = 2;
const USER_BUBBLE_MAX_WIDTH = 672;
const USER_BUBBLE_PADDING_X = 32;
const USER_BUBBLE_PADDING_Y = 16;
const ACTION_ROW_MIN_HEIGHT = 28;
const TOOL_GROUP_HEADER_HEIGHT = 26;
const TOOL_GROUP_BODY_GAP = 4;
const TOOL_CALL_HEADER_HEIGHT = 28;
const TOOL_CALL_OPEN_SHELL_HEIGHT = 244;
const TOOL_CALL_OPEN_RAW_HEIGHT = 252;
const TOOL_CALL_OPEN_NOTE_HEIGHT = 104;
const TOOL_CALL_OPEN_GENERIC_HEIGHT = 72;
const CHAT_DOM_MEASUREMENT_ENABLED = false;

// Scrollable chat transcript. Sticks to the bottom only when the user
// is already at (or near) the bottom — if they scrolled up to read,
// don't yank the viewport back down on every streamed token.
//
export function ChatHistory({
  bottomOcclusionPx = 0,
  compact = false,
  topOcclusionPx = 0,
}: {
  bottomOcclusionPx?: number;
  compact?: boolean;
  topOcclusionPx?: number;
}) {
  const {
    stream,
    streaming,
    inFlight,
    bootError,
    ready,
    actions,
    chatViewport,
    readonlyBranchView,
  } = useWorkspace();
  const layout = compact
    ? {
        gap: 16,
        paddingBlock: 16,
        outerClassName: "px-4",
        innerClassName: "lens-chat-column mx-auto w-full min-w-0",
      }
    : {
        gap: 24,
        paddingBlock: 32,
        outerClassName: "px-6",
        innerClassName: "lens-chat-column mx-auto w-full min-w-0",
      };

  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const [panelDragging, setPanelDragging] = useState(
    () => document.documentElement.dataset.lensPanelDragActive === "true",
  );
  const [activelyScrolling, setActivelyScrolling] = useState(false);
  const heightsRef = useRef(new Map<string, HeightCacheEntry>());
  const measureFrameRef = useRef<number | null>(null);
  const resizeInvalidationFrameRef = useRef<number | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const pendingScrollTopRef = useRef(0);
  const scrollIdleTimeoutRef = useRef<number | null>(null);
  const layoutRowsRef = useRef<VirtualLayout | null>(null);
  const restoredViewportKeyRef = useRef<string | null>(null);
  const appliedInitialViewportRef = useRef(false);
  const saveViewportSnapshotRef = useRef<(reason: string) => void>(() => {});
  const resizedSinceScrollRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const [stickToEnd, setStickToEnd] = useState(true);
  const [toolLayout, setToolLayout] = useState<ToolLayoutState>(() =>
    emptyToolLayoutState(),
  );
  const [minimizedAuxiliaryRows, setMinimizedAuxiliaryRows] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const touchedAuxiliaryRowsRef = useRef(new Set<string>());
  const liveTranscript = { stream, streaming, inFlight };
  const transcript = liveTranscript;
  const hasItems = transcript.stream.length > 0;
  const groupedStream = useMemo(
    () => groupToolCalls(transcript.stream),
    [transcript.stream],
  );

  useEffect(() => {
    const finishedIds = transcript.stream
      .filter(
        (item): item is AuxiliaryStreamItem =>
          item.kind === "auxiliary" &&
          (item.status === "done" || item.status === "skipped"),
      )
      .map((item) => item.id)
      .filter((id) => !touchedAuxiliaryRowsRef.current.has(id));
    if (finishedIds.length === 0) return;
    setMinimizedAuxiliaryRows((previous) => {
      let changed = false;
      const next = new Set(previous);
      for (const id of finishedIds) {
        if (next.has(id)) continue;
        next.add(id);
        changed = true;
      }
      return changed ? next : previous;
    });
  }, [transcript.stream]);

  const scheduleLayoutInvalidation = useCallback((reason: string) => {
    heightsRef.current.clear();
    resizedSinceScrollRef.current = true;
    if (resizeInvalidationFrameRef.current != null) return;
    resizeInvalidationFrameRef.current = window.requestAnimationFrame(() => {
      resizeInvalidationFrameRef.current = null;
      setLayoutEpoch((epoch) => epoch + 1);
      setMeasureVersion((version) => version + 1);
      recordPerfTrace("chatHistory.resizeInvalidation", 0, { reason });
    });
  }, []);

  // Detect whether the user is pinned to the bottom; flip `stickRef`
  // accordingly so manual scroll-up disables auto-stick.
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const threshold = 64;
    const nextScrollTop = el.scrollTop;
    const scrollingUp = nextScrollTop < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = nextScrollTop;
    const nextStickToEnd = maxScrollTop(el) - nextScrollTop < threshold;
    stickRef.current = nextStickToEnd;
    setStickToEnd((previous) =>
      previous === nextStickToEnd ? previous : nextStickToEnd,
    );
    if (scrollingUp && resizedSinceScrollRef.current) {
      // A width change invalidates rows that are currently virtualized
      // away. When the user scrolls back through history, advance the
      // epoch once more so newly-mounted rows recompute wrapping/overflow
      // instead of trusting a pre-resize subtree.
      resizedSinceScrollRef.current = false;
      scheduleLayoutInvalidation("scroll-after-resize");
    }
    pendingScrollTopRef.current = nextScrollTop;
    setActivelyScrolling(true);
    if (scrollIdleTimeoutRef.current != null) {
      window.clearTimeout(scrollIdleTimeoutRef.current);
    }
    scrollIdleTimeoutRef.current = window.setTimeout(() => {
      scrollIdleTimeoutRef.current = null;
      setActivelyScrolling(false);
    }, 160);

    if (scrollFrameRef.current == null) {
      scrollFrameRef.current = window.requestAnimationFrame(() => {
        scrollFrameRef.current = null;
        const pending = pendingScrollTopRef.current;
        setScrollTop((previous) =>
          Math.abs(previous - pending) < 0.5 ? previous : pending,
        );
      });
    }

  };

  const normalizedTopOcclusionPx = Math.max(0, Math.ceil(topOcclusionPx));
  const normalizedBottomOcclusionPx = Math.max(0, Math.ceil(bottomOcclusionPx));

  const saveViewportSnapshot = useCallback(
    (reason: string) => {
      const layout = layoutRowsRef.current;
      const el = scrollRef.current;
      if (!layout || !el || layout.rows.length === 0) return;
      const scrollTopToPersist = el.scrollTop;
      const readableTop = scrollTopToPersist + normalizedTopOcclusionPx;
      const anchor = layout.rows.find(
        (row) => row.top + row.height >= readableTop,
      );
      actions.rememberSurfaceViewport("chat", {
        anchorRowId: anchor ? cacheRowIdForVirtualRow(anchor.item) : null,
        anchorSeq: anchor ? layout.rows.indexOf(anchor) + 1 : null,
        offsetPx: anchor ? Math.max(0, readableTop - anchor.top) : 0,
        stickToEnd: stickRef.current,
        before: 96,
        after: 128,
        source: "chat-exit",
        reason,
      });
      recordPerfTrace("chatHistory.viewportPersist", 0, { reason });
    },
    [actions, normalizedTopOcclusionPx],
  );

  useEffect(() => {
    saveViewportSnapshotRef.current = saveViewportSnapshot;
  }, [saveViewportSnapshot]);

  const items = useMemo(
    () =>
      buildVirtualRows({
        bootError,
        groupedStream,
        hasItems,
        inFlight: transcript.inFlight,
        ready,
        readonlyBranchView,
        streaming: transcript.streaming,
      }),
    [
      bootError,
      groupedStream,
      hasItems,
      ready,
      readonlyBranchView,
      transcript.inFlight,
      transcript.streaming,
    ],
  );

  const setToolGroupOpen = useCallback(
    (id: string, open: boolean) => {
      scheduleLayoutInvalidation("tool-group-toggle");
      setToolLayout((previous) =>
        updateToolLayoutSet(previous, "openGroups", id, open),
      );
    },
    [scheduleLayoutInvalidation],
  );

  const setToolCallOpen = useCallback(
    (id: string, open: boolean) => {
      scheduleLayoutInvalidation("tool-call-toggle");
      setToolLayout((previous) =>
        updateToolLayoutSet(previous, "openCalls", id, open),
      );
    },
    [scheduleLayoutInvalidation],
  );

  const setToolCallRaw = useCallback(
    (id: string, raw: boolean) => {
      scheduleLayoutInvalidation("tool-raw-toggle");
      setToolLayout((previous) =>
        updateToolLayoutSet(previous, "rawCalls", id, raw),
      );
    },
    [scheduleLayoutInvalidation],
  );

  const setAuxiliaryMinimized = useCallback(
    (id: string, minimized: boolean) => {
      touchedAuxiliaryRowsRef.current.add(id);
      scheduleLayoutInvalidation("auxiliary-toggle");
      setMinimizedAuxiliaryRows((previous) => {
        if (previous.has(id) === minimized) return previous;
        const next = new Set(previous);
        if (minimized) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    [scheduleLayoutInvalidation],
  );

  const findTargetFromMessage = useCallback(
    async (messageOrdinal: number) => {
      const snapshots = await actions.listRewindSnapshots();
      const target = nearestSnapshotForMessage(snapshots, messageOrdinal);
      if (target == null) {
        throw new Error("No rewind snapshot is available for this turn yet.");
      }
      return { snapshots, target };
    },
    [actions],
  );

  const undoFromMessage = useCallback(
    async (messageOrdinal: number) => {
      const { target } = await findTargetFromMessage(messageOrdinal);
      await actions.rewindTo(target, {
        context_only: true,
        reason: `Lens undo branch from message ${messageOrdinal}`,
      });
    },
    [actions, findTargetFromMessage],
  );

  const branchFromMessage = useCallback(
    async (messageOrdinal: number, messageId: string) => {
      await actions.branchFromMessage(messageOrdinal, {
        messageId,
        mode: "at",
      });
    },
    [actions],
  );

  const editFromMessage = useCallback(
    async (messageOrdinal: number, messageId: string, content: string) => {
      await actions.branchFromMessage(Math.max(0, messageOrdinal - 1), {
        messageId,
        mode: "before",
        branchKind: "edit_rerun",
      });
      window.dispatchEvent(
        new CustomEvent("lens:composer-set-draft", {
          detail: { text: content },
        }),
      );
    },
    [actions],
  );

  const layoutRows = useMemo(() => {
    const startedAt = performance.now();
    const topPadding = layout.paddingBlock + normalizedTopOcclusionPx;
    const bottomPadding = layout.paddingBlock + normalizedBottomOcclusionPx;
    let y = topPadding;
    const rows: VirtualLayoutRow[] = [];
    for (const item of items) {
      const cached = isToolLayoutSensitiveRow(item)
        ? undefined
        : heightsRef.current.get(item.key);
      const height =
        cached && Math.abs(cached.width - contentWidth) < HEIGHT_WIDTH_EPSILON
          ? cached.height
          : estimateRowHeight(
              item,
              contentWidth,
              toolLayout,
              minimizedAuxiliaryRows,
            );
      rows.push({ item, top: y, height });
      y += height + layout.gap;
    }
    const trailingGap = items.length > 0 ? layout.gap : 0;
    const nextLayout = {
      rows,
      totalHeight: Math.max(
        viewportHeight,
        y - trailingGap + bottomPadding,
      ),
    };
    recordPerfTrace("chatHistory.layoutRows", performance.now() - startedAt, {
      rows: rows.length,
      bottomOcclusionPx: normalizedBottomOcclusionPx,
      topOcclusionPx: normalizedTopOcclusionPx,
      viewportHeight,
      contentWidth: Math.round(contentWidth),
    });
    return nextLayout;
  }, [
	    contentWidth,
	    items,
	    layout.gap,
	    layout.paddingBlock,
	    measureVersion,
	    minimizedAuxiliaryRows,
	    normalizedBottomOcclusionPx,
	    normalizedTopOcclusionPx,
	    toolLayout,
	    viewportHeight,
	  ]);

  useEffect(() => {
    layoutRowsRef.current = layoutRows;
  }, [layoutRows]);

  const visibleRows = useMemo(() => {
    const overscan = activelyScrolling ? ACTIVE_SCROLL_OVERSCAN_PX : OVERSCAN_PX;
    const readableTop = scrollTop + normalizedTopOcclusionPx;
    const readableBottom =
      scrollTop + Math.max(0, viewportHeight - normalizedBottomOcclusionPx);
    const minY = Math.max(0, readableTop - overscan);
    const maxY = Math.max(minY, readableBottom + overscan);
    return layoutRows.rows.filter(
      (row) => row.top + row.height >= minY && row.top <= maxY,
    );
  }, [
    activelyScrolling,
    layoutRows.rows,
    normalizedBottomOcclusionPx,
    normalizedTopOcclusionPx,
    scrollTop,
    viewportHeight,
  ]);

  const visibleTopSpacer = visibleRows[0]?.top ?? 0;
  const visibleBottomSpacer = (() => {
    const last = visibleRows[visibleRows.length - 1];
    if (!last) return Math.max(0, layoutRows.totalHeight);
    return Math.max(0, layoutRows.totalHeight - (last.top + last.height));
  })();

  const setMeasuredHeight = useCallback(
    (key: string, height: number, width: number) => {
      if (!Number.isFinite(height) || height <= 0) return;
      const roundedHeight = Math.ceil(height);
      const roundedWidth = Math.max(1, Math.round(width));
      const previous = heightsRef.current.get(key);
      if (
        previous &&
        previous.height === roundedHeight &&
        Math.abs(previous.width - roundedWidth) < HEIGHT_WIDTH_EPSILON
      ) {
        return;
      }
      const layout = layoutRowsRef.current;
      const measuredRow = layout?.rows.find((row) => row.item.key === key);
      const previousHeight = previous?.height ?? measuredRow?.height ?? null;
      const heightDelta =
        previousHeight == null ? 0 : roundedHeight - previousHeight;
      heightsRef.current.set(key, {
        height: roundedHeight,
        width: roundedWidth,
      });
      if (
        Math.abs(heightDelta) >= 1 &&
        measuredRow &&
        previousHeight != null &&
        !stickRef.current &&
        measuredRow.top + previousHeight <=
          pendingScrollTopRef.current + normalizedTopOcclusionPx
      ) {
	        const el = scrollRef.current;
	        if (el) {
	          const nextScrollTop = writeChatScrollTop(
	            el,
	            el.scrollTop + heightDelta,
	            "row-measure-anchor-correction",
	          );
	          lastScrollTopRef.current = nextScrollTop;
	          pendingScrollTopRef.current = nextScrollTop;
	          setScrollTop((current) =>
            Math.abs(current - nextScrollTop) < 0.5 ? current : nextScrollTop,
          );
        }
      }
      if (measureFrameRef.current != null) return;
      measureFrameRef.current = window.requestAnimationFrame(() => {
        measureFrameRef.current = null;
        setMeasureVersion((version) => version + 1);
      });
    },
    [normalizedTopOcclusionPx],
  );

  useEffect(() => {
    return () => {
      if (measureFrameRef.current != null) {
        window.cancelAnimationFrame(measureFrameRef.current);
      }
      if (resizeInvalidationFrameRef.current != null) {
        window.cancelAnimationFrame(resizeInvalidationFrameRef.current);
      }
      if (scrollFrameRef.current != null) {
        window.cancelAnimationFrame(scrollFrameRef.current);
      }
      if (scrollIdleTimeoutRef.current != null) {
        window.clearTimeout(scrollIdleTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const node = scrollRef.current;
      const target = event.target;
      if (!node || !(target instanceof Node)) return;
      if (!node.contains(target)) {
        saveViewportSnapshotRef.current("outside-pointer");
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        saveViewportSnapshotRef.current("visibility-hidden");
      }
    };
    const onWindowBlur = () => saveViewportSnapshotRef.current("window-blur");

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      saveViewportSnapshotRef.current("unmount");
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    const onPanelDrag = (event: Event) => {
      const active =
        event instanceof CustomEvent && typeof event.detail?.active === "boolean"
          ? event.detail.active
          : document.documentElement.dataset.lensPanelDragActive === "true";
      setPanelDragging(active);
    };

    window.addEventListener("lens-panel-drag-active", onPanelDrag);
    return () => {
      window.removeEventListener("lens-panel-drag-active", onPanelDrag);
    };
  }, []);

  // Pin to bottom on every content change as long as the user hasn't
  // scrolled up. useLayoutEffect avoids a flash of intermediate scroll
  // position between paint frames.
	  useLayoutEffect(() => {
	    const el = scrollRef.current;
	    if (!el || !stickRef.current) return;
	    const nextScrollTop = writeChatScrollTop(el, maxScrollTop(el), "stick-to-end");
	    lastScrollTopRef.current = nextScrollTop;
	    pendingScrollTopRef.current = nextScrollTop;
	    setScrollTop((previous) =>
	      Math.abs(previous - nextScrollTop) < 0.5 ? previous : nextScrollTop,
	    );
  }, [
    groupedStream,
    layoutRows.totalHeight,
    transcript.inFlight,
    transcript.streaming,
    normalizedBottomOcclusionPx,
    normalizedTopOcclusionPx,
  ]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !chatViewport || layoutRows.rows.length === 0) return;
    if (appliedInitialViewportRef.current) return;
    const restoreKey = JSON.stringify(chatViewport);
    if (inFlight) {
      restoredViewportKeyRef.current = restoreKey;
      return;
    }
    const shouldStickToEnd = Boolean(chatViewport.stickToEnd);
    const anchorRowId =
      typeof chatViewport.anchorRowId === "string"
        ? chatViewport.anchorRowId
        : null;
    const anchorSeq =
      typeof chatViewport.anchorSeq === "number" ? chatViewport.anchorSeq : null;
    const offsetPx =
      typeof chatViewport.offsetPx === "number" ? chatViewport.offsetPx : 0;
    if (restoredViewportKeyRef.current === restoreKey) return;
    restoredViewportKeyRef.current = restoreKey;
    appliedInitialViewportRef.current = true;

	    if (shouldStickToEnd) {
	      stickRef.current = true;
	      setStickToEnd(true);
	      const nextScrollTop = writeChatScrollTop(
	        el,
	        maxScrollTop(el),
	        "restore-stick-to-end",
	      );
	      lastScrollTopRef.current = nextScrollTop;
	      pendingScrollTopRef.current = nextScrollTop;
	      setScrollTop((previous) =>
	        Math.abs(previous - nextScrollTop) < 0.5 ? previous : nextScrollTop,
	      );
	      return;
    }

    const anchor =
      (anchorRowId
        ? layoutRows.rows.find(
            (row) => cacheRowIdForVirtualRow(row.item) === anchorRowId,
          )
        : null) ??
      (anchorSeq != null ? layoutRows.rows[anchorSeq - 1] : undefined);
	    if (!anchor) return;
	    stickRef.current = false;
	    setStickToEnd(false);
	    const nextScrollTop = writeChatScrollTop(
	      el,
	      anchor.top + offsetPx - normalizedTopOcclusionPx,
	      "restore-anchor",
	    );
	    lastScrollTopRef.current = nextScrollTop;
	    pendingScrollTopRef.current = nextScrollTop;
	    setScrollTop((previous) =>
	      Math.abs(previous - nextScrollTop) < 0.5 ? previous : nextScrollTop,
	    );
  }, [
    chatViewport,
    inFlight,
    layoutRows.rows,
    layoutRows.totalHeight,
    normalizedTopOcclusionPx,
  ]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const updateViewport = () => {
      setViewportHeight((previous) =>
        previous === el.clientHeight ? previous : el.clientHeight,
      );
      lastScrollTopRef.current = el.scrollTop;
      pendingScrollTopRef.current = el.scrollTop;
      setScrollTop((previous) =>
        Math.abs(previous - el.scrollTop) < 0.5 ? previous : el.scrollTop,
      );
      const innerWidth = innerRef.current?.clientWidth ?? 0;
      setContentWidth((previous) => {
        if (Math.abs(previous - innerWidth) < HEIGHT_WIDTH_EPSILON) {
          return previous;
        }
        if (previous > 0 && innerWidth > 0) {
          scheduleLayoutInvalidation("content-width");
        }
        return innerWidth;
      });
    };

    updateViewport();
    const observer = new ResizeObserver(updateViewport);
    observer.observe(el);
    if (innerRef.current) observer.observe(innerRef.current);
    return () => observer.disconnect();
  }, [scheduleLayoutInvalidation]);

  // First mount: snap to the bottom of any restored history unless a saved
  // viewport anchor is about to restore us into the middle of the session.
  useEffect(() => {
    if (chatViewport && !chatViewport.stickToEnd) return;
    const el = scrollRef.current;
	    if (el) {
	      const nextScrollTop = writeChatScrollTop(
	        el,
	        maxScrollTop(el),
	        "first-mount-stick-to-end",
	      );
	      stickRef.current = true;
	      setStickToEnd(true);
	      lastScrollTopRef.current = nextScrollTop;
	      pendingScrollTopRef.current = nextScrollTop;
	      setScrollTop((previous) =>
	        Math.abs(previous - nextScrollTop) < 0.5 ? previous : nextScrollTop,
	      );
	    }
  }, [chatViewport]);

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
      style={{ overflowAnchor: "none", scrollbarGutter: "stable" }}
    >
      <div className={layout.outerClassName}>
        <div
          ref={innerRef}
          className={layout.innerClassName}
          style={{ minHeight: layoutRows.totalHeight }}
        >
          {visibleTopSpacer > 0 && (
            <div
              aria-hidden="true"
              style={{ height: visibleTopSpacer }}
            />
          )}
          {visibleRows.map((row, index) => {
            const next = visibleRows[index + 1];
            const gapAfter = next
              ? Math.max(0, next.top - (row.top + row.height))
              : 0;
            return (
            <MeasuredVirtualRow
              key={row.item.key}
              contentWidth={contentWidth}
              gapAfter={gapAfter}
              layoutEpoch={layoutEpoch}
              row={row}
	              suspendMeasurement={
	                !CHAT_DOM_MEASUREMENT_ENABLED ||
	                activelyScrolling ||
	                (inFlight && !stickToEnd)
	              }
	              onMeasuredHeight={setMeasuredHeight}
	            >
	              {renderVirtualRow(
	                row.item,
	                contentWidth,
	                panelDragging,
	                branchFromMessage,
	                editFromMessage,
	                undoFromMessage,
	                inFlight,
	                toolLayout,
	                minimizedAuxiliaryRows,
	                setToolGroupOpen,
	                setToolCallOpen,
	                setToolCallRaw,
	                setAuxiliaryMinimized,
	                actions.selectSession,
	              )}
            </MeasuredVirtualRow>
            );
          })}
          {visibleBottomSpacer > 0 && (
            <div
              aria-hidden="true"
              style={{ height: visibleBottomSpacer }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

type VirtualRow =
  | { key: string; kind: "boot-error"; error: string }
  | { key: string; kind: "empty"; booting: boolean }
  | {
      key: string;
      kind: "turn";
      items: VirtualTurnItem[];
    };

type ChatMessageStreamItem = Extract<ChatStreamItem, { kind: "message" }>;
type AuxiliaryStreamItem = Extract<ChatStreamItem, { kind: "auxiliary" }>;
type AuxiliaryActionRow = {
  key: string;
  title: string;
  meta: string;
  body: string | null;
};
type ToolCallGroup = Extract<GroupedChatStreamItem, { kind: "tool_call_group" }>;

type VirtualTurnItem =
  | {
      key: string;
      kind: "message";
      item: ChatMessageStreamItem;
      messageOrdinal: number;
    }
  | { key: string; kind: "auxiliary"; item: AuxiliaryStreamItem }
  | { key: string; kind: "tool-call-group"; item: ToolCallGroup }
  | { key: string; kind: "streaming"; content: string }
  | { key: string; kind: "thinking" };

type VirtualLayoutRow = {
  item: VirtualRow;
  top: number;
  height: number;
};

type VirtualLayout = {
  rows: VirtualLayoutRow[];
  totalHeight: number;
};

type HeightCacheEntry = {
  height: number;
  width: number;
};

type ToolLayoutKey = "openGroups" | "openCalls" | "rawCalls";

type ToolLayoutState = {
  openGroups: ReadonlySet<string>;
  openCalls: ReadonlySet<string>;
  rawCalls: ReadonlySet<string>;
};

function emptyToolLayoutState(): ToolLayoutState {
  return {
    openGroups: new Set(),
    openCalls: new Set(),
    rawCalls: new Set(),
  };
}

function updateToolLayoutSet(
  previous: ToolLayoutState,
  key: ToolLayoutKey,
  id: string,
  enabled: boolean,
): ToolLayoutState {
  const current = previous[key];
  if (current.has(id) === enabled) return previous;
  const nextSet = new Set(current);
  if (enabled) nextSet.add(id);
  else nextSet.delete(id);
  return {
    ...previous,
    [key]: nextSet,
  };
}

function MeasuredVirtualRow({
  children,
  contentWidth,
  gapAfter,
  layoutEpoch,
  onMeasuredHeight,
  row,
  suspendMeasurement,
}: {
  children: ReactNode;
  contentWidth: number;
  gapAfter: number;
  layoutEpoch: number;
  onMeasuredHeight: (key: string, height: number, width: number) => void;
  row: VirtualLayoutRow;
  suspendMeasurement: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (suspendMeasurement) return;
    const node = ref.current;
    if (!node) return;
    let frameId: number | null = null;

    const measure = () => {
      const startedAt = performance.now();
      const rect = node.getBoundingClientRect();
      onMeasuredHeight(row.item.key, rect.height, rect.width);
      recordPerfTrace("chatHistory.rowMeasure", performance.now() - startedAt, {
        kind: row.item.kind,
        width: Math.round(rect.width),
      });
    };

    const scheduleMeasure = () => {
      if (frameId != null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        measure();
      });
    };

    measure();
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(node);
    return () => {
      if (frameId != null) window.cancelAnimationFrame(frameId);
      observer.disconnect();
    };
  }, [
    contentWidth,
    layoutEpoch,
    onMeasuredHeight,
    row.item.key,
    suspendMeasurement,
  ]);

		  return (
		    <div
		      ref={ref}
		      className="min-w-0"
		      style={{
		        minHeight: row.height,
		        marginBottom: gapAfter,
		        overflow: "visible",
		      }}
		    >
	      {children}
	    </div>
	  );
}

function buildVirtualRows({
  bootError,
  groupedStream,
  hasItems,
  inFlight,
  ready,
  readonlyBranchView,
  streaming,
}: {
  bootError: string | null;
  groupedStream: GroupedChatStreamItem[];
  hasItems: boolean;
  inFlight: boolean;
  ready: boolean;
  readonlyBranchView: ReturnType<typeof useWorkspace>["readonlyBranchView"];
  streaming: string;
}): VirtualRow[] {
  const rows: VirtualRow[] = [];
  let turnItems: VirtualTurnItem[] = [];
  let messageOrdinal = 0;

  const flushTurn = () => {
    if (turnItems.length === 0) return;
    const first = turnItems[0]!;
    const last = turnItems[turnItems.length - 1]!;
    const rowKey =
      turnItems.length === 1
        ? `turn-${first.key}`
        : `turn-${first.key}-${last.key}`;
    rows.push({
      key: rowKey,
      kind: "turn",
      items: turnItems,
    });
    turnItems = [];
  };

  const appendTurnItem = (item: VirtualTurnItem) => {
    turnItems.push(item);
  };

  const pushStandaloneItem = (item: VirtualTurnItem) => {
    flushTurn();
    appendTurnItem(item);
    flushTurn();
  };

  if (bootError) {
    rows.push({ key: "boot-error", kind: "boot-error", error: bootError });
  }
  if (!bootError && !readonlyBranchView && !hasItems && !inFlight) {
    rows.push({ key: "empty", kind: "empty", booting: !ready });
  }
  for (const item of groupedStream) {
    if (item.kind === "tool_call_group") {
      pushStandaloneItem({ key: item.id, kind: "tool-call-group", item });
      continue;
    }
    if (item.kind === "auxiliary") {
      pushStandaloneItem({ key: item.id, kind: "auxiliary", item });
      continue;
    }

    messageOrdinal += 1;
    pushStandaloneItem({
      key: item.id,
      kind: "message",
      item,
      messageOrdinal,
    });
  }
  if (streaming) {
    pushStandaloneItem({
      key: "streaming-assistant",
      kind: "streaming",
      content: streaming,
    });
  }
  const lastGroupedItem = groupedStream[groupedStream.length - 1];
  const visibleRunningTool =
    lastGroupedItem?.kind === "tool_call_group" &&
    lastGroupedItem.calls.some((call) => call.status === "running");
  if (inFlight && !streaming && !visibleRunningTool) {
    pushStandaloneItem({ key: "thinking", kind: "thinking" });
  }
  flushTurn();
  return rows;
}

function renderVirtualRow(
  row: VirtualRow,
  contentWidth: number,
  panelDragging: boolean,
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>,
  onEditFromMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>,
  onUndoFromMessage: (messageOrdinal: number) => Promise<void>,
  rewindDisabled: boolean,
  toolLayout: ToolLayoutState,
  minimizedAuxiliaryRows: ReadonlySet<string>,
  onToolGroupOpenChange: (id: string, open: boolean) => void,
  onToolCallOpenChange: (id: string, open: boolean) => void,
  onToolCallRawChange: (id: string, raw: boolean) => void,
  onAuxiliaryMinimizedChange: (id: string, minimized: boolean) => void,
  onInspectAuxiliary: (sessionId: string) => Promise<void>,
): ReactNode {
  switch (row.kind) {
    case "boot-error":
      return (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {row.error}
        </div>
      );
    case "empty":
      return <EmptyState booting={row.booting} />;
    case "turn":
      return (
        <div className="flex min-w-0 flex-col gap-4">
          {row.items.map((item) =>
            renderVirtualTurnItem(
	              item,
	              contentWidth,
	              panelDragging,
              onBranchFromMessage,
              onEditFromMessage,
	              onUndoFromMessage,
	              rewindDisabled,
	              toolLayout,
	              minimizedAuxiliaryRows,
	              onToolGroupOpenChange,
	              onToolCallOpenChange,
	              onToolCallRawChange,
	              onAuxiliaryMinimizedChange,
	              onInspectAuxiliary,
	            ),
	          )}
        </div>
      );
  }
}

function renderVirtualTurnItem(
  item: VirtualTurnItem,
  contentWidth: number,
  panelDragging: boolean,
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>,
  onEditFromMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>,
  onUndoFromMessage: (messageOrdinal: number) => Promise<void>,
  rewindDisabled: boolean,
  toolLayout: ToolLayoutState,
  minimizedAuxiliaryRows: ReadonlySet<string>,
  onToolGroupOpenChange: (id: string, open: boolean) => void,
  onToolCallOpenChange: (id: string, open: boolean) => void,
  onToolCallRawChange: (id: string, raw: boolean) => void,
  onAuxiliaryMinimizedChange: (id: string, minimized: boolean) => void,
  onInspectAuxiliary: (sessionId: string) => Promise<void>,
): ReactNode {
  switch (item.kind) {
    case "message":
      return (
	        <ChatTurn
	          key={item.key}
	          role={item.item.role}
	          content={item.item.content}
	          timestamp={item.item.timestamp}
	          auxiliarySurface={item.item.auxiliarySurface}
	          chatKind={item.item.chatKind}
	          renderKind={item.item.renderKind}
	          xmlKind={item.item.xmlKind}
	          layoutWidth={contentWidth}
	          panelDragging={panelDragging}
          rewindDisabled={rewindDisabled}
          onBranch={
            isNonForkableOverseerContext(item.item)
              ? undefined
              : () => onBranchFromMessage(item.messageOrdinal, item.item.id)
          }
          onEdit={
            item.item.role === "user"
              ? () =>
                  onEditFromMessage(
                    item.messageOrdinal,
                    item.item.id,
                    item.item.content,
                  )
              : undefined
          }
          onUndo={() => onUndoFromMessage(item.messageOrdinal)}
        />
      );
    case "auxiliary":
      return (
        <AuxiliaryBubbleRow
          key={item.key}
          item={item.item}
          minimized={minimizedAuxiliaryRows.has(item.item.id)}
          onMinimizedChange={(minimized) =>
            onAuxiliaryMinimizedChange(item.item.id, minimized)
          }
          onInspectAuxiliary={onInspectAuxiliary}
        />
      );
    case "tool-call-group":
      return (
          <ToolCallGroupRow
          key={item.key}
          calls={item.item.calls}
          open={isToolGroupOpen(item.item, toolLayout)}
          openCalls={toolOpenCallsForGroup(item.item, toolLayout)}
          rawCalls={toolLayout.rawCalls}
          onOpenChange={(open) => onToolGroupOpenChange(item.item.id, open)}
          onCallOpenChange={onToolCallOpenChange}
          onCallRawChange={onToolCallRawChange}
        />
      );
    case "streaming":
      return (
	        <ChatTurn
	          key={item.key}
	          role="assistant"
	          content={item.content}
	          auxiliarySurface={null}
	          renderKind={null}
	          xmlKind={null}
	          layoutWidth={contentWidth}
	          streaming
          panelDragging={panelDragging}
        />
      );
    case "thinking":
      return (
        <div key={item.key}>
          <ThinkingDots />
        </div>
      );
  }
}

function AuxiliaryBubbleRow({
  item,
  minimized,
  onInspectAuxiliary,
  onMinimizedChange,
}: {
  item: AuxiliaryStreamItem;
  minimized: boolean;
  onInspectAuxiliary: (sessionId: string) => Promise<void>;
  onMinimizedChange: (minimized: boolean) => void;
}) {
  const inspectSessionId = auxiliaryInspectSessionId(item);
  const statusClass =
    item.status === "error"
      ? "border-destructive/50 bg-destructive/10 text-destructive"
      : item.status === "running"
        ? "border-amber-400/35 bg-amber-400/10 text-amber-200"
        : "border-amber-400/25 bg-amber-400/5 text-amber-100";

  if (minimized) {
    return (
      <div className="flex justify-end">
        <button
          type="button"
          className={`inline-flex h-8 max-w-full items-center gap-2 rounded-full border px-3 text-xs shadow-sm transition hover:border-amber-300/60 ${statusClass}`}
          onClick={() => onMinimizedChange(false)}
          title={`Show ${item.name}`}
        >
          <Eye className="size-3.5 shrink-0" />
          <span className="font-medium">{item.name}</span>
          <span className="text-muted-foreground">watched</span>
          <ChevronRight className="size-3 shrink-0" />
        </button>
      </div>
    );
  }

  return (
    <section className="max-w-[760px] rounded-xl border border-amber-400/35 bg-amber-400/[0.075] px-4 py-3 text-sm shadow-[0_0_30px_rgba(245,158,11,0.10)]">
      <div className="flex items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-amber-400/35 bg-amber-400/15 text-amber-200">
          <Eye className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-foreground">{item.name}</span>
            <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] uppercase tracking-wide text-muted-foreground">
              {item.status}
            </span>
          </div>
          {item.detail && (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {item.detail}
            </div>
          )}
        </div>
        <button
          type="button"
          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
          onClick={() => onMinimizedChange(true)}
          title={`Minimize ${item.name}`}
        >
          <Minus className="size-3.5" />
        </button>
        {inspectSessionId ? (
          <button
            type="button"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-amber-400/25 bg-amber-400/10 px-2 text-xs font-medium text-amber-100 transition hover:border-amber-300/60 hover:bg-amber-400/15"
            onClick={() => void onInspectAuxiliary(inspectSessionId)}
            title={`Inspect ${item.name} branch`}
          >
            Inspect
            <ChevronRight className="size-3" />
          </button>
        ) : null}
      </div>
      <div className="mt-3 leading-6 text-foreground">{item.summary}</div>
      {item.reason && (
        <div className="mt-2 rounded-md border border-amber-400/15 bg-background/40 px-3 py-2 text-xs leading-5 text-muted-foreground">
          {item.reason}
        </div>
      )}
      <AuxiliaryActionPanel item={item} />
    </section>
  );
}

function auxiliaryInspectSessionId(item: AuxiliaryStreamItem): string | null {
  const result = item.result ?? {};
  return (
    item.branchSessionId ??
    stringFromRecord(result, "auxiliary_session_id") ??
    stringFromRecord(result, "auxiliary_branch_id") ??
    stringFromRecord(result, "branch_session_id") ??
    null
  );
}

function AuxiliaryActionPanel({ item }: { item: AuxiliaryStreamItem }) {
  const rows = auxiliaryActionRows(item);
  const metricLine = auxiliaryMetricLine(item);
  return (
    <div className="mt-3 space-y-2 border-t border-amber-400/15 pt-3">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span className="rounded-md border border-amber-400/15 bg-background/35 px-2 py-1">
          {item.status === "running"
            ? "observing current cycle"
            : "review complete"}
        </span>
        {metricLine ? (
          <span className="rounded-md border border-amber-400/15 bg-background/35 px-2 py-1">
            {metricLine}
          </span>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <div className="inline-flex items-center gap-2 rounded-md border border-amber-400/15 bg-background/35 px-2 py-1 text-xs text-muted-foreground">
          <span className="size-2 rounded-full bg-amber-300" />
          <span>No intervention yet · continue watching</span>
        </div>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => (
            <div
              key={row.key}
              className="overflow-hidden rounded-md border border-amber-400/15 bg-background/40"
            >
              <div className="flex items-center gap-2 border-b border-amber-400/10 px-3 py-1.5 text-xs">
                <span className="text-amber-200">✓</span>
                <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                  {row.title}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {row.meta}
                </span>
              </div>
              {row.body ? (
                <div className="whitespace-pre-wrap break-words px-3 py-2 font-mono text-xs leading-5 text-muted-foreground">
                  {row.body}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function auxiliaryMetricLine(item: AuxiliaryStreamItem): string | null {
  const result = item.result ?? {};
  const parts: string[] = [];
  const eventCount = typeof item.eventCount === "number" ? item.eventCount : null;
  if (eventCount != null && eventCount > 0) parts.push(`${eventCount} events`);
  const interventions = numberFromRecord(result, "applied_interventions");
  const notes = numberFromRecord(result, "applied_notes");
  const goals = numberFromRecord(result, "applied_goals");
  const mutations = numberFromRecord(result, "applied_scaffold_mutations");
  if (interventions) parts.push(`${interventions} interventions`);
  if (notes) parts.push(`${notes} notes`);
  if (goals) parts.push(`${goals} goals`);
  if (mutations) parts.push(`${mutations} scaffold mutations`);
  return parts.length ? parts.join(" · ") : null;
}

function auxiliaryActionRows(item: AuxiliaryStreamItem): AuxiliaryActionRow[] {
  const result = item.result ?? {};
  const rows: AuxiliaryActionRow[] = [];
  rows.push(
    ...rowsFromResultArray(result, "interventions", "intervention"),
    ...rowsFromResultArray(result, "scaffold_mutations", "scaffold"),
    ...rowsFromResultArray(result, "notes", "note"),
    ...rowsFromResultArray(result, "goals", "goal"),
    ...rowsFromResultArray(result, "memories", "memory"),
    ...rowsFromResultArray(result, "auxiliary_calls", "aux call"),
  );
  if (item.error) {
    rows.unshift({
      key: `${item.id}:error`,
      title: "overseer.error",
      meta: "error",
      body: item.error,
    });
  }
  return rows;
}

function rowsFromResultArray(
  result: Record<string, unknown>,
  key: string,
  label: string,
): AuxiliaryActionRow[] {
  const value = result[key];
  if (!Array.isArray(value)) return [];
  return value.map((entry, index) => {
    const record = isPlainRecord(entry) ? entry : {};
    const kind = stringFromRecord(record, "kind");
    const operation = stringFromRecord(record, "operation");
    const scaffold = stringFromRecord(record, "scaffold_id");
    const titleBits = [label, kind ?? operation].filter(Boolean);
    const body =
      stringFromRecord(record, "message") ??
      stringFromRecord(record, "reason") ??
      payloadPreview(record["payload"]) ??
      payloadPreview(entry);
    return {
      key: `${key}:${index}`,
      title: titleBits.join(".") || label,
      meta: scaffold ?? "aux",
      body,
    };
  });
}

function numberFromRecord(
  record: Record<string, unknown>,
  key: string,
): number | null {
  const value = record[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function stringFromRecord(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function payloadPreview(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  try {
    const text = JSON.stringify(value, null, 2);
    return text && text !== "{}" ? text : null;
  } catch {
    return String(value);
  }
}

function cacheRowIdForVirtualRow(row: VirtualRow): string | null {
  if (row.kind !== "turn") return null;
  const first = row.items[0];
  if (!first) return null;
  if (first.kind === "message") return `chat:message:${first.item.id}`;
  if (first.kind === "auxiliary") return `chat:auxiliary:${first.item.id}`;
  if (first.kind === "tool-call-group") {
    const call = first.item.calls[0];
    return call ? `chat:tool_call:${call.id}` : null;
  }
  return null;
}

function isToolLayoutSensitiveRow(row: VirtualRow): boolean {
  return (
    row.kind === "turn" &&
    row.items.some((item) => item.kind === "tool-call-group")
  );
}

function maxScrollTop(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.clientHeight);
}

function clampScrollTop(el: HTMLElement, value: number): number {
  return Math.max(0, Math.min(maxScrollTop(el), value));
}

function writeChatScrollTop(
  el: HTMLElement,
  value: number,
  reason: string,
): number {
  const previous = el.scrollTop;
  const next = clampScrollTop(el, value);
  if (Math.abs(previous - next) >= 1) {
    recordPerfTrace("chatHistory.scrollWrite", Math.abs(next - previous), {
      reason,
      from: Math.round(previous),
      to: Math.round(next),
      max: Math.round(maxScrollTop(el)),
      clientHeight: Math.round(el.clientHeight),
      scrollHeight: Math.round(el.scrollHeight),
    });
  }
  el.scrollTop = next;
  return next;
}

function nearestSnapshotForMessage(
  snapshots: RewindSnapshotMeta[],
  messageOrdinal: number,
): string | number | null {
  if (snapshots.length === 0) return null;
  const sorted = snapshots
    .slice()
    .sort((a, b) => a.message_cycle - b.message_cycle || a.index - b.index);
  let candidate = sorted[0];
  for (const snapshot of sorted) {
    if (snapshot.message_cycle > messageOrdinal) break;
    candidate = snapshot;
  }
  return candidate.id || candidate.index;
}

function estimateRowHeight(
  row: VirtualRow,
  contentWidth: number,
  toolLayout: ToolLayoutState,
  minimizedAuxiliaryRows: ReadonlySet<string>,
): number {
  switch (row.kind) {
    case "empty":
      return 220;
    case "boot-error":
      return 64;
    case "turn":
      return row.items.reduce(
        (height, item, index) =>
          height +
          estimateTurnItemHeight(
            item,
            contentWidth,
            toolLayout,
            minimizedAuxiliaryRows,
          ) +
          (index > 0 ? 16 : 0),
        0,
      );
  }
}

function estimateTurnItemHeight(
  item: VirtualTurnItem,
  contentWidth: number,
  toolLayout: ToolLayoutState,
  minimizedAuxiliaryRows: ReadonlySet<string>,
): number {
  const readableWidth = Math.max(260, contentWidth || 720);

  switch (item.kind) {
    case "thinking":
      return 24;
    case "tool-call-group":
      return estimateToolGroupHeight(item.item, toolLayout);
    case "auxiliary":
      return minimizedAuxiliaryRows.has(item.item.id) ? 36 : 124;
    case "streaming":
      return estimatePlainTextHeight(item.content, readableWidth, {
        minHeight: 24,
        paddingY: 0,
      });
    case "message": {
      const actionRowHeight = estimateActionRowHeight();
      const specialHeight = estimateSpecialChatRenderHeight(
        item.item,
        readableWidth,
        actionRowHeight,
        measurePretextMarkdownHeight,
      );
      if (specialHeight !== null) {
        return specialHeight;
      }
      if (item.item.role === "assistant") {
        const startedAt = performance.now();
        const height = measurePretextMarkdownHeight(item.item.content, readableWidth);
        recordPerfTrace("chatHistory.pretextHeightEstimate", performance.now() - startedAt, {
          width: Math.round(readableWidth),
          chars: item.item.content.length,
          height: Math.round(height),
        });
        return height + actionRowHeight;
      }
      return estimatePlainTextHeight(
        item.item.content,
        Math.min(readableWidth * 0.85, USER_BUBBLE_MAX_WIDTH) -
          USER_BUBBLE_PADDING_X,
        {
          minHeight: 40,
          paddingY: USER_BUBBLE_PADDING_Y,
        },
      ) + actionRowHeight;
    }
  }
}

function isNonForkableOverseerContext(item: ChatMessageStreamItem): boolean {
  return isNonForkableRenderRoute(item);
}

function estimateToolGroupHeight(
  group: ToolCallGroup,
  toolLayout: ToolLayoutState,
): number {
  if (!isToolGroupOpen(group, toolLayout)) return TOOL_GROUP_HEADER_HEIGHT;
  return (
    TOOL_GROUP_HEADER_HEIGHT +
    TOOL_GROUP_BODY_GAP +
    estimateToolGroupNaturalBodyHeight(group.calls, toolLayout)
  );
}

function estimateToolGroupNaturalBodyHeight(
  calls: ToolCallChip[],
  toolLayout: ToolLayoutState,
): number {
  if (calls.length === 0) return 0;
  return calls.reduce(
    (height, call, index) =>
      height + estimateToolCallHeight(call, toolLayout) + (index > 0 ? 4 : 0),
    0,
  );
}

function estimateToolCallHeight(
  call: ToolCallChip,
  toolLayout: ToolLayoutState,
): number {
  if (!isToolCallOpen(call, toolLayout)) return TOOL_CALL_HEADER_HEIGHT;
  if (toolLayout.rawCalls.has(call.id)) return TOOL_CALL_OPEN_RAW_HEIGHT;
  if (isShellToolCall(call)) return TOOL_CALL_OPEN_SHELL_HEIGHT;
  if (isInternalNotesToolCall(call)) return TOOL_CALL_OPEN_NOTE_HEIGHT;
  return TOOL_CALL_HEADER_HEIGHT + TOOL_CALL_OPEN_GENERIC_HEIGHT;
}

function isToolGroupOpen(
  group: ToolCallGroup,
  toolLayout: ToolLayoutState,
): boolean {
  return (
    toolLayout.openGroups.has(group.id) ||
    group.calls.some((call) => call.status === "running")
  );
}

function isToolCallOpen(
  call: ToolCallChip,
  toolLayout: ToolLayoutState,
): boolean {
  return toolLayout.openCalls.has(call.id) || call.status === "running";
}

function toolOpenCallsForGroup(
  group: ToolCallGroup,
  toolLayout: ToolLayoutState,
): ReadonlySet<string> {
  const running = group.calls.filter((call) => call.status === "running");
  if (running.length === 0) return toolLayout.openCalls;
  const next = new Set(toolLayout.openCalls);
  for (const call of running) next.add(call.id);
  return next;
}

function estimateActionRowHeight(): number {
  if (typeof document === "undefined") return ACTION_ROW_MIN_HEIGHT;
  const styles = getComputedStyle(document.documentElement);
  const fontSize = readCssPx(styles, "--lens-font-chat-size", 15);
  return Math.min(44, Math.max(ACTION_ROW_MIN_HEIGHT, fontSize * 1.9));
}

function estimatePlainTextHeight(
  content: string,
  width: number,
  options: { minHeight: number; paddingY: number },
): number {
  const text = content.length > 0 ? content : " ";
  const metrics = getChatTextMetrics();
  const prepared = prepareWithSegments(text, metrics.font, {
    whiteSpace: "pre-wrap",
  });
  const { lineCount } = measureLineStats(prepared, Math.max(1, width));
  return Math.max(
    options.minHeight,
    Math.max(1, lineCount) * metrics.lineHeight + options.paddingY,
  );
}

function getChatTextMetrics(): { font: string; lineHeight: number } {
  if (typeof document === "undefined") {
    return {
      font:
        '400 15px ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      lineHeight: 22,
    };
  }

  const styles = getComputedStyle(document.documentElement);
  const fontSize = readCssPx(styles, "--lens-font-chat-size", 15);
  const family =
    styles.getPropertyValue("--lens-font-ui").trim() ||
    'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  return {
    font: `400 ${fontSize}px ${family}`,
    lineHeight: Math.ceil(fontSize * 1.58),
  };
}

function readCssPx(
  styles: CSSStyleDeclaration,
  name: string,
  fallback: number,
): number {
  const value = Number.parseFloat(styles.getPropertyValue(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

type GroupedChatStreamItem =
  | Exclude<ChatStreamItem, ToolCallChip>
  | {
      id: string;
      kind: "tool_call_group";
      calls: ToolCallChip[];
    };

function groupToolCalls(stream: ChatStreamItem[]): GroupedChatStreamItem[] {
  const out: GroupedChatStreamItem[] = [];
  let group: ToolCallChip[] = [];

  const flush = () => {
    if (group.length === 0) return;
    out.push({
      id: `tool-group-${group[0].id}-${group[group.length - 1].id}`,
      kind: "tool_call_group",
      calls: group,
    });
    group = [];
  };

  for (const item of stream) {
    if (item.kind === "tool_call") {
      group = appendDedupedToolCall(group, item);
    } else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

function appendDedupedToolCall(
  group: ToolCallChip[],
  item: ToolCallChip,
): ToolCallChip[] {
  const key = toolCallRenderKey(item);
  const existingIndex = group.findIndex((call) => toolCallRenderKey(call) === key);
  if (existingIndex < 0) return [...group, item];
  const next = group.slice();
  next[existingIndex] = preferRenderableToolCall(next[existingIndex]!, item);
  return next;
}

function preferRenderableToolCall(
  current: ToolCallChip,
  candidate: ToolCallChip,
): ToolCallChip {
  const currentRank = toolCallStatusRank(current);
  const candidateRank = toolCallStatusRank(candidate);
  if (candidateRank > currentRank) {
    return {
      ...candidate,
      params: hasObjectEntries(candidate.params) ? candidate.params : current.params,
    };
  }
  if (candidateRank < currentRank) return current;
  if (candidate.result != null || candidate.error) return candidate;
  return current;
}

function toolCallStatusRank(call: ToolCallChip): number {
  if (call.status === "error") return 3;
  if (call.status === "done") return 2;
  return 1;
}

function toolCallRenderKey(call: ToolCallChip): string {
  if (call.toolCallId) return `tool-call-id:${call.toolCallId}`;
  if (call.signature) return `signature:${call.signature}`;
  if (call.sequence != null && call.taskId) {
    return `task-sequence:${call.taskId}:${call.sequence}`;
  }
  return `shape:${call.name}:${stableParamsKey(call.params)}`;
}

function stableParamsKey(params: Record<string, unknown>): string {
  try {
    return JSON.stringify(params, Object.keys(params).sort());
  } catch {
    return String(params);
  }
}

function hasObjectEntries(value: Record<string, unknown> | undefined): boolean {
  return value != null && Object.keys(value).length > 0;
}

function isShellToolCall(call: ToolCallChip): boolean {
  const name = call.name.toLowerCase();
  return (
    name.includes("shell") ||
    typeof call.params.command === "string" ||
    typeof call.params.cmd === "string"
  );
}

function isInternalNotesToolCall(call: ToolCallChip): boolean {
  const name = call.name.toLowerCase();
  return name.includes("internal_notes");
}

function EmptyState({ booting }: { booting: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 py-24 text-center">
      <span className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
        New conversation
      </span>
      <p className="text-base text-foreground">
        {booting ? "Booting agent…" : "Send a message to begin."}
      </p>
    </div>
  );
}

// Pre-token thinking indicator. Shows once a turn is in flight but
// nothing has streamed yet — covers the gap between user submit and the
// first token (model latency, tool execution, etc.). Hides as soon as
// `streaming` has content; the streaming row's caret takes over.
function ThinkingDots() {
  return (
    <div className="flex items-center gap-1 text-muted-foreground" aria-label="thinking">
      <Dot delay="0ms" />
      <Dot delay="150ms" />
      <Dot delay="300ms" />
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="size-1.5 animate-bounce rounded-full bg-current"
      style={{ animationDelay: delay }}
    />
  );
}

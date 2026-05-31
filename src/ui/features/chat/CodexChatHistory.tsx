import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { recordPerfTrace } from "@/ui/dev/perfTrace";
import { useChatPort } from "@/stores/session/sessions";
import type { ChatPort } from "@/ports";
import {
  emptyToolLayoutState,
  estimateTurnHeight,
  ESTIMATED_TURN_HEIGHT,
  OVERSCAN_TURNS,
  SCROLL_STICK_THRESHOLD,
  TURN_GAP,
  updateToolLayoutSet,
  visibleRangeForRows,
  WIDTH_EPSILON,
} from "./history/layoutEstimates";
import { MeasuredCodexTurn } from "./history/MeasuredCodexTurn";
import { renderCodexTurn } from "./history/CodexTurnRenderer";
import {
  buildCodexTurns,
  cacheRowIdForTurn,
  nearestSnapshotForMessage,
  turnContainsSpecialBlock,
} from "./history/turnBuilder";
import type {
  AuxiliaryItem,
  HeightEntry,
  ToolLayoutState,
  TurnLayout,
  TurnLayoutRow,
} from "./history/types";
import {
  distanceFromBottomPx,
  elScrollTop,
  writeDistanceFromBottom,
} from "./history/viewport";

type CodexChatHistoryProps = {
  bottomOcclusionPx?: number;
  compact?: boolean;
  topOcclusionPx?: number;
};

type CodexChatHistoryViewProps = CodexChatHistoryProps & {
  chat: ChatPort;
};

export function CodexChatHistory(props: CodexChatHistoryProps) {
  return <CodexChatHistoryView {...props} chat={useChatPort()} />;
}

export function CodexChatHistoryView({
  bottomOcclusionPx = 0,
  chat,
  compact = false,
  topOcclusionPx = 0,
}: CodexChatHistoryViewProps) {
  const {
    bootError,
    chatViewport,
    inFlight,
    readonlyBranchView,
    ready,
    rows: stream,
    streamingText: streaming,
    streamingRowId,
  } = chat;
  const layout = compact
    ? {
        paddingBlock: 16,
        outerClassName: "px-4",
        innerClassName: "lens-chat-column mx-auto w-full min-w-0",
      }
    : {
        paddingBlock: 32,
        outerClassName: "px-6",
        innerClassName: "lens-chat-column mx-auto w-full min-w-0",
      };
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const heightMapRef = useRef(new Map<string, HeightEntry>());
  const layoutRef = useRef<TurnLayout | null>(null);
  const distanceFromBottomRef = useRef(0);
  const stickRef = useRef(true);
  const restoredViewportKeyRef = useRef<string | null>(null);
  const appliedInitialViewportRef = useRef(false);
  const measureFrameRef = useRef<number | null>(null);
  const saveViewportSnapshotRef = useRef<(reason: string) => void>(() => {});
  const scrollFrameRef = useRef<number | null>(null);
  const pendingDistanceRef = useRef(0);
  const [distanceFromBottom, setDistanceFromBottom] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [toolLayout, setToolLayout] = useState<ToolLayoutState>(() =>
    emptyToolLayoutState(),
  );
  const [minimizedAuxiliaryRows, setMinimizedAuxiliaryRows] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const touchedAuxiliaryRowsRef = useRef(new Set<string>());
  const [panelDragging, setPanelDragging] = useState(
    () => document.documentElement.dataset.lensPanelDragActive === "true",
  );

  const normalizedTopOcclusionPx = Math.max(0, Math.ceil(topOcclusionPx));
  const normalizedBottomOcclusionPx = Math.max(0, Math.ceil(bottomOcclusionPx));
  const groupedStream = stream;
  const hasItems = stream.length > 0;
  useEffect(() => {
    const finishedIds = stream
      .filter(
        (item): item is AuxiliaryItem =>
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
  }, [stream]);
  const turns = useMemo(
    () =>
      buildCodexTurns({
        bootError,
        groupedStream,
        hasItems,
        inFlight,
        ready,
        readonlyBranchView,
        streaming,
        streamingRowId,
      }),
    [
      bootError,
      groupedStream,
      hasItems,
      inFlight,
      ready,
      readonlyBranchView,
      streaming,
      streamingRowId,
    ],
  );

  const applySpecialBlockResize = useCallback(
    (id: string, reason: string, update: () => void) => {
      const el = scrollRef.current;
      const distanceBefore = el
        ? distanceFromBottomPx(el)
        : distanceFromBottomRef.current;
      const wasStuck = stickRef.current;
      const layout = layoutRef.current;
      if (layout) {
        for (const row of layout.rows) {
          if (turnContainsSpecialBlock(row.turn, id)) {
            heightMapRef.current.delete(row.turn.key);
          }
        }
      }

      flushSync(() => {
        update();
        setMeasureVersion((version) => version + 1);
      });

      window.requestAnimationFrame(() => {
        const node = scrollRef.current;
        if (!node) return;
        const nextDistance = writeDistanceFromBottom(
          node,
          wasStuck ? 0 : distanceBefore,
          reason,
        );
        distanceFromBottomRef.current = nextDistance;
        pendingDistanceRef.current = nextDistance;
        stickRef.current = nextDistance < SCROLL_STICK_THRESHOLD;
        setDistanceFromBottom((current) =>
          Math.abs(current - nextDistance) < 0.5 ? current : nextDistance,
        );
      });
    },
    [],
  );

  const setToolGroupOpen = useCallback(
    (id: string, open: boolean) => {
      applySpecialBlockResize(id, "codex-tool-group-toggle", () => {
        setToolLayout((previous) =>
          updateToolLayoutSet(previous, "openGroups", id, open),
        );
      });
    },
    [applySpecialBlockResize],
  );

  const setToolCallOpen = useCallback(
    (id: string, open: boolean) => {
      applySpecialBlockResize(id, "codex-tool-call-toggle", () => {
        setToolLayout((previous) =>
          updateToolLayoutSet(previous, "openCalls", id, open),
        );
      });
    },
    [applySpecialBlockResize],
  );

  const setToolCallRaw = useCallback(
    (id: string, raw: boolean) => {
      applySpecialBlockResize(id, "codex-tool-raw-toggle", () => {
        setToolLayout((previous) =>
          updateToolLayoutSet(previous, "rawCalls", id, raw),
        );
      });
    },
    [applySpecialBlockResize],
  );

  const setAuxiliaryMinimized = useCallback(
    (id: string, minimized: boolean) => {
      touchedAuxiliaryRowsRef.current.add(id);
      applySpecialBlockResize(id, "codex-auxiliary-toggle", () => {
        setMinimizedAuxiliaryRows((previous) => {
          if (previous.has(id) === minimized) return previous;
          const next = new Set(previous);
          if (minimized) next.add(id);
          else next.delete(id);
          return next;
        });
      });
    },
    [applySpecialBlockResize],
  );

  const findTargetFromMessage = useCallback(
    async (messageOrdinal: number) => {
      const snapshots = await chat.listRewindSnapshots();
      const target = nearestSnapshotForMessage(snapshots, messageOrdinal);
      if (target == null) {
        throw new Error("No rewind snapshot is available for this turn yet.");
      }
      return { target };
    },
    [chat],
  );

  const undoFromMessage = useCallback(
    async (messageOrdinal: number) => {
      const { target } = await findTargetFromMessage(messageOrdinal);
      await chat.rewindTo(target, {
        context_only: true,
        reason: `Lens undo branch from message ${messageOrdinal}`,
      });
    },
    [chat, findTargetFromMessage],
  );

  const branchFromMessage = useCallback(
    async (messageOrdinal: number, messageId: string) => {
      await chat.branchFromMessage(messageOrdinal, {
        messageId,
        mode: "at",
      });
    },
    [chat],
  );

  const editFromMessage = useCallback(
    async (messageOrdinal: number, messageId: string, content: string) => {
      await chat.editMessage(messageOrdinal, messageId, content);
    },
    [chat],
  );

  const layoutRows = useMemo(() => {
    const startedAt = performance.now();
    const topPadding = layout.paddingBlock + normalizedTopOcclusionPx;
    const bottomPadding = layout.paddingBlock + normalizedBottomOcclusionPx;
    let cursor = topPadding;
    const rows: TurnLayoutRow[] = [];
    for (const turn of turns) {
      const cached = heightMapRef.current.get(turn.key);
      const height =
        cached && Math.abs(cached.width - contentWidth) < WIDTH_EPSILON
          ? cached.height
          : estimateTurnHeight(
              turn,
              contentWidth,
              toolLayout,
              minimizedAuxiliaryRows,
            );
      rows.push({ turn, top: cursor, height });
      cursor += height + TURN_GAP;
    }
    const trailingGap = turns.length > 0 ? TURN_GAP : 0;
    const totalHeight = Math.max(
      viewportHeight,
      cursor - trailingGap + bottomPadding,
    );
    const next = { rows, totalHeight };
    recordPerfTrace("codexChat.layoutRows", performance.now() - startedAt, {
      rows: rows.length,
      totalHeight: Math.round(totalHeight),
      distanceFromBottom: Math.round(distanceFromBottom),
      contentWidth: Math.round(contentWidth),
    });
    return next;
  }, [
    contentWidth,
    distanceFromBottom,
    layout.paddingBlock,
    measureVersion,
    minimizedAuxiliaryRows,
    normalizedBottomOcclusionPx,
    normalizedTopOcclusionPx,
    toolLayout,
    turns,
    viewportHeight,
  ]);

  useEffect(() => {
    layoutRef.current = layoutRows;
  }, [layoutRows]);

  const scrollTop = Math.max(
    0,
    layoutRows.totalHeight - viewportHeight - distanceFromBottom,
  );
  const readableTop = scrollTop + normalizedTopOcclusionPx;
  const readableBottom =
    scrollTop + Math.max(0, viewportHeight - normalizedBottomOcclusionPx);
  const range = useMemo(
    () =>
      visibleRangeForRows({
        rows: layoutRows.rows,
        minY: readableTop,
        maxY: readableBottom,
        overscan: OVERSCAN_TURNS,
      }),
    [layoutRows.rows, readableBottom, readableTop],
  );
  const visibleRows = layoutRows.rows.slice(range.start, range.end);
  const firstVisibleTop = visibleRows[0]?.top ?? 0;
  const lastVisible = visibleRows[visibleRows.length - 1];
  const visibleBottomSpacer = lastVisible
    ? Math.max(0, layoutRows.totalHeight - (lastVisible.top + lastVisible.height))
    : Math.max(0, layoutRows.totalHeight);

  const saveViewportSnapshot = useCallback(
    (reason: string) => {
      const layout = layoutRef.current;
      const el = scrollRef.current;
      if (!layout || !el || layout.rows.length === 0) return;
      const top = el.scrollTop + normalizedTopOcclusionPx;
      const anchor = layout.rows.find((row) => row.top + row.height >= top);
      chat.rememberViewport("chat", {
        anchorRowId: anchor ? cacheRowIdForTurn(anchor.turn) : null,
        anchorSeq: anchor ? layout.rows.indexOf(anchor) + 1 : null,
        offsetPx: anchor ? Math.max(0, top - anchor.top) : 0,
        stickToEnd: stickRef.current,
        before: 96,
        after: 128,
        source: "chat-exit",
        reason,
      });
      recordPerfTrace("codexChat.viewportPersist", 0, { reason });
    },
    [chat, normalizedTopOcclusionPx],
  );

  useEffect(() => {
    saveViewportSnapshotRef.current = saveViewportSnapshot;
  }, [saveViewportSnapshot]);

  const setMeasuredHeight = useCallback(
    (key: string, height: number, width: number) => {
      if (!Number.isFinite(height) || height <= 0) return;
      const roundedHeight = Math.ceil(height);
      const roundedWidth = Math.max(1, Math.round(width));
      const previous = heightMapRef.current.get(key);
      if (
        previous &&
        previous.height === roundedHeight &&
        Math.abs(previous.width - roundedWidth) < WIDTH_EPSILON
      ) {
        return;
      }

      const layout = layoutRef.current;
      const row = layout?.rows.find((candidate) => candidate.turn.key === key);
      const previousHeight = previous?.height ?? row?.height ?? ESTIMATED_TURN_HEIGHT;
      const delta = roundedHeight - previousHeight;
      heightMapRef.current.set(key, {
        height: roundedHeight,
        width: roundedWidth,
      });

      const el = scrollRef.current;
      const wasStuck = stickRef.current;
      const rowIsAboveViewport =
        row && row.top + previousHeight <= elScrollTop(el) + normalizedTopOcclusionPx;

      flushSync(() => {
        setMeasureVersion((version) => version + 1);
      });

      if (wasStuck && el) {
        window.requestAnimationFrame(() => {
          const node = scrollRef.current;
          if (!node) return;
          const nextDistance = writeDistanceFromBottom(
            node,
            0,
            "codex-row-measure-stick-bottom",
          );
          distanceFromBottomRef.current = nextDistance;
          pendingDistanceRef.current = nextDistance;
          stickRef.current = true;
          setDistanceFromBottom((current) =>
            Math.abs(current - nextDistance) < 0.5 ? current : nextDistance,
          );
        });
        return;
      }

      if (!stickRef.current && el && rowIsAboveViewport && Math.abs(delta) >= 1) {
        const nextDistance = writeDistanceFromBottom(
          el,
          distanceFromBottomRef.current,
          "codex-row-measure-anchor",
        );
        distanceFromBottomRef.current = nextDistance;
        pendingDistanceRef.current = nextDistance;
        setDistanceFromBottom((current) =>
          Math.abs(current - nextDistance) < 0.5 ? current : nextDistance,
        );
      }
    },
    [normalizedTopOcclusionPx],
  );

  useEffect(() => {
    return () => {
      if (measureFrameRef.current != null) {
        window.cancelAnimationFrame(measureFrameRef.current);
      }
      if (scrollFrameRef.current != null) {
        window.cancelAnimationFrame(scrollFrameRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const node = scrollRef.current;
      const target = event.target;
      if (!node || !(target instanceof Node)) return;
      if (!node.contains(target)) saveViewportSnapshotRef.current("outside-pointer");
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
    return () => window.removeEventListener("lens-panel-drag-active", onPanelDrag);
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateViewport = () => {
      const nextDistance = distanceFromBottomPx(el);
      distanceFromBottomRef.current = nextDistance;
      pendingDistanceRef.current = nextDistance;
      stickRef.current = nextDistance < SCROLL_STICK_THRESHOLD;
      setDistanceFromBottom((current) =>
        Math.abs(current - nextDistance) < 0.5 ? current : nextDistance,
      );
      setViewportHeight((current) =>
        current === el.clientHeight ? current : el.clientHeight,
      );
      const innerWidth = innerRef.current?.clientWidth ?? 0;
      setContentWidth((current) =>
        Math.abs(current - innerWidth) < WIDTH_EPSILON ? current : innerWidth,
      );
    };

    updateViewport();
    const observer = new ResizeObserver(updateViewport);
    observer.observe(el);
    if (innerRef.current) observer.observe(innerRef.current);
    return () => observer.disconnect();
  }, []);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const nextDistance = distanceFromBottomPx(el);
    distanceFromBottomRef.current = nextDistance;
    pendingDistanceRef.current = nextDistance;
    stickRef.current = nextDistance < SCROLL_STICK_THRESHOLD;
    if (scrollFrameRef.current != null) return;
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      const pending = pendingDistanceRef.current;
      setDistanceFromBottom((current) =>
        Math.abs(current - pending) < 0.5 ? current : pending,
      );
    });
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    const nextDistance = writeDistanceFromBottom(el, 0, "codex-stick-bottom");
    distanceFromBottomRef.current = nextDistance;
    pendingDistanceRef.current = nextDistance;
    setDistanceFromBottom((current) =>
      Math.abs(current - nextDistance) < 0.5 ? current : nextDistance,
    );
  }, [layoutRows.totalHeight, groupedStream, streaming, inFlight]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !chatViewport || layoutRows.rows.length === 0) return;
    if (appliedInitialViewportRef.current) return;
    const restoreKey = JSON.stringify(chatViewport);
    if (inFlight) {
      restoredViewportKeyRef.current = restoreKey;
      return;
    }
    if (restoredViewportKeyRef.current === restoreKey) return;
    restoredViewportKeyRef.current = restoreKey;
    appliedInitialViewportRef.current = true;

    if (chatViewport.stickToEnd) {
      stickRef.current = true;
      const nextDistance = writeDistanceFromBottom(
        el,
        0,
        "codex-restore-stick-bottom",
      );
      distanceFromBottomRef.current = nextDistance;
      pendingDistanceRef.current = nextDistance;
      setDistanceFromBottom(nextDistance);
      return;
    }

    const anchorRowId =
      typeof chatViewport.anchorRowId === "string"
        ? chatViewport.anchorRowId
        : null;
    const anchorSeq =
      typeof chatViewport.anchorSeq === "number" ? chatViewport.anchorSeq : null;
    const offsetPx =
      typeof chatViewport.offsetPx === "number" ? chatViewport.offsetPx : 0;
    const anchor =
      (anchorRowId
        ? layoutRows.rows.find((row) => cacheRowIdForTurn(row.turn) === anchorRowId)
        : null) ??
      (anchorSeq != null ? layoutRows.rows[anchorSeq - 1] : undefined);
    if (!anchor) return;
    stickRef.current = false;
    el.scrollTop = Math.max(0, anchor.top + offsetPx - normalizedTopOcclusionPx);
    const nextDistance = distanceFromBottomPx(el);
    distanceFromBottomRef.current = nextDistance;
    pendingDistanceRef.current = nextDistance;
    setDistanceFromBottom(nextDistance);
  }, [chatViewport, inFlight, layoutRows.rows, normalizedTopOcclusionPx]);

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
          style={{ height: layoutRows.totalHeight }}
        >
          <div
            className="relative"
            style={{ height: layoutRows.totalHeight }}
          >
            {visibleRows.length > 0 ? (
              <div
                className="absolute inset-x-0 flex min-w-0 flex-col"
                style={{ top: firstVisibleTop, gap: TURN_GAP }}
              >
                {visibleRows.map((row) => (
                  <MeasuredCodexTurn
                    key={row.turn.key}
                    contentWidth={contentWidth}
                    row={row}
                    onMeasuredHeight={setMeasuredHeight}
                  >
                    {renderCodexTurn({
                      contentWidth,
                      minimizedAuxiliaryRows,
                      onAuxiliaryMinimizedChange: setAuxiliaryMinimized,
                      onBranchFromMessage: branchFromMessage,
                      onEditFromMessage: editFromMessage,
                      onToolCallOpenChange: setToolCallOpen,
                      onToolCallRawChange: setToolCallRaw,
                      onToolGroupOpenChange: setToolGroupOpen,
                      onUndoFromMessage: undoFromMessage,
                      onInspectAuxiliary: chat.selectSession,
                      panelDragging,
                      rewindDisabled: inFlight,
                      toolLayout,
                      turn: row.turn,
                    })}
                  </MeasuredCodexTurn>
                ))}
              </div>
            ) : null}
            {visibleBottomSpacer > 0 ? (
              <div aria-hidden="true" style={{ height: visibleBottomSpacer }} />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

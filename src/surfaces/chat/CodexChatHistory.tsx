import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { ChevronRight, Eye, Minus } from "lucide-react";
import { prepareWithSegments, measureLineStats } from "@chenglou/pretext";
import { measurePretextMarkdownHeight } from "@/components/PretextMarkdown";
import { recordPerfTrace } from "@/dev/perfTrace";
import type { ChatStreamItem, ToolCallChip } from "@/lib/types";
import type { RewindSnapshotMeta } from "@/lib/ipc";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { ChatTurn } from "./ChatTurn";
import { ToolCallGroupRow } from "./ToolCallGroupRow";
import {
  estimateSpecialChatRenderHeight,
  isNonForkableRenderRoute,
} from "./rendering/chatRenderRegistry";

const ESTIMATED_TURN_HEIGHT = 280;
const TURN_GAP = 24;
const OVERSCAN_TURNS = 4;
const SCROLL_STICK_THRESHOLD = 64;
const WIDTH_EPSILON = 2;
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

export function CodexChatHistory({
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
  const groupedStream = useMemo(() => groupToolCalls(stream), [stream]);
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
      }),
    [
      bootError,
      groupedStream,
      hasItems,
      inFlight,
      ready,
      readonlyBranchView,
      streaming,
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
      const snapshots = await actions.listRewindSnapshots();
      const target = nearestSnapshotForMessage(snapshots, messageOrdinal);
      if (target == null) {
        throw new Error("No rewind snapshot is available for this turn yet.");
      }
      return { target };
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
      actions.rememberSurfaceViewport("chat", {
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
    [actions, normalizedTopOcclusionPx],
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
      const rowIsAboveViewport =
        row && row.top + previousHeight <= elScrollTop(el) + normalizedTopOcclusionPx;

      flushSync(() => {
        setMeasureVersion((version) => version + 1);
      });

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
                      onInspectAuxiliary: actions.selectSession,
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

function MeasuredCodexTurn({
  children,
  contentWidth,
  onMeasuredHeight,
  row,
}: {
  children: ReactNode;
  contentWidth: number;
  onMeasuredHeight: (key: string, height: number, width: number) => void;
  row: TurnLayoutRow;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    let frameId: number | null = null;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      onMeasuredHeight(row.turn.key, rect.height, rect.width);
    };
    const schedule = () => {
      if (frameId != null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        measure();
      });
    };
    measure();
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    return () => {
      if (frameId != null) window.cancelAnimationFrame(frameId);
      observer.disconnect();
    };
  }, [contentWidth, onMeasuredHeight, row.turn.key]);
  return (
    <div
      ref={ref}
      className="min-w-0"
      data-turn-key={row.turn.key}
    >
      {children}
    </div>
  );
}

function renderCodexTurn({
  contentWidth,
  minimizedAuxiliaryRows,
  onAuxiliaryMinimizedChange,
  onBranchFromMessage,
  onEditFromMessage,
  onToolCallOpenChange,
  onToolCallRawChange,
  onToolGroupOpenChange,
  onUndoFromMessage,
  onInspectAuxiliary,
  panelDragging,
  rewindDisabled,
  toolLayout,
  turn,
}: {
  contentWidth: number;
  minimizedAuxiliaryRows: ReadonlySet<string>;
  onAuxiliaryMinimizedChange: (id: string, minimized: boolean) => void;
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>;
  onEditFromMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>;
  onToolCallOpenChange: (id: string, open: boolean) => void;
  onToolCallRawChange: (id: string, raw: boolean) => void;
  onToolGroupOpenChange: (id: string, open: boolean) => void;
  onUndoFromMessage: (messageOrdinal: number) => Promise<void>;
  onInspectAuxiliary: (sessionId: string) => Promise<void>;
  panelDragging: boolean;
  rewindDisabled: boolean;
  toolLayout: ToolLayoutState;
  turn: CodexTurn;
}) {
  if (turn.kind === "boot-error") {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
        {turn.error}
      </div>
    );
  }
  if (turn.kind === "empty") return <EmptyState booting={turn.booting} />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {turn.items.map((item) => {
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
          case "thinking":
            return <ThinkingDots key={item.key} />;
        }
      })}
    </div>
  );
}

type GroupedChatStreamItem =
  | Exclude<ChatStreamItem, ToolCallChip>
  | {
      id: string;
      kind: "tool_call_group";
      calls: ToolCallChip[];
    };

type MessageItem = Extract<ChatStreamItem, { kind: "message" }>;
type AuxiliaryItem = Extract<ChatStreamItem, { kind: "auxiliary" }>;
type ToolGroupItem = Extract<GroupedChatStreamItem, { kind: "tool_call_group" }>;

type CodexTurn =
  | { key: string; kind: "boot-error"; error: string }
  | { key: string; kind: "empty"; booting: boolean }
  | { key: string; kind: "turn"; items: CodexTurnItem[] };

type CodexTurnItem =
  | { key: string; kind: "message"; item: MessageItem; messageOrdinal: number }
  | { key: string; kind: "auxiliary"; item: AuxiliaryItem }
  | { key: string; kind: "tool-call-group"; item: ToolGroupItem }
  | { key: string; kind: "streaming"; content: string }
  | { key: string; kind: "thinking" };

type TurnLayoutRow = {
  turn: CodexTurn;
  top: number;
  height: number;
};

type TurnLayout = {
  rows: TurnLayoutRow[];
  totalHeight: number;
};

type HeightEntry = {
  height: number;
  width: number;
};

type ToolLayoutKey = "openGroups" | "openCalls" | "rawCalls";

type ToolLayoutState = {
  openGroups: ReadonlySet<string>;
  openCalls: ReadonlySet<string>;
  rawCalls: ReadonlySet<string>;
};

function buildCodexTurns({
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
}): CodexTurn[] {
  const turns: CodexTurn[] = [];
  let turnItems: CodexTurnItem[] = [];
  let messageOrdinal = 0;

  const flush = () => {
    if (turnItems.length === 0) return;
    const first = turnItems[0]!;
    const last = turnItems[turnItems.length - 1]!;
    turns.push({
      key: `codex-turn-${first.key}-${last.key}`,
      kind: "turn",
      items: turnItems,
    });
    turnItems = [];
  };

  if (bootError) {
    turns.push({ key: "boot-error", kind: "boot-error", error: bootError });
  }
  if (!bootError && !readonlyBranchView && !hasItems && !inFlight) {
    turns.push({ key: "empty", kind: "empty", booting: !ready });
  }

  for (const item of groupedStream) {
    if (item.kind === "message") {
      flush();
      messageOrdinal += 1;
      turnItems.push({
        key: item.id,
        kind: "message",
        item,
        messageOrdinal,
      });
      continue;
    }
    if (item.kind === "tool_call_group") {
      turnItems.push({
        key: item.id,
        kind: "tool-call-group",
        item,
      });
      continue;
    }
    turnItems.push({
      key: item.id,
      kind: "auxiliary",
      item,
    });
  }

  if (streaming) {
    flush();
    turnItems.push({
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
    turnItems.push({ key: "thinking", kind: "thinking" });
  }
  flush();
  return turns;
}

function visibleRangeForRows({
  maxY,
  minY,
  overscan,
  rows,
}: {
  maxY: number;
  minY: number;
  overscan: number;
  rows: TurnLayoutRow[];
}): { start: number; end: number } {
  if (rows.length === 0) return { start: 0, end: 0 };
  let start = 0;
  while (start < rows.length && rows[start]!.top + rows[start]!.height < minY) {
    start += 1;
  }
  let end = start;
  while (end < rows.length && rows[end]!.top <= maxY) {
    end += 1;
  }
  return {
    start: Math.max(0, start - overscan),
    end: Math.min(rows.length, end + overscan),
  };
}

function estimateTurnHeight(
  turn: CodexTurn,
  contentWidth: number,
  toolLayout: ToolLayoutState,
  minimizedAuxiliaryRows: ReadonlySet<string>,
): number {
  if (turn.kind === "empty") return 220;
  if (turn.kind === "boot-error") return 64;
  const width = Math.max(260, contentWidth || 720);
  if (turn.items.length === 0) return ESTIMATED_TURN_HEIGHT;
  return turn.items.reduce(
    (height, item, index) =>
      height +
      estimateTurnItemHeight(item, width, toolLayout, minimizedAuxiliaryRows) +
      (index > 0 ? 16 : 0),
    0,
  );
}

function estimateTurnItemHeight(
  item: CodexTurnItem,
  contentWidth: number,
  toolLayout: ToolLayoutState,
  minimizedAuxiliaryRows: ReadonlySet<string>,
): number {
  switch (item.kind) {
    case "thinking":
      return 24;
    case "tool-call-group":
      return estimateToolGroupHeight(item.item, toolLayout);
    case "auxiliary":
      return minimizedAuxiliaryRows.has(item.item.id) ? 36 : 124;
    case "streaming":
      return estimatePlainTextHeight(item.content, contentWidth, {
        minHeight: 24,
        paddingY: 0,
      });
    case "message":
      const specialHeight = estimateSpecialChatRenderHeight(
        item.item,
        contentWidth,
        estimateActionRowHeight(),
        measurePretextMarkdownHeight,
      );
      if (specialHeight !== null) {
        return specialHeight;
      }
      if (item.item.role === "assistant") {
        return measurePretextMarkdownHeight(item.item.content, contentWidth) +
          estimateActionRowHeight();
      }
      return (
        estimatePlainTextHeight(
          item.item.content,
          Math.min(contentWidth * 0.85, USER_BUBBLE_MAX_WIDTH) -
            USER_BUBBLE_PADDING_X,
          {
            minHeight: 40,
            paddingY: USER_BUBBLE_PADDING_Y,
          },
        ) + estimateActionRowHeight()
      );
  }
}

function isNonForkableOverseerContext(item: MessageItem): boolean {
  return isNonForkableRenderRoute(item);
}

function estimateToolGroupHeight(
  group: ToolGroupItem,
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

function isToolGroupOpen(
  group: ToolGroupItem,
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
  group: ToolGroupItem,
  toolLayout: ToolLayoutState,
): ReadonlySet<string> {
  const running = group.calls.filter((call) => call.status === "running");
  if (running.length === 0) return toolLayout.openCalls;
  const next = new Set(toolLayout.openCalls);
  for (const call of running) next.add(call.id);
  return next;
}

function groupToolCalls(stream: ChatStreamItem[]): GroupedChatStreamItem[] {
  const out: GroupedChatStreamItem[] = [];
  let group: ToolCallChip[] = [];
  const flush = () => {
    if (group.length === 0) return;
    out.push({
      id: `tool-group-${group[0]!.id}-${group[group.length - 1]!.id}`,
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
  const index = group.findIndex((call) => toolCallRenderKey(call) === key);
  if (index < 0) return [...group, item];
  const next = group.slice();
  next[index] = preferRenderableToolCall(next[index]!, item);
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
  return call.name.toLowerCase().includes("internal_notes");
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

function cacheRowIdForTurn(turn: CodexTurn): string | null {
  if (turn.kind !== "turn") return null;
  const first = turn.items[0];
  if (!first) return null;
  if (first.kind === "message") return `chat:message:${first.item.id}`;
  if (first.kind === "auxiliary") return `chat:auxiliary:${first.item.id}`;
  if (first.kind === "tool-call-group") {
    const call = first.item.calls[0];
    return call ? `chat:tool_call:${call.id}` : null;
  }
  return null;
}

function turnContainsSpecialBlock(turn: CodexTurn, id: string): boolean {
  if (turn.kind !== "turn") return false;
  return turn.items.some((item) => {
    if (item.kind === "auxiliary") return item.item.id === id;
    if (item.kind !== "tool-call-group") return false;
    return (
      item.item.id === id ||
      item.item.calls.some((call) => call.id === id)
    );
  });
}

function distanceFromBottomPx(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

function writeDistanceFromBottom(
  el: HTMLElement,
  distance: number,
  reason: string,
): number {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  const nextDistance = Math.max(0, Math.min(max, distance));
  const nextScrollTop = max - nextDistance;
  if (Math.abs(el.scrollTop - nextScrollTop) >= 1) {
    recordPerfTrace("codexChat.scrollWrite", Math.abs(el.scrollTop - nextScrollTop), {
      reason,
      distance: Math.round(nextDistance),
      max: Math.round(max),
    });
  }
  el.scrollTop = nextScrollTop;
  return nextDistance;
}

function elScrollTop(el: HTMLElement | null): number {
  return el?.scrollTop ?? 0;
}

function EmptyState({ booting }: { booting: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 py-24 text-center">
      <span className="text-[10px] uppercase tracking-[0.2em] text-muted-foreground">
        New conversation
      </span>
      <p className="text-base text-foreground">
        {booting ? "Booting agent..." : "Send a message to begin."}
      </p>
    </div>
  );
}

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

function AuxiliaryBubbleRow({
  item,
  minimized,
  onInspectAuxiliary,
  onMinimizedChange,
}: {
  item: AuxiliaryItem;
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
          {item.detail ? (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {item.detail}
            </div>
          ) : null}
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
      {item.reason ? (
        <div className="mt-2 rounded-md border border-amber-400/15 bg-background/40 px-3 py-2 text-xs leading-5 text-muted-foreground">
          {item.reason}
        </div>
      ) : null}
    </section>
  );
}

function auxiliaryInspectSessionId(item: AuxiliaryItem): string | null {
  const result = item.result ?? {};
  return (
    item.branchSessionId ??
    stringFromRecord(result, "auxiliary_session_id") ??
    stringFromRecord(result, "auxiliary_branch_id") ??
    stringFromRecord(result, "branch_session_id") ??
    null
  );
}

function stringFromRecord(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : null;
}

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import type { ChatStreamItem, ToolCallChip } from "@/lib/types";
import type { RewindSnapshotMeta } from "@/lib/ipc";
import { recordPerfTrace } from "@/dev/perfTrace";
import { measurePretextMarkdownHeight } from "@/components/PretextMarkdown";
import { measureLineStats, prepareWithSegments } from "@chenglou/pretext";
import { ChatTurn } from "./ChatTurn";
import { ToolCallGroupRow } from "./ToolCallGroupRow";

const OVERSCAN_PX = 720;
const HEIGHT_WIDTH_EPSILON = 2;
const USER_BUBBLE_MAX_WIDTH = 672;
const USER_BUBBLE_PADDING_X = 32;
const USER_BUBBLE_PADDING_Y = 16;

// Scrollable chat transcript. Sticks to the bottom only when the user
// is already at (or near) the bottom — if they scrolled up to read,
// don't yank the viewport back down on every streamed token.
//
export function ChatHistory({ compact = false }: { compact?: boolean }) {
  const { stream, streaming, inFlight, bootError, ready, actions } =
    useWorkspace();
  const hasItems = stream.length > 0;
  const groupedStream = useMemo(() => groupToolCalls(stream), [stream]);
  const layout = compact
    ? {
        gap: 16,
        paddingBlock: 16,
        outerClassName: "px-4",
        innerClassName: "mx-auto w-full min-w-0 max-w-3xl",
      }
    : {
        gap: 24,
        paddingBlock: 32,
        outerClassName: "px-6",
        innerClassName: "mx-auto w-full min-w-0 max-w-3xl",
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
  const heightsRef = useRef(new Map<string, HeightCacheEntry>());
  const measureFrameRef = useRef<number | null>(null);
  const resizeInvalidationFrameRef = useRef<number | null>(null);
  const resizedSinceScrollRef = useRef(false);
  const lastScrollTopRef = useRef(0);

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
    stickRef.current =
      el.scrollHeight - nextScrollTop - el.clientHeight < threshold;
    if (scrollingUp && resizedSinceScrollRef.current) {
      // A width change invalidates rows that are currently virtualized
      // away. When the user scrolls back through history, advance the
      // epoch once more so newly-mounted rows recompute wrapping/overflow
      // instead of trusting a pre-resize subtree.
      resizedSinceScrollRef.current = false;
      scheduleLayoutInvalidation("scroll-after-resize");
    }
    setScrollTop((previous) =>
      Math.abs(previous - nextScrollTop) < 0.5 ? previous : nextScrollTop,
    );
  };

  const items = useMemo(
    () =>
      buildVirtualRows({
        bootError,
        groupedStream,
        hasItems,
        inFlight,
        ready,
        streaming,
      }),
    [bootError, groupedStream, hasItems, inFlight, ready, streaming],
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
    let y = layout.paddingBlock;
    const rows: VirtualLayoutRow[] = [];
    for (const item of items) {
      const cached = heightsRef.current.get(item.key);
      const height =
        cached && Math.abs(cached.width - contentWidth) < HEIGHT_WIDTH_EPSILON
          ? cached.height
          : estimateRowHeight(item, contentWidth);
      rows.push({ item, top: y, height });
      y += height + layout.gap;
    }
    const trailingGap = items.length > 0 ? layout.gap : 0;
    const nextLayout = {
      rows,
      totalHeight: Math.max(
        viewportHeight,
        y - trailingGap + layout.paddingBlock,
      ),
    };
    recordPerfTrace("chatHistory.layoutRows", performance.now() - startedAt, {
      rows: rows.length,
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
    viewportHeight,
  ]);

  const visibleRows = useMemo(() => {
    const minY = Math.max(0, scrollTop - OVERSCAN_PX);
    const maxY = scrollTop + viewportHeight + OVERSCAN_PX;
    return layoutRows.rows.filter(
      (row) => row.top + row.height >= minY && row.top <= maxY,
    );
  }, [layoutRows.rows, scrollTop, viewportHeight]);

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
      heightsRef.current.set(key, {
        height: roundedHeight,
        width: roundedWidth,
      });
      if (measureFrameRef.current != null) return;
      measureFrameRef.current = window.requestAnimationFrame(() => {
        measureFrameRef.current = null;
        setMeasureVersion((version) => version + 1);
      });
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (measureFrameRef.current != null) {
        window.cancelAnimationFrame(measureFrameRef.current);
      }
      if (resizeInvalidationFrameRef.current != null) {
        window.cancelAnimationFrame(resizeInvalidationFrameRef.current);
      }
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
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    setScrollTop(el.scrollTop);
  }, [layoutRows.totalHeight, groupedStream, streaming, inFlight]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const updateViewport = () => {
      setViewportHeight((previous) =>
        previous === el.clientHeight ? previous : el.clientHeight,
      );
      lastScrollTopRef.current = el.scrollTop;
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

  // First mount: snap to the bottom of any restored history.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      setScrollTop(el.scrollTop);
    }
  }, []);

  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
    >
      <div className={layout.outerClassName}>
        <div
          ref={innerRef}
          className={layout.innerClassName}
          style={{ height: layoutRows.totalHeight, position: "relative" }}
        >
          {visibleRows.map((row) => (
            <MeasuredVirtualRow
              key={`${row.item.key}:${layoutEpoch}`}
              contentWidth={contentWidth}
              layoutEpoch={layoutEpoch}
              row={row}
              onMeasuredHeight={setMeasuredHeight}
            >
              {renderVirtualRow(
                row.item,
                panelDragging,
                branchFromMessage,
                editFromMessage,
                undoFromMessage,
                inFlight,
              )}
            </MeasuredVirtualRow>
          ))}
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

type ChatMessageStreamItem = Exclude<ChatStreamItem, ToolCallChip>;
type ToolCallGroup = Extract<GroupedChatStreamItem, { kind: "tool_call_group" }>;

type VirtualTurnItem =
  | {
      key: string;
      kind: "message";
      item: ChatMessageStreamItem;
      messageOrdinal: number;
    }
  | { key: string; kind: "tool-call-group"; item: ToolCallGroup }
  | { key: string; kind: "streaming"; content: string }
  | { key: string; kind: "thinking" };

type VirtualLayoutRow = {
  item: VirtualRow;
  top: number;
  height: number;
};

type HeightCacheEntry = {
  height: number;
  width: number;
};

function MeasuredVirtualRow({
  children,
  contentWidth,
  layoutEpoch,
  onMeasuredHeight,
  row,
}: {
  children: ReactNode;
  contentWidth: number;
  layoutEpoch: number;
  onMeasuredHeight: (key: string, height: number, width: number) => void;
  row: VirtualLayoutRow;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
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
  }, [contentWidth, layoutEpoch, onMeasuredHeight, row.item.key]);

  return (
    <div
      ref={ref}
      className="absolute left-0 right-0 min-w-0"
      style={{ transform: `translateY(${row.top}px)` }}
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
  streaming,
}: {
  bootError: string | null;
  groupedStream: GroupedChatStreamItem[];
  hasItems: boolean;
  inFlight: boolean;
  ready: boolean;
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
  if (!bootError && !hasItems && !inFlight) {
    rows.push({ key: "empty", kind: "empty", booting: !ready });
  }
  for (const item of groupedStream) {
    if (item.kind === "tool_call_group") {
      pushStandaloneItem({ key: item.id, kind: "tool-call-group", item });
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
  if (inFlight && !streaming) {
    pushStandaloneItem({ key: "thinking", kind: "thinking" });
  }
  flushTurn();
  return rows;
}

function renderVirtualRow(
  row: VirtualRow,
  panelDragging: boolean,
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>,
  onEditFromMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>,
  onUndoFromMessage: (messageOrdinal: number) => Promise<void>,
  rewindDisabled: boolean,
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
              panelDragging,
              onBranchFromMessage,
              onEditFromMessage,
              onUndoFromMessage,
              rewindDisabled,
            ),
          )}
        </div>
      );
  }
}

function renderVirtualTurnItem(
  item: VirtualTurnItem,
  panelDragging: boolean,
  onBranchFromMessage: (messageOrdinal: number, messageId: string) => Promise<void>,
  onEditFromMessage: (
    messageOrdinal: number,
    messageId: string,
    content: string,
  ) => Promise<void>,
  onUndoFromMessage: (messageOrdinal: number) => Promise<void>,
  rewindDisabled: boolean,
): ReactNode {
  switch (item.kind) {
    case "message":
      return (
        <ChatTurn
          key={item.key}
          role={item.item.role}
          content={item.item.content}
          panelDragging={panelDragging}
          rewindDisabled={rewindDisabled}
          onBranch={() => onBranchFromMessage(item.messageOrdinal, item.item.id)}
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
    case "tool-call-group":
      return <ToolCallGroupRow key={item.key} calls={item.item.calls} />;
    case "streaming":
      return (
        <ChatTurn
          key={item.key}
          role="assistant"
          content={item.content}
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

function estimateRowHeight(row: VirtualRow, contentWidth: number): number {
  switch (row.kind) {
    case "empty":
      return 220;
    case "boot-error":
      return 64;
    case "turn":
      return row.items.reduce(
        (height, item, index) =>
          height +
          estimateTurnItemHeight(item, contentWidth) +
          (index > 0 ? 16 : 0),
        0,
      );
  }
}

function estimateTurnItemHeight(
  item: VirtualTurnItem,
  contentWidth: number,
): number {
  const readableWidth = Math.max(260, contentWidth || 720);

  switch (item.kind) {
    case "thinking":
      return 24;
    case "tool-call-group":
      return 32;
    case "streaming":
      return estimatePlainTextHeight(item.content, readableWidth, {
        minHeight: 24,
        paddingY: 0,
      });
    case "message": {
      if (item.item.role === "assistant") {
        const startedAt = performance.now();
        const height = measurePretextMarkdownHeight(item.item.content, readableWidth);
        recordPerfTrace("chatHistory.pretextHeightEstimate", performance.now() - startedAt, {
          width: Math.round(readableWidth),
          chars: item.item.content.length,
          height: Math.round(height),
        });
        return height;
      }
      return estimatePlainTextHeight(
        item.item.content,
        Math.min(readableWidth * 0.85, USER_BUBBLE_MAX_WIDTH) -
          USER_BUBBLE_PADDING_X,
        {
          minHeight: 40,
          paddingY: USER_BUBBLE_PADDING_Y,
        },
      );
    }
  }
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
      group.push(item);
    } else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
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

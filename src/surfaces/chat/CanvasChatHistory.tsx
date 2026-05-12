import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  Text,
  View,
  createCanvasRoot,
  createSceneDocument,
  type CanvasRoot as PretextCanvasRoot,
} from "react-pretext";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import type { ChatStreamItem, ToolCallChip } from "@/lib/types";
import { measurePretextNaturalWidth, wrapPretextLines } from "@/lib/pretextText";
import { useChatSimulation } from "./chatSimulation";

type CanvasChatRow =
  | {
      kind: "message";
      id: string;
      role: "user" | "assistant" | "system" | "tool";
      content: string;
    }
  | {
      kind: "tool";
      id: string;
      name: string;
      status: ToolCallChip["status"];
      summary: string;
      count: number;
      detail: string;
      calls: ToolCallChip[];
      open: boolean;
    }
  | {
      kind: "streaming";
      id: string;
      content: string;
    }
  | {
      kind: "thinking";
      id: string;
    }
  | {
      kind: "empty";
      id: string;
      label: string;
    };

type Size = {
  width: number;
  height: number;
};

type ScrollbarMetrics = {
  visible: boolean;
  maxScroll: number;
  x: number;
  trackY: number;
  trackHeight: number;
  thumbY: number;
  thumbHeight: number;
  width: number;
};

type CanvasRowItem = {
  key: string;
  data: CanvasChatRow;
  height: number;
};

type CanvasViewportItem = CanvasRowItem & {
  index: number;
  y: number;
};

type CanvasViewport = {
  beforeHeight: number;
  items: CanvasViewportItem[];
  scrollTop: number;
  totalHeight: number;
};

type ScrollAnchor = {
  key: string;
  offset: number;
};

const CHAT_FONT = "16px Inter, ui-sans-serif, system-ui, sans-serif";
const CHAT_MONO_FONT = "13px ui-monospace, SFMono-Regular, Menlo, monospace";
const ROW_GAP = 24;
const SIDE_PAD = 48;
const TOP_PAD = 32;
const BOTTOM_PAD = 172;
const TRANSCRIPT_MAX_WIDTH = 980;
const USER_BUBBLE_MAX = 680;
const USER_BUBBLE_MIN = 96;
const USER_BUBBLE_READABLE_MIN = 220;
const USER_BUBBLE_PADDING_X = 32;
const USER_BUBBLE_PADDING_Y = 16;
const USER_BUBBLE_WIDTH_SLACK = 18;
const USER_BUBBLE_LINE_HEIGHT = 24;
const TOOL_COLLAPSED_HEIGHT = 28;
const SCROLLBAR_WIDTH = 4;
const SCROLLBAR_RIGHT = 8;
const SCROLLBAR_MIN_THUMB = 32;
const CANVAS_OVERSCAN_PX = 6000;
const FULL_RENDER_ROW_LIMIT = 500;

export function CanvasChatHistory({
  bottomOcclusionPx = 0,
  topOcclusionPx = 0,
}: {
  bottomOcclusionPx?: number;
  topOcclusionPx?: number;
}) {
  const workspace = useWorkspace();
  const simulation = useChatSimulation();
  const { stream, streaming, inFlight, bootError, ready } = simulation ?? workspace;
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<PretextCanvasRoot | null>(null);
  const rootSizeRef = useRef<Size | null>(null);
  const rowHeightCacheRef = useRef<Map<string, number>>(new Map());
  const selectionAnchorRef = useRef<{ id: string; offset: number } | null>(null);
  const viewportAnchorRef = useRef<ScrollAnchor | null>(null);
  const previousSizeRef = useRef<Size | null>(null);
  const scrollbarDragRef = useRef<{
    startY: number;
    startScrollTop: number;
    metrics: ScrollbarMetrics;
  } | null>(null);
  const scrollTopRef = useRef(0);
  const stickToEndRef = useRef(true);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const [openToolRows, setOpenToolRows] = useState<Set<string>>(() => new Set());

  const toggleToolRow = useCallback((id: string) => {
    setOpenToolRows((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const rows = useMemo(
    () =>
      buildCanvasRows({
        bootError,
        inFlight,
        openToolRows,
        ready,
        stream,
        streaming,
      }),
    [bootError, inFlight, openToolRows, ready, stream, streaming],
  );

  const rowItems = useMemo(
    () =>
      rows.map((row) => ({
        key: row.id,
        data: row,
        height: measureCanvasRowHeight(
          row,
          transcriptWidth(size.width),
          rowHeightCacheRef.current,
        ) + ROW_GAP,
      })),
    [rows, size.width],
  );

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    if (window.localStorage.getItem("lens.chatSimDebug") !== "1") return;
    console.log(
      "[lens-chat-sim:rows]",
      JSON.stringify(
      rowItems.map((item) => ({
        key: item.key,
        kind: item.data.kind,
        role: item.data.kind === "message" ? item.data.role : "",
        height: item.height,
        preview:
          item.data.kind === "message" || item.data.kind === "streaming"
            ? item.data.content.slice(0, 48)
            : item.data.kind === "tool"
              ? item.data.summary
              : item.data.id,
      })),
      ),
    );
  }, [rowItems]);

  const totalHeight = useMemo(
    () => canvasContentHeight(rowItems, bottomOcclusionPx),
    [bottomOcclusionPx, rowItems],
  );

  const scrollTo = useCallback(
    (value: number, stick: boolean) => {
      const maxScroll = Math.max(0, totalHeight - size.height);
      const next = clamp(value, 0, maxScroll);
      scrollTopRef.current = next;
      stickToEndRef.current = stick || maxScroll - next < 64;
      viewportAnchorRef.current = findScrollAnchor(rowItems, next);
      setScrollTop(next);
    },
    [rowItems, size.height, totalHeight],
  );

  useLayoutEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const update = () => {
      const rect = node.getBoundingClientRect();
      setSize((previous) => {
        const next = {
          width: Math.max(1, Math.floor(rect.width)),
          height: Math.max(1, Math.floor(rect.height)),
        };
        return previous.width === next.width && previous.height === next.height
          ? previous
          : next;
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!stickToEndRef.current) return;
    scrollTo(Math.max(0, totalHeight - size.height), true);
  }, [rows.length, scrollTo, size.height, streaming, totalHeight]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const debugApi = {
      getSelectedText: () => rootRef.current?.getSelectedText() ?? "",
      getState: () => ({
        height: size.height,
        rowCount: rowItems.length,
        scrollTop: scrollTopRef.current,
        totalHeight,
        width: size.width,
      }),
      scrollTo: (value: "top" | "middle" | "bottom" | number) => {
        const maxScroll = Math.max(0, totalHeight - size.height);
        if (value === "top") scrollTo(0, false);
        else if (value === "middle") scrollTo(maxScroll / 2, false);
        else if (value === "bottom") scrollTo(maxScroll, true);
        else scrollTo(value, false);
      },
    };
    (window as unknown as { __lensCanvasChatDebug?: typeof debugApi }).__lensCanvasChatDebug = debugApi;
    return () => {
      const globalWindow = window as unknown as {
        __lensCanvasChatDebug?: typeof debugApi;
      };
      if (globalWindow.__lensCanvasChatDebug === debugApi) {
        delete globalWindow.__lensCanvasChatDebug;
      }
    };
  }, [rowItems.length, scrollTo, size.height, size.width, totalHeight]);

  useLayoutEffect(() => {
    const previousSize = previousSizeRef.current;
    previousSizeRef.current = size;
    if (!previousSize || size.width <= 0 || size.height <= 0) return;
    if (stickToEndRef.current) return;
    if (
      previousSize.width === size.width &&
      previousSize.height === size.height
    ) {
      return;
    }
    const restored = scrollTopForAnchor(rowItems, viewportAnchorRef.current);
    if (restored == null) return;
    const maxScroll = Math.max(0, totalHeight - size.height);
    const next = clamp(restored, 0, maxScroll);
    if (Math.abs(next - scrollTopRef.current) < 1) return;
    scrollTopRef.current = next;
    setScrollTop(next);
  }, [rowItems, size, totalHeight]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.width <= 0 || size.height <= 0) return;
    const currentRootSize = rootSizeRef.current;
    if (
      rootRef.current == null ||
      currentRootSize?.width !== size.width ||
      currentRootSize.height !== size.height
    ) {
      rootRef.current = createCanvasRoot(canvas, {
        width: size.width,
        height: size.height,
        backgroundColor: "#0b0b0b",
      });
      rootSizeRef.current = size;
    }
    const root = rootRef.current;
    root.render(
      renderCanvasChatScene({
        rowItems,
        scrollTop,
        width: size.width,
        height: size.height,
        bottomOcclusionPx,
        topOcclusionPx,
        totalHeight,
        onToggleTool: toggleToolRow,
      }),
    );
  }, [bottomOcclusionPx, rowItems, scrollTop, size.height, size.width, toggleToolRow, topOcclusionPx, totalHeight]);

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    scrollTo(scrollTopRef.current + event.deltaY, false);
  };

  const canvasPoint = (event: ReactPointerEvent<HTMLCanvasElement> | ReactMouseEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  };

  const updateSelectionFromPoint = (
    event: ReactPointerEvent<HTMLCanvasElement>,
    startNewSelection: boolean,
  ) => {
    const root = rootRef.current;
    if (!root) return false;
    const point = canvasPoint(event);
    const hit = root.hitTest(point.x, point.y);
    if (hit?.type !== "text" || !hit.id || hit.textOffset === undefined) {
      if (startNewSelection) {
        selectionAnchorRef.current = null;
        root.setSelection(null);
      }
      return false;
    }
    if (startNewSelection) {
      selectionAnchorRef.current = { id: hit.id, offset: hit.textOffset };
      root.focus(hit.id);
    }
    const anchor = selectionAnchorRef.current;
    if (!anchor) return false;
    root.setSelection({
      anchorId: anchor.id,
      anchorOffset: anchor.offset,
      focusId: hit.id,
      focusOffset: hit.textOffset,
    });
    return true;
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    hostRef.current?.focus();
    const point = canvasPoint(event);
    const scrollbar = scrollbarMetrics({
      width: size.width,
      height: size.height,
      totalHeight,
      scrollTop: scrollTopRef.current,
      topOcclusionPx,
    });
    if (isInsideScrollbar(point, scrollbar)) {
      const startScrollTop = scrollTopForScrollbarPoint(point.y, scrollbar);
      scrollTo(startScrollTop, false);
      scrollbarDragRef.current = {
        startY: point.y,
        startScrollTop,
        metrics: scrollbar,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }

    rootRef.current?.dispatchPointerEvent("pointerdown", event.nativeEvent, point);
    if (updateSelectionFromPoint(event, true)) {
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const point = canvasPoint(event);
    const scrollbarDrag = scrollbarDragRef.current;
    if (scrollbarDrag) {
      const { metrics } = scrollbarDrag;
      const trackScrollable = Math.max(1, metrics.trackHeight - metrics.thumbHeight);
      const scrollRatio = metrics.maxScroll / trackScrollable;
      scrollTo(
        scrollbarDrag.startScrollTop + (point.y - scrollbarDrag.startY) * scrollRatio,
        false,
      );
      event.preventDefault();
      return;
    }
    rootRef.current?.dispatchPointerEvent("pointermove", event.nativeEvent, point);
    if (selectionAnchorRef.current && updateSelectionFromPoint(event, false)) {
      event.preventDefault();
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const wasDraggingScrollbar = scrollbarDragRef.current != null;
    if (!wasDraggingScrollbar) {
      rootRef.current?.dispatchPointerEvent("pointerup", event.nativeEvent, canvasPoint(event));
    }
    selectionAnchorRef.current = null;
    scrollbarDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onPointerCancel = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    selectionAnchorRef.current = null;
    scrollbarDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    rootRef.current?.dispatchPointerEvent("click", event.nativeEvent, canvasPoint(event));
  };

  const onCopy = (event: ReactClipboardEvent<HTMLDivElement>) => {
    const selectedText = rootRef.current?.getSelectedText() ?? "";
    if (!selectedText) return;
    event.clipboardData.setData("text/plain", selectedText);
    event.preventDefault();
  };

  return (
    <div
      ref={hostRef}
      className="min-h-0 min-w-0 flex-1 overflow-hidden"
      onWheel={onWheel}
      onCopy={onCopy}
      role="log"
      aria-label="Canvas chat transcript"
      tabIndex={0}
      style={{ touchAction: "none", outline: "none" }}
    >
      <canvas
        ref={canvasRef}
        className="block size-full"
        onClick={onClick}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerCancel={onPointerCancel}
        onPointerUp={onPointerUp}
        style={{ width: "100%", height: "100%" }}
      />
    </div>
  );
}

function renderCanvasChatScene({
  rowItems,
  scrollTop,
  width,
  height,
  bottomOcclusionPx,
  topOcclusionPx,
  totalHeight,
  onToggleTool,
}: {
  rowItems: CanvasRowItem[];
  scrollTop: number;
  width: number;
  height: number;
  bottomOcclusionPx: number;
  topOcclusionPx: number;
  totalHeight: number;
  onToggleTool: (id: string) => void;
}): ReactNode {
  const viewport = createCanvasViewport(rowItems, {
    scrollTop,
    height,
    bottomOcclusionPx,
    topOcclusionPx,
  });
  const bottomFadeHeight = Math.max(0, bottomOcclusionPx);
  const columnWidth = transcriptWidth(width);
  const columnX = Math.max(SIDE_PAD, (width - columnWidth) / 2);
  const scrollbar = scrollbarMetrics({
    width,
    height,
    totalHeight,
    scrollTop,
    topOcclusionPx,
  });

  return (
    <View
      style={{
        width,
        height,
        overflow: "hidden",
        backgroundColor: "#0b0b0b",
      }}
    >
      <View style={{ width, height: 0 }}>
        {renderPositionedCanvasRows({
          columnX,
          onToggleTool,
          viewport,
          width: columnWidth,
          topOcclusionPx,
        })}
      </View>
      {topOcclusionPx > 0 && (
        <View
          style={{
            width,
            height: topOcclusionPx,
            backgroundColor: "rgba(11, 11, 11, 0.985)",
          }}
        />
      )}
      {bottomFadeHeight > 0 && (
        <View
          style={{
            translateY: height - bottomFadeHeight,
            width,
            height: bottomFadeHeight,
            backgroundColor: "rgba(11, 11, 11, 0.985)",
          }}
        />
      )}
      {scrollbar.visible && (
        <>
          <View
            style={{
              translateX: scrollbar.x,
              translateY: scrollbar.trackY,
              width: scrollbar.width,
              height: scrollbar.trackHeight,
              borderRadius: scrollbar.width / 2,
              backgroundColor: "rgba(255,255,255,0.05)",
            }}
          />
          <View
            style={{
              translateX: scrollbar.x,
              translateY: scrollbar.thumbY,
              width: scrollbar.width,
              height: scrollbar.thumbHeight,
              borderRadius: scrollbar.width / 2,
              backgroundColor: "rgba(255,255,255,0.34)",
            }}
          />
        </>
      )}
    </View>
  );
}

function renderPositionedCanvasRows({
  columnX,
  onToggleTool,
  viewport,
  width,
  topOcclusionPx,
}: {
  columnX: number;
  onToggleTool: (id: string) => void;
  viewport: CanvasViewport;
  width: number;
  topOcclusionPx: number;
}): ReactNode[] {
  let layoutCursorY = 0;
  return viewport.items.map((item) => {
    const screenY = topOcclusionPx - viewport.scrollTop + item.y;
    const translateY = screenY - layoutCursorY;
    layoutCursorY = screenY + item.height;
    return renderCanvasChatRow({
      key: item.key,
      row: item.data,
      width,
      height: item.height,
      translateX: columnX,
      translateY,
      onToggleTool,
    });
  });
}

function renderCanvasChatRow({
  key,
  row,
  width,
  height,
  translateX,
  translateY,
  onToggleTool,
}: {
  key: string;
  row: CanvasChatRow;
  width: number;
  height: number;
  translateX: number;
  translateY: number;
  onToggleTool: (id: string) => void;
}): ReactNode {
  return (
    <View key={key} style={{ width, height, translateX, translateY }}>
      {renderCanvasChatRowBody({ key, row, width, onToggleTool })}
      <View style={{ width, height: ROW_GAP }} />
    </View>
  );
}

function renderCanvasChatRowBody({
  key,
  row,
  width,
  onToggleTool,
}: {
  key: string;
  row: CanvasChatRow;
  width: number;
  onToggleTool: (id: string) => void;
}): ReactNode {
  if (row.kind === "message" && row.role === "user") {
    const metrics = userBubbleMetrics(row.content, width);
    const bubbleX = Math.max(0, width - metrics.bubbleWidth);
    return (
      <View
        style={{
          width,
          height: metrics.bubbleHeight,
        }}
      >
        <View
          style={{
            width,
            height: metrics.bubbleHeight,
            display: "flex",
            flexDirection: "row",
            justifyContent: "flex-end",
          }}
        >
          <View
            style={{
              width: metrics.bubbleWidth,
              height: metrics.bubbleHeight,
              borderRadius: 16,
              backgroundColor: "#242424",
            }}
          />
        </View>
        <Text
          id={`text:${key}:user`}
          cursor="text"
          style={{
            width: metrics.textWidth,
            translateX: bubbleX + USER_BUBBLE_PADDING_X / 2,
            translateY: -metrics.bubbleHeight + USER_BUBBLE_PADDING_Y / 2,
            font: CHAT_FONT,
            color: "#f4f4f4",
            backgroundColor: "rgba(0,0,0,0)",
            lineHeight: USER_BUBBLE_LINE_HEIGHT,
          }}
        >
          {row.content.trim() || row.content}
        </Text>
      </View>
    );
  }

  if (row.kind === "tool") {
    if (!row.open) {
      return (
        <View
          cursor="pointer"
          onClick={(event) => {
            event.stopPropagation();
            onToggleTool(row.id);
          }}
          style={{
            width,
            height: TOOL_COLLAPSED_HEIGHT,
            display: "flex",
            flexDirection: "row",
            alignItems: "center",
          }}
        >
          <Text style={{ font: CHAT_MONO_FONT, color: "#929292", lineHeight: 18 }}>
            › {statusGlyph(row.status)} {row.summary}
          </Text>
        </View>
      );
    }

    return (
      <View
        cursor="pointer"
        onClick={(event) => {
          event.stopPropagation();
          onToggleTool(row.id);
        }}
        style={{
          width,
          paddingTop: 10,
          paddingRight: 12,
          paddingBottom: 10,
          paddingLeft: 12,
          borderColor: "#2c2c2c",
          borderWidth: 1,
          borderRadius: 8,
          backgroundColor: "#151515",
          gap: 6,
        }}
      >
        <View style={{ display: "flex", flexDirection: "row", justifyContent: "space-between", width }}>
          <Text style={{ font: CHAT_MONO_FONT, color: "#dcdcdc", lineHeight: 18 }}>
            {row.open ? "⌄" : "›"} {statusGlyph(row.status)} {row.summary}
          </Text>
          <Text style={{ font: CHAT_MONO_FONT, color: "#8f8f8f", lineHeight: 18 }}>
            {row.open ? "hide" : "view"}
          </Text>
        </View>
        <View style={{ gap: 5 }}>
          {row.calls.slice(0, 8).map((call) => (
            <View key={`${row.id}:call:${toolCallRenderKey(call)}`} style={{ borderColor: "#2b2b2b", borderWidth: 1, borderRadius: 5, padding: 7, backgroundColor: "#101010" }}>
              <Text style={{ font: CHAT_MONO_FONT, color: "#d8d8d8", lineHeight: 18 }}>
                {statusGlyph(call.status)} {call.name} scaffold_result
              </Text>
              <Text style={{ font: CHAT_FONT, color: "#a5a5a5", lineHeight: 18 }}>
                {summarizeTool(call)}
              </Text>
            </View>
          ))}
        </View>
      </View>
    );
  }

  if (row.kind === "thinking") {
    return (
      <View style={{ width, height: 32 }}>
        <Text style={{ font: "22px Inter, sans-serif", color: "#8a8a8a" }}>
          ...
        </Text>
      </View>
    );
  }

  if (row.kind === "empty") {
    return (
      <View
        style={{
          width,
          height: 44,
          display: "flex",
          flexDirection: "row",
          justifyContent: "center",
        }}
      >
        <Text style={{ font: CHAT_FONT, color: "#8a8a8a", lineHeight: 24 }}>
          {row.label}
        </Text>
      </View>
    );
  }

  const assistantTextWidth = assistantTextWidthFor(width);
  return (
    <View
      style={{
        width,
        gap: 10,
      }}
    >
      {paragraphs(row.content).map((paragraph, index) => (
        <Text
          id={`text:${key}:p:${index}`}
          key={`${key}:p:${index}`}
          cursor="text"
          style={{
            width: assistantTextWidth,
            font: CHAT_FONT,
            color: "#f4f4f4",
            backgroundColor: "rgba(0,0,0,0)",
            lineHeight: 25,
          }}
        >
          {paragraph}
        </Text>
      ))}
    </View>
  );
}

function buildCanvasRows({
  bootError,
  inFlight,
  openToolRows,
  ready,
  stream,
  streaming,
}: {
  bootError: string | null;
  inFlight: boolean;
  openToolRows: ReadonlySet<string>;
  ready: boolean;
  stream: ChatStreamItem[];
  streaming: string;
}): CanvasChatRow[] {
  if (bootError) {
    return [{ kind: "empty", id: "boot-error", label: bootError }];
  }
  if (!ready && stream.length === 0 && !streaming) {
    return [{ kind: "empty", id: "booting", label: "Booting Lens..." }];
  }

  const rows: CanvasChatRow[] = [];
  let pendingTools: ToolCallChip[] = [];

  const flushTools = () => {
    if (pendingTools.length === 0) return;
    const calls = [...pendingTools].sort(compareToolCalls);
    const summary = summarizeTools(calls);
    const id = `tool-group:${calls.map(toolCallRenderKey).join(":")}`;
    rows.push({
      kind: "tool",
      id,
      name: summary.name,
      status: summary.status,
      summary: summary.label,
      detail: summary.detail,
      count: calls.length,
      calls,
      open: openToolRows.has(id),
    });
    pendingTools = [];
  };

  stream.forEach((item, index) => {
    if (item.kind === "tool_call") {
      pendingTools = appendDedupedToolCall(pendingTools, item);
      return;
    }
    flushTools();
    if (!hasRenderableContent(item.content)) return;
    rows.push({
      kind: "message",
      id: messageRowId(item, index),
      role: item.role,
      content: item.content,
    });
  });
  flushTools();

  if (streaming) {
    rows.push({ kind: "streaming", id: "streaming", content: streaming });
  } else if (inFlight && rows[rows.length - 1]?.kind !== "tool") {
    rows.push({ kind: "thinking", id: "thinking" });
  }
  if (rows.length === 0) {
    rows.push({ kind: "empty", id: "empty", label: "No messages yet." });
  }
  return rows;
}

function messageRowId(item: Extract<ChatStreamItem, { kind: "message" }>, index: number): string {
  return `msg:${item.id || `${item.timestamp}:${item.role}:${index}`}`;
}

function userBubbleMetrics(content: string, contentWidth: number): {
  bubbleWidth: number;
  textWidth: number;
  bubbleHeight: number;
} {
  const trimmed = content.trim();
  const maxBubbleWidth = Math.max(
    USER_BUBBLE_MIN,
    Math.min(USER_BUBBLE_MAX, contentWidth * 0.85),
  );
  const hasMultipleWords = /\s/.test(trimmed);
  const minBubbleWidth = Math.min(
    maxBubbleWidth,
    hasMultipleWords ? USER_BUBBLE_READABLE_MIN : USER_BUBBLE_MIN,
  );
  const naturalTextWidth = measurePretextNaturalWidth(trimmed || content, CHAT_FONT);
  const bubbleWidth = Math.max(
    minBubbleWidth,
    Math.min(
      maxBubbleWidth,
      Math.ceil(naturalTextWidth) + USER_BUBBLE_PADDING_X + USER_BUBBLE_WIDTH_SLACK,
    ),
  );
  const textWidth = Math.max(1, bubbleWidth - USER_BUBBLE_PADDING_X);
  const lines = wrapPretextLines(trimmed || content, {
    width: textWidth,
    font: CHAT_FONT,
    lineHeight: USER_BUBBLE_LINE_HEIGHT,
    letterSpacing: 0,
    whiteSpace: "normal",
    wordBreak: "normal",
  });
  const bubbleHeight = Math.max(
    40,
    lines.length * USER_BUBBLE_LINE_HEIGHT + USER_BUBBLE_PADDING_Y,
  );
  return {
    bubbleWidth,
    textWidth,
    bubbleHeight,
  };
}

function measureCanvasRowHeight(
  row: CanvasChatRow,
  contentWidth: number,
  cache: Map<string, number>,
): number {
  if (row.kind === "tool" && !row.open) return TOOL_COLLAPSED_HEIGHT;
  if (row.kind === "message" && row.role === "user") {
    return userBubbleMetrics(row.content, contentWidth).bubbleHeight;
  }

  const cacheKey = `${contentWidth}:${rowHeightSignature(row)}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  const document = createSceneDocument(
    renderCanvasChatRowBody({
      key: `measure:${row.id}`,
      row,
      width: contentWidth,
      onToggleTool: noop,
    }),
    { width: contentWidth, height: 20000, backgroundColor: "#0b0b0b" },
  );
  const measured = Math.max(1, Math.ceil(document.layout.children[0]?.height ?? 44));
  cache.set(cacheKey, measured);
  return measured;
}

function hasRenderableContent(content: string): boolean {
  return content.replace(/[\s\u200B-\u200D\uFEFF]/g, "").length > 0;
}

function rowHeightSignature(row: CanvasChatRow): string {
  if (row.kind === "tool") {
    return [
      row.kind,
      row.id,
      row.status,
      row.open ? "open" : "closed",
      row.summary,
      row.detail,
      row.calls.map((call) => `${toolCallRenderKey(call)}:${call.name}:${call.status}:${summarizeTool(call)}`).join("|"),
    ].join(":");
  }
  if (row.kind === "message" || row.kind === "streaming") {
    const role = row.kind === "message" ? row.role : "assistant";
    return `${row.kind}:${row.id}:${role}:${row.content}`;
  }
  return `${row.kind}:${row.id}`;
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

function compareToolCalls(a: ToolCallChip, b: ToolCallChip): number {
  const aSequence = typeof a.sequence === "number" ? a.sequence : null;
  const bSequence = typeof b.sequence === "number" ? b.sequence : null;
  if (aSequence != null && bSequence != null && aSequence !== bSequence) {
    return aSequence - bSequence;
  }
  return a.timestamp - b.timestamp;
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

function summarizeTools(items: ToolCallChip[]): {
  name: string;
  status: ToolCallChip["status"];
  label: string;
  detail: string;
} {
  const status = items.some((item) => item.status === "running")
    ? "running"
    : items.some((item) => item.status === "error")
      ? "error"
      : "done";
  const commands = items.filter((item) => typeof item.params.command === "string");
  const edits = items.filter((item) => /edit|write|patch/i.test(item.name));
  const reads = items.filter((item) => /read|file_manager|search|grep|rg/i.test(item.name));
  const parts: string[] = [];
  if (edits.length) parts.push(formatCount(edits.length, "edit"));
  if (commands.length) parts.push(formatCount(commands.length, "command"));
  if (reads.length) parts.push(formatCount(reads.length, "lookup"));
  const other = items.length - commands.length - edits.length - reads.length;
  if (other > 0) parts.push(formatCount(other, "tool"));
  const label = parts.length > 0 ? capitalize(parts.join(", ")) : `Used ${formatCount(items.length, "tool")}`;
  const detail = items
    .map((item) => summarizeTool(item))
    .filter(Boolean)
    .slice(0, 2)
    .join("  ·  ");
  return {
    name: items[0]?.name ?? "tool",
    status,
    label,
    detail: detail || "Completed",
  };
}

function summarizeTool(item: ToolCallChip): string {
  const command = typeof item.params.command === "string" ? item.params.command : null;
  if (command) return command.length > 96 ? `${command.slice(0, 93)}...` : command;
  if (item.error) return item.error;
  if (item.status === "running") return "Running...";
  return "Completed";
}

function statusGlyph(status: ToolCallChip["status"]): string {
  if (status === "running") return "◌";
  if (status === "error") return "×";
  return "✓";
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function canvasContentHeight(
  rowItems: readonly CanvasRowItem[],
  bottomOcclusionPx: number,
): number {
  return rowItems.reduce(
    (height, item) => height + item.height,
    TOP_PAD + Math.max(BOTTOM_PAD, bottomOcclusionPx),
  );
}

function createCanvasViewport(
  rowItems: readonly CanvasRowItem[],
  {
    scrollTop,
    height,
    bottomOcclusionPx,
    topOcclusionPx,
  }: {
    scrollTop: number;
    height: number;
    bottomOcclusionPx: number;
    topOcclusionPx: number;
  },
): CanvasViewport {
  const totalHeight = canvasContentHeight(rowItems, bottomOcclusionPx);
  const maxScroll = Math.max(0, totalHeight - height);
  const normalizedScrollTop = clamp(scrollTop, 0, maxScroll);
  if (rowItems.length <= FULL_RENDER_ROW_LIMIT) {
    let y = TOP_PAD;
    const items = rowItems.map((item, index) => {
      const positioned = { ...item, index, y };
      y += item.height;
      return positioned;
    });
    return {
      beforeHeight: TOP_PAD,
      items,
      scrollTop: normalizedScrollTop,
      totalHeight,
    };
  }
  const visibleStart = Math.max(
    0,
    normalizedScrollTop - topOcclusionPx - CANVAS_OVERSCAN_PX,
  );
  const visibleEnd =
    normalizedScrollTop - topOcclusionPx + height + CANVAS_OVERSCAN_PX;

  let y = TOP_PAD;
  let index = 0;
  while (
    index < rowItems.length &&
    y + rowItems[index]!.height < visibleStart
  ) {
    y += rowItems[index]!.height;
    index += 1;
  }

  const beforeHeight = y;
  const items: CanvasViewportItem[] = [];
  for (; index < rowItems.length; index += 1) {
    const item = rowItems[index]!;
    if (y > visibleEnd) break;
    items.push({
      ...item,
      index,
      y,
    });
    y += item.height;
  }

  return {
    beforeHeight,
    items,
    scrollTop: normalizedScrollTop,
    totalHeight,
  };
}

function findScrollAnchor(
  rowItems: readonly CanvasRowItem[],
  scrollTop: number,
): ScrollAnchor | null {
  if (rowItems.length === 0) return null;
  let y = TOP_PAD;
  const contentTop = Math.max(0, scrollTop);
  for (const item of rowItems) {
    const nextY = y + item.height;
    if (nextY >= contentTop) {
      return {
        key: item.key,
        offset: clamp(contentTop - y, 0, item.height),
      };
    }
    y = nextY;
  }
  const last = rowItems[rowItems.length - 1]!;
  return {
    key: last.key,
    offset: last.height,
  };
}

function scrollTopForAnchor(
  rowItems: readonly CanvasRowItem[],
  anchor: ScrollAnchor | null,
): number | null {
  if (!anchor) return null;
  let y = TOP_PAD;
  for (const item of rowItems) {
    if (item.key === anchor.key) {
      return y + clamp(anchor.offset, 0, item.height);
    }
    y += item.height;
  }
  return null;
}

function transcriptWidth(surfaceWidth: number): number {
  return Math.max(320, Math.min(TRANSCRIPT_MAX_WIDTH, surfaceWidth - SIDE_PAD * 2));
}

function assistantTextWidthFor(width: number): number {
  return Math.max(1, width - Math.max(0, width * 0.14));
}

function scrollbarMetrics({
  width,
  height,
  totalHeight,
  scrollTop,
  topOcclusionPx,
}: {
  width: number;
  height: number;
  totalHeight: number;
  scrollTop: number;
  topOcclusionPx: number;
}): ScrollbarMetrics {
  const maxScroll = Math.max(0, totalHeight - height);
  const trackY = Math.max(8, Math.ceil(topOcclusionPx) + 8);
  const trackHeight = Math.max(1, height - trackY - 8);
  const thumbHeight = maxScroll <= 0
    ? trackHeight
    : Math.max(SCROLLBAR_MIN_THUMB, trackHeight * (height / totalHeight));
  const travel = Math.max(0, trackHeight - thumbHeight);
  const thumbY = trackY + (maxScroll <= 0 ? 0 : (scrollTop / maxScroll) * travel);
  return {
    visible: maxScroll > 1 && width > 0 && height > 0,
    maxScroll,
    x: Math.max(0, width - SCROLLBAR_RIGHT - SCROLLBAR_WIDTH),
    trackY,
    trackHeight,
    thumbY,
    thumbHeight: Math.min(trackHeight, thumbHeight),
    width: SCROLLBAR_WIDTH,
  };
}

function isInsideScrollbar(
  point: { x: number; y: number },
  metrics: ScrollbarMetrics,
): boolean {
  if (!metrics.visible) return false;
  return (
    point.x >= metrics.x - 6 &&
    point.x <= metrics.x + metrics.width + 6 &&
    point.y >= metrics.trackY &&
    point.y <= metrics.trackY + metrics.trackHeight
  );
}

function scrollTopForScrollbarPoint(
  y: number,
  metrics: ScrollbarMetrics,
): number {
  const trackScrollable = Math.max(1, metrics.trackHeight - metrics.thumbHeight);
  const localY = clamp(
    y - metrics.trackY - metrics.thumbHeight / 2,
    0,
    trackScrollable,
  );
  return (localY / trackScrollable) * metrics.maxScroll;
}

function paragraphs(content: string): string[] {
  const normalized = content.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [""];
  return normalized
    .split(/\n{2,}/)
    .map((part) => part.replace(/\n/g, " ").trim())
    .filter(Boolean);
}

function noop() {
  // Used only by measurement renders.
}

function formatCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toUpperCase()}${value.slice(1)}`;
}

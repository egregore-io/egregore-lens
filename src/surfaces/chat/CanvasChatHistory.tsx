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
import { marked, type Token, type Tokens } from "marked";
import {
  SvgPath,
  Text,
  View,
  createCanvasRoot,
  createSceneDocument,
  svgToCanvasPaths,
  type CanvasSvgIcon,
  type CanvasRoot as PretextCanvasRoot,
  type LayoutNode,
} from "react-pretext";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import type { RewindSnapshotMeta } from "@/lib/ipc";
import type { ChatStreamItem, ToolCallChip } from "@/lib/types";
import { measurePretextNaturalWidth, wrapPretextLines } from "@/lib/pretextText";
import { useChatSimulation } from "./chatSimulation";
import { isNonForkableRenderRoute } from "./rendering/chatRenderRegistry";

type CanvasChatRow =
  | {
      kind: "message";
      id: string;
      role: "user" | "assistant" | "system" | "tool";
      content: string;
      timestamp: number;
      messageId: string;
      messageOrdinal: number;
      nonForkable?: boolean;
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
      openCalls: ReadonlySet<string>;
    }
  | {
      kind: "auxiliary";
      id: string;
      name: string;
      status: string;
      summary: string;
      detail?: string | null;
      collapsedCount?: number;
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
const CHAT_BOLD_FONT = "700 16px Inter, ui-sans-serif, system-ui, sans-serif";
const CHAT_ITALIC_FONT = "italic 16px Inter, ui-sans-serif, system-ui, sans-serif";
const CHAT_HEADING_FONT = "700 21px Inter, ui-sans-serif, system-ui, sans-serif";
const CHAT_SUBHEADING_FONT = "700 18px Inter, ui-sans-serif, system-ui, sans-serif";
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
const TOOL_GROUP_RAIL_LEFT = 14;
const TOOL_GROUP_RAIL_GAP = 10;
const TOOL_CALL_ROW_HEIGHT = 30;
const TOOL_CALL_ROW_GAP = 4;
const TOOL_TAG_WIDTH = 118;
const TOOL_TAG_HEIGHT = 18;
const TOOL_CALL_BODY_PAD_X = 8;
const TOOL_CALL_BODY_PAD_Y = 8;
const TOOL_CALL_SECTION_GAP = 7;
const TOOL_CALL_LABEL_HEIGHT = 15;
const TOOL_CALL_CODE_PAD_X = 8;
const TOOL_CALL_CODE_PAD_Y = 6;
const TOOL_CALL_CODE_LINE_HEIGHT = 18;
const TOOL_CALL_MAX_PREVIEW_LINES = 10;
const ASSISTANT_LINE_HEIGHT = 25;
const MARKDOWN_BLOCK_GAP = 12;
const MARKDOWN_LIST_MARKER_WIDTH = 28;
const MARKDOWN_QUOTE_RAIL_WIDTH = 3;
const MARKDOWN_QUOTE_GAP = 13;
const MARKDOWN_CODE_PADDING_X = 12;
const MARKDOWN_CODE_PADDING_Y = 9;
const MARKDOWN_CODE_LINE_HEIGHT = 20;
const ACTION_ROW_HEIGHT = 28;
const ACTION_BUTTON_SIZE = 24;
const ACTION_BUTTON_GAP = 4;
const ACTION_TIMESTAMP_FONT = "11px Inter, ui-sans-serif, system-ui, sans-serif";
const ACTION_TIMESTAMP_GAP = 4;
const THINKING_DOT_SIZE = 6;
const THINKING_DOT_GAP = 6;
const THINKING_DOT_PERIOD_MS = 450;
const UNDO_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5A5.5 5.5 0 0 1 14.5 20H11"/></svg>',
);
const FORK_SIGIL_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 20 20" fill="currentColor"><path d="M15.8 11.535c.367 0 .665.298.665.665v5a.665.665 0 0 1-.665.665h-5a.665.665 0 1 1 0-1.33h3.394l-3.565-3.564a.666.666 0 0 1 .942-.942l3.564 3.565V12.2c0-.367.298-.665.665-.665Zm0-9.4c.367 0 .665.298.665.665v5a.665.665 0 0 1-1.33 0V4.405l-5.128 5.128c-.323.324-.558.565-.842.74a2.668 2.668 0 0 1-.771.319c-.324.078-.662.073-1.12.073H1.93a.665.665 0 1 1 0-1.33h5.345c.52 0 .673-.005.809-.037.136-.033.266-.086.385-.16.12-.072.23-.177.598-.545l5.128-5.128H10.8a.665.665 0 0 1 0-1.33h5Z"/></svg>',
);
const PENCIL_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
);
const COPY_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
);
const CHEVRON_RIGHT_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
);
const CHEVRON_DOWN_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
);
const CHECK_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
);
const X_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
);
const CIRCLE_ICON = svgToCanvasPaths(
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/></svg>',
);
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
  const [openToolCallRows, setOpenToolCallRows] = useState<Set<string>>(() => new Set());
  const [hoveredActionRowId, setHoveredActionRowId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"undo" | "branch" | "edit" | null>(null);
  const [copiedActionRowId, setCopiedActionRowId] = useState<string | null>(null);
  const [thinkingPhase, setThinkingPhase] = useState(0);

  const canRunTurnAction = !inFlight && busyAction == null;

  const runUndoFromMessage = useCallback(
    async (messageOrdinal: number) => {
      if (!canRunTurnAction) return;
      setBusyAction("undo");
      try {
        const snapshots = await workspace.actions.listRewindSnapshots();
        const target = nearestSnapshotForMessage(snapshots, messageOrdinal);
        if (target == null) {
          throw new Error("No rewind snapshot is available for this turn yet.");
        }
        await workspace.actions.rewindTo(target, {
          context_only: true,
          reason: `Lens undo branch from message ${messageOrdinal}`,
        });
      } finally {
        setBusyAction(null);
      }
    },
    [canRunTurnAction, workspace.actions],
  );

  const runBranchFromMessage = useCallback(
    async (messageOrdinal: number, messageId: string) => {
      if (!canRunTurnAction) return;
      setBusyAction("branch");
      try {
        await workspace.actions.branchFromMessage(messageOrdinal, {
          messageId,
          mode: "at",
        });
      } finally {
        setBusyAction(null);
      }
    },
    [canRunTurnAction, workspace.actions],
  );

  const copyCanvasMessage = useCallback(async (rowKey: string, content: string) => {
    await copyTextToClipboard(content);
    setCopiedActionRowId(rowKey);
    window.setTimeout(() => {
      setCopiedActionRowId((current) => (current === rowKey ? null : current));
    }, 1400);
  }, []);

  const runEditFromMessage = useCallback(
    async (messageOrdinal: number, messageId: string, content: string) => {
      if (!canRunTurnAction) return;
      setBusyAction("edit");
      try {
        await workspace.actions.branchFromMessage(Math.max(0, messageOrdinal - 1), {
          messageId,
          mode: "before",
          branchKind: "edit_rerun",
        });
        window.dispatchEvent(
          new CustomEvent("lens:composer-set-draft", {
            detail: { text: content },
          }),
        );
      } finally {
        setBusyAction(null);
      }
    },
    [canRunTurnAction, workspace.actions],
  );

  const toggleToolRow = useCallback((id: string) => {
    setOpenToolRows((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleToolCallRow = useCallback((id: string) => {
    setOpenToolCallRows((previous) => {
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
        openToolCallRows,
        openToolRows,
        ready,
        stream,
        streaming,
      }),
    [bootError, inFlight, openToolCallRows, openToolRows, ready, stream, streaming],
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

  const hasThinkingRow = rows.some((row) => row.kind === "thinking");

  useEffect(() => {
    if (!hasThinkingRow) return;
    const intervalId = window.setInterval(() => {
      setThinkingPhase((phase) => (phase + 1) % 3);
    }, THINKING_DOT_PERIOD_MS / 3);
    return () => window.clearInterval(intervalId);
  }, [hasThinkingRow]);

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
    let frameId = 0;
    let stableFrames = 0;
    let lastMeasured: Size | null = null;

    const measure = () => {
      const rect = node.getBoundingClientRect();
      const next = {
        width: Math.max(1, Math.floor(rect.width)),
        height: Math.max(1, Math.floor(rect.height)),
      };
      const changed =
        lastMeasured == null ||
        lastMeasured.width !== next.width ||
        lastMeasured.height !== next.height;
      lastMeasured = next;
      stableFrames = changed ? 0 : stableFrames + 1;
      setSize((previous) => {
        return previous.width === next.width && previous.height === next.height
          ? previous
          : next;
      });
    };

    const trackUntilStable = () => {
      window.cancelAnimationFrame(frameId);
      stableFrames = 0;
      const tick = () => {
        measure();
        if (stableFrames < 8) {
          frameId = window.requestAnimationFrame(tick);
        }
      };
      frameId = window.requestAnimationFrame(tick);
    };

    measure();
    const observer = new ResizeObserver(trackUntilStable);
    observer.observe(node);
    window.addEventListener("resize", trackUntilStable);
    node.addEventListener("transitionrun", trackUntilStable);
    node.addEventListener("transitionstart", trackUntilStable);
    node.addEventListener("transitionend", trackUntilStable);
    return () => {
      window.cancelAnimationFrame(frameId);
      observer.disconnect();
      window.removeEventListener("resize", trackUntilStable);
      node.removeEventListener("transitionrun", trackUntilStable);
      node.removeEventListener("transitionstart", trackUntilStable);
      node.removeEventListener("transitionend", trackUntilStable);
    };
  }, []);

  useLayoutEffect(() => {
    if (!stickToEndRef.current) return;
    scrollTo(Math.max(0, totalHeight - size.height), true);
  }, [rows.length, scrollTo, size.height, streaming, totalHeight]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const debugApi = {
      getSelectedText: () => rootRef.current?.getSelectedText() ?? "",
      getDocument: () => rootRef.current?.getDocument() ?? null,
      getState: () => ({
        height: size.height,
        rowCount: rowItems.length,
        scrollTop: scrollTopRef.current,
        totalHeight,
        width: size.width,
      }),
      getTextBoxes: () => collectDebugTextBoxes(rootRef.current?.getDocument()?.layout),
      hitTest: (x: number, y: number) => rootRef.current?.hitTest(x, y) ?? null,
      select: (
        anchorId: string,
        anchorOffset: number,
        focusId: string,
        focusOffset: number,
      ) => {
        rootRef.current?.setSelection({
          anchorId,
          anchorOffset,
          focusId,
          focusOffset,
        });
        return rootRef.current?.getSelectedText() ?? "";
      },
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

  useLayoutEffect(() => {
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
        busyAction,
        canRunTurnAction,
        copiedActionRowId,
        hoveredActionRowId,
        thinkingPhase,
        onCopyMessage: copyCanvasMessage,
        onRunEdit: runEditFromMessage,
        onRunBranch: runBranchFromMessage,
        onRunUndo: runUndoFromMessage,
        onToggleToolCall: toggleToolCallRow,
        onToggleTool: toggleToolRow,
      }),
    );
  }, [
    bottomOcclusionPx,
    busyAction,
    canRunTurnAction,
    copiedActionRowId,
    copyCanvasMessage,
    hoveredActionRowId,
    rowItems,
    runEditFromMessage,
    runBranchFromMessage,
    runUndoFromMessage,
    scrollTop,
    size.height,
    size.width,
    thinkingPhase,
    toggleToolCallRow,
    toggleToolRow,
    topOcclusionPx,
    totalHeight,
  ]);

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
    setHoveredActionRowId(
      actionRowIdAtPoint({
        point,
        rowItems,
        scrollTop: scrollTopRef.current,
        surfaceWidth: size.width,
        topOcclusionPx,
      }),
    );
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
    setHoveredActionRowId((previous) => {
      const next = actionRowIdAtPoint({
        point,
        rowItems,
        scrollTop: scrollTopRef.current,
        surfaceWidth: size.width,
        topOcclusionPx,
      });
      return previous === next ? previous : next;
    });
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
    setHoveredActionRowId(null);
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
        onPointerLeave={() => setHoveredActionRowId(null)}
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
  busyAction,
  canRunTurnAction,
  copiedActionRowId,
  hoveredActionRowId,
  thinkingPhase,
  onCopyMessage,
  onRunBranch,
  onRunEdit,
  onRunUndo,
  onToggleToolCall,
  onToggleTool,
}: {
  rowItems: CanvasRowItem[];
  scrollTop: number;
  width: number;
  height: number;
  bottomOcclusionPx: number;
  topOcclusionPx: number;
  totalHeight: number;
  busyAction: "undo" | "branch" | "edit" | null;
  canRunTurnAction: boolean;
  copiedActionRowId: string | null;
  hoveredActionRowId: string | null;
  thinkingPhase: number;
  onCopyMessage: (rowKey: string, content: string) => Promise<void>;
  onRunBranch: (messageOrdinal: number, messageId: string) => Promise<void>;
  onRunEdit: (messageOrdinal: number, messageId: string, content: string) => Promise<void>;
  onRunUndo: (messageOrdinal: number) => Promise<void>;
  onToggleToolCall: (id: string) => void;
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
  const overlayBaseY = height + topOcclusionPx + bottomFadeHeight;

  return (
    <View
      style={{
        width,
        height,
        overflow: "hidden",
        backgroundColor: "#0b0b0b",
      }}
    >
      <View style={{ width, height }}>
        {renderPositionedCanvasRows({
          columnX,
          busyAction,
          canRunTurnAction,
          copiedActionRowId,
          hoveredActionRowId,
          thinkingPhase,
          onCopyMessage,
          onToggleTool,
          onToggleToolCall,
          onRunBranch,
          onRunEdit,
          onRunUndo,
          viewport,
          width: columnWidth,
          topOcclusionPx,
        })}
      </View>
      {topOcclusionPx > 0 && (
        <View
          style={{
            translateY: -height,
            width,
            height: topOcclusionPx,
            backgroundColor: "rgba(11, 11, 11, 0.985)",
          }}
        />
      )}
      {bottomFadeHeight > 0 && (
        <View
          style={{
            translateY: -topOcclusionPx - bottomFadeHeight,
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
              translateY: scrollbar.trackY - overlayBaseY,
              width: scrollbar.width,
              height: scrollbar.trackHeight,
              borderRadius: scrollbar.width / 2,
              backgroundColor: "rgba(255,255,255,0.05)",
            }}
          />
          <View
            style={{
              translateX: scrollbar.x,
              translateY: scrollbar.thumbY - overlayBaseY,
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
  busyAction,
  canRunTurnAction,
  copiedActionRowId,
  hoveredActionRowId,
  thinkingPhase,
  onCopyMessage,
  onToggleTool,
  onToggleToolCall,
  onRunBranch,
  onRunEdit,
  onRunUndo,
  viewport,
  width,
  topOcclusionPx,
}: {
  columnX: number;
  busyAction: "undo" | "branch" | "edit" | null;
  canRunTurnAction: boolean;
  copiedActionRowId: string | null;
  hoveredActionRowId: string | null;
  thinkingPhase: number;
  onCopyMessage: (rowKey: string, content: string) => Promise<void>;
  onToggleTool: (id: string) => void;
  onToggleToolCall: (id: string) => void;
  onRunBranch: (messageOrdinal: number, messageId: string) => Promise<void>;
  onRunEdit: (messageOrdinal: number, messageId: string, content: string) => Promise<void>;
  onRunUndo: (messageOrdinal: number) => Promise<void>;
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
      busyAction,
      canRunTurnAction,
      copied: copiedActionRowId === item.key,
      hovered: hoveredActionRowId === item.key,
      thinkingPhase,
      onCopyMessage,
      onToggleTool,
      onToggleToolCall,
      onRunBranch,
      onRunEdit,
      onRunUndo,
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
  busyAction,
  canRunTurnAction,
  copied,
  hovered,
  thinkingPhase,
  onCopyMessage,
  onToggleTool,
  onToggleToolCall,
  onRunBranch,
  onRunEdit,
  onRunUndo,
}: {
  key: string;
  row: CanvasChatRow;
  width: number;
  height: number;
  translateX: number;
  translateY: number;
  busyAction: "undo" | "branch" | "edit" | null;
  canRunTurnAction: boolean;
  copied: boolean;
  hovered: boolean;
  thinkingPhase: number;
  onCopyMessage: (rowKey: string, content: string) => Promise<void>;
  onToggleTool: (id: string) => void;
  onToggleToolCall: (id: string) => void;
  onRunBranch: (messageOrdinal: number, messageId: string) => Promise<void>;
  onRunEdit: (messageOrdinal: number, messageId: string, content: string) => Promise<void>;
  onRunUndo: (messageOrdinal: number) => Promise<void>;
}): ReactNode {
  return (
    <View key={key} style={{ width, height, translateX, translateY }}>
      {renderCanvasChatRowBody({
        key,
        row,
        width,
        busyAction,
        canRunTurnAction,
        copied,
        hovered,
        thinkingPhase,
        onCopyMessage,
        onRunBranch,
        onRunEdit,
        onRunUndo,
        onToggleToolCall,
        onToggleTool,
      })}
      <View style={{ width, height: ROW_GAP }} />
    </View>
  );
}

function renderCanvasChatRowBody({
  key,
  row,
  width,
  busyAction,
  canRunTurnAction,
  copied,
  hovered,
  thinkingPhase = 0,
  onCopyMessage,
  onRunBranch,
  onRunEdit,
  onRunUndo,
  onToggleToolCall,
  onToggleTool,
}: {
  key: string;
  row: CanvasChatRow;
  width: number;
  busyAction?: "undo" | "branch" | "edit" | null;
  canRunTurnAction?: boolean;
  copied?: boolean;
  hovered?: boolean;
  thinkingPhase?: number;
  onCopyMessage: (rowKey: string, content: string) => Promise<void>;
  onRunBranch?: (messageOrdinal: number, messageId: string) => Promise<void>;
  onRunEdit?: (messageOrdinal: number, messageId: string, content: string) => Promise<void>;
  onRunUndo?: (messageOrdinal: number) => Promise<void>;
  onToggleToolCall?: (id: string) => void;
  onToggleTool: (id: string) => void;
}): ReactNode {
  if (row.kind === "message" && row.role === "user") {
    const metrics = userBubbleMetrics(row.content, width);
    const bubbleX = Math.max(0, width - metrics.bubbleWidth);
    const rowHeight = metrics.bubbleHeight + ACTION_ROW_HEIGHT;
    const showActions = onRunEdit != null || onCopyMessage != null;
    return (
      <View
        style={{
          width,
          height: rowHeight,
          gap: 4,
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
        {showActions && (
          <View
            style={{
              width,
              height: ACTION_ROW_HEIGHT,
              display: "flex",
              flexDirection: "row",
              justifyContent: "flex-end",
            }}
          >
            <CanvasTurnActionRow
              active={Boolean(hovered)}
              busyAction={busyAction ?? null}
              canRun={Boolean(canRunTurnAction)}
              messageId={row.messageId}
              messageOrdinal={row.messageOrdinal}
              messageContent={row.content}
              timestamp={row.timestamp}
              copied={Boolean(copied)}
              onRunCopy={() => onCopyMessage(key, row.content)}
              onRunEdit={onRunEdit}
            />
          </View>
        )}
      </View>
    );
  }

  if (row.kind === "tool") {
    const calls = row.calls.slice(0, 8);
    const railHeight = Math.max(
      TOOL_CALL_ROW_HEIGHT,
      calls.length * TOOL_CALL_ROW_HEIGHT +
        Math.max(0, calls.length - 1) * TOOL_CALL_ROW_GAP,
    );
    const callListWidth = Math.max(
      1,
      width - TOOL_GROUP_RAIL_LEFT - TOOL_GROUP_RAIL_GAP - 8,
    );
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
            gap: 6,
          }}
        >
          <CanvasIcon icon={CHEVRON_RIGHT_ICON} size={13} color="#8f8f8f" />
          <CanvasStatusIcon status={row.status} />
          <Text style={{ font: CHAT_MONO_FONT, color: "#929292", lineHeight: 18, flexGrow: 1 }}>
            {row.summary}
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
          gap: 4,
        }}
      >
        <View
          style={{
            width,
            height: TOOL_COLLAPSED_HEIGHT,
            display: "flex",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          <CanvasIcon icon={CHEVRON_DOWN_ICON} size={13} color="#8f8f8f" />
          <CanvasStatusIcon status={row.status} />
          <Text style={{ font: CHAT_MONO_FONT, color: "#929292", lineHeight: 18, flexGrow: 1 }}>
            {row.summary}
          </Text>
        </View>
        <View
          style={{
            width,
            display: "flex",
            flexDirection: "row",
            gap: TOOL_GROUP_RAIL_GAP,
            paddingLeft: TOOL_GROUP_RAIL_LEFT,
          }}
        >
          <View
            style={{
              width: 1,
              height: railHeight,
              backgroundColor: "#2c2c2c",
            }}
          />
          <View style={{ width: callListWidth, gap: TOOL_CALL_ROW_GAP }}>
            {calls.map((call) => {
              const callKey = `${row.id}:call:${toolCallRenderKey(call)}`;
              const isOpen = row.openCalls.has(callKey);
              const nameWidth = Math.min(
                measurePretextNaturalWidth(call.name, CHAT_MONO_FONT) + 4,
                Math.max(40, callListWidth - TOOL_TAG_WIDTH - 56),
              );
              const previewLines = toolCallPreviewLines(call);
              const visiblePreviewLines = previewLines.slice(0, TOOL_CALL_MAX_PREVIEW_LINES);
              const expandedHeight = isOpen
                ? TOOL_CALL_BODY_PAD_Y * 2 +
                  TOOL_CALL_LABEL_HEIGHT +
                  TOOL_CALL_SECTION_GAP +
                  Math.max(TOOL_CALL_CODE_LINE_HEIGHT, visiblePreviewLines.length * TOOL_CALL_CODE_LINE_HEIGHT)
                : 0;
              return (
                <View
                  key={callKey}
                  cursor="pointer"
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleToolCall?.(callKey);
                  }}
                  style={{
                    width: callListWidth,
                    height: TOOL_CALL_ROW_HEIGHT + expandedHeight,
                    borderColor: "#2a2a2a",
                    borderWidth: 1,
                    borderRadius: 4,
                    backgroundColor: "#121212",
                    gap: 0,
                  }}
                >
                  <View
                    style={{
                      width: callListWidth,
                      height: TOOL_CALL_ROW_HEIGHT,
                      display: "flex",
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingLeft: 8,
                      paddingRight: 8,
                    }}
                  >
                    <CanvasIcon icon={isOpen ? CHEVRON_DOWN_ICON : CHEVRON_RIGHT_ICON} size={12} color="#808080" />
                    <CanvasStatusIcon status={call.status} />
                    <Text
                      style={{
                        width: nameWidth,
                        font: CHAT_MONO_FONT,
                        color: "#d8d8d8",
                        lineHeight: 18,
                      }}
                    >
                      {call.name}
                    </Text>
                    <CanvasToolTag label="scaffold_result" />
                  </View>
                  {isOpen && (
                    <View
                      style={{
                        width: callListWidth,
                        paddingLeft: TOOL_CALL_BODY_PAD_X,
                        paddingRight: TOOL_CALL_BODY_PAD_X,
                        paddingTop: TOOL_CALL_BODY_PAD_Y,
                        paddingBottom: TOOL_CALL_BODY_PAD_Y,
                        gap: TOOL_CALL_SECTION_GAP,
                      }}
                    >
                      <Text
                        style={{
                          font: "11px ui-sans-serif, system-ui, sans-serif",
                          color: "#808080",
                          lineHeight: TOOL_CALL_LABEL_HEIGHT,
                        }}
                      >
                        preview
                      </Text>
                      <View
                        style={{
                          width: Math.max(1, callListWidth - TOOL_CALL_BODY_PAD_X * 2),
                          borderColor: "#242424",
                          borderWidth: 1,
                          borderRadius: 4,
                          backgroundColor: "#0e0e0e",
                          paddingLeft: TOOL_CALL_CODE_PAD_X,
                          paddingRight: TOOL_CALL_CODE_PAD_X,
                          paddingTop: TOOL_CALL_CODE_PAD_Y,
                          paddingBottom: TOOL_CALL_CODE_PAD_Y,
                        }}
                      >
                        <Text
                          style={{
                            font: CHAT_MONO_FONT,
                            color: "#b8b8b8",
                            lineHeight: TOOL_CALL_CODE_LINE_HEIGHT,
                            whiteSpace: "pre",
                          }}
                        >
                          {visiblePreviewLines.join("\n")}
                        </Text>
                      </View>
                    </View>
                  )}
                </View>
              );
            })}
            {row.calls.length > calls.length && (
              <View
                style={{
                  width: callListWidth,
                  height: TOOL_CALL_ROW_HEIGHT,
                  borderColor: "#252525",
                  borderWidth: 1,
                  borderRadius: 4,
                  backgroundColor: "#101010",
                  display: "flex",
                  flexDirection: "row",
                  alignItems: "center",
                  paddingLeft: 10,
                }}
              >
                <Text style={{ font: CHAT_MONO_FONT, color: "#8f8f8f", lineHeight: 18 }}>
                  + {row.calls.length - calls.length} more
                </Text>
              </View>
            )}
          </View>
        </View>
      </View>
    );
  }

  if (row.kind === "auxiliary") {
    return (
      <View
        style={{
          width: Math.min(width, 720),
          borderColor: "rgba(245, 158, 11, 0.22)",
          borderWidth: 1,
          borderRadius: 8,
          backgroundColor: "rgba(245, 158, 11, 0.06)",
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 12,
          paddingBottom: 12,
          gap: 6,
        }}
      >
        <Text style={{ font: "600 13px ui-sans-serif, system-ui, sans-serif", color: "#f4d58a", lineHeight: 18 }}>
          {row.name} · {row.status}
        </Text>
        {row.detail && (
          <Text style={{ font: "12px ui-sans-serif, system-ui, sans-serif", color: "#969696", lineHeight: 18 }}>
            {row.detail}
          </Text>
        )}
        <Text style={{ font: CHAT_FONT, color: "#e8e8e8", lineHeight: ASSISTANT_LINE_HEIGHT }}>
          {row.summary}
        </Text>
      </View>
    );
  }

  if (row.kind === "thinking") {
    return (
      <View style={{ width, height: 32 }}>
        <CanvasThinkingDots phase={thinkingPhase} />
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
  const showActions =
    row.kind === "message" &&
    row.role !== "user" &&
    (onCopyMessage != null || (onRunBranch != null && onRunUndo != null));
  const branchAction = row.kind === "message" && !row.nonForkable ? onRunBranch : undefined;
  return (
    <View
      style={{
        width,
        gap: showActions ? 4 : MARKDOWN_BLOCK_GAP,
      }}
    >
      {renderCanvasMarkdown(row.content, {
        idPrefix: `text:${key}`,
        width: assistantTextWidth,
      })}
      {showActions && (
        <CanvasTurnActionRow
          active={Boolean(hovered)}
          busyAction={busyAction ?? null}
          canRun={Boolean(canRunTurnAction)}
          messageId={row.messageId}
          messageOrdinal={row.messageOrdinal}
          messageContent={row.content}
          timestamp={row.timestamp}
          copied={Boolean(copied)}
          onRunCopy={() => onCopyMessage(key, row.content)}
          onRunBranch={branchAction}
          onRunUndo={onRunUndo}
        />
      )}
    </View>
  );
}

function buildCanvasRows({
  bootError,
  inFlight,
  openToolCallRows,
  openToolRows,
  ready,
  stream,
  streaming,
}: {
  bootError: string | null;
  inFlight: boolean;
  openToolCallRows: ReadonlySet<string>;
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
      openCalls: openToolCallRows,
    });
    pendingTools = [];
  };

  let messageOrdinal = 0;
  stream.forEach((item, index) => {
    if (item.kind === "tool_call") {
      pendingTools = appendDedupedToolCall(pendingTools, item);
      return;
    }
    flushTools();
    if (item.kind === "auxiliary") {
      rows.push({
        kind: "auxiliary",
        id: item.id,
        name: item.name,
        status: item.status,
        summary: item.summary,
        detail: item.detail,
        collapsedCount: item.collapsedCount,
      });
      return;
    }
    if (!hasRenderableContent(item.content)) return;
    messageOrdinal += 1;
    rows.push({
      kind: "message",
      id: messageRowId(item, index),
      messageId: item.id,
      messageOrdinal,
      role: item.role,
      content: item.content,
      timestamp: item.timestamp,
      nonForkable: isNonForkableOverseerContext(item),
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

function CanvasTurnActionRow({
  active,
  busyAction,
  canRun,
  copied,
  messageContent,
  messageId,
  messageOrdinal,
  timestamp,
  onRunCopy,
  onRunBranch,
  onRunEdit,
  onRunUndo,
}: {
  active: boolean;
  busyAction: "undo" | "branch" | "edit" | null;
  canRun: boolean;
  copied?: boolean;
  messageContent: string;
  messageId: string;
  messageOrdinal: number;
  timestamp?: number | null;
  onRunCopy?: () => Promise<void>;
  onRunBranch?: (messageOrdinal: number, messageId: string) => Promise<void>;
  onRunEdit?: (messageOrdinal: number, messageId: string, content: string) => Promise<void>;
  onRunUndo?: (messageOrdinal: number) => Promise<void>;
}) {
  const color = active ? "#a3a3a3" : "rgba(163,163,163,0)";
  const disabled = !canRun;
  const disabledColor = active ? "rgba(163,163,163,0.35)" : "rgba(163,163,163,0)";
  const timestampLabel = formatCanvasMessageTimestamp(timestamp);
  const timestampWidth = timestampLabel
    ? Math.ceil(measurePretextNaturalWidth(timestampLabel, ACTION_TIMESTAMP_FONT))
    : 0;
  const actionCount =
    Number(Boolean(onRunCopy)) +
    Number(Boolean(onRunUndo)) +
    Number(Boolean(onRunEdit)) +
    Number(Boolean(onRunBranch));
  if (actionCount === 0 && !timestampLabel) return null;
  const actionsWidth =
    ACTION_BUTTON_SIZE * actionCount +
    ACTION_BUTTON_GAP * Math.max(0, actionCount - 1);
  return (
    <View
      style={{
        width:
          actionsWidth +
          (timestampLabel
            ? ACTION_TIMESTAMP_GAP + timestampWidth + 8
            : 0),
        height: ACTION_ROW_HEIGHT,
        display: "flex",
        flexDirection: "row",
        gap: ACTION_BUTTON_GAP,
        alignItems: "center",
      }}
    >
      {onRunUndo && (
        <CanvasActionButton
          icon="undo"
          color={disabled ? disabledColor : color}
          disabled={disabled || busyAction != null}
          onClick={() => {
            void onRunUndo(messageOrdinal);
          }}
        />
      )}
      {onRunEdit && (
        <CanvasActionButton
          icon="edit"
          color={disabled ? disabledColor : color}
          disabled={disabled || busyAction != null}
          onClick={() => {
            void onRunEdit(messageOrdinal, messageId, messageContent);
          }}
        />
      )}
      {onRunBranch && (
        <CanvasActionButton
          icon="branch"
          color={disabled ? disabledColor : color}
          disabled={disabled || busyAction != null}
          onClick={() => {
            void onRunBranch(messageOrdinal, messageId);
          }}
        />
      )}
      {onRunCopy && (
        <CanvasActionButton
          icon={copied ? "check" : "copy"}
          color={active || copied ? "#a3a3a3" : "rgba(163,163,163,0)"}
          disabled={false}
          onClick={() => {
            void onRunCopy();
          }}
        />
      )}
      {timestampLabel && (
        <Text
          style={{
            width: timestampWidth + 8,
            font: ACTION_TIMESTAMP_FONT,
            color: active ? "rgba(163,163,163,0.8)" : "rgba(163,163,163,0)",
            lineHeight: ACTION_ROW_HEIGHT,
            backgroundColor: "rgba(0,0,0,0)",
          }}
        >
          {timestampLabel}
        </Text>
      )}
    </View>
  );
}

function formatCanvasMessageTimestamp(timestamp?: number | null): string | null {
  if (
    typeof timestamp !== "number" ||
    !Number.isFinite(timestamp) ||
    timestamp <= 0
  ) {
    return null;
  }
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

function CanvasActionButton({
  color,
  disabled,
  icon,
  onClick,
}: {
  color: string;
  disabled: boolean;
  icon: "undo" | "branch" | "edit" | "copy" | "check";
  onClick: () => void;
}) {
  const runClick = (event: { stopPropagation: () => void }) => {
    event.stopPropagation();
    if (!disabled) onClick();
  };
  const iconSize = icon === "branch" ? 14 : 15;
  const iconData =
    icon === "undo"
      ? UNDO_ICON
      : icon === "edit"
        ? PENCIL_ICON
        : icon === "copy"
          ? COPY_ICON
          : icon === "check"
            ? CHECK_ICON
            : FORK_SIGIL_ICON;
  const path = iconData.paths[0];
  if (!path) return null;
  return (
    <View
      cursor={disabled ? undefined : "pointer"}
      onClick={runClick}
      style={{
        width: ACTION_BUTTON_SIZE,
        height: ACTION_BUTTON_SIZE,
        borderRadius: 6,
        backgroundColor: "rgba(0,0,0,0)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <SvgPath
        d={iconData.paths.map((item) => item.d).join(" ")}
        viewBox={iconData.viewBox}
        width={iconSize}
        height={iconSize}
        fill={svgPaintForCanvas(path.fill, color)}
        stroke={svgPaintForCanvas(path.stroke, color)}
        strokeWidth={path.strokeWidth}
        lineCap={path.lineCap}
        lineJoin={path.lineJoin}
        cursor={disabled ? undefined : "pointer"}
        onClick={runClick}
      />
    </View>
  );
}

function CanvasStatusIcon({ status }: { status: ToolCallChip["status"] }) {
  if (status === "error") {
    return <CanvasIcon icon={X_ICON} size={12} color="#ef4444" />;
  }
  if (status === "running") {
    return <CanvasIcon icon={CIRCLE_ICON} size={11} color="#a3a3a3" />;
  }
  return <CanvasIcon icon={CHECK_ICON} size={12} color="#a3a3a3" />;
}

function CanvasToolTag({ label }: { label: string }) {
  return (
    <View
      style={{
        width: TOOL_TAG_WIDTH,
        height: TOOL_TAG_HEIGHT,
        borderRadius: 4,
        backgroundColor: "#262626",
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        style={{
          font: "11px ui-monospace, SFMono-Regular, Menlo, monospace",
          color: "#a8a8a8",
          lineHeight: TOOL_TAG_HEIGHT,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

function CanvasThinkingDots({ phase }: { phase: number }) {
  return (
    <View
      ariaLabel="thinking"
      style={{
        width: THINKING_DOT_SIZE * 3 + THINKING_DOT_GAP * 2,
        height: 18,
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        gap: THINKING_DOT_GAP,
      }}
    >
      {[0, 1, 2].map((index) => {
        const active = index === phase;
        return (
          <View
            key={`thinking-dot:${index}`}
            style={{
              width: THINKING_DOT_SIZE,
              height: THINKING_DOT_SIZE,
              borderRadius: THINKING_DOT_SIZE / 2,
              backgroundColor: active ? "#a3a3a3" : "#575757",
              translateY: active ? -3 : 0,
            }}
          />
        );
      })}
    </View>
  );
}

function CanvasIcon({
  color,
  icon,
  size,
}: {
  color: string;
  icon: CanvasSvgIcon;
  size: number;
}) {
  const path = icon.paths[0];
  if (!path) return null;
  return (
    <SvgPath
      d={icon.paths.map((item) => item.d).join(" ")}
      viewBox={icon.viewBox}
      width={size}
      height={size}
      fill={svgPaintForCanvas(path.fill, color)}
      stroke={svgPaintForCanvas(path.stroke, color)}
      strokeWidth={path.strokeWidth}
      lineCap={path.lineCap}
      lineJoin={path.lineJoin}
    />
  );
}

function svgPaintForCanvas(value: string | undefined, currentColor: string): string | undefined {
  return value === "currentColor" ? currentColor : value;
}

function messageRowId(item: Extract<ChatStreamItem, { kind: "message" }>, index: number): string {
  return `msg:${item.id || `${item.timestamp}:${item.role}:${index}`}`;
}

function isNonForkableOverseerContext(
  item: Extract<ChatStreamItem, { kind: "message" }>,
): boolean {
  return isNonForkableRenderRoute(item);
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
    return userBubbleMetrics(row.content, contentWidth).bubbleHeight + ACTION_ROW_HEIGHT;
  }

  const cacheKey = `${contentWidth}:${rowHeightSignature(row)}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  const document = createSceneDocument(
    renderCanvasChatRowBody({
      key: `measure:${row.id}`,
      row,
      width: contentWidth,
      copied: false,
      onCopyMessage: asyncNoop,
      onRunBranch: asyncNoop,
      onRunEdit: asyncNoop,
      onRunUndo: asyncNoop,
      onToggleToolCall: noop,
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
  const byTime = a.timestamp - b.timestamp;
  if (byTime !== 0) return byTime;
  const aSequence = typeof a.sequence === "number" ? a.sequence : null;
  const bSequence = typeof b.sequence === "number" ? b.sequence : null;
  if (aSequence != null && bSequence != null && aSequence !== bSequence) {
    return aSequence - bSequence;
  }
  return a.id.localeCompare(b.id);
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

function toolCallPreviewLines(item: ToolCallChip): string[] {
  const chunks: string[] = [];
  if (hasObjectEntries(item.params)) {
    chunks.push(`call ${safePreviewJson(item.params)}`);
  }
  if (item.error) {
    chunks.push(`error ${item.error}`);
  } else if (item.result != null) {
    chunks.push(`response ${safePreviewJson(item.result)}`);
  } else {
    chunks.push(summarizeTool(item));
  }
  return chunks
    .join("\n")
    .split("\n")
    .map((line) => (line.length > 140 ? `${line.slice(0, 137)}...` : line));
}

function safePreviewJson(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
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

function actionRowIdAtPoint({
  point,
  rowItems,
  scrollTop,
  surfaceWidth,
  topOcclusionPx,
}: {
  point: { x: number; y: number };
  rowItems: readonly CanvasRowItem[];
  scrollTop: number;
  surfaceWidth: number;
  topOcclusionPx: number;
}): string | null {
  const columnWidth = transcriptWidth(surfaceWidth);
  const columnX = Math.max(SIDE_PAD, (surfaceWidth - columnWidth) / 2);
  if (point.x < columnX || point.x > columnX + columnWidth) return null;
  let y = TOP_PAD;
  for (const item of rowItems) {
    const screenY = topOcclusionPx - scrollTop + y;
    const screenBottom = screenY + item.height;
    if (point.y >= screenY && point.y <= screenBottom) {
      return item.data.kind === "message" ? item.key : null;
    }
    y += item.height;
  }
  return null;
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

function collectDebugTextBoxes(layout: LayoutNode | null | undefined): Array<{
  id: string | null;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}> {
  if (!layout) return [];
  if (layout.type === "text") {
    return [
      {
        id: layout.node.id ?? null,
        text: layout.text,
        x: Math.round(layout.x),
        y: Math.round(layout.y),
        width: Math.round(layout.width),
        height: Math.round(layout.height),
      },
    ];
  }
  if (layout.type === "svgPath") return [];
  return layout.children.flatMap(collectDebugTextBoxes);
}

function renderCanvasMarkdown(
  markdown: string,
  {
    idPrefix,
    width,
  }: {
    idPrefix: string;
    width: number;
  },
): ReactNode[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim();
  if (!normalized) {
    return [
      renderMarkdownTextBlock({
        id: `${idPrefix}:empty`,
        inlineTokens: [],
        plainText: "",
        width,
      }),
    ];
  }

  let tokens: Token[];
  try {
    tokens = marked.lexer(normalized, { gfm: true });
  } catch {
    tokens = [{ type: "paragraph", raw: normalized, text: normalized } as Tokens.Paragraph];
  }

  const rendered = renderMarkdownBlockTokens(tokens, {
    idPrefix,
    path: "md",
    width,
  });
  return rendered.length > 0
    ? rendered
    : [
        renderMarkdownTextBlock({
          id: `${idPrefix}:fallback`,
          inlineTokens: [],
          plainText: normalized,
          width,
        }),
      ];
}

function renderMarkdownBlockTokens(
  tokens: readonly Token[],
  {
    idPrefix,
    path,
    width,
  }: {
    idPrefix: string;
    path: string;
    width: number;
  },
): ReactNode[] {
  const nodes: ReactNode[] = [];
  tokens.forEach((token, index) => {
    const tokenPath = `${path}:${index}`;
    switch (token.type) {
      case "space":
      case "def":
        return;
      case "heading": {
        const heading = token as Tokens.Heading;
        nodes.push(
          renderMarkdownTextBlock({
            id: `${idPrefix}:${tokenPath}`,
            inlineTokens: heading.tokens ?? [],
            plainText: heading.text,
            width,
            variant: heading.depth <= 1 ? "heading" : "subheading",
          }),
        );
        return;
      }
      case "paragraph": {
        const paragraph = token as Tokens.Paragraph;
        nodes.push(
          renderMarkdownTextBlock({
            id: `${idPrefix}:${tokenPath}`,
            inlineTokens: paragraph.tokens ?? [],
            plainText: paragraph.text,
            width,
          }),
        );
        return;
      }
      case "text": {
        const text = token as Tokens.Text;
        nodes.push(
          renderMarkdownTextBlock({
            id: `${idPrefix}:${tokenPath}`,
            inlineTokens: text.tokens ?? [],
            plainText: text.text,
            width,
          }),
        );
        return;
      }
      case "code": {
        const code = token as Tokens.Code;
        nodes.push(
          <View
            key={tokenPath}
            style={{
              width,
              paddingTop: MARKDOWN_CODE_PADDING_Y,
              paddingRight: MARKDOWN_CODE_PADDING_X,
              paddingBottom: MARKDOWN_CODE_PADDING_Y,
              paddingLeft: MARKDOWN_CODE_PADDING_X,
              borderColor: "#2d2d2d",
              borderWidth: 1,
              borderRadius: 7,
              backgroundColor: "#111111",
            }}
          >
            <Text
              id={`${idPrefix}:${tokenPath}:code`}
              cursor="text"
              style={{
                width: Math.max(1, width - MARKDOWN_CODE_PADDING_X * 2),
                font: CHAT_MONO_FONT,
                color: "#d6d6d6",
                backgroundColor: "rgba(0,0,0,0)",
                lineHeight: MARKDOWN_CODE_LINE_HEIGHT,
              }}
            >
              {stripSingleTrailingNewline(code.text)}
            </Text>
          </View>,
        );
        return;
      }
      case "list": {
        nodes.push(
          ...renderMarkdownList(token as Tokens.List, {
            idPrefix,
            path: tokenPath,
            width,
          }),
        );
        return;
      }
      case "blockquote": {
        const quote = token as Tokens.Blockquote;
        const contentWidth = Math.max(
          1,
          width - MARKDOWN_QUOTE_RAIL_WIDTH - MARKDOWN_QUOTE_GAP,
        );
        nodes.push(
          <View
            key={tokenPath}
            style={{
              width,
              display: "flex",
              flexDirection: "row",
              gap: MARKDOWN_QUOTE_GAP,
            }}
          >
            <View
              style={{
                width: MARKDOWN_QUOTE_RAIL_WIDTH,
                backgroundColor: "#3a3a3a",
                borderRadius: MARKDOWN_QUOTE_RAIL_WIDTH,
              }}
            />
            <View style={{ width: contentWidth, gap: MARKDOWN_BLOCK_GAP }}>
              {renderMarkdownBlockTokens(quote.tokens ?? [], {
                idPrefix,
                path: `${tokenPath}:quote`,
                width: contentWidth,
              })}
            </View>
          </View>,
        );
        return;
      }
      case "hr":
        nodes.push(
          <View key={tokenPath} style={{ width, height: 18 }}>
            <View
              style={{
                width,
                height: 1,
                translateY: 9,
                backgroundColor: "#303030",
              }}
            />
          </View>,
        );
        return;
      case "table":
        nodes.push(
          <View
            key={tokenPath}
            style={{
              width,
              paddingTop: MARKDOWN_CODE_PADDING_Y,
              paddingRight: MARKDOWN_CODE_PADDING_X,
              paddingBottom: MARKDOWN_CODE_PADDING_Y,
              paddingLeft: MARKDOWN_CODE_PADDING_X,
              borderColor: "#2d2d2d",
              borderWidth: 1,
              borderRadius: 7,
              backgroundColor: "#111111",
            }}
          >
            <Text
              id={`${idPrefix}:${tokenPath}:table`}
              cursor="text"
              style={{
                width: Math.max(1, width - MARKDOWN_CODE_PADDING_X * 2),
                font: CHAT_MONO_FONT,
                color: "#d6d6d6",
                backgroundColor: "rgba(0,0,0,0)",
                lineHeight: MARKDOWN_CODE_LINE_HEIGHT,
              }}
            >
              {formatMarkdownTable(token as Tokens.Table)}
            </Text>
          </View>,
        );
        return;
      case "html": {
        const html = token as Tokens.HTML;
        nodes.push(
          renderMarkdownTextBlock({
            id: `${idPrefix}:${tokenPath}`,
            inlineTokens: [],
            plainText: html.text || html.raw,
            width,
          }),
        );
        return;
      }
      default: {
        const fallback = markdownTokenText(token);
        if (!fallback) return;
        nodes.push(
          renderMarkdownTextBlock({
            id: `${idPrefix}:${tokenPath}`,
            inlineTokens: [],
            plainText: fallback,
            width,
          }),
        );
      }
    }
  });
  return nodes;
}

function renderMarkdownList(
  list: Tokens.List,
  {
    idPrefix,
    path,
    width,
  }: {
    idPrefix: string;
    path: string;
    width: number;
  },
): ReactNode[] {
  const contentWidth = Math.max(1, width - MARKDOWN_LIST_MARKER_WIDTH);
  return list.items.map((item, index) => {
    const itemPath = `${path}:item:${index}`;
    const children = renderMarkdownBlockTokens(item.tokens ?? [], {
      idPrefix,
      path: itemPath,
      width: contentWidth,
    });
    return (
      <View
        key={itemPath}
        style={{
          width,
          display: "flex",
          flexDirection: "row",
          gap: 0,
        }}
      >
        <Text
          id={`${idPrefix}:${itemPath}:marker`}
          cursor="text"
          style={{
            width: MARKDOWN_LIST_MARKER_WIDTH,
            font: CHAT_MONO_FONT,
            color: "#a7a7a7",
            backgroundColor: "rgba(0,0,0,0)",
            lineHeight: ASSISTANT_LINE_HEIGHT,
          }}
        >
          {listMarker(list, item, index)}
        </Text>
        <View style={{ width: contentWidth, gap: MARKDOWN_BLOCK_GAP }}>
          {children.length > 0
            ? children
            : renderMarkdownTextBlock({
                id: `${idPrefix}:${itemPath}:text`,
                inlineTokens: [],
                plainText: item.text,
                width: contentWidth,
              })}
        </View>
      </View>
    );
  });
}

function renderMarkdownTextBlock({
  id,
  inlineTokens,
  plainText,
  width,
  variant = "body",
}: {
  id: string;
  inlineTokens: readonly Token[];
  plainText: string;
  width: number;
  variant?: "body" | "heading" | "subheading";
}): ReactNode {
  const font =
    variant === "heading"
      ? CHAT_HEADING_FONT
      : variant === "subheading"
        ? CHAT_SUBHEADING_FONT
        : CHAT_FONT;
  const lineHeight =
    variant === "heading" ? 30 : variant === "subheading" ? 27 : ASSISTANT_LINE_HEIGHT;
  const children = inlineTokens.length > 0
    ? renderMarkdownInlineTokens(inlineTokens, variant)
    : plainText;
  return (
    <Text
      key={id}
      id={id}
      cursor="text"
      style={{
        width,
        font,
        color: "#f4f4f4",
        backgroundColor: "rgba(0,0,0,0)",
        lineHeight,
      }}
    >
      {children}
    </Text>
  );
}

function renderMarkdownInlineTokens(
  tokens: readonly Token[],
  variant: "body" | "heading" | "subheading",
): ReactNode[] {
  const nodes: ReactNode[] = [];
  tokens.forEach((token, index) => {
    const key = `i:${index}`;
    switch (token.type) {
      case "text": {
        const text = token as Tokens.Text;
        if (text.tokens && text.tokens.length > 0) {
          nodes.push(...renderMarkdownInlineTokens(text.tokens, variant));
        } else {
          nodes.push(text.text);
        }
        return;
      }
      case "escape":
        nodes.push((token as Tokens.Escape).text);
        return;
      case "strong":
        nodes.push(
          <Text key={key} style={{ font: inlineFont(variant, "bold"), color: "#ffffff" }}>
            {renderMarkdownInlineTokens((token as Tokens.Strong).tokens ?? [], variant)}
          </Text>,
        );
        return;
      case "em":
        nodes.push(
          <Text key={key} style={{ font: inlineFont(variant, "italic"), color: "#f0f0f0" }}>
            {renderMarkdownInlineTokens((token as Tokens.Em).tokens ?? [], variant)}
          </Text>,
        );
        return;
      case "del":
        nodes.push(
          <Text key={key} style={{ color: "#a8a8a8" }}>
            {renderMarkdownInlineTokens((token as Tokens.Del).tokens ?? [], variant)}
          </Text>,
        );
        return;
      case "codespan":
        nodes.push(
          <Text
            key={key}
            style={{
              font: "600 13px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
              color: "#f4f4f4",
              backgroundColor: "#242424",
              borderColor: "rgba(255,255,255,0.12)",
              borderWidth: 1,
              borderRadius: 5,
              paddingTop: 1,
              paddingRight: 5,
              paddingBottom: 2,
              paddingLeft: 5,
            }}
          >
            {(token as Tokens.Codespan).text}
          </Text>,
        );
        return;
      case "link":
        nodes.push(
          <Text key={key} style={{ color: "#8cc8ff", font: inlineFont(variant, "medium") }}>
            {renderMarkdownInlineTokens((token as Tokens.Link).tokens ?? [], variant)}
          </Text>,
        );
        return;
      case "image": {
        const image = token as Tokens.Image;
        nodes.push(
          <Text key={key} style={{ font: CHAT_BOLD_FONT, color: "#bdbdbd" }}>
            {image.text || image.href || "image"}
          </Text>,
        );
        return;
      }
      case "br":
        nodes.push("\n");
        return;
      case "html":
        nodes.push((token as Tokens.HTML).text);
        return;
      default: {
        const fallback = markdownTokenText(token);
        if (fallback) nodes.push(fallback);
      }
    }
  });
  return nodes;
}

function inlineFont(
  variant: "body" | "heading" | "subheading",
  emphasis: "bold" | "italic" | "medium",
): string {
  if (variant === "heading") {
    if (emphasis === "italic") {
      return "italic 700 21px Inter, ui-sans-serif, system-ui, sans-serif";
    }
    return CHAT_HEADING_FONT;
  }
  if (variant === "subheading") {
    if (emphasis === "italic") {
      return "italic 700 18px Inter, ui-sans-serif, system-ui, sans-serif";
    }
    return CHAT_SUBHEADING_FONT;
  }
  if (emphasis === "bold") return CHAT_BOLD_FONT;
  if (emphasis === "italic") return CHAT_ITALIC_FONT;
  return "500 16px Inter, ui-sans-serif, system-ui, sans-serif";
}

function stripSingleTrailingNewline(value: string): string {
  return value.replace(/\n$/, "");
}

function listMarker(list: Tokens.List, item: Tokens.ListItem, index: number): string {
  if (item.task) return item.checked ? "☑" : "☐";
  if (list.ordered) {
    const start = typeof list.start === "number" ? list.start : 1;
    return `${start + index}.`;
  }
  return "•";
}

function formatMarkdownTable(table: Tokens.Table): string {
  const header = table.header.map((cell) => markdownInlinePlainText(cell.tokens ?? [])).join(" | ");
  const divider = table.header.map(() => "---").join(" | ");
  const rows = table.rows.map((row) =>
    row.map((cell) => markdownInlinePlainText(cell.tokens ?? [])).join(" | "),
  );
  return [header, divider, ...rows].join("\n");
}

function markdownInlinePlainText(tokens: readonly Token[]): string {
  return tokens.map(markdownTokenText).join("");
}

function markdownTokenText(token: Token): string {
  switch (token.type) {
    case "text":
    case "escape":
    case "html":
      return (token as Tokens.Text).text ?? token.raw ?? "";
    case "codespan":
      return (token as Tokens.Codespan).text;
    case "strong":
      return markdownInlinePlainText((token as Tokens.Strong).tokens ?? []);
    case "em":
      return markdownInlinePlainText((token as Tokens.Em).tokens ?? []);
    case "del":
      return markdownInlinePlainText((token as Tokens.Del).tokens ?? []);
    case "link":
      return markdownInlinePlainText((token as Tokens.Link).tokens ?? []);
    case "image":
      return (token as Tokens.Image).text || (token as Tokens.Image).href;
    case "br":
      return "\n";
    case "paragraph":
      return (token as Tokens.Paragraph).text;
    case "heading":
      return (token as Tokens.Heading).text;
    case "code":
      return (token as Tokens.Code).text;
    default:
      return token.raw ?? "";
  }
}

function noop() {
  // Used only by measurement renders.
}

async function asyncNoop() {
  // Used only by measurement renders.
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function formatCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toUpperCase()}${value.slice(1)}`;
}

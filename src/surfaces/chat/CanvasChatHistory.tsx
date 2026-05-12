import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Text,
  View,
  createCanvasRoot,
  createVirtualWindow,
  type CanvasRoot as PretextCanvasRoot,
  type VirtualListItem,
} from "react-pretext";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import type { ChatStreamItem, ToolCallChip } from "@/lib/types";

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

const CHAT_FONT = "16px Inter, ui-sans-serif, system-ui, sans-serif";
const CHAT_MONO_FONT = "13px ui-monospace, SFMono-Regular, Menlo, monospace";
const ROW_GAP = 24;
const SIDE_PAD = 28;
const TOP_PAD = 32;
const BOTTOM_PAD = 172;
const USER_BUBBLE_MAX = 720;

export function CanvasChatHistory({
  bottomOcclusionPx = 0,
  topOcclusionPx = 0,
}: {
  bottomOcclusionPx?: number;
  topOcclusionPx?: number;
}) {
  const { stream, streaming, inFlight, bootError, ready } = useWorkspace();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<PretextCanvasRoot | null>(null);
  const rootSizeRef = useRef<Size | null>(null);
  const scrollTopRef = useRef(0);
  const stickToEndRef = useRef(true);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = useState(0);

  const rows = useMemo(
    () =>
      buildCanvasRows({
        bootError,
        inFlight,
        ready,
        stream,
        streaming,
      }),
    [bootError, inFlight, ready, stream, streaming],
  );

  const rowItems = useMemo(
    () =>
      rows.map((row) => ({
        key: row.id,
        data: row,
        estimatedHeight: estimateCanvasRowHeight(
          row,
          Math.max(320, size.width - SIDE_PAD * 2),
        ) + ROW_GAP,
      })),
    [rows, size.width],
  );

  const totalHeight = useMemo(
    () =>
      rowItems.reduce(
        (height, item) => height + (item.estimatedHeight ?? 48),
        TOP_PAD + Math.max(BOTTOM_PAD, bottomOcclusionPx),
      ),
    [bottomOcclusionPx, rowItems],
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
    const next = Math.max(0, totalHeight - size.height);
    scrollTopRef.current = next;
    setScrollTop(next);
  }, [rows.length, size.height, streaming, totalHeight]);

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
      }),
    );
  }, [bottomOcclusionPx, rowItems, scrollTop, size.height, size.width, topOcclusionPx]);

  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const maxScroll = Math.max(0, totalHeight - size.height);
    const next = clamp(scrollTopRef.current + event.deltaY, 0, maxScroll);
    scrollTopRef.current = next;
    stickToEndRef.current = maxScroll - next < 64;
    setScrollTop(next);
  };

  return (
    <div
      ref={hostRef}
      className="min-h-0 min-w-0 flex-1 overflow-hidden"
      onWheel={onWheel}
      role="log"
      aria-label="Canvas chat transcript"
      style={{ touchAction: "none" }}
    >
      <canvas
        ref={canvasRef}
        className="block size-full"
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
}: {
  rowItems: VirtualListItem<CanvasChatRow>[];
  scrollTop: number;
  width: number;
  height: number;
  bottomOcclusionPx: number;
  topOcclusionPx: number;
}): ReactNode {
  const viewport = createVirtualWindow(rowItems, {
    scrollTop,
    viewportHeight: height,
    overscan: 2,
    defaultItemHeight: 48,
  });
  const listTranslateY = TOP_PAD + topOcclusionPx - viewport.scrollTop;
  const bottomFadeHeight = Math.max(0, bottomOcclusionPx);

  return (
    <View
      style={{
        width,
        height,
        overflow: "hidden",
        backgroundColor: "#0b0b0b",
      }}
    >
      <View
        style={{
          width,
          translateY: listTranslateY,
          paddingLeft: SIDE_PAD,
          paddingRight: SIDE_PAD,
        }}
      >
        {viewport.beforeHeight > 0 && (
          <View style={{ height: viewport.beforeHeight }} />
        )}
        {viewport.items.map((item) => (
          <CanvasChatRowView
            key={item.key}
            row={item.data}
            width={Math.max(320, width - SIDE_PAD * 2)}
            height={item.height}
          />
        ))}
      </View>
      {bottomFadeHeight > 0 && (
        <View
          style={{
            translateY: height - bottomFadeHeight,
            width,
            height: bottomFadeHeight,
            backgroundColor: "rgba(11, 11, 11, 0.88)",
          }}
        />
      )}
    </View>
  );
}

function CanvasChatRowView({
  row,
  width,
  height,
}: {
  row: CanvasChatRow;
  width: number;
  height: number;
}) {
  const contentHeight = Math.max(1, height - ROW_GAP);
  if (row.kind === "message" && row.role === "user") {
    const bubbleWidth = Math.min(USER_BUBBLE_MAX, Math.max(220, width * 0.58));
    return (
      <View
        style={{
          display: "flex",
          flexDirection: "row",
          justifyContent: "flex-end",
          width,
          height,
        }}
      >
        <View
          style={{
            width: bubbleWidth,
            height: contentHeight,
            padding: 14,
            borderRadius: 14,
            backgroundColor: "#252525",
          }}
        >
          <Text style={{ font: CHAT_FONT, color: "#f3f3f3", lineHeight: 24 }}>
            {row.content}
          </Text>
        </View>
      </View>
    );
  }

  if (row.kind === "tool") {
    return (
      <View
        style={{
          width,
          height: contentHeight,
          padding: 12,
          borderColor: "#272727",
          borderWidth: 1,
          borderRadius: 8,
          backgroundColor: "#111111",
          gap: 6,
        }}
      >
        <Text style={{ font: CHAT_MONO_FONT, color: "#d4d4d4", lineHeight: 18 }}>
          {statusGlyph(row.status)} {row.name}
        </Text>
        <Text style={{ font: CHAT_FONT, color: "#9b9b9b", lineHeight: 20 }}>
          {row.summary}
        </Text>
      </View>
    );
  }

  if (row.kind === "thinking") {
    return (
      <Text style={{ font: "22px Inter, sans-serif", color: "#8a8a8a" }}>
        ...
      </Text>
    );
  }

  if (row.kind === "empty") {
    return (
      <Text style={{ font: CHAT_FONT, color: "#8a8a8a", lineHeight: 24 }}>
        {row.label}
      </Text>
    );
  }

  return (
    <View style={{ width, height: contentHeight, gap: 8 }}>
      <Text style={{ font: CHAT_FONT, color: "#f4f4f4", lineHeight: 25 }}>
        {row.content}
      </Text>
    </View>
  );
}

function buildCanvasRows({
  bootError,
  inFlight,
  ready,
  stream,
  streaming,
}: {
  bootError: string | null;
  inFlight: boolean;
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

  const rows: CanvasChatRow[] = stream.map((item, index) => {
    if (item.kind === "tool_call") {
      return {
        kind: "tool",
        id: `tool:${item.id}:${item.status}`,
        name: item.name,
        status: item.status,
        summary: summarizeTool(item),
      };
    }
    return {
      kind: "message",
      id: `msg:${item.id}:${index}`,
      role: item.role,
      content: item.content,
    };
  });
  if (streaming) {
    rows.push({ kind: "streaming", id: "streaming", content: streaming });
  } else if (inFlight && rows[rows.length - 1]?.kind !== "tool") {
    rows.push({ kind: "thinking", id: "thinking" });
  }
  return rows;
}

function estimateCanvasRowHeight(row: CanvasChatRow, contentWidth: number): number {
  if (row.kind === "tool") return 82;
  if (row.kind === "thinking") return 32;
  if (row.kind === "empty") return 44;
  const width =
    row.kind === "message" && row.role === "user"
      ? Math.min(USER_BUBBLE_MAX, Math.max(220, contentWidth * 0.58)) - 28
      : contentWidth;
  const charsPerLine = Math.max(18, Math.floor(width / 8.2));
  const lines = Math.max(1, Math.ceil(row.content.length / charsPerLine));
  const base = row.kind === "message" && row.role === "user" ? 28 : 0;
  return Math.min(720, base + lines * 25);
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

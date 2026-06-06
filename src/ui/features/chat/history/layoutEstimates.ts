import { prepareWithSegments, measureLineStats } from "@chenglou/pretext";
import { measurePretextMarkdownHeight } from "@/ui/components/PretextMarkdown";
import type { ToolCallChip } from "@/lib/types";
import {
  estimateSpecialChatRenderHeight,
  isNonForkableRenderRoute,
} from "../rendering/chatRenderRegistry";
import type {
  CodexTurn,
  CodexTurnItem,
  MessageItem,
  ToolGroupItem,
  ToolLayoutKey,
  ToolLayoutState,
  TurnLayoutRow,
} from "./types";

export const ESTIMATED_TURN_HEIGHT = 280;
export const TURN_GAP = 24;
export const OVERSCAN_TURNS = 4;
export const SCROLL_STICK_THRESHOLD = 64;
export const WIDTH_EPSILON = 2;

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

export function visibleRangeForRows({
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

export function estimateTurnHeight(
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

export function emptyToolLayoutState(): ToolLayoutState {
  return {
    openGroups: new Set(),
    openCalls: new Set(),
    rawCalls: new Set(),
  };
}

export function updateToolLayoutSet(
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

export function isToolGroupOpen(
  group: ToolGroupItem,
  toolLayout: ToolLayoutState,
): boolean {
  return toolLayout.openGroups.has(group.id);
}

export function toolOpenCallsForGroup(
  _group: ToolGroupItem,
  toolLayout: ToolLayoutState,
): ReadonlySet<string> {
  return toolLayout.openCalls;
}

export function isNonForkableOverseerContext(item: MessageItem): boolean {
  return isNonForkableRenderRoute(item);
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
  if (!toolLayout.openCalls.has(call.id)) return TOOL_CALL_HEADER_HEIGHT;
  if (toolLayout.rawCalls.has(call.id)) return TOOL_CALL_OPEN_RAW_HEIGHT;
  if (isShellToolCall(call)) return TOOL_CALL_OPEN_SHELL_HEIGHT;
  if (isInternalNotesToolCall(call)) return TOOL_CALL_OPEN_NOTE_HEIGHT;
  return TOOL_CALL_HEADER_HEIGHT + TOOL_CALL_OPEN_GENERIC_HEIGHT;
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
    styles.getPropertyValue("--lens-font-chat").trim() ||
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

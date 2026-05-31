import type { ChatStreamRow, ToolCallGroup } from "@/lib/types";

export type MessageItem = Extract<ChatStreamRow, { kind: "message" }>;
export type AuxiliaryItem = Extract<ChatStreamRow, { kind: "auxiliary" }>;
export type ToolGroupItem = ToolCallGroup;

export type CodexTurn =
  | { key: string; kind: "boot-error"; error: string }
  | { key: string; kind: "empty"; booting: boolean }
  | { key: string; kind: "turn"; items: CodexTurnItem[] };

export type CodexTurnItem =
  | { key: string; kind: "message"; item: MessageItem; messageOrdinal: number }
  | { key: string; kind: "auxiliary"; item: AuxiliaryItem }
  | { key: string; kind: "tool-call-group"; item: ToolGroupItem }
  | { key: string; kind: "streaming"; content: string }
  | { key: string; kind: "thinking" };

export type TurnLayoutRow = {
  turn: CodexTurn;
  top: number;
  height: number;
};

export type TurnLayout = {
  rows: TurnLayoutRow[];
  totalHeight: number;
};

export type HeightEntry = {
  height: number;
  width: number;
};

export type ToolLayoutKey = "openGroups" | "openCalls" | "rawCalls";

export type ToolLayoutState = {
  openGroups: ReadonlySet<string>;
  openCalls: ReadonlySet<string>;
  rawCalls: ReadonlySet<string>;
};

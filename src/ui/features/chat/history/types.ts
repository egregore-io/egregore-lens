import type { ChatStreamRow, ToolCallChip, ToolCallGroup } from "@/lib/types";

export type MessageItem = Extract<ChatStreamRow, { kind: "message" }>;
export type AuxiliaryItem = Extract<ChatStreamRow, { kind: "auxiliary" }>;
export type ToolGroupItem = ToolCallGroup;

export type CodexTurn =
  | { key: string; kind: "preview"; text: string }
  | { key: string; kind: "boot-error"; error: string }
  | { key: string; kind: "empty"; booting: boolean }
  | {
      key: string;
      kind: "turn";
      items: CodexTurnItem[];
      /** Set when the items stand for one line that opens into them. */
      work?: TurnWork;
      /** The steps of the exchange that ends here, for what came out of them. */
      made?: readonly ToolCallChip[];
      /** The answer still streams: what came of the work keeps its room and is shown at the end. */
      making?: boolean;
      /** The step that the exchange ended on, when it failed and nothing was said after it. */
      failed?: ToolCallChip;
      /** Its first items are events that are told in one line. */
      events?: boolean;
      /** Words on the way: more steps came after them. */
      between?: boolean;
    };

export type TurnWork = {
  /** Its key among the open groups. */
  id: string;
  /** The agent is at it now. */
  live: boolean;
  startedAt: number | null;
  endedAt: number | null;
};

export type CodexTurnItem =
  | {
      key: string;
      kind: "message";
      item: MessageItem;
      messageOrdinal: number;
      // True only for the single actively-growing tail row while a turn is in
      // flight. Drives the reasoning chip's "Thinking" → "Thought" flip and the
      // assistant text streaming cursor: once the next row renders (or the turn
      // ends), this row is no longer the tail and reads as done.
      streaming: boolean;
    }
  | { key: string; kind: "auxiliary"; item: AuxiliaryItem }
  | { key: string; kind: "tool-call-group"; item: ToolGroupItem }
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

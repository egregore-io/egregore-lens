import { createContext } from "react";
import type { CodexTurn } from "../../history/types";
import type { LensChatViewModel } from "../adapters/chatContractAdapter";

// Only mounted projections of one editor share reading gestures. A peer
// restores the saved message anchor at its own width, never a pixel scrollTop.
export type ReadingPeers = Set<(origin: HTMLElement) => void>;
// Exact remote recipients can share a display name across different nodes.
export const ChatReadingScope = createContext<string | null>(null);
export const ChatReadingPeers = createContext<ReadingPeers | null>(null);

export type ReadThrough = Pick<LensChatViewModel["messages"][number], "id" | "timestamp">;
export type ReadingPosition = {
  rowId: string;
  width?: number;
  offset: number;
  readThrough?: ReadThrough;
  /** The version of the chat it was read in. Another one arranges the rows in its own way. */
  version?: string;
  /** The message that stood there, which every version has. */
  message?: { id: string; offset: number };
};

// Keep only enough information to find the turn in a new projection. No
// transcript text, DOM nodes or session state survive a pane being closed.
const positions = new Map<string, ReadingPosition>();
const MAX_POSITIONS = 64;

export function readingKey(chat: Pick<LensChatViewModel, "surfaceId" | "sessionId" | "chatId">) {
  return JSON.stringify([chat.surfaceId, chat.sessionId, chat.chatId]);
}

export function storeReadingPosition(key: string, position: ReadingPosition) {
  positions.delete(key);
  if (positions.size >= MAX_POSITIONS) positions.delete(positions.keys().next().value!);
  positions.set(key, position);
}

export function readingPosition(key: string) {
  return positions.get(key);
}

export function forgetReadingPosition(key: string) {
  positions.delete(key);
}

// The turn's React key includes its final item, which can change as a reply
// streams. The first row stays the same when content is added to the turn.
export function turnAnchor(turn: CodexTurn) {
  return turn.kind === "turn" ? turn.items[0]?.key : undefined;
}

const MESSAGE_ROW = "[data-chat-row-id]";

/** Where a row is; its marker may draw no box of its own. */
function rowTop(row: HTMLElement): DOMRect | null {
  for (const node of [row, ...row.children]) if (node.getClientRects().length) return node.getBoundingClientRect();
  return null;
}

/** The message one reads: the one that fills the view from above, else the first that begins in it. */
function messageInSight(scroller: HTMLElement, top: number): ReadingPosition["message"] {
  const view = scroller.getBoundingClientRect().bottom - top;
  let above: ReadingPosition["message"];
  for (const node of scroller.querySelectorAll<HTMLElement>(MESSAGE_ROW)) {
    const place = rowTop(node);
    if (!place || place.bottom <= top) continue;
    const message = { id: node.dataset.chatRowId!, offset: place.top - top };
    if (place.top >= top) return place.top < top + view ? message : above ?? message;
    if (place.bottom - top > view * 0.4) return message;
    above = message;
  }
  return above;
}

/** Where a message is drawn, and its turn. In a version that tells it in one line with others, that line. */
export function messagePlace(scroller: HTMLElement, id: string): { place: DOMRect; turn: HTMLElement } | null {
  const row = Array.from(scroller.querySelectorAll<HTMLElement>(MESSAGE_ROW)).find((node) => node.dataset.chatRowId === id) ??
    Array.from(scroller.querySelectorAll<HTMLElement>("[data-chat-row-ids]")).find((node) => node.dataset.chatRowIds!.split(" ").includes(id));
  const place = row && rowTop(row);
  const turn = row?.closest<HTMLElement>("[data-reading-row]");
  return place && turn ? { place, turn } : null;
}

/** The same place, told by the turn that holds its message in the version drawn now. */
export function carryReadingPosition(key: string, saved: ReadingPosition, turn: HTMLElement, place: DOMRect, version: string): ReadingPosition {
  const carried = { ...saved, version, rowId: turn.dataset.readingRow!, offset: saved.message!.offset + turn.getBoundingClientRect().top - place.top };
  positions.set(key, carried);
  return carried;
}

/** The same place, told by the turn of its message, which is not drawn just now. */
export function moveReadingPosition(key: string, saved: ReadingPosition, rowId: string): void {
  positions.set(key, { ...saved, rowId, offset: saved.message!.offset });
}

/** How many messages and steps stand before a message in these turns. */
export function rowsBefore(turns: readonly CodexTurn[], id: string): number {
  let count = 0;
  for (const turn of turns) {
    if (turn.kind !== "turn") continue;
    for (const item of turn.items) {
      if (item.kind !== "thinking" && item.item.id === id) return count;
      count += item.kind === "tool-call-group" ? item.item.calls.length : 1;
    }
  }
  return count;
}

export function holdsRow(turn: CodexTurn, id: string): boolean {
  return turn.kind === "turn" && turn.items.some((item) => item.kind !== "thinking" && item.item.id === id);
}

export function rememberReadingPosition(
  key: string,
  scroller: HTMLElement,
  topInset: number,
  readThrough?: ReadThrough,
  version?: string,
) {
  if (scroller.clientHeight <= 0) return;
  const top = scroller.getBoundingClientRect().top + topInset;
  const rows = scroller.querySelectorAll<HTMLElement>("[data-reading-row]");
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= top || !row.dataset.readingRow) continue;
    storeReadingPosition(key, { width: scroller.clientWidth, rowId: row.dataset.readingRow, offset: rect.top - top, readThrough, version, message: version ? messageInSight(scroller, top) : undefined });
    return;
  }
}

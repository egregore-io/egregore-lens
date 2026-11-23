// Which transcript message a selection belongs to. The transcript marks each
// message row with CHAT_ROW_ATTRIBUTE; a quote is taken from exactly one.
//
// A selection whose words fall in two or more messages is refused ("spans"):
// a quote carries one author, one time and one message id, so the user picks
// the words of one message (or quotes each message on its own). Edges that
// carry no words, such as a triple-click that reaches the start of the next
// message, do not count as a second message.

export const CHAT_ROW_ATTRIBUTE = "data-chat-row-id";

export type MessageSelection =
  | { kind: "none" }
  | { kind: "one"; rowId: string; text: string }
  | { kind: "spans"; text: string };

export function chatRowElement(node: Node | null, scope: Element): Element | null {
  const element = node instanceof Element ? node : (node?.parentElement ?? null);
  const row = element?.closest(`[${CHAT_ROW_ATTRIBUTE}]`) ?? null;
  return row && scope.contains(row) ? row : null;
}

export function chatRowIdAt(node: Node | null, scope: Element): string | null {
  return chatRowElement(node, scope)?.getAttribute(CHAT_ROW_ATTRIBUTE) ?? null;
}

// The selected words inside one row, as the selection reads them (with its
// line breaks between paragraphs and list items, which a bare Range string
// drops). A part of the selection is read by selecting it for a moment.
function rowWords(selection: Selection, range: Range, row: Element): string {
  const inside = row.contains(range.startContainer) && row.contains(range.endContainer);
  if (inside) return selection.toString().trim();
  const part = range.cloneRange();
  if (!row.contains(range.startContainer)) part.setStart(row, 0);
  if (!row.contains(range.endContainer)) part.setEnd(row, row.childNodes.length);
  if (!part.toString().trim()) return "";
  selection.removeAllRanges();
  selection.addRange(part);
  const words = selection.toString().trim();
  selection.removeAllRanges();
  selection.addRange(range);
  return words;
}

/** The selected words inside `scope`, and the one message they belong to. */
export function readMessageSelection(scope: Element, selection: Selection | null): MessageSelection {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return { kind: "none" };
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(scope)) return { kind: "none" };
  const whole = selection.toString().trim();
  if (!whole) return { kind: "none" };
  const touched: { rowId: string; text: string }[] = [];
  for (const row of scope.querySelectorAll(`[${CHAT_ROW_ATTRIBUTE}]`)) {
    if (!range.intersectsNode(row)) continue;
    const text = rowWords(selection, range, row);
    if (text) touched.push({ rowId: row.getAttribute(CHAT_ROW_ATTRIBUTE)!, text });
  }
  if (touched.length === 1 && selection.rangeCount === 1) {
    return { kind: "one", ...touched[0]! };
  }
  if (touched.length === 0) return { kind: "none" };
  return { kind: "spans", text: whole };
}

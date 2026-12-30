// One item is one row, however often it is passed on. Nexus gives every item one id. A copy that
// comes later from another source has that same id, and names its own id among its `aliases`.
// Only ids decide here, never words: the same thing said twice has two ids, and stays twice.
// Where nothing names an alias, the rows come back as they are.
import { aliasesOf, savedHookDocument, type NexusStreamRow } from "./sessionStreamStore";

type Kind = "text" | "thinking" | "user_input" | "tool_call";
interface Item { kind: Kind; id: string; aliases: readonly string[]; data?: Record<string, unknown> }
/** What one source said of an item. A saved text can come in pieces. */
interface Copy { sign: string; at: number[]; text: string }

const words = (value: unknown) => typeof value === "string" ? value.trim() : "";

function itemOf(row: NexusStreamRow): Item | null {
  if (row.evidence) {
    const document = savedHookDocument(row);
    const data = document?.data;
    if (!data) return null;
    const id = document.kind === "tool_call" ? words(data.id)
      : document.kind === "text" || document.kind === "thinking" ? words(data.itemId) || words(data.item_id)
      : document.kind === "user_input" ? words(data.clientMessageId) || words(data.client_message_id) || words(data.messageId) || words(data.message_id) : "";
    return id ? { kind: document.kind as Kind, id, aliases: aliasesOf(data), data } : null;
  }
  const kind = row.tool?.id ? "tool_call" : row.role === "operator" ? "user_input" : row.channel === "reasoning" ? "thinking" : row.channel ? null : "text";
  const id = kind === "tool_call" ? words(row.tool!.id) : words(row.messageId);
  return kind && id ? { kind, id, aliases: aliasesOf(row) } : null;
}

const ended = (status: unknown) => ["done", "completed", "error", "failed", "cancelled"].includes(words(status));

function withDocument(row: NexusStreamRow, kind: string, data: Record<string, unknown>): NexusStreamRow {
  const entry = row.evidence!.entry;
  const payload = entry.record.payload as { event?: Record<string, unknown> } | undefined;
  const event = { ...(payload?.event ?? entry.hook), document: { kind, data } };
  return { ...row, evidence: { ...row.evidence!, entry: payload?.event ? { ...entry, record: { ...entry.record, payload: { ...payload, event } } } : { ...entry, hook: event } } };
}
/** The record stays where it is, and shows nothing: a gap before it is still known. */
const silent = (row: NexusStreamRow) => withDocument(row, "commands", { commands: [] });

const turnOf = (row: NexusStreamRow) => words(row.turnId);

function hasDistinctTurn(rows: readonly NexusStreamRow[], last: readonly number[], index: number): boolean {
  const currTurn = turnOf(rows[index]!);
  if (!currTurn) return false;
  return last.some((at) => {
    const prevTurn = turnOf(rows[at]!);
    return prevTurn !== "" && prevTurn !== currTurn;
  });
}

function explicitOccurrenceOf(row: NexusStreamRow): string {
  const occ = words(row.occurrenceId);
  return occ && !occ.startsWith("nexus-occurrence:") ? occ : "";
}

function explicitSavedOccurrence(data: Record<string, unknown> | undefined): string {
  const occ = words(data?.occurrenceId) || words(data?.occurrence_id);
  return occ && !occ.startsWith("nexus-occurrence:") ? occ : "";
}

function hasDistinctOccurrence(rows: readonly NexusStreamRow[], last: readonly number[], index: number): boolean {
  const currOcc = explicitOccurrenceOf(rows[index]!);
  return last.some((at) => explicitOccurrenceOf(rows[at]!) !== currOcc);
}

function isOperatorRow(row: NexusStreamRow, item: Item | null): boolean {
  if (item?.kind === "user_input") return true;
  if (row.evidence) return savedHookDocument(row)?.kind === "user_input";
  return row.role === "operator";
}

function hasOperatorBetween(
  rows: readonly NexusStreamRow[],
  items: readonly (Item | null)[],
  start: number,
  end: number,
): boolean {
  for (let at = start + 1; at < end; at += 1) {
    if (isOperatorRow(rows[at]!, items[at] ?? null)) return true;
  }
  return false;
}

function sameLiveCopy(
  rows: readonly NexusStreamRow[],
  items: readonly (Item | null)[],
  last: readonly number[],
  index: number,
  kind: Kind,
): boolean {
  if (kind === "tool_call") return false;
  if (hasDistinctTurn(rows, last, index)) return false;
  if (hasDistinctOccurrence(rows, last, index)) return false;
  const prevText = last.reduce((best, at) => {
    const text = rows[at]!.text.trim();
    return text.length > best.length ? text : best;
  }, "");
  const currText = rows[index]!.text.trim();
  if (prevText.length > 0 && prevText === currText) return true;
  if (hasOperatorBetween(rows, items, last[last.length - 1]!, index)) return false;
  return prevText.length === 0
    || currText.length === 0
    || currText.startsWith(prevText)
    || prevText.startsWith(currText);
}

export function oneRowPerItem(rows: readonly NexusStreamRow[], incomplete: (row: NexusStreamRow) => boolean): readonly NexusStreamRow[] {
  const items = rows.map(itemOf);
  const key = (kind: Kind, id: string) => `${kind}\u0000${id}`;
  const liveCounts = new Map<string, number>();
  let hasAlias = false;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    if (item.aliases.length) hasAlias = true;
    if (!rows[i]!.evidence && item.kind !== "tool_call") {
      const k = key(item.kind, item.id);
      liveCounts.set(k, (liveCounts.get(k) ?? 0) + 1);
    }
  }
  const hasDupLiveId = [...liveCounts.values()].some((count) => count > 1);
  if (!hasAlias && !hasDupLiveId) return rows;
  // The id that Nexus gave out, by every other name.
  const given = new Map<string, string>();
  for (const item of items) for (const alias of item?.aliases ?? []) if (alias !== item!.id) given.set(key(item!.kind, alias), item!.id);
  const itemId = (kind: Kind, id: string) => {
    const seen = new Set<string>();
    while (!seen.has(id) && given.has(key(kind, id))) { seen.add(id); id = given.get(key(kind, id))!; }
    return id;
  };
  const affected = new Set<string>();
  for (const item of items) if (item?.aliases.length) affected.add(key(item.kind, itemId(item.kind, item.id)));
  for (const [k, count] of liveCounts) if (count > 1) {
    const split = k.indexOf("\u0000");
    const kind = k.slice(0, split) as Kind;
    affected.add(key(kind, itemId(kind, k.slice(split + 1))));
  }

  const out: (NexusStreamRow | null)[] = [...rows];
  const savedItems = new Map<string, Copy[]>();
  const liveItems = new Map<string, number[][]>();
  items.forEach((item, index) => {
    if (!item) return;
    const id = itemId(item.kind, item.id), group = key(item.kind, id);
    if (!affected.has(group)) return;
    const late = item.aliases.length > 0 || item.id !== id;
    const sign = late ? JSON.stringify([item.id, ...item.aliases]) : "";
    if (rows[index]!.evidence) {
      const copies = savedItems.get(group) ?? [];
      savedItems.set(group, copies);
      const copy = copies.find((one) => one.sign === sign);
      if (copy) { copy.at.push(index); copy.text += words(item.data!.text) ? String(item.data!.text) : ""; }
      else copies.push({ sign, at: [index], text: typeof item.data!.text === "string" ? item.data!.text : "" });
      return;
    }
    // Without another name the same id can also stand for something said later (some programs count anew).
    const heard = liveItems.get(group) ?? [];
    liveItems.set(group, heard);
    const last = heard.at(-1);
    const lateBefore = last?.every((at) => items[at]!.aliases.length > 0 || items[at]!.id !== id);
    const sameLiveId = last && !late && !lateBefore && sameLiveCopy(rows, items, last, index, item.kind);
    if (last && (late || lateBefore || sameLiveId)) last.push(index);
    else heard.push([index]);
  });

  for (const [group, copies] of savedItems) {
    // Only normalize/strip occurrenceId on saved rows when an alias copy participates.
    if (copies.every((copy) => copy.sign === "")) continue;
    const kind = group.slice(0, group.indexOf("\u0000")) as Kind, id = group.slice(kind.length + 1);
    const named = (index: number, more: Record<string, unknown> = {}) => {
      // The id says which item it is. An occurrence names one passing on of it, and they differ.
      const { occurrenceId: _one, occurrence_id: _other, ...data }: Record<string, unknown> = { ...items[index]!.data!, ...more };
      if (kind === "tool_call") data.id = id;
      else if (kind === "user_input") data.clientMessageId = id;
      else data.itemId = id;
      return withDocument(rows[index]!, kind, data);
    };
    if (kind === "tool_call") {
      let whole = false;
      for (const at of copies.flatMap((copy) => copy.at).sort((a, b) => a - b)) {
        const { status, content } = items[at]!.data!;
        // A later copy that knows less says nothing.
        out[at] = whole && !(ended(status) && typeof content === "string" && content) ? silent(rows[at]!) : named(at);
        whole ||= ended(status) && typeof content === "string" && content.length > 0;
      }
      continue;
    }
    const first = copies[0]!;
    const best = copies.reduce((one, other) => other.text.trim().length > one.text.trim().length ? other : one);
    for (const copy of copies) copy.at.forEach((at, piece) => {
      if (copy !== first) out[at] = silent(rows[at]!);
      else if (best === first) out[at] = named(at);
      else out[at] = piece ? silent(rows[at]!) : named(at, { text: best.text });
    });
  }

  for (const [group, heard] of liveItems) {
    const kind = group.slice(0, group.indexOf("\u0000")) as Kind, id = group.slice(kind.length + 1);
    for (const copies of heard) {
      if (copies.length === 1 && items[copies[0]!]!.id === id) continue;
      const known = (at: number) => {
        const row = rows[at]!;
        return kind === "tool_call" ? (ended(row.tool!.status) ? 1e9 : 0) + (row.tool!.result?.length ?? 0) : row.text.trim().length;
      };
      const best = copies.reduce((one, other) => {
        const otherKnown = known(other), oneKnown = known(one);
        if (otherKnown !== oneKnown) return otherKnown > oneKnown ? other : one;
        return incomplete(rows[one]!) && !incomplete(rows[other]!) ? other : one;
      });
      const first = rows[copies[0]!]!, most = rows[best]!;
      // It is the row that is there already, unless that one never came to its end.
      const stays = incomplete(first) && !incomplete(most) ? most : first;
      copies.forEach((at) => { out[at] = null; });
      out[copies[0]!] = {
        ...most, id: stays.id, occurrenceId: stays.occurrenceId, streamEventId: stays.streamEventId, sourceSeq: stays.sourceSeq, when: first.when,
        ...(kind === "tool_call" ? { messageId: stays.messageId, tool: { ...most.tool!, id } } : { messageId: id }),
      };
    }
    // The saved and the live copy are the same item. Where one knows more, the other says it too.
    const savedCopies = savedItems.get(group);
    const saved = savedCopies?.[0];
    if (!saved || heard.length !== 1 || kind === "tool_call") continue;
    const liveIndices = heard[0]!;
    const at = liveIndices[0]!, live = out[at]!;
    const hasAliasCopy = savedCopies.some((copy) => copy.sign !== "")
      || liveIndices.some((idx) => items[idx]!.aliases.length > 0 || items[idx]!.id !== id);
    if (!hasAliasCopy) {
      const liveOcc = explicitOccurrenceOf(live);
      const incompatibleSaved = saved.at.some((place) => {
        const savedOcc = explicitSavedOccurrence(items[place]?.data);
        return savedOcc !== liveOcc;
      });
      if (incompatibleSaved) continue;
    }
    const text = savedCopies.reduce((one, copy) => copy.text.trim().length > one.length ? copy.text : one, "");
    if (incomplete(live) || live.text === text) continue;
    if (text.trim().length >= live.text.trim().length) out[at] = { ...live, text };
    else saved.at.forEach((place, piece) => {
      const document = savedHookDocument(out[place]!)!;
      out[place] = piece ? silent(rows[place]!) : withDocument(out[place]!, kind, { ...document.data, text: live.text });
    });
  }
  return out.filter((row): row is NexusStreamRow => row !== null);
}

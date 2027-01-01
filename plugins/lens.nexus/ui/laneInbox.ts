import { programWords } from "./programWords";
// The lane inbox (card "nexus comments come as tool
// chips; I don't want it to look like a tool chip, instead we put it in
// something like an inbox"). In an agent's session lane, what Nexus delivered
// to the agent is taken out of the conversation and kept here, in two kinds:
//
// - MESSAGES: anything that arrived from a channel or a DM, whoever wrote it;
// - NOTIFICATIONS: everything else Nexus delivers (kind="notification":
//   source pushes such as the pull-request watcher, reminders, delivery
//   reports). `kind` decides before `scope`: notifications arrive marked
//   scope="dm" as well.
//
// The agent program's own events (a task notification, a subagent's report)
// are not Nexus deliveries: they are harness notices and stay in the
// conversation. Pure: no rendering, no storage.
import type { NexusConversationRow } from "./chatContract";
import type { ConversationMode } from "./runtime";
import type { NexusStreamRow } from "./sessionStreamStore";
import { nexusBlockAt, parseNexusSegments, type NexusBlock } from "./signalTile";
import { unwrapPastedContent } from "./pastedContent";
import {
  formatFileDiscussionBadge,
  isFileDiscussion,
  parseTaskDiscussion,
  type DiscussionMessage,
} from "./messageThread";
import { hasRecordedOperatorOrigin } from "./injectedSystemNotice";
import { parseHarnessNotice } from "./harnessNoticeParser";
import { noticeHeadline, summarizeStructuredNotice } from "./jobNotice";

/** A direct message to the agent, a post in a channel it received, or a
 * notification (everything else Nexus delivers). Operator: "things
 * sent through channels count as dms, that is wrong". */
export type InboxCategory = "dm" | "channel" | "notification";

/** The kinds in the order the inbox shows them. */
export const INBOX_CATEGORIES: readonly InboxCategory[] = ["dm", "channel", "notification"];

/** A message someone wrote to the agent (a DM or a channel post), as opposed
 * to a notification. */
export function isPersonMessage(item: Pick<InboxItem, "category">): boolean {
  return item.category !== "notification";
}

/** How a message reached the agent: in its session, waiting because the
 * agent is busy, or (a delivery report) not delivered at all. */
export type InboxDelivery = "delivered" | "held" | "failed";

/** A Nexus delivery report about a send that did not arrive. */
export type InboxFailure = {
  to: string;
  session: string | null;
  error: string;
  reason: string;
};

export type InboxItem = {
  /** The bus message id, else a key made from the turn that carried it. */
  id: string;
  /** The transcript row the item arrived in (none for a held message). */
  rowKey: string | null;
  from: string;
  kind: string;
  scope: string;
  thread: string | null;
  category: InboxCategory;
  body: string;
  /** When the turn carrying it reached Lens: arrival order only (a
   * replayed live lane is stamped when Lens received it). */
  when: number;
  /** The Gateway's creation time: undefined until asked, null when it could
   * not be read. Shown; `when` never is (see itemTime). */
  created?: number | null;
  delivery: InboxDelivery;
  /** When a held message started waiting. */
  heldSince?: number;
  failure?: InboxFailure | null;
  /** An Action Board comment carried by the message. */
  discussion?: DiscussionMessage | null;
};

/** What this viewer has read. New is worked out from the ORDER items
 * arrived in, after `anchor` (the newest item the inbox had to show at its
 * first sight of this chat); a Lens restart replays a live lane with fresh
 * arrival times, so time alone cannot tell old from new. `anchor` null: the
 * first sight has not placed it yet, nothing is new. `anchor` absent, or not
 * among the items (it fell out of the loaded window): items that arrived
 * after `since`. An opened item is not new. A failed delivery needs the
 * viewer until dismissed. */
export type InboxReads = {
  since: number;
  anchor?: string | null;
  read: ReadonlySet<string>;
  dismissed: ReadonlySet<string>;
};

export const INBOX_PEEK_COUNT = 3;

/** DM, channel post or notification, from the block's own marks: `kind`
 * decides first (notifications arrive marked scope="dm" too), then a channel
 * (a thread name, or scope="thread"), then a DM. */
export function classifyBusBlock(block: Pick<NexusBlock, "kind" | "scope" | "thread">): InboxCategory {
  if (block.kind.trim().toLowerCase() === "notification") return "notification";
  const scope = block.scope.trim().toLowerCase();
  if (block.thread || scope === "thread") return "channel";
  if (scope === "dm") return "dm";
  return "notification";
}

const LEADING_IMAGE_MARKERS_RE =
  /^(?:[ \t]*\[Image #\d+\](?:[ \t]+\[Image #\d+\])*[ \t]*\r?\n(?:[ \t]*\r?\n)*)+/i;

/** The envelope the daemon writes at the start of `text`: one or more
 * nexus-batch wrappers (each holding only nexus elements) and bare nexus
 * elements, with only whitespace between them (adjacent batches included).
 * Leading image attachment markers (`[Image #N]` on their own lines) may
 * precede the envelope. Returns where the last one ends, or -1 when the text
 * does not start with one. */
function envelopeEnd(text: string): number {
  const skip = (at: number) => {
    while (at < text.length && /\s/.test(text[at]!)) at += 1;
    return at;
  };
  /** One whole batch starting at `at`: where it ends, or -1. */
  const batchEnd = (at: number) => {
    const opener = /^<nexus-batch(?![\w-])[^>]*>/.exec(text.slice(at, at + 4096));
    if (!opener) return -1;
    let cursor = at + opener[0].length;
    let blocks = 0;
    for (;;) {
      cursor = skip(cursor);
      const block = nexusBlockAt(text, cursor);
      if (!block) break;
      cursor += block[0].length;
      blocks += 1;
    }
    return blocks && text.startsWith("</nexus-batch>", cursor) ? cursor + "</nexus-batch>".length : -1;
  };
  // Blank lines may lead; the envelope's own line may not be indented as
  // code (four spaces or a tab).
  const lead = /^(?:[ \t]*\r?\n)*([ \t]*)/.exec(text)!;
  if (lead[1]!.includes("\t") || lead[1]!.length >= 4) return -1;
  let at = lead[0].length;
  const imageMarkers = LEADING_IMAGE_MARKERS_RE.exec(text.slice(at));
  if (imageMarkers) {
    at += imageMarkers[0].length;
    const afterImageLead = /^([ \t]*)/.exec(text.slice(at))!;
    if (afterImageLead[1]!.includes("\t") || afterImageLead[1]!.length >= 4) return -1;
    at += afterImageLead[0].length;
  }
  let end = -1;
  for (;;) {
    const batch = batchEnd(at);
    const block = batch < 0 ? nexusBlockAt(text, at) : null;
    if (batch < 0 && !block) break;
    end = batch >= 0 ? batch : at + block![0].length;
    at = skip(end);
  }
  return end;
}

export type SessionDelivery = {
  /** The turn's text once its paste envelope is removed. */
  body: string;
  /** The daemon's envelope alone. */
  envelope: string;
  /** What the person typed after it, on its own line, or "". */
  typed: string;
  items: InboxItem[];
};

/** THE one classification of an agent session row as a Nexus delivery,
 * shared by the conversation (which draws a trace for it) and the inbox
 * (which lists its items). A delivery is input (never the agent's own text),
 * not a tool call, saved evidence, reasoning or a harness notice (a
 * subagent's report or a task notification, even one quoting a nexus tag),
 * whose text, once the paste envelope is removed, IS the daemon's envelope,
 * anchored at its start. Text after it counts as the person's own only when
 * it begins on a new line; anything else keeps the whole turn in the
 * conversation, as typed. */
export function sessionDelivery(
  row: NexusConversationRow,
  mode: ConversationMode = "session",
  laneKey?: string | null,
): SessionDelivery | null {
  if (
    mode !== "session" ||
    hasRecordedOperatorOrigin(row) ||
    !row.mine ||
    row.tool ||
    row.evidence ||
    row.channel === "reasoning" ||
    row.channel === "compaction" ||
    row.channel === "command"
  ) return null;
  // Every transcript change classifies the whole lane (thousands of rows):
  // a row already seen with the same key, time and text fingerprint is not
  // parsed again. Proper LRU promotion keeps the active chat's working set
  // hot, and non-delivery rows retain zero raw body strings.
  const fp = fingerprintBody(row.body);
  const resolvedLane = normalizeLaneKey(laneKey) ?? normalizeLaneKey(row.sessionId);
  const cached = DELIVERY_CACHE.get(row.key);
  if (
    cached &&
    cached.when === row.when &&
    cached.bodyLen === fp.len &&
    cached.hashHi === fp.hi &&
    cached.hashLo === fp.lo
  ) {
    // Promote hit to MRU so the active chat never loses its working set.
    DELIVERY_CACHE.delete(row.key);
    DELIVERY_CACHE.set(row.key, cached);
    if (resolvedLane && cached.laneKey !== resolvedLane) {
      unindexDeliveryKey(cached.laneKey, row.key);
      cached.laneKey = resolvedLane;
      indexDeliveryKey(resolvedLane, row.key);
    }
    return cached.result;
  }
  const result = classifyDelivery(row);
  if (cached) {
    unindexDeliveryKey(cached.laneKey, row.key);
    DELIVERY_CACHE.delete(row.key);
  }
  const entry: DeliveryCacheEntry = {
    bodyLen: fp.len,
    hashHi: fp.hi,
    hashLo: fp.lo,
    when: row.when,
    laneKey: resolvedLane,
    result,
  };
  DELIVERY_CACHE.set(row.key, entry);
  if (resolvedLane) indexDeliveryKey(resolvedLane, row.key);
  while (DELIVERY_CACHE.size > DELIVERY_CACHE_CAPACITY) {
    const oldestKey = DELIVERY_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = DELIVERY_CACHE.get(oldestKey);
    DELIVERY_CACHE.delete(oldestKey);
    if (evicted) unindexDeliveryKey(evicted.laneKey, oldestKey);
  }
  return result;
}

export const DELIVERY_CACHE_CAPACITY = 500;

type DeliveryCacheEntry = {
  bodyLen: number;
  hashHi: number;
  hashLo: number;
  when: number;
  laneKey: string | null;
  result: SessionDelivery | null;
};

const DELIVERY_CACHE = new Map<string, DeliveryCacheEntry>();
const DELIVERY_CACHE_KEYS_BY_LANE = new Map<string, Set<string>>();

function normalizeLaneKey(laneKey: string | null | undefined): string | null {
  if (typeof laneKey !== "string") return null;
  const trimmed = laneKey.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function fingerprintBody(text: string): { len: number; hi: number; lo: number } {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  return { len, hi: h1 >>> 0, lo: h2 >>> 0 };
}

function indexDeliveryKey(laneKey: string, rowKey: string): void {
  let set = DELIVERY_CACHE_KEYS_BY_LANE.get(laneKey);
  if (!set) {
    set = new Set();
    DELIVERY_CACHE_KEYS_BY_LANE.set(laneKey, set);
  }
  set.add(rowKey);
}

function unindexDeliveryKey(laneKey: string | null, rowKey: string): void {
  if (!laneKey) return;
  const set = DELIVERY_CACHE_KEYS_BY_LANE.get(laneKey);
  if (!set) return;
  set.delete(rowKey);
  if (set.size === 0) DELIVERY_CACHE_KEYS_BY_LANE.delete(laneKey);
}

/** Evict every DELIVERY_CACHE entry belonging to a closed or evicted chat lane. */
export function evictDeliveryCacheForLane(
  laneKeys: string | readonly (string | null | undefined)[],
): number {
  const keys = Array.isArray(laneKeys) ? laneKeys : [laneKeys];
  let evicted = 0;
  for (const raw of keys) {
    const lane = normalizeLaneKey(raw);
    if (!lane) continue;
    const rowKeys = DELIVERY_CACHE_KEYS_BY_LANE.get(lane);
    if (!rowKeys) continue;
    DELIVERY_CACHE_KEYS_BY_LANE.delete(lane);
    for (const rowKey of rowKeys) {
      if (DELIVERY_CACHE.delete(rowKey)) evicted += 1;
    }
  }
  return evicted;
}

/** Clear all cached row classifications (used on dispose / source reset / tests). */
export function clearDeliveryCache(): void {
  DELIVERY_CACHE.clear();
  DELIVERY_CACHE_KEYS_BY_LANE.clear();
}

/** Current entry count of the bounded DELIVERY_CACHE LRU (for tests and telemetry). */
export function deliveryCacheSize(): number {
  return DELIVERY_CACHE.size;
}

function classifyDelivery(row: NexusConversationRow): SessionDelivery | null {
  const body = unwrapPastedContent(row.body);
  if (!body.includes("<nexus") || parseHarnessNotice(body)) return null;
  const end = envelopeEnd(body);
  if (end < 0) return null;
  const rest = body.slice(end);
  if (rest.trim() && !/^[ \t]*\r?\n/.test(rest)) return null;
  const envelope = body.slice(0, end);
  return { body, envelope, typed: rest.trim(), items: blockItems(row, envelope) };
}

/** A turn Nexus delivered into an agent's session (see sessionDelivery). */
export function isBusDeliveryRow(
  row: NexusConversationRow,
  mode: ConversationMode,
  laneKey?: string | null,
): boolean {
  return sessionDelivery(row, mode, laneKey) !== null;
}

const DELIVERY_FAILED = /^Delivery to (.+?)(?: \((s_[\w-]+)\))? failed \(([^)]*)\):?\s*([\s\S]*)$/;

/** A Nexus delivery report ("Delivery to peer (s_…) failed (contract_error):
 * …"), or null. Only Nexus itself reports deliveries. */
export function parseDeliveryFailure(from: string, kind: string, body: string): InboxFailure | null {
  if (from.trim().toLowerCase() !== "nexus" || kind.trim().toLowerCase() !== "notification") return null;
  const match = DELIVERY_FAILED.exec(body.trim());
  if (!match) return null;
  return { to: match[1]!.trim(), session: match[2] ?? null, error: match[3]!.trim(), reason: match[4]!.trim() };
}

const QUIET_CHANNELS: ReadonlySet<string> = new Set(["ticket-updates"]);

function blockItems(row: NexusConversationRow, envelope: string): InboxItem[] {
  const items: InboxItem[] = [];
  let index = 0;
  for (const segment of parseNexusSegments(envelope)) {
    if (segment.type !== "nexus") continue;
    const { block } = segment;
    if (block.thread && QUIET_CHANNELS.has(block.thread)) continue;
    const failure = parseDeliveryFailure(block.from, block.kind, block.body);
    const discussion = parseTaskDiscussion(block.body);
    items.push({
      id: block.id || `${row.key}#${index}`,
      rowKey: row.key,
      from: block.from,
      kind: block.kind,
      scope: block.scope,
      thread: block.thread,
      category: classifyBusBlock(block),
      body: discussion ? discussion.content : programWords(block.body, "preview"),
      when: row.when,
      delivery: failure ? "failed" : "delivered",
      ...(failure ? { failure } : {}),
      ...(discussion ? { discussion } : {}),
    });
    index += 1;
  }
  return items;
}

/** The inbox items one turn carries, in order; none for any other row. */
export function rowInboxItems(
  row: NexusConversationRow,
  mode: ConversationMode = "session",
  laneKey?: string | null,
): InboxItem[] {
  return sessionDelivery(row, mode, laneKey)?.items ?? [];
}

/** The text a delivered turn carries after the daemon's envelope (what the
 * person typed after a paste), or "". */
export function rowTextOutsideBlocks(row: NexusConversationRow, laneKey?: string | null): string {
  return sessionDelivery(row, "session", laneKey)?.typed ?? "";
}

/** Every inbox item in the lane's rows, oldest first, each once. */
export function inboxItemsFromRows(
  rows: readonly NexusConversationRow[],
  mode: ConversationMode = "session",
  laneKey?: string | null,
): InboxItem[] {
  const seen = new Set<string>();
  const items: InboxItem[] = [];
  for (const row of rows) {
    for (const item of rowInboxItems(row, mode, laneKey)) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

const STREAM_INPUT_ROLES = new Set(["operator", "user", "human"]);

/** Project inbox items directly from a session stream's row map without
 * requiring Conversation or LaneInboxPanel to be mounted. */
export function inboxItemsFromStreamRows(
  rows: ReadonlyMap<string, NexusStreamRow>,
  laneKey?: string | null,
): InboxItem[] {
  const ordered = Array.from(rows.entries())
    .map(([key, row], index) => ({ key, row, index }))
    .sort((left, right) => left.row.when - right.row.when || left.index - right.index);
  const adapted: NexusConversationRow[] = [];
  for (const { key, row } of ordered) {
    if (!STREAM_INPUT_ROLES.has(row.role.toLowerCase())) continue;
    adapted.push({
      key,
      mine: true,
      body: row.text,
      when: row.when,
      tool: row.tool ?? null,
      evidence: row.evidence,
      channel: row.channel ?? null,
    } as NexusConversationRow);
  }
  return inboxItemsFromRows(adapted, "session", laneKey);
}

/** Held messages first wait in Nexus, then arrive: an id that has arrived
 * is delivered, never held as well. */
export function mergeHeld(items: readonly InboxItem[], held: readonly InboxItem[]): InboxItem[] {
  const arrived = new Set(items.map((item) => item.id));
  return [...items, ...held.filter((item) => !arrived.has(item.id)).map((item) => ({ ...item, delivery: "held" as const }))];
}

/** The ids of the new items (held messages are never new). */
export function freshIds(items: readonly InboxItem[], reads: InboxReads | null): Set<string> {
  const fresh = new Set<string>();
  if (!reads) return fresh;
  const delivered = items.filter((item) => item.delivery !== "held");
  let start = 0;
  let byTime = true;
  if (reads.anchor !== undefined) {
    if (reads.anchor === null) return fresh;
    const at = delivered.findIndex((item) => item.id === reads.anchor);
    if (at >= 0) {
      start = at + 1;
      byTime = false;
    }
  }
  // An anchor that is placed but not (yet) among the loaded items: only the
  // Gateway's own time can say an item came after the first sight. Arrival
  // times are when Lens received a row (a replay stamps them all "now"), so
  // an undated item is never new. (No anchor at all, as in a plain store
  // without one, compares arrival times.)
  const gatewayTime = reads.anchor !== undefined;
  for (const item of delivered.slice(start)) {
    if (byTime && gatewayTime && !(typeof item.created === "number" && item.created > reads.since)) continue;
    if (byTime && !gatewayTime && item.when <= reads.since) continue;
    if (reads.read.has(item.id) || reads.dismissed.has(item.id)) continue;
    fresh.add(item.id);
  }
  return fresh;
}

/** A Gateway bus message id ("m_…"), the only kind the Gateway can date. */
export function isGatewayMessageId(id: string): boolean {
  return /^m_[0-9A-Za-z]+$/.test(id);
}

/** Whether the counts can be told: the read state is known, and if its
 * anchor is not among the loaded items, every item has been dated (or found
 * undatable). Until then the tab shows no number. */
export function inboxCountsKnown(items: readonly InboxItem[], reads: InboxReads | null): boolean {
  if (!reads) return false;
  if (!reads.anchor) return true;
  if (items.some((item) => item.id === reads.anchor)) return true;
  // No items loaded yet (the lane's rows are still arriving): not known.
  const delivered = items.filter((item) => item.delivery !== "held");
  // Only an item with a Gateway message id can be dated: one without (a key
  // made from its turn) never waits on a time that cannot come.
  return delivered.length > 0 && !delivered.some((item) => item.created === undefined && isGatewayMessageId(item.id));
}

/** The anchor to place at the inbox's first sight: the newest item it has. */
export function anchorFor(items: readonly InboxItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]!.delivery !== "held") return items[index]!.id;
  }
  return null;
}

export function needsYou(item: InboxItem, reads: InboxReads | null): boolean {
  return item.delivery === "failed" && !(reads?.dismissed.has(item.id) ?? false);
}

export type InboxCounts = {
  /** New direct messages (the tab's first number). */
  dms: number;
  /** New channel posts. */
  channels: number;
  /** New notifications (the tab's quieter number). */
  notifications: number;
  /** Messages waiting while the agent is busy. */
  held: number;
  /** Failed deliveries still needing the viewer. */
  failed: number;
};

export function inboxCounts(items: readonly InboxItem[], reads: InboxReads | null): InboxCounts {
  const counts: InboxCounts = { dms: 0, channels: 0, notifications: 0, held: 0, failed: 0 };
  const fresh = freshIds(items, reads);
  for (const item of items) {
    if (item.delivery === "held") counts.held += 1;
    else if (fresh.has(item.id)) counts[item.category === "dm" ? "dms" : item.category === "channel" ? "channels" : "notifications"] += 1;
    if (needsYou(item, reads)) counts.failed += 1;
  }
  return counts;
}

/** Nothing new and nothing held: the tab is a dim icon (a failed delivery
 * still keeps its red dot). */
export function inboxQuiet(counts: InboxCounts): boolean {
  return counts.dms === 0 && counts.channels === 0 && counts.notifications === 0 && counts.held === 0;
}

/** New messages someone wrote (DMs and channel posts): only these pulse. */
export function newPersonMessages(counts: InboxCounts): number {
  return counts.dms + counts.channels;
}

/** A kind's new count. */
export function countOf(counts: InboxCounts, category: InboxCategory): number {
  return category === "dm" ? counts.dms : category === "channel" ? counts.channels : counts.notifications;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The tab's spoken label. */
export function inboxTabLabel(counts: InboxCounts): string {
  const parts = ["Inbox"];
  if (inboxQuiet(counts)) parts.push("nothing new");
  if (counts.dms) parts.push(plural(counts.dms, "new DM", "new DMs"));
  if (counts.channels) parts.push(plural(counts.channels, "new channel post", "new channel posts"));
  if (counts.held) parts.push(`${counts.held} held`);
  if (counts.notifications) parts.push(plural(counts.notifications, "notification", "notifications"));
  if (counts.failed) parts.push(plural(counts.failed, "failed delivery", "failed deliveries"));
  return parts.join(", ");
}

/** Newest first: by time, and among equal (or unknown) times by arrival
 * order, the later first. */
export function itemsOf(items: readonly InboxItem[], category: InboxCategory): InboxItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.category === category)
    .sort((a, b) => (b.item.when - a.item.when) || (b.index - a.index))
    .map(({ item }) => item);
}

/** The peek: the newest few items across the kinds (each drawn with its
 * kind's mark). Marks nothing read. */
export function peekItems(items: readonly InboxItem[]): InboxItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (b.item.when - a.item.when) || (b.index - a.index))
    .map(({ item }) => item)
    .slice(0, INBOX_PEEK_COUNT);
}

export type InboxSummary = Readonly<{
  known: boolean;
  count: number;
  unreadCount: number;
  preview: string | null;
  counts: InboxCounts;
  quiet: boolean;
}>;

/** Shared count and preview projection over inbox items and read state, used
 * by LaneInboxPanel, the chat header card, and the brief alike. */
export function summarizeLaneInbox(
  items: readonly InboxItem[],
  reads: InboxReads | null,
): InboxSummary {
  const counts = inboxCounts(items, reads);
  const known = inboxCountsKnown(items, reads);
  const quiet = inboxQuiet(counts);
  const newest = peekItems(items)[0] ?? null;
  const preview = newest
    ? `${newest.from}: ${newest.body}`.replace(/\s+/g, " ").trim()
    : null;
  const unreadCount = known
    ? counts.dms + counts.channels + counts.notifications + counts.held
    : 0;
  return {
    known,
    count: items.length,
    unreadCount,
    preview,
    counts,
    quiet,
  };
}

export type InboxGroup = {
  key: string;
  label: string | null;
  tone: "plain" | "wait" | "danger" | "highlight";
  items: InboxItem[];
};

/** A tab's list in its groups: held messages in their own amber group at the
 * top; failed deliveries pinned under "Needs you"; items opened from a trace
 * first, outlined. Each list newest first. */
export function groupItems(
  items: readonly InboxItem[],
  category: InboxCategory,
  reads: InboxReads | null,
  owner: string,
  highlight: { ids: ReadonlySet<string>; when: number | null } | null = null,
): InboxGroup[] {
  let rest = itemsOf(items, category);
  const groups: InboxGroup[] = [];
  if (highlight && highlight.ids.size) {
    const marked = rest.filter((item) => highlight.ids.has(item.id));
    if (marked.length) {
      groups.push({
        key: "trace",
        label: highlight.when !== null && inboxTime(highlight.when) ? `${owner} received these at ${inboxTime(highlight.when)}` : `${owner} received these`,
        tone: "highlight",
        items: marked,
      });
      rest = rest.filter((item) => !highlight.ids.has(item.id));
    }
  }
  if (category !== "notification") {
    const held = rest.filter((item) => item.delivery === "held");
    if (held.length) {
      groups.push({ key: "held", label: `Held · ${owner} is busy, delivered when the turn ends`, tone: "wait", items: held });
      groups.push({ key: "delivered", label: "Delivered", tone: "plain", items: rest.filter((item) => item.delivery !== "held") });
      return groups.filter((group) => group.items.length);
    }
  } else {
    const failed = rest.filter((item) => needsYou(item, reads));
    if (failed.length) {
      groups.push({ key: "needs", label: "Needs you", tone: "danger", items: failed });
      groups.push({ key: "earlier", label: "Earlier", tone: "plain", items: rest.filter((item) => !needsYou(item, reads)) });
      return groups.filter((group) => group.items.length);
    }
  }
  if (rest.length) groups.push({ key: "all", label: groups.length ? "Earlier" : null, tone: "plain", items: rest });
  return groups;
}

/** The time to show for an item: the Gateway's creation time, else none,
 * never a guess (the turn's own time is when Lens received it: a replayed
 * lane stamps every row "now"). */
export function itemTime(item: InboxItem): number | null {
  return typeof item.created === "number" && item.created > 0 ? item.created : null;
}

/** "now", "5m", "3h", "2d", then the date. */
export function relativeTime(when: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - when) / 1000));
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(when).toLocaleDateString([], { month: "short", day: "numeric" });
}

/** As the design shows it: relative under an hour ("now", "5m"), the clock
 * time today ("9:04 AM"), date and time before ("Nov 24, 10:15 PM"). */
export function displayTime(when: number, now: number): string {
  if (now - when < 3_600_000 && now >= when - 60_000) return relativeTime(when, now);
  const date = new Date(when);
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  const clock = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay) return clock;
  const day = date.toLocaleDateString([], { month: "short", day: "numeric", ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
  return `${day}, ${clock}`;
}

/** The exact time, for a hover title. */
export function exactTime(when: number): string {
  return new Date(when).toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
}

/** "2:56 PM" (the viewer's locale); "" when the time is not known (a saved
 * history row can carry none). */
export function inboxTime(when: number): string {
  if (!Number.isFinite(when) || when <= 0) return "";
  return new Date(when).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** How long a held message has waited: "40s", "3m", "2h". */
export function heldFor(since: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

/** Where an item came from, as a mark: "#Nexus", "DM", file:line, or the source name. */
export function inboxPlace(item: InboxItem): {
  kind: "channel" | "dm" | "file" | "source";
  label: string;
  title?: string;
} {
  if (item.category === "notification") return { kind: "source", label: item.from };
  if (item.discussion && isFileDiscussion(item.discussion)) {
    const badge = formatFileDiscussionBadge(item.discussion);
    return { kind: "file", label: badge.label, title: badge.title };
  }
  if (item.category === "channel") return { kind: "channel", label: item.thread ? `#${item.thread}` : "#channel" };
  return { kind: "dm", label: "DM" };
}

/** The headline of an item: a delivery report names its failure, a
 * notification a readable summary (never raw JSON), a message its sender. */
export function inboxTitle(item: InboxItem): string {
  if (item.failure) return `Delivery to ${item.failure.to} failed`;
  if (item.category === "notification") return noticeHeadline(item.body, item.from, 80);
  return item.from;
}

/** One-line snippet for an inbox row (summarizes structured JSON notifications cleanly). */
export function inboxSnippet(item: InboxItem, max = 160): string {
  if (item.category === "notification" && !item.failure) {
    const structured = summarizeStructuredNotice(item.body, max);
    if (structured) return structured.summary;
  }
  return firstLine(item.body, max);
}

export function firstLine(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A mark's spoken summary: "manager received 2 DMs and 1 channel post here". */
export function traceLabel(owner: string, items: readonly Pick<InboxItem, "category">[]): string {
  const dms = items.filter((item) => item.category === "dm").length;
  const channels = items.filter((item) => item.category === "channel").length;
  const notifications = items.length - dms - channels;
  const parts = [
    dms ? plural(dms, "DM", "DMs") : null,
    channels ? plural(channels, "channel post", "channel posts") : null,
    notifications ? plural(notifications, "notification", "notifications") : null,
  ].filter((part): part is string => part !== null);
  const said = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] ?? "nothing";
  return `${owner || "The agent"} received ${said} here`;
}

/** Senders of a trace with how many each sent, in first-seen order. */
export function traceSenders(items: readonly Pick<InboxItem, "from">[]): Array<{ from: string; count: number }> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.from, (counts.get(item.from) ?? 0) + 1);
  return [...counts].map(([from, count]) => ({ from, count }));
}

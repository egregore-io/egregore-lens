// Recent direct messages for the Agent Brief's Overview: the last few rows of
// the operator's DM with one agent, read through the same dm_history verb the
// conversation uses. Real messages only; anything short of a reading keeps an
// honest state ("unavailable") instead of a placeholder.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { NexusUi } from "./runtime";
import { peerDeliveryFailureLine, peerDeliveryFailureOf } from "./peerDeliveryFailure";
import { readRelayedComment, type RelayedComment } from "./actionBoardRelay";
import {
  orderConversationRows,
} from "./conversationOrder";
import type { NexusConversationRow } from "./chatContract";

/** `comment`: the body is a comment made in Lens and relayed, drawn as a card. */
export type DmPreviewMessage = Readonly<{
  key: string;
  from: string;
  when: number;
  body: string;
  comment: RelayedComment | null;
}>;

export type DmPreview =
  | Readonly<{ state: "loading" }>
  | Readonly<{ state: "unavailable" }>
  | Readonly<{ state: "ready"; messages: readonly DmPreviewMessage[] }>;

/** How many recent messages the Overview shows. */
export const DM_PREVIEW_COUNT = 2;
const READ_LIMIT = 6;

type WireEntry = { messageId?: string | null; from?: unknown; fromKind?: unknown; when?: unknown; body?: unknown; summary?: unknown };

/** The newest readable messages, oldest first, without blanks or duplicates. */
export function recentDmMessages(entries: readonly WireEntry[], count = DM_PREVIEW_COUNT): DmPreviewMessage[] {
  const seen = new Set<string>();
  const rows: DmPreviewMessage[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.from !== "string" || typeof entry.when !== "number" || !Number.isFinite(entry.when)) continue;
    // A peer's delivery report reads as a sentence, never its JSON.
    const body = peerDeliveryFailureOf(entry)
      ? peerDeliveryFailureLine(null)
      : typeof entry.body === "string" && entry.body.trim()
        ? entry.body
        : typeof entry.summary === "string" ? entry.summary : "";
    if (!body.trim()) continue;
    const key = entry.messageId || JSON.stringify([entry.from, entry.when, body]);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ key, from: entry.from, when: entry.when, body, comment: readRelayedComment(body) });
  }
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const ordered = orderConversationRows(
    rows.map<NexusConversationRow>((row) => ({
      key: row.key,
      rowSource: "dm",
      author: row.from,
      authorKind: "other",
      sessionId: null,
      mine: false,
      when: row.when,
      body: row.body,
      order: { kind: "arrival", tsMs: row.when, placeByOrder: true },
    })),
  ).map((row) => byKey.get(row.key)!);
  return ordered.slice(-count);
}

type CachedDmPreview = {
  revision: number;
  sourceEpoch: unknown;
  messages: readonly DmPreviewMessage[];
};

const DM_PREVIEW_CACHE_MAX = 64;
const dmPreviewCacheByUi = new WeakMap<NexusUi, Map<string, CachedDmPreview>>();

function getDmPreviewCache(ui: NexusUi): Map<string, CachedDmPreview> {
  let cache = dmPreviewCacheByUi.get(ui);
  if (!cache) {
    cache = new Map();
    dmPreviewCacheByUi.set(ui, cache);
  }
  return cache;
}

export function useDmPreview(
  ui: NexusUi,
  { name, enabled, gatewayUrl }: { name: string; enabled: boolean; gatewayUrl: string | null },
): DmPreview {
  const target = `${gatewayUrl ?? ""}\u0000${name}`;
  // A new DM bumps the conversation revision; re-read then, not on a timer.
  const revision = useSyncExternalStore(
    ui.store.subscribe,
    () => ui.store.getSnapshot().conversationRevisions?.[`dm:${name}`] ?? 0,
    () => 0,
  );
  const sourceEpoch = useSyncExternalStore(
    ui.store.subscribe,
    () => ui.store.getSnapshot().sourceEpoch,
    () => undefined,
  );
  const cachedEntry = enabled && gatewayUrl ? dmPreviewCacheByUi.get(ui)?.get(target) : undefined;
  const cacheHit =
    cachedEntry !== undefined &&
    cachedEntry.revision === revision &&
    cachedEntry.sourceEpoch === sourceEpoch
      ? cachedEntry
      : undefined;
  const [preview, setPreview] = useState<DmPreview>(() =>
    cacheHit ? { state: "ready", messages: cacheHit.messages } : { state: "loading" },
  );
  // A different agent or Gateway starts from its valid cache or "loading":
  // never show A's DMs on B. A revision bump (a new DM) keeps the current rows
  // until the re-read lands.
  const [shownFor, setShownFor] = useState(target);
  if (shownFor !== target) {
    setShownFor(target);
    setPreview(cacheHit ? { state: "ready", messages: cacheHit.messages } : { state: "loading" });
  }
  useEffect(() => {
    const hasBridgeRead = typeof ui.readDmHistoryPreview === "function";
    if (!enabled || !gatewayUrl || (!hasBridgeRead && typeof ui.ctx.backend?.invoke !== "function")) {
      setPreview({ state: "unavailable" });
      return;
    }
    const currentCached = dmPreviewCacheByUi.get(ui)?.get(target);
    if (
      currentCached &&
      currentCached.revision === revision &&
      currentCached.sourceEpoch === sourceEpoch
    ) {
      setPreview({ state: "ready", messages: currentCached.messages });
      return;
    }
    let live = true;
    Promise.resolve(
      hasBridgeRead
        ? ui.readDmHistoryPreview({ name, limit: READ_LIMIT, expectedGatewayUrl: gatewayUrl })
        : ui.ctx.backend.invoke<{ entries?: WireEntry[] }>(
            "dm_history",
            { name, limit: READ_LIMIT, expectedGatewayUrl: gatewayUrl },
            { read: true },
          ),
    ).then(
      (result) => {
        if (!live) return;
        if (Array.isArray(result?.entries)) {
          const messages = recentDmMessages(result.entries);
          const cache = getDmPreviewCache(ui);
          cache.delete(target);
          cache.set(target, { revision, sourceEpoch, messages });
          while (cache.size > DM_PREVIEW_CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
          setPreview({ state: "ready", messages });
        } else {
          setPreview({ state: "unavailable" });
        }
      },
      () => {
        if (live) setPreview({ state: "unavailable" });
      },
    );
    return () => {
      live = false;
    };
  }, [ui, name, enabled, gatewayUrl, revision, sourceEpoch, target]);
  return preview;
}

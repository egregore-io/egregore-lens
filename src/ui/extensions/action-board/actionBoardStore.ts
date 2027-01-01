import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { subscribeActionItemsRefresh } from "@/lib/actionItemsRefresh";
import { getBoardLaneEventMeta } from "@/runtime/lanes/boardLane";
import { reportRendererFailure } from "@/lib/rendererLog";
import type {
  ProjectActionItemsReadStatus,
  ProjectActionItemsReadWitness,
  ProjectDecisionsOwner,
  ProjectDecisionsSnapshot,
} from "@/ports";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import type {
  ActionItemAssociationsResult,
  ActionItemDedupeResolution,
  ActionItemDocument,
  ActionItemDocumentImageResult,
  ActionItemDocumentKind,
  ActionItemLink,
  ActionItemLinkKind,
  ActionItemUpdate,
  ActionItemUpdateAddInput,
  ActionTrack,
  ActionTrackCreateInput,
  ActionTrackDeleteResult,
  ActionTrackUpdateInput,
  ActionItemsGroupIntoStoryInput,
  ActionItemsGroupIntoStoryResult,
} from "@/runtime/types/projects";
import { notesShownElsewhere, useNotesShownElsewhere } from "./ticketSeats";
import {
  applyOptimisticTicket,
  beginTicketWrite,
  BoardGestureRefused,
  clearBoardEntityStore,
  createActionItem,
  currentActionItemsDoor,
  currentActionItemsVisit,
  createExtensionStorage,
  deleteActionItem,
  diffTicketPatch,
  ensureTicket,
  getConfirmedTicketByIdOrRef,
  getTicketByIdOrRef,
  hasBoardEntityDoorProvider,
  hasOptimisticTickets,
  isTicketStale,
  listActionItems,
  mergeTicketEntity,
  reconcileFullBoardTickets,
  refreshActionColumns,
  registerBoardEntityDoorProvider,
  removeTicketEntity,
  subscribeTicketEntity,
  syncBoardEntityVisit,
  updateActionItem,
  upsertDecisionEntities,
  upsertTicketEntities,
  upsertTicketEntity,
  useOpenExtensionSurface,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import { normalizeActionItem, type ActionItem, type CreateLink } from "./actionBoardModel";
import {
  clearActionBoardIdbCache,
  isActionBoardIdbAvailable,
  queueActionBoardIdbDelta,
  readActionBoardIdbItems,
} from "./actionBoardIdbCache";
import { isScrollActive, runWhenScrollIdle } from "@/lib/scrollActivity";
import { closeIfGoverned } from "./readyClose";

const actionBoardStorage = createExtensionStorage("action-board", { phoneScoped: true });
let cacheGeneration = 0;
const ITEMS_KEY = "items:v1";
const ITEMS_CACHE_KEY = "items:cache:v2";
const ITEMS_MIGRATED_KEY = "items:v1:migrated-to-sqlite";
const TRACKS_CACHE_KEY = "tracks:cache:v1";
const SELECTED_ACTION_KEY = "selected";
const ACTION_BOARD_ASSISTANT_SESSION_KEY = "assistant-session";

export function usePersistentActionItems() {
  const [items, setItemsState] = useState<ActionItem[]>(() => readCachedItems());
  const itemsRef = useRef(items);
  const [initialPending, setInitialPending] = useState(true);

  const replaceItems = useCallback((next: ActionItem[]) => {
    itemsRef.current = next;
    setItemsState(next);
  }, []);

  // The store notifies on every cache write (its own refreshes included), so
  // the hook only follows the cache; it never applies a refresh result itself.
  useEffect(() => {
    const refresh = () => replaceItems(overlayOptimisticTickets(readCachedItems()));
    const unsubscribe = subscribeActionBoardItems(refresh);
    refresh();
    let mounted = true;
    const settled = () => { if (mounted) setInitialPending(false); };
    void readActionBoardForView().then(settled, settled);
    return () => { mounted = false; unsubscribe(); };
  }, [replaceItems]);

  const setItems = useCallback(
    (updater: (current: ActionItem[]) => ActionItem[]) => {
      const previousItems = itemsRef.current;
      const nextItems = updater(previousItems);
      replaceItems(nextItems);
      deferActionBoardPersistence(previousItems, nextItems);
    },
    [replaceItems],
  );

  return [items, setItems, initialPending] as const;
}

// --- The tickets a person owns ---
//
// The phone's Workspace drawer shows three lines and a count. It asks for these
// alone, and only while it is open: the board itself is hundreds of times larger.
let assignedRead: ActionItem[] | null = null;
let assignedAsking: Promise<void> | null = null;
let assignedAgain = false;

async function readAssignedItems(): Promise<void> {
  const door = currentActionItemsDoor();
  const visit = currentActionItemsVisit();
  if (!door.listAssigned) return;
  const { items } = await door.listAssigned();
  if (currentActionItemsVisit() !== visit) return;
  assignedRead = items.map(normalizeActionItem).filter(Boolean) as ActionItem[];
}

export function useAssignedActionItems(): { items: ActionItem[]; pending: boolean } {
  const [state, setState] = useState({ items: assignedRead ?? [], pending: assignedRead === null });
  useEffect(() => {
    let mounted = true;
    const show = () => { if (mounted) setState({ items: assignedRead ?? [], pending: assignedRead === null }); };
    const ask = (event?: Event) => {
      if (event && !classifyBoardRefreshEvent(event).items) return;
      if (assignedAsking) { assignedAgain = true; void assignedAsking.then(show); return; }
      assignedAsking = (async () => {
        do {
          assignedAgain = false;
          await readAssignedItems().catch(() => undefined);
        } while (assignedAgain);
      })().finally(() => { assignedAsking = null; });
      void assignedAsking.then(show);
    };
    ask();
    const unsubscribe = subscribeActionItemsRefresh(ask);
    return () => { mounted = false; unsubscribe(); };
  }, []);
  return state;
}

function overlayOptimisticTickets(items: ActionItem[]): ActionItem[] {
  if (!hasOptimisticTickets()) return items;
  let changed = false;
  const next = items.map((item) => {
    const live = getTicketByIdOrRef(item.id);
    if (!live) return item;
    const normalized = cachedNormalizedEntityTask(live);
    if (!normalized || normalized === item) return item;
    changed = true;
    return normalized;
  });
  return changed ? next : items;
}

/** Read board items for detail views; only triggers `board.items_list` when `loadBoard` is true. */
export function useActionBoardItemsForDetail(loadBoard: boolean): ActionItem[] {
  const [items, setItems] = useState<ActionItem[]>(() => overlayOptimisticTickets(readCachedItems()));
  useEffect(() => {
    const refresh = () => setItems(overlayOptimisticTickets(readCachedItems()));
    const unsubscribe = subscribeActionBoardItems(refresh);
    refresh();
    if (loadBoard) {
      void readActionBoardForView();
    }
    return unsubscribe;
  }, [loadBoard]);
  return items;
}

/** Read already-cached board items without triggering a full `board.items_list` read (for single-ticket views opened from chips). */
export function useCachedActionBoardItems(): ActionItem[] {
  return useActionBoardItemsForDetail(false);
}

const normalizedTaskSnapshotCache = new WeakMap<PersistedActionItem, ActionItem | undefined>();

function cachedNormalizedEntityTask(entity: PersistedActionItem): ActionItem | undefined {
  if (normalizedTaskSnapshotCache.has(entity)) return normalizedTaskSnapshotCache.get(entity);
  const normalized = normalizeActionItem(entity) ?? undefined;
  normalizedTaskSnapshotCache.set(entity, normalized);
  return normalized;
}

/**
 * Follow one persisted task by its permanent alias in the unified entity store.
 * Fetches ONLY this ticket (`board.items_get` / `board.item_get`) when not already
 * held — never triggers a 1.8 MB `board.items_list` read just to open a chip!
 */
export function useActionBoardTask(taskRef: string) {
  const read = useCallback(() => {
    const fromEntity = getTicketByIdOrRef(taskRef);
    if (fromEntity) return cachedNormalizedEntityTask(fromEntity);
    return readActionBoardItems().find((item) => item.ref === taskRef);
  }, [taskRef]);
  const subscribe = useCallback((listener: () => void) => {
    const unsubEntity = subscribeTicketEntity(taskRef, listener);
    const unsubBoard = subscribeActionBoardItems(listener);
    return () => {
      unsubEntity();
      unsubBoard();
    };
  }, [taskRef]);
  const task = useSyncExternalStore(subscribe, read, read);
  const readStale = useCallback(() => isTicketStale(taskRef), [taskRef]);
  const stale = useSyncExternalStore(subscribe, readStale, readStale);
  const [loaded, setLoaded] = useState(() => Boolean(read()));
  useEffect(() => {
    let mounted = true;
    const owner = currentBoardOwner();
    syncBoardEntityVisit(currentActionItemsVisit());
    if (!hasBoardEntityDoorProvider()) {
      registerBoardEntityDoorProvider(() => currentBoardOwner());
    }
    const settle = () => {
      if (mounted) setLoaded(true);
    };
    const existing = read();
    if (existing && !existing.lean && !stale) {
      setLoaded(true);
      return () => { mounted = false; };
    }
    if (existing) setLoaded(true);
    if (owner && (owner.getBatch || owner.get)) {
      void ensureTicket(taskRef, owner).then(settle, settle);
    } else if (!existing) {
      void readActionBoardForView().then(settle, settle);
    }
    return () => { mounted = false; };
  }, [taskRef, read, stale]);
  return { task, loaded };
}

export function readSelectedActionId(): string | null {
  return actionBoardStorage.readText(SELECTED_ACTION_KEY);
}

export function writeSelectedActionId(id: string) {
  actionBoardStorage.writeText(SELECTED_ACTION_KEY, id);
}

export function clearSelectedActionId() {
  actionBoardStorage.remove(SELECTED_ACTION_KEY);
}

export function listenSelectedActionIdChange(refresh: () => void) {
  return actionBoardStorage.subscribe(SELECTED_ACTION_KEY, refresh);
}

export function readActionBoardItems(): ActionItem[] {
  return readCachedItems();
}

const authoritativeItemsByRef = new WeakMap<readonly PersistedActionItem[], Map<string, PersistedActionItem>>();

/**
 * O(1) lookup of a ticket by its permanent alias (``) from the current
 * runtime visit's authoritative board snapshot, or `null` when the board has
 * not loaded for `visit`. Used by ticket peeks to paint immediately while
 * `projects.ref_lookup` confirms/refreshes in the background.
 */
export function findAuthoritativeActionBoardItemByRef(
  ref: string,
  visit: number | null,
): PersistedActionItem | null {
  if (!ref || visit === null || !itemReadWitness || itemReadWitness.visit !== visit) return null;
  const items = itemReadWitness.items;
  let index = authoritativeItemsByRef.get(items);
  if (!index) {
    index = new Map<string, PersistedActionItem>();
    for (const item of items) {
      if (item.ref) index.set(item.ref, item);
    }
    authoritativeItemsByRef.set(items, index);
  }
  const found = index.get(ref);
  return found && !found.lean ? found : null;
}

/**
 * A ticket's project scope in the item cache NOW ("" for none), or `null`
 * when it is not there: what an opened control resolves its target against
 * at dispatch (a ticket moved to another project is a stale target).
 */
export function cachedItemScope(id: string): string | null {
  const entity = getTicketByIdOrRef(id);
  if (entity) return entity.egregoreProjectId || "";
  const item = readCachedItems().find((candidate) => candidate.id === id);
  return item ? item.egregoreProjectId || "" : null;
}

/**
 * Subscribe to the item cache. While at least one subscriber exists the store
 * holds exactly one window listener for the bridged backend change event and
 * refreshes from the backend on it; the returned function is idempotent.
 */
const itemListeners = new Set<() => void>();
let idbHydrationStarted = false;
let legacyLocalCacheCleared = false;
let pendingLocalCacheFlush: (() => void) | null = null;
const recentInPlacePatched = new Map<string, number>();
const pendingBoardChangedTimers = new Map<string, ReturnType<typeof setTimeout>>();

function useIdbItemCache(): boolean {
  return !actionBoardStorage.phoneScoped && isActionBoardIdbAvailable();
}

function notifyItemListeners(): void {
  for (const listener of [...itemListeners]) listener();
}

function clearPendingLocalCacheFlush(): void {
  pendingLocalCacheFlush?.();
  pendingLocalCacheFlush = null;
}

function cancelAllPendingBoardChangedTimers(): void {
  for (const timer of pendingBoardChangedTimers.values()) clearTimeout(timer);
  pendingBoardChangedTimers.clear();
  recentInPlacePatched.clear();
}

function hydrateItemsFromIdbOnce(): void {
  if (idbHydrationStarted || !useIdbItemCache()) return;
  idbHydrationStarted = true;
  const startedGeneration = cacheGeneration;
  void readActionBoardIdbItems().then((rows) => {
    if (!rows || rows.length === 0) return;
    if (startedGeneration !== cacheGeneration) return;
    // Never overwrite a newer authoritative in-memory snapshot.
    if (cachedRead && cachedRead.fullFingerprint !== null) return;
    const normalized = rows.map(normalizeActionItem).filter(Boolean) as ActionItem[];
    if (normalized.length === 0) return;
    cachedRead = { fingerprint: `idb:${normalized.length}:${Date.now()}`, fullFingerprint: null, items: normalized };
    cachedReadFresh = itemSubscribers > 0;
    notifyItemListeners();
  });
}

export function subscribeActionBoardItems(refresh: () => void) {
  const onCacheChange = () => {
    if (!selfWritingCache) cachedReadFresh = false;
    refresh();
  };
  const unsubscribeCache = actionBoardStorage.subscribe(ITEMS_CACHE_KEY, onCacheChange);
  const statusListener = () => refresh();
  itemListeners.add(refresh);
  readStatusListeners.add(statusListener);
  itemSubscribers += 1;
  hydrateItemsFromIdbOnce();
  retainBackendChangeListener();
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    itemSubscribers = Math.max(0, itemSubscribers - 1);
    if (itemSubscribers === 0) cachedReadFresh = false;
    itemListeners.delete(refresh);
    readStatusListeners.delete(statusListener);
    unsubscribeCache();
    releaseBackendChangeListener();
  };
}

/**
 * Whether the items are current. `stale` means the last backend read failed,
 * or its result could not be written to the cache, so the items are the last
 * ones loaded. Subscribers are notified when it changes.
 */
export function readActionBoardReadStatus(): ProjectActionItemsReadStatus {
  return readFailure === null ? { state: "current" } : { state: "stale", error: readFailure };
}

export function readActionBoardAssistantSessionId() {
  return actionBoardStorage.readText(ACTION_BOARD_ASSISTANT_SESSION_KEY);
}

export function writeActionBoardAssistantSessionId(sessionId: string) {
  actionBoardStorage.writeText(ACTION_BOARD_ASSISTANT_SESSION_KEY, sessionId);
}

/** Open the detail companion surface. Its exclusive claim and its lifetime
 * binding to the board (companionOf) are declared on the registered surface;
 * the layout layer enforces both, so this opener carries no policy. */
export function useRevealActionBoardDetail() {
  const openExtensionSurface = useOpenExtensionSurface();
  return useCallback(() => {
    openExtensionSurface("lens.action-board", "action-board-detail");
  }, [openExtensionSurface]);
}

export function hideActionBoardDetail(closeDetail?: () => void) {
  closeDetail?.();
}

function deferActionBoardPersistence(
  previousItems: ActionItem[],
  nextItems: ActionItem[],
) {
  // Counted now, not in the microtask: a backend read that resolves before
  // the deferred write must already see that a newer local state exists.
  // Every exit of the persist ends it exactly once: a throw before the
  // backend write starts, the write settling either way, or failing to
  // schedule it at all. A cache write that fails (QuotaExceededError) is
  // logged and the backend write still runs.
  localRevision += 1;
  const generation = beginPersist();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    endPersist();
  };
  const persist = () => {
    let delta: Promise<void> | null = null;
    try {
      if (generation !== cacheGeneration) return;
      // The hook already shows the edit. On phones only authoritative rows
      // may hydrate a later visit, including when the write was refused.
      if (actionBoardStorage.phoneScoped) refreshAfterPersists = true;
      else writeCachedItems(nextItems);
      delta = persistItemDelta(previousItems, nextItems, generation);
    } finally {
      if (delta) void delta.then(end, end);
      else end();
    }
  };
  try {
    if (typeof queueMicrotask === "function") queueMicrotask(persist);
    else void Promise.resolve().then(persist);
  } catch (error) {
    end();
    throw error;
  }
}

function readStoredItems(): ActionItem[] {
  const parsed = actionBoardStorage.readJson<unknown[]>(ITEMS_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeActionItem).filter(Boolean) as ActionItem[];
}

/** Compact collision-resistant fingerprint (`len:h1:h2`) so cache freshness
 * checks never retain multi-megabyte JSON strings in V8. */
function cacheTextFingerprint(raw: string | null): string | null {
  if (raw === null) return null;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b);
  }
  return `${raw.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function parseCachedArray(raw: string | null): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Reads are structurally shared: the same cache text returns the same array,
// and an item whose content did not change keeps its object identity, so a
// refresh that only changed other items does not re-key or reset a view
// (for example the detail editor's draft) bound to an unchanged one.
let cachedRead: {
  fingerprint: string | null;
  fullFingerprint: string | null;
  items: ActionItem[];
} | null = null;
// While at least one subscriber holds the `actionBoardStorage` cache
// listener (same-window custom event + cross-window `storage` event), serve
// `readCachedItems()` from memory in O(1) instead of copying and FNV-hashing
// the multi-MB `items:cache:revision 2` JSON string from localStorage on every read.
let cachedReadFresh = false;
let selfWritingCache = false;
const itemSerializedCache = new WeakMap<ActionItem, string>();
const itemCompactCache = new WeakMap<ActionItem, string>();

/** Safe per-key localStorage budget (~1.8 MB UTF-16) so large boards (>5 MB full
 * JSON) persist cleanly without triggering QuotaExceededError or disabling
 * incremental `boardHeadSeq` delta sync. Full uncompacted items always
 * stay in memory in `cachedRead.items`. */
export const MAX_LOCAL_CACHE_CHARS = 1_800_000;
const FALLBACK_LOCAL_CACHE_CHARS = 400_000;
const TERMINAL_CACHE_STATUSES = new Set(["done", "cancelled", "dropped"]);

function serializedItem(item: ActionItem): string {
  const cached = itemSerializedCache.get(item);
  if (cached !== undefined) return cached;
  const serialized = JSON.stringify(item);
  itemSerializedCache.set(item, serialized);
  return serialized;
}

/** What the phone's own copy says before the board answers. It can be shortened: a text in it is no text to edit. */
function readPhoneCopy(items: ActionItem[]): ActionItem[] {
  return actionBoardStorage.phoneScoped ? items.map((item) => ({ ...item, lean: true })) : items;
}

function compactItemForLocalCache(item: ActionItem): Record<string, unknown> {
  const isTerminal = TERMINAL_CACHE_STATUSES.has(item.status);
  const textLimit = isTerminal ? 120 : 240;
  const compact: Record<string, unknown> = {
    id: item.id,
    title: item.title,
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    statusChangedAt: item.statusChangedAt,
  };
  for (const [key, value] of Object.entries(item)) {
    if (key in compact) continue;
    if (key === "boardLinks" || key === "links" || key === "linkedDocs") continue;
    if (value === "" || value === null || value === undefined || value === false) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === "object" && !Array.isArray(value)) {
      if (key === "latestUpdate") {
        const lu = value as NonNullable<ActionItem["latestUpdate"]>;
        compact[key] = {
          id: lu.id,
          kind: lu.kind,
          body: lu.body.length > 160 ? lu.body.slice(0, 160) : lu.body,
          ...(lu.author ? { author: lu.author } : {}),
          ...(lu.auto ? { auto: true } : {}),
          createdAt: lu.createdAt,
        };
        continue;
      }
      if (Object.keys(value as Record<string, unknown>).length === 0) continue;
      compact[key] = value;
      continue;
    }
    if ((key === "description" || key === "acceptance_criteria") && typeof value === "string" && value.length > textLimit) {
      compact[key] = value.slice(0, textLimit);
      continue;
    }
    compact[key] = value;
  }
  return compact;
}

function serializedCompactItem(item: ActionItem): string {
  const cached = itemCompactCache.get(item);
  if (cached !== undefined) return cached;
  const serialized = JSON.stringify(compactItemForLocalCache(item));
  itemCompactCache.set(item, serialized);
  return serialized;
}

function serializeItemsForLocalCache(
  shared: ActionItem[],
  fullRaw: string,
  budgetChars: number,
): string {
  if (fullRaw.length <= budgetChars) return fullRaw;
  const parts = shared.map(serializedCompactItem);
  let totalChars = 2 + (parts.length > 1 ? parts.length - 1 : 0);
  for (const part of parts) totalChars += part.length;
  if (totalChars <= budgetChars) return `[${parts.join(",")}]`;

  // Over budget even after field compaction: keep every active item first, then
  // pack newest terminal items until the budget is reached.
  const kept: string[] = [];
  let used = 2;
  const activeIndices: number[] = [];
  const terminalIndices: number[] = [];
  for (let i = 0; i < shared.length; i += 1) {
    if (TERMINAL_CACHE_STATUSES.has(shared[i].status)) terminalIndices.push(i);
    else activeIndices.push(i);
  }
  const keptFlags = new Uint8Array(shared.length);
  for (const idx of activeIndices) {
    const cost = parts[idx].length + (kept.length > 0 ? 1 : 0);
    if (used + cost > budgetChars && kept.length > 0) break;
    keptFlags[idx] = 1;
    used += cost;
    kept.push(parts[idx]);
  }
  for (const idx of terminalIndices) {
    const cost = parts[idx].length + (kept.length > 0 ? 1 : 0);
    if (used + cost > budgetChars) break;
    keptFlags[idx] = 1;
    used += cost;
    kept.push(parts[idx]);
  }
  // Preserve original board ordering among the kept items.
  const ordered: string[] = [];
  for (let i = 0; i < shared.length; i += 1) {
    if (keptFlags[i]) ordered.push(parts[i]);
  }
  return `[${ordered.join(",")}]`;
}

function shareUnchangedItems(fresh: ActionItem[]): ActionItem[] {
  const previous = new Map(
    (cachedRead?.items ?? []).map((item) => [item.id, item] as const),
  );
  if (previous.size === 0) return fresh;
  return fresh.map((item) => {
    const known = previous.get(item.id);
    if (!known) return item;
    if (known === item) return known;
    return serializedItem(known) === serializedItem(item) ? known : item;
  });
}

function currentCacheFingerprint(): string | null {
  if (useIdbItemCache()) {
    return cachedRead?.fingerprint ?? null;
  }
  if (itemSubscribers > 0 && cachedReadFresh && cachedRead) {
    return cachedRead.fingerprint;
  }
  return cacheTextFingerprint(actionBoardStorage.readText(ITEMS_CACHE_KEY));
}

// Panes read the items as a React snapshot, so an empty cache must be the same list every time.
const NO_ITEMS = Object.freeze([]) as unknown as ActionItem[];

function readCachedItems(): ActionItem[] {
  if (useIdbItemCache()) {
    if (cachedRead) return cachedRead.items;
    const raw = actionBoardStorage.readText(ITEMS_CACHE_KEY);
    if (!raw) return NO_ITEMS;
    const fingerprint = cacheTextFingerprint(raw);
    const fresh = parseCachedArray(raw)
      .map(normalizeActionItem)
      .filter(Boolean) as ActionItem[];
    cachedRead = { fingerprint, fullFingerprint: null, items: fresh };
    cachedReadFresh = itemSubscribers > 0;
    return fresh;
  }
  if (itemSubscribers > 0 && cachedReadFresh && cachedRead) {
    return cachedRead.items;
  }
  const raw = actionBoardStorage.readText(ITEMS_CACHE_KEY);
  const fingerprint = cacheTextFingerprint(raw);
  if (cachedRead && cachedRead.fingerprint === fingerprint) {
    if (itemSubscribers > 0) cachedReadFresh = true;
    return cachedRead.items;
  }
  const fresh = parseCachedArray(raw)
    .map(normalizeActionItem)
    .filter(Boolean) as ActionItem[];
  const items = shareUnchangedItems(readPhoneCopy(fresh));
  cachedRead = { fingerprint, fullFingerprint: null, items };
  if (itemSubscribers > 0) cachedReadFresh = true;
  return items;
}

type CacheDeltaHint = {
  upserts?: readonly ActionItem[];
  deletes?: readonly string[];
  headSeq?: number;
  skipReconcile?: boolean;
};

let inMemoryCacheSeq = 0;

function syncEntitiesFromCacheWrite(items: readonly ActionItem[], deltaHint?: CacheDeltaHint): void {
  syncBoardEntityVisit(currentActionItemsVisit());
  if (!hasBoardEntityDoorProvider()) {
    registerBoardEntityDoorProvider(() => currentBoardOwner());
  }
  if (deltaHint?.skipReconcile) {
    if (items.length) upsertTicketEntities(items);
    return;
  }
  if (deltaHint && (deltaHint.upserts !== undefined || deltaHint.deletes !== undefined)) {
    if (deltaHint.upserts?.length) upsertTicketEntities(deltaHint.upserts, { laneSeq: deltaHint.headSeq });
    if (deltaHint.deletes?.length) {
      for (const id of deltaHint.deletes) removeTicketEntity(id);
    }
    return;
  }
  reconcileFullBoardTickets(items, { laneSeq: deltaHint?.headSeq });
}

/** Write the cache. Never throws: a storage failure is logged and reported. */
function writeCachedItems(items: ActionItem[], deltaHint?: CacheDeltaHint): unknown {
  if (useIdbItemCache()) {
    syncEntitiesFromCacheWrite(items, deltaHint);
    const isIncrementalDelta = Boolean(deltaHint && (deltaHint.upserts !== undefined || deltaHint.deletes !== undefined));
    const shared = isIncrementalDelta ? items : shareUnchangedItems(items.map(normalizeActionItem).filter(Boolean) as ActionItem[]);
    inMemoryCacheSeq += 1;
    const token = `idb:${inMemoryCacheSeq}`;
    cachedRead = { fingerprint: token, fullFingerprint: token, items: shared };
    cachedReadFresh = itemSubscribers > 0;
    if (isIncrementalDelta && deltaHint) {
      queueActionBoardIdbDelta({
        upserts: deltaHint.upserts,
        deletes: deltaHint.deletes,
        headSeq: deltaHint.headSeq ?? boardHeadSeq,
      });
    } else {
      queueActionBoardIdbDelta({ fullReplace: shared, headSeq: deltaHint?.headSeq ?? boardHeadSeq });
    }
    if (!legacyLocalCacheCleared) {
      legacyLocalCacheCleared = true;
      try {
        actionBoardStorage.remove(ITEMS_CACHE_KEY);
      } catch {
        // Ignore storage cleanup errors.
      }
    }
    notifyItemListeners();
    return null;
  }

  const normalized = items
    .map(normalizeActionItem)
    .filter(Boolean) as ActionItem[];
  const shared = shareUnchangedItems(normalized);
  const fullRaw = `[${shared.map(serializedItem).join(",")}]`;
  const fullFingerprint = cacheTextFingerprint(fullRaw);
  let persistedRaw = serializeItemsForLocalCache(shared, fullRaw, MAX_LOCAL_CACHE_CHARS);
  let fingerprint = cacheTextFingerprint(persistedRaw);
  if (currentCacheFingerprint() === fingerprint) {
    const fullChanged = cachedRead?.fullFingerprint !== fullFingerprint;
    cachedRead = { fingerprint, fullFingerprint, items: shared };
    cachedReadFresh = itemSubscribers > 0;
    if (fullChanged) {
      for (const listener of [...readStatusListeners]) listener();
    }
    syncEntitiesFromCacheWrite(shared, deltaHint);
    return null;
  }
  const prevRead = cachedRead;
  const prevFresh = cachedReadFresh;
  cachedRead = { fingerprint, fullFingerprint, items: shared };
  cachedReadFresh = itemSubscribers > 0;

  const commitLocalStorageWrite = () => {
    selfWritingCache = true;
    try {
      if (typeof actionBoardStorage.writeText === "function") {
        try {
          actionBoardStorage.writeText(ITEMS_CACHE_KEY, persistedRaw);
        } catch (firstError) {
          // Retry once with a tighter budget if another origin key filled most of localStorage.
          const fallbackRaw = serializeItemsForLocalCache(shared, fullRaw, FALLBACK_LOCAL_CACHE_CHARS);
          if (fallbackRaw.length >= persistedRaw.length) throw firstError;
          persistedRaw = fallbackRaw;
          fingerprint = cacheTextFingerprint(persistedRaw);
          cachedRead = { fingerprint, fullFingerprint, items: shared };
          actionBoardStorage.writeText(ITEMS_CACHE_KEY, persistedRaw);
        }
      } else {
        actionBoardStorage.writeJson(ITEMS_CACHE_KEY, shared);
      }
      return null;
    } catch (error) {
      cachedRead = prevRead;
      cachedReadFresh = prevFresh;
      console.warn("Action Board could not write its local cache.", error);
      return error ?? new Error("cache write failed");
    } finally {
      selfWritingCache = false;
    }
  };

  if (isScrollActive()) {
    syncEntitiesFromCacheWrite(shared, deltaHint);
    clearPendingLocalCacheFlush();
    const expectedGeneration = cacheGeneration;
    pendingLocalCacheFlush = runWhenScrollIdle(() => {
      pendingLocalCacheFlush = null;
      if (expectedGeneration !== cacheGeneration) return;
      commitLocalStorageWrite();
    });
    notifyItemListeners();
    return null;
  }
  const writeErr = commitLocalStorageWrite();
  if (writeErr === null) {
    syncEntitiesFromCacheWrite(shared, deltaHint);
  }
  return writeErr;
}

function failureText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "unknown error");
}

// --- Backend refresh -----------------------------------------------------
//
// One read is in flight at a time. Any refresh asked for while it runs (a
// backend change event or an explicit caller) folds into ONE trailing read
// that starts after it, so a burst costs at most two reads and a later read
// can never resolve before an earlier one. A read result is applied only when
// no newer state exists: no local write was made (or is still persisting) and
// no other window rewrote the cache since the read started. Otherwise it is
// dropped and re-read once the local writes have settled. Every caller gets
// the store's current items once the reads it waited on are done.

let localRevision = 0;
let pendingPersists = 0;
let refreshAfterPersists = false;
let refreshRequested = false;
let refreshLoop: Promise<void> | null = null;
let backendChangeSubscribers = 0;
let itemSubscribers = 0;
let readFailure: string | null = null;
const readStatusListeners = new Set<() => void>();
let itemReadWitness: ProjectActionItemsReadWitness | null = null;

export function readActionBoardItemReadWitness(): ProjectActionItemsReadWitness | null {
  return readFailure === null && itemReadWitness?.visit === currentActionItemsVisit()
    ? itemReadWitness : null;
}

export function subscribeActionBoardItemReadWitness(listener: () => void): () => void {
  readStatusListeners.add(listener);
  const unsubscribe = subscribeActionBoardAuthoritativeRead(listener);
  const unsubscribeReset = actionBoardStorage.onPhoneReset?.(listener);
  return () => {
    readStatusListeners.delete(listener);
    unsubscribeReset?.();
    unsubscribe();
  };
}

let authoritativeReadVersion = 0;
const authoritativeReadListeners = new Set<() => void>();

export function readActionBoardAuthoritativeReadVersion(): number {
  return authoritativeReadVersion;
}

export function subscribeActionBoardAuthoritativeRead(listener: () => void): () => void {
  authoritativeReadListeners.add(listener);
  return () => {
    authoritativeReadListeners.delete(listener);
  };
}

function noteAuthoritativeRead() {
  authoritativeReadVersion += 1;
  for (const listener of [...authoritativeReadListeners]) listener();
}

function setReadFailure(next: string | null) {
  if (next === readFailure) return;
  readFailure = next;
  for (const listener of [...readStatusListeners]) listener();
}

let boardHeadSeq = 0;
let boardHeadOwner: ReturnType<typeof currentBoardOwner> = null;
let boardHeadVisit = -1;
let fullItemRefreshRequested = false;

/**
 * What a list or an event says of a ticket, over what is held of it. Delegates
 * monotonic `boardSeq` / `updatedAt` ordering and explicit `lean` preservation
 * to the unified core entity store so both agree identically.
 */
function overHeldItem(held: ActionItem | undefined, item: ActionItem, laneSeq?: number): ActionItem {
  const { next } = mergeTicketEntity(held, item, laneSeq ? { laneSeq } : {});
  return (normalizeActionItem(next) ?? next) as ActionItem;
}

function overHeldItems(items: ActionItem[], headSeq?: number): ActionItem[] {
  if (!cachedRead || !items.some((item) => item.lean)) return items;
  const held = new Map(cachedRead.items.map((item) => [item.id, item]));
  return items.map((item) => overHeldItem(held.get(item.id), item, headSeq));
}

function patchItemsWithDelta(
  current: readonly ActionItem[],
  changed: readonly ActionItem[],
  deletedIds: readonly string[],
  laneSeq?: number,
): ActionItem[] {
  const deleted = new Set(deletedIds);
  const byId = new Map<string, ActionItem>();
  for (const item of current) {
    if (!deleted.has(item.id)) byId.set(item.id, item);
  }
  for (const item of changed) {
    byId.set(item.id, overHeldItem(byId.get(item.id), item, laneSeq));
  }
  return Array.from(byId.values()).sort(
    (a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt),
  );
}

/** For a view that opens: a read that is on its way is as good as one of its own. */
function readActionBoardForView(): Promise<ActionItem[]> {
  return refreshLoop ? refreshLoop.then(() => readCachedItems()) : refreshActionBoardItems();
}

export function refreshActionBoardItems(options?: { full?: boolean }): Promise<ActionItem[]> {
  if (options?.full) fullItemRefreshRequested = true;
  refreshRequested = true;
  if (!refreshLoop) refreshLoop = runRefreshLoop();
  return refreshLoop.then(() => readCachedItems());
}

async function runRefreshLoop(): Promise<void> {
  try {
    while (refreshRequested) {
      refreshRequested = false;
      const forceFull = fullItemRefreshRequested;
      fullItemRefreshRequested = false;
      await readBackendOnce(forceFull);
    }
  } finally {
    // Same synchronous step as the final loop check: a request made after it
    // starts a new loop instead of being lost.
    refreshLoop = null;
  }
}

async function readBackendOnce(forceFull = false): Promise<void> {
  const generation = cacheGeneration;
  const owner = currentBoardOwner();
  const visit = currentActionItemsVisit();
  const startedAtRevision = localRevision;
  const startedAtCache = currentCacheFingerprint();
  // Only apply incremental deltas on top of an in-memory full (uncompacted)
  // snapshot matching the current cache; if cachedRead was reloaded from
  // compacted localStorage (e.g. cold boot or cross-window storage event),
  // perform a full authoritative read to restore full descriptions & links.
  const inMemoryUncompacted =
    cachedRead !== null &&
    cachedRead.fullFingerprint !== null &&
    cachedRead.fingerprint === startedAtCache;
  const canDelta =
    !forceFull &&
    inMemoryUncompacted &&
    boardHeadSeq > 0 &&
    boardHeadOwner === owner &&
    boardHeadVisit === visit &&
    itemReadWitness?.visit === visit &&
    typeof owner?.changesSince === "function";

  let next: ActionItem[] | null = null;
  let failure: string | null = null;
  let nextHeadSeq = boardHeadSeq;
  let appliedDeltaHint: CacheDeltaHint | undefined;

  if (canDelta && owner?.changesSince) {
    try {
      const delta = await owner.changesSince(boardHeadSeq);
      if (generation !== cacheGeneration) return;
      if (currentBoardOwner() !== owner || currentActionItemsVisit() !== visit) {
        fullItemRefreshRequested = true;
        refreshRequested = true;
        return;
      }
      const startedAnew = actionBoardStorage.phoneScoped &&
        typeof delta.headSeq === "number" && delta.headSeq < boardHeadSeq;
      if (
        !delta.fullReload && !startedAnew &&
        cachedRead !== null &&
        cachedRead.fullFingerprint !== null &&
        currentCacheFingerprint() === startedAtCache
      ) {
        const normalized = delta.items
          .map(normalizeActionItem)
          .filter(Boolean) as ActionItem[];
        const deletedIds = delta.deletedItemIds ?? [];
        nextHeadSeq = Math.max(boardHeadSeq, delta.headSeq ?? 0);
        next = patchItemsWithDelta(cachedRead.items, normalized, deletedIds, nextHeadSeq || undefined);
        appliedDeltaHint = { upserts: normalized, deletes: deletedIds, headSeq: nextHeadSeq };
      }
    } catch (error) {
      if (actionBoardStorage.phoneScoped) {
        // The line broke or was too slow for a small answer: the whole list would not get through either. What is held
        // stays, marked as stale, and the next event, view or connection asks again from the same place.
        if (generation === cacheGeneration) setReadFailure(failureText(error));
        return;
      }
      // Fall back cleanly to a full authoritative list read.
      reportRendererFailure(
        "action_board.delta_sync.fallback",
        "lens.action_board.store",
        "action board delta sync failed; falling back to full reload",
        { error, details: { boardHeadSeq } },
      );
    }
  }

  if (next === null) {
    const loaded = await loadBackendItems();
    next = overHeldItems(loaded.items, loaded.headSeq);
    failure = loaded.failure;
    nextHeadSeq = loaded.headSeq ?? 0;
    appliedDeltaHint = undefined;
  }

  if (generation !== cacheGeneration) return;
  // A list read by a runtime that was replaced meanwhile is not applied: read again from the current one.
  if (currentBoardOwner() !== owner || currentActionItemsVisit() !== visit) {
    fullItemRefreshRequested = true;
    refreshRequested = true;
    return;
  }
  if (failure !== null) {
    itemReadWitness = null;
    boardHeadSeq = 0;
  }
  setReadFailure(failure);
  if (failure !== null && actionBoardStorage.phoneScoped) return;
  if (pendingPersists > 0) {
    refreshAfterPersists = true;
    return;
  }
  if (
    localRevision !== startedAtRevision ||
    currentCacheFingerprint() !== startedAtCache
  ) {
    refreshRequested = true;
    return;
  }
  const cacheFailure = writeCachedItems(
    next,
    failure !== null
      ? { skipReconcile: true }
      : appliedDeltaHint ?? (nextHeadSeq > 0 ? { headSeq: nextHeadSeq } : undefined),
  );
  if (cacheFailure) {
    itemReadWitness = null;
    boardHeadSeq = 0;
    setReadFailure(`local cache write failed: ${failureText(cacheFailure)}`);
  } else if (failure === null && owner) {
    itemReadWitness = { visit, items: readCachedItems() };
    boardHeadSeq = nextHeadSeq;
    boardHeadOwner = owner;
    boardHeadVisit = visit;
    noteAuthoritativeRead();
  }
}

function beginPersist() {
  pendingPersists += 1;
  // A phone reset can retire cached projections before the runtime unmounts.
  return cacheGeneration;
}

function endPersist() {
  pendingPersists = Math.max(0, pendingPersists - 1);
  if (pendingPersists === 0 && refreshAfterPersists) {
    refreshAfterPersists = false;
    void refreshActionBoardItems();
  }
}

const ITEM_REFRESH_KINDS = new Set([
  "item",
  "update",
  "association",
  "document",
  "link",
  "review",
  "close_policy",
  "inbox",
]);

function extractBoardRefreshDetail(event?: Event): Record<string, unknown> | null {
  return event instanceof CustomEvent && event.detail && typeof event.detail === "object"
    ? (event.detail as Record<string, unknown>)
    : null;
}

function classifyBoardRefreshEvent(event?: Event): {
  items: boolean;
  tracks: boolean;
  decisions: boolean;
  columns: boolean;
  isResync: boolean;
} {
  const detail = extractBoardRefreshDetail(event);
  const isResync = detail?.resync === true;
  if (isResync) {
    return { items: true, tracks: true, decisions: true, columns: true, isResync: true };
  }
  if (detail?.catchUp === true) {
    // Events were missed, of whatever kind; what is held is right up to its place. The items ask what changed since.
    return { items: true, tracks: true, decisions: true, columns: true, isResync: false };
  }
  const kind = typeof detail?.kind === "string" ? detail.kind.trim().toLowerCase() : null;
  // Jira connection-status / sync metadata events are owned by jiraBoard.ts and must never
  // fan out into Action Board items/tracks/decisions/columns refreshes.
  if (detail?.jira === true || kind === "jira") {
    return { items: false, tracks: false, decisions: false, columns: false, isResync: false };
  }
  if (kind) {
    const columnMutatedItems =
      kind === "column" &&
      ((typeof detail?.movedTaskCount === "number" && detail.movedTaskCount > 0) ||
        (typeof detail?.rewrittenTaskCount === "number" && detail.rewrittenTaskCount > 0));
    const trackMutatedItems =
      kind === "track" &&
      typeof detail?.clearedTaskCount === "number" &&
      detail.clearedTaskCount > 0;
    return {
      items: ITEM_REFRESH_KINDS.has(kind) || columnMutatedItems || trackMutatedItems,
      tracks: kind === "track",
      decisions: kind === "decision",
      columns: kind === "column",
      isResync: false,
    };
  }
  // Bare Event (e.g. local manual link write) or untyped item payload (id/itemId/created/updated/deleted):
  // refresh ONLY items, never a full 4-way tracks+decisions+columns fan-out.
  const isBareEvent = detail === null;
  const hasItemSignal =
    detail !== null &&
    (typeof detail.id === "string" ||
      typeof detail.itemId === "string" ||
      detail.created === true ||
      detail.updated === true ||
      detail.deleted === true);
  return {
    items: isBareEvent || hasItemSignal,
    tracks: false,
    decisions: false,
    columns: false,
    isResync: false,
  };
}

export function boardEventMayAffectItem(event: Event, targetItemId: string): boolean {
  const plan = classifyBoardRefreshEvent(event);
  if (!plan.items) return false;
  if (plan.isResync) return true;
  const detail = extractBoardRefreshDetail(event);
  if (!detail) return true;
  const explicitIds = [detail.itemId, detail.sourceItemId, detail.targetItemId, detail.id].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (explicitIds.length > 0 && !explicitIds.includes(targetItemId)) {
    return false;
  }
  return true;
}

function cancelPendingBoardChangedFor(itemId: string): void {
  const timer = pendingBoardChangedTimers.get(itemId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingBoardChangedTimers.delete(itemId);
  }
}

function tryApplyPushedItemEvent(
  detail: Record<string, unknown> | null,
  event?: Event,
): boolean {
  if (!detail || detail.resync === true) return false;
  if (pendingPersists > 0 || refreshLoop !== null) return false;
  const owner = currentBoardOwner();
  const visit = currentActionItemsVisit();
  if (
    !owner ||
    cachedRead === null ||
    cachedRead.fullFingerprint === null ||
    boardHeadOwner !== owner ||
    boardHeadVisit !== visit ||
    itemReadWitness?.visit !== visit
  ) {
    return false;
  }
  const laneMeta = getBoardLaneEventMeta(event);
  const eventType =
    laneMeta?.eventType ??
    (typeof detail.eventType === "string" ? detail.eventType : "");
  const laneSeq =
    laneMeta?.laneSeq ??
    (typeof detail.laneSeq === "number" && Number.isFinite(detail.laneSeq) && detail.laneSeq > 0
      ? detail.laneSeq
      : 0);
  const itemId =
    (typeof detail.itemId === "string" && detail.itemId.trim()) ||
    (typeof detail.id === "string" && detail.id.trim()) ||
    "";

  // 1) In-place delete from pushed `item.deleted` (0 RPCs, 1-item cache delta).
  if (itemId && (eventType === "item.deleted" || (eventType === "board.changed" && detail.deleted === true))) {
    cancelPendingBoardChangedFor(itemId);
    const next = cachedRead.items.filter((row) => row.id !== itemId);
    const nextHead = Math.max(boardHeadSeq, laneSeq);
    recentInPlacePatched.set(itemId, Date.now());
    const cacheFailure = writeCachedItems(next, { deletes: [itemId], headSeq: nextHead });
    if (!cacheFailure) {
      boardHeadSeq = nextHead;
      itemReadWitness = { visit, items: readCachedItems() };
      noteAuthoritativeRead();
    }
    return true;
  }

  // 2) In-place upsert from pushed `item.*` carrying the hydrated item payload (0 RPCs, 1-item cache delta).
  if (detail.item && typeof detail.item === "object" && !Array.isArray(detail.item)) {
    const normalized = normalizeActionItem(detail.item);
    if (!normalized) return false;
    cancelPendingBoardChangedFor(normalized.id);
    const next = patchItemsWithDelta(cachedRead.items, [normalized], [], laneSeq);
    const nextHead = Math.max(boardHeadSeq, laneSeq);
    recentInPlacePatched.set(normalized.id, Date.now());
    const cacheFailure = writeCachedItems(next, { upserts: [normalized], headSeq: nextHead });
    if (!cacheFailure) {
      boardHeadSeq = nextHead;
      itemReadWitness = { visit, items: readCachedItems() };
      noteAuthoritativeRead();
    }
    return true;
  }

  // 3) Paired `board.changed` for a single item right alongside `item.*`:
  //    skip if just patched in place, or coalesce for 16ms so the paired `item.*`
  //    cancels any redundant `changesSince` pull.
  if (
    eventType === "board.changed" &&
    itemId &&
    typeof detail.movedTaskCount !== "number" &&
    typeof detail.rewrittenTaskCount !== "number" &&
    typeof detail.clearedTaskCount !== "number"
  ) {
    const patchedAt = recentInPlacePatched.get(itemId);
    if (patchedAt !== undefined && Date.now() - patchedAt < 2_000) {
      if (laneSeq > boardHeadSeq) boardHeadSeq = laneSeq;
      return true;
    }
    if (!pendingBoardChangedTimers.has(itemId)) {
      const expectedGen = cacheGeneration;
      const timer = setTimeout(() => {
        pendingBoardChangedTimers.delete(itemId);
        if (expectedGen !== cacheGeneration || itemSubscribers <= 0) return;
        void refreshActionBoardItems();
      }, 16);
      pendingBoardChangedTimers.set(itemId, timer);
    }
    return true;
  }

  return false;
}

// The one window listener serves the items, the tracks and the dashboard's
// decision owners. Refresh only what the event kind names (never a 4-way
// refresh on untyped or jira:true events); single-item bus events patch in
// place with zero RPCs, while resync refreshes all active slices.
function onBackendActionItemsChanged(event?: Event) {
  const plan = classifyBoardRefreshEvent(event);
  const detail = extractBoardRefreshDetail(event);

  if (plan.items && itemSubscribers > 0) {
    if (plan.isResync) {
      cancelAllPendingBoardChangedTimers();
      // The phone's line breaks often, and its whole list is large: it asks what changed since.
      void refreshActionBoardItems({ full: !actionBoardStorage.phoneScoped });
    } else if (!tryApplyPushedItemEvent(detail, event)) {
      void refreshActionBoardItems();
    }
  }
  if (plan.tracks && trackSubscribers > 0) void refreshActionBoardTracks();
  if (plan.decisions) {
    for (const owner of [...decisionOwners.keys()]) requestDecisionsRead(owner);
  }
  if (plan.columns) {
    // Board columns (C37 "Columns") ride this one listener too.
    refreshActionColumns();
  }
}

let releaseBackendChange: (() => void) | null = null;

function retainBackendChangeListener() {
  backendChangeSubscribers += 1;
  if (backendChangeSubscribers === 1) {
    releaseBackendChange = subscribeActionItemsRefresh(onBackendActionItemsChanged);
  }
}

function releaseBackendChangeListener() {
  backendChangeSubscribers = Math.max(0, backendChangeSubscribers - 1);
  if (backendChangeSubscribers === 0 && releaseBackendChange) {
    const release = releaseBackendChange;
    releaseBackendChange = null;
    release();
  }
}

async function loadBackendItems(): Promise<{
  items: ActionItem[];
  failure: string | null;
  headSeq?: number;
}> {
  // Desktop's pre-SQLite migration must never run from a remote projection.
  const legacy = actionBoardStorage.phoneScoped ? [] : readStoredItems();
  try {
    const result = await listActionItems();
    let loaded = result.items.map(normalizeActionItem).filter(Boolean) as ActionItem[];
    const migrated = actionBoardStorage.phoneScoped || actionBoardStorage.readText(ITEMS_MIGRATED_KEY) === "true";
    if (!migrated && loaded.length === 0 && legacy.length > 0) {
      // A partial import would make the next load skip the remaining local rows.
      if (legacy.some(item => !item.egregoreProjectId?.trim() && !item.parent_id)) {
        throw new Error("Assign a project to each local ticket before importing the board.");
      }
      const created = await Promise.all(legacy.map(item => createActionItem({
        ...toPersistedActionItem(item),
        metadata: { ticketType: item.idea ? "idea" : "issue", ...item.metadata },
      })));
      loaded = created.map(normalizeActionItem).filter(Boolean) as ActionItem[];
      actionBoardStorage.writeJson(`${ITEMS_KEY}.bak`, legacy);
      actionBoardStorage.writeText(ITEMS_MIGRATED_KEY, "true");
      actionBoardStorage.remove(ITEMS_KEY);
    }
    return { items: loaded, failure: null, headSeq: result.headSeq };
  } catch (error) {
    console.warn("Action Board SQLite persistence unavailable; using local cache.", error);
    return {
      items: legacy.length ? legacy : readCachedItems(),
      failure: failureText(error),
    };
  }
}

/**
 * Update one action item through the store. Same contract as the host's
 * `updateActionItem`: it resolves with exactly the item the backend returned
 * and rejects with the backend's error unchanged. On success that item
 * replaces its row in the one cache (subscribers are notified), so the
 * writer's views are consistent before the backend's change event lands. A
 * cache write that fails is logged; the call still resolves with the item.
 */
// Per item, the order this store sent its writes. A write's result enters the
// cache only if no later write of the same item was cached first, so a late
// answer to an older write never puts an older row back (its outcome is still
// returned to its caller as it was).
// Every awaited item reply is applied only by its OWNER (the runtime's
// action-items door it was sent to, still current) and only when no later
// write of the same item, to the same owner, was applied first.
type BoardOwner = LensRuntimeContract["actionItems"];

/** The door board reads and writes go to right now; null without a runtime. */
export function currentBoardOwner(): BoardOwner | null {
  try {
    return currentActionItemsDoor();
  } catch {
    return null;
  }
}

/**
 * The visit a feature write belongs to (board split (a)):
 * the door AND the runtime installation, so A to B to the same A is a new
 * visit. A subtask, a column move and the assistant's capture are bound to
 * the visit the person acted on: nothing is sent from a retired one, and an
 * answer after the switch is applied nowhere.
 */
export type BoardVisit = { door: BoardOwner; generation: number };

export function currentBoardVisit(): BoardVisit | null {
  const door = currentBoardOwner();
  return door ? { door, generation: currentActionItemsVisit() } : null;
}

export function isBoardVisitCurrent(visit: BoardVisit | null): boolean {
  return visit !== null && currentBoardOwner() === visit.door && currentActionItemsVisit() === visit.generation;
}

/**
 * The writer of a board gesture, acquired inside dispatchBoardGesture (which
 * has just found the gesture's intent current): the current door, bound to
 * the intent's visit, so the store sends and applies only on that visit.
 */
export function gestureVisit(intent: { visit: number }): BoardVisit {
  const door = currentBoardOwner();
  if (!door) throw new BoardGestureRefused("The Action Board is not available in this window.", false);
  return { door, generation: intent.visit };
}

/** A reply that arrived after Lens switched runtime: committed there, never applied here. */
export class OwnerRetiredError extends Error {
  constructor(readonly committed: PersistedActionItem | null) {
    super("Lens switched to another runtime while this was saving; it was not applied here.");
  }
}

const writesSent = new WeakMap<object, Map<string, number>>();
const writesApplied = new WeakMap<object, Map<string, number>>();

function ledger(table: WeakMap<object, Map<string, number>>, owner: object): Map<string, number> {
  let entries = table.get(owner);
  if (!entries) {
    entries = new Map();
    table.set(owner, entries);
  }
  return entries;
}

/** The next write number of an item for an owner. */
function sendWrite(owner: object, id: string): number {
  const sent = ledger(writesSent, owner);
  const order = (sent.get(id) ?? 0) + 1;
  sent.set(id, order);
  return order;
}

/** Apply a reply when its owner is current and no later write of the item was applied. */
function applyReply(owner: object, id: string, order: number, reply: PersistedActionItem): boolean {
  if (currentBoardOwner() !== owner) return false;
  const applied = ledger(writesApplied, owner);
  if (order <= (applied.get(id) ?? 0)) return false;
  applied.set(id, order);
  try {
    applyPersistedItem(reply);
  } catch (error) {
    console.warn("Action Board could not cache a saved item.", error);
  }
  return true;
}

async function persistActionBoardItemUpdate(
  id: string,
  patch: Partial<PersistedActionItem>,
  visit?: BoardVisit,
  options?: Parameters<BoardOwner["update"]>[2],
  allowOptimistic = true,
): Promise<PersistedActionItem> {
  // A write bound to a visit is sent only from that visit. Every write is
  // applied only on the visit it was SENT on (given, or current at the send):
  // an A1 reply never caches into A2, even with the same door reinstalled.
  if (visit && !isBoardVisitCurrent(visit)) throw new OwnerRetiredError(null);
  const sentOn = visit ?? currentBoardVisit();
  const owner = sentOn?.door ?? currentBoardOwner();
  if (!owner) return options ? updateActionItem(id, patch, options) : updateActionItem(id, patch);
  const order = sendWrite(owner, id);
  const generation = beginPersist();
  const finishWrite = beginTicketWrite(id);
  // Capture the confirmed server copy BEFORE applying any optimistic overlay so
  // planning-status routing inspects the actual source column, not the optimistic target.
  const sourceItem =
    (getConfirmedTicketByIdOrRef(id) as ActionItem | null) ?? readActionBoardItems().find((row) => row.id === id);
  const optimistic = allowOptimistic && getTicketByIdOrRef(id) ? applyOptimisticTicket(id, patch) : null;
  if (optimistic) notifyItemListeners();
  try {
    const closed = patch.status && options?.expectedProjectId !== undefined && options.expectedUpdatedAt !== undefined
      ? await closeIfGoverned(owner, id, patch.status, {
          expectedProjectId: options.expectedProjectId, expectedUpdatedAt: options.expectedUpdatedAt,
          updateNote: options.updateNote,
          ...(options.deferDiscussionCloseMs !== undefined
            ? { deferDiscussionCloseMs: options.deferDiscussionCloseMs }
            : {}),
        }, () => isBoardVisitCurrent(sentOn)) : null;
    if (!closed && !isBoardVisitCurrent(sentOn)) throw new OwnerRetiredError(null);
    if (!closed && patch.status === "done") throw new Error("Use Close on the current ticket.");
    let updated = closed;
    if (!updated && (patch.status === "backlog" || patch.status === "todo") && Object.keys(patch).length === 1) {
      if (sourceItem && (sourceItem.status === "backlog" || sourceItem.status === "todo")) {
        if (!owner.movePlanning) throw new Error("Planning is unavailable. Refresh the Board.");
        updated = await owner.movePlanning(id, patch.status === "todo" ? "todo" : "backlog", {
          expectedProjectId: options?.expectedProjectId ?? (sourceItem.egregoreProjectId || ""),
          expectedUpdatedAt: options?.expectedUpdatedAt ?? sourceItem.updatedAt,
        });
      }
    }
    updated ??= options ? await owner.update(id, patch, options) : await owner.update(id, patch);
    // The backend write succeeded; applying it is the owner's and the newest write's alone.
    if (generation === cacheGeneration && isBoardVisitCurrent(sentOn)) {
      const applied = applyReply(owner, id, order, updated);
      if (optimistic) {
        optimistic.commit(applied ? updated : null);
      } else if (applied) {
        upsertTicketEntity(updated);
      }
    } else {
      optimistic?.rollback();
      if (optimistic) notifyItemListeners();
    }
    return updated;
  } catch (error) {
    optimistic?.rollback();
    if (optimistic) notifyItemListeners();
    throw error;
  } finally {
    finishWrite();
    endPersist();
  }
}

export function updateActionBoardItem(
  id: string,
  patch: Partial<PersistedActionItem>,
  visit?: BoardVisit,
  options?: Parameters<BoardOwner["update"]>[2],
): Promise<PersistedActionItem> {
  return persistActionBoardItemUpdate(id, patch, visit, options, true);
}

/**
 * Sanctioned ticket-lifecycle writer routed through `updateActionBoardItem` so
 * both board seats and outside-board seats (such as ticket peeks) update the
 * shared Action Board cache instead of calling `actionItems.update` directly.
 */
export function useActionBoardTicketUpdater():
  | ((
      id: string,
      patch: Partial<PersistedActionItem>,
      options: { expectedProjectId?: string; expectedUpdatedAt?: number; updateNote?: string },
      intent?: { visit: number },
    ) => Promise<PersistedActionItem>)
  | undefined {
  const runtime = useLensRuntimeOptional();
  const canUpdate = typeof runtime?.actionItems?.update === "function";
  return useMemo(
    () =>
      canUpdate
        ? (id, patch, options, intent) =>
            updateActionBoardItem(id, patch, intent ? gestureVisit(intent) : undefined, options)
        : undefined,
    [canUpdate],
  );
}

/**
 * Create one item through the store's create door of `owner` (by default the
 * current one) and cache what it answered (its served status, its alias). A
 * refusal (an unknown column, an existing id) rejects with the store's error
 * and caches nothing. A reply after the owner was retired is not applied
 * (OwnerRetiredError carries what was committed there); a reply older than
 * an already applied write of the same item never replaces it.
 */
export async function createActionBoardItem(
  item: PersistedActionItem,
  owner: BoardOwner | null = currentBoardOwner(),
  visit?: BoardVisit,
  links: readonly CreateLink[] = [],
  dedupeResolution?: ActionItemDedupeResolution | null,
): Promise<PersistedActionItem> {
  // A create bound to a visit is sent only from that visit (never queued for the next).
  if (visit && !isBoardVisitCurrent(visit)) throw new OwnerRetiredError(null);
  if (links.length && !owner?.createWithLinks) throw new Error("Creating with links requires a newer Board.");
  if (!owner) return createActionItem(item);
  // Applied only on the visit it was SENT on (given, or current at the send).
  const sentOn = visit ?? (owner === currentBoardOwner() ? currentBoardVisit() : null);
  const writeKey =
    dedupeResolution?.action === "add_update" && dedupeResolution.target_item_id
      ? dedupeResolution.target_item_id
      : item.id;
  const order = sendWrite(owner, writeKey);
  const generation = beginPersist();
  try {
    const created = (links.length || (dedupeResolution && owner.createWithLinks))
      ? (dedupeResolution ? await owner.createWithLinks!(item, links, dedupeResolution) : await owner.createWithLinks!(item, links))
      : await owner.create(item);
    if (generation !== cacheGeneration || currentBoardOwner() !== owner || (sentOn && !isBoardVisitCurrent(sentOn))) {
      throw new OwnerRetiredError(created);
    }
    const replyOrder = created.id === writeKey ? order : sendWrite(owner, created.id);
    applyReply(owner, created.id, replyOrder, created);
    return created;
  } finally {
    endPersist();
  }
}

export async function addManualBoardLink(item: ActionItem, link: CreateLink): Promise<void> {
  const visit = currentBoardVisit();
  const current = readActionBoardItems().find(row => row.id === item.id);
  if (!visit?.door.addBoardLink || !current || current.updatedAt !== item.updatedAt ||
      current.egregoreProjectId !== item.egregoreProjectId || readActionBoardReadStatus().state !== "current") {
    throw new Error("Refresh this ticket before linking.");
  }
  await visit.door.addBoardLink({ ...link, fromId: item.id });
  if (!isBoardVisitCurrent(visit)) throw new Error("Link saved in the previous Board.");
  window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, {
    detail: { kind: "link", change: "created", sourceItemId: item.id, ...(link.toType === "item" ? { targetItemId: link.toRef } : {}) },
  }));
}

/**
 * Group existing tickets into a new story (C-107, ruling 2): one write that
 * creates the story and re-parents the tickets, or refuses as a whole and
 * changes nothing. Its answer (the story and the tickets as stored) enters
 * the cache only on the visit it was sent on.
 */
export async function groupActionBoardItemsIntoStory(
  input: ActionItemsGroupIntoStoryInput,
  visit?: BoardVisit,
): Promise<ActionItemsGroupIntoStoryResult> {
  if (visit && !isBoardVisitCurrent(visit)) throw new OwnerRetiredError(null);
  const sentOn = visit ?? currentBoardVisit();
  const owner = sentOn?.door ?? currentBoardOwner();
  if (!owner?.groupIntoStory) {
    throw new BoardGestureRefused("Grouping into a story is not available in this window: nothing was changed.", false);
  }
  const orders = new Map(input.item_ids.map((id) => [id, sendWrite(owner, id)]));
  const generation = beginPersist();
  try {
    const result = await owner.groupIntoStory(input);
    if (generation === cacheGeneration && isBoardVisitCurrent(sentOn)) {
      applyReply(owner, result.story.id, sendWrite(owner, result.story.id), result.story);
      for (const item of result.items) applyReply(owner, item.id, orders.get(item.id) ?? sendWrite(owner, item.id), item);
    }
    return result;
  } finally {
    endPersist();
  }
}

export type SaveActionBoardItemOptions = {
  editedFields?: ReadonlySet<string>;
  expectedProjectId?: string;
  expectedUpdatedAt?: number;
};

export function saveActionBoardItem(
  item: ActionItem,
  visit?: BoardVisit,
  options?: SaveActionBoardItemOptions,
): Promise<PersistedActionItem> {
  const persisted = toPersistedActionItem(item);
  const fence =
    options?.expectedUpdatedAt !== undefined || options?.expectedProjectId !== undefined
      ? {
          ...(options.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: options.expectedUpdatedAt } : {}),
          ...(options.expectedProjectId !== undefined ? { expectedProjectId: options.expectedProjectId } : {}),
        }
      : undefined;
  if (options?.editedFields) {
    const { status: _status, completedAt: _completedAt, statusChangedAt: _changed, ...fullPatch } = persisted;
    const sparse: Record<string, unknown> = {};
    for (const field of options.editedFields) {
      if (field === "status" || field === "completedAt" || field === "statusChangedAt") continue;
      if (field in fullPatch) {
        sparse[field] = fullPatch[field as keyof typeof fullPatch];
      }
    }
    return persistActionBoardItemUpdate(
      item.id,
      sparse as Partial<PersistedActionItem>,
      visit,
      fence,
      false,
    );
  }
  // Always diff against the CONFIRMED server copy (never an unconfirmed optimistic overlay)
  // so overlapping saves never drop fields that an earlier in-flight save is still trying to write.
  const existing = getConfirmedTicketByIdOrRef(item.id) ?? readCachedItems().find((row) => row.id === item.id) ?? null;
  if (existing) {
    const normalizedExisting = normalizeActionItem(existing);
    const base = normalizedExisting
      ? { ...toPersistedActionItem(normalizedExisting), ...(existing.lean ? { lean: true } : {}) }
      : existing;
    const changed = diffTicketPatch(base, { ...persisted, ...(item.lean ? { lean: true } : {}) });
    delete changed.status;
    delete changed.completedAt;
    delete changed.statusChangedAt;
    // Always preserve updatedAt only when another field changed (never send empty no-op patches unless caller changed fields).
    const keys = Object.keys(changed).filter((k) => k !== "updatedAt");
    if (keys.length === 0) {
      return Promise.resolve(existing);
    }
    return persistActionBoardItemUpdate(item.id, changed, visit, fence, false);
  }
  const { status: _status, completedAt: _completedAt, statusChangedAt: _changed, ...patch } = persisted;
  return persistActionBoardItemUpdate(item.id, patch, visit, fence, false);
}

/**
 * Delete one action item through the store. Resolves once the backend has
 * deleted it (and drops it from the one cache); rejects with the backend's
 * error unchanged and leaves the cache as it was. A task that has comment
 * threads is refused unless `delete_threads` is passed (C37/C39): read the
 * refusal with `commentThreadsBlockingDelete`.
 */
export function deleteActionBoardItem(
  id: string,
  options: { delete_threads?: boolean } = {},
  visit?: BoardVisit,
): Promise<void> {
  return sendDelete(id, visit, async () => {
    if (visit) await visit.door.delete(id, options);
    else await deleteActionItem(id, options);
  });
}

/** Delete one ticket so that it can come back. Refused, with nothing deleted, where the board cannot do that. */
export function deleteActionBoardItemWithUndo(id: string, visit: BoardVisit): Promise<{ id: string; deletion: string }> {
  const { deleteWithUndo } = visit.door;
  if (!deleteWithUndo) return Promise.reject(new Error(UNDO_UNAVAILABLE));
  return sendDelete(id, visit, () => deleteWithUndo(id, { delete_threads: true }));
}

const UNDO_UNAVAILABLE = "Undo is unavailable for this ticket";

/** The board refused a delete only because it cannot keep the ticket for Undo: nothing was deleted. */
export function undoUnavailable(error: unknown): boolean {
  return backendRefusalText(error).includes(UNDO_UNAVAILABLE);
}

/**
 * Whether deleting hides a ticket's comments (Undo brings them back) instead of
 * erasing them, as the board itself says now; null when it does not say.
 */
export async function boardKeepsDeleted(visit: BoardVisit): Promise<boolean | null> {
  const { sharedDiscussionsEnabled } = visit.door;
  if (!sharedDiscussionsEnabled) return false;
  try {
    return await sharedDiscussionsEnabled() === true;
  } catch {
    return null;
  }
}

async function sendDelete<T>(id: string, visit: BoardVisit | undefined, send: () => Promise<T>): Promise<T> {
  // A delete bound to a visit is sent only from that visit, through its door.
  if (visit && !isBoardVisitCurrent(visit)) throw new OwnerRetiredError(null);
  // Applied only on the exact visit it was SENT on (given, or current at the send).
  const sentOn = visit ?? currentBoardVisit();
  const owner = sentOn?.door ?? currentBoardOwner();
  // The delete takes its place in the item's write order: it supersedes every
  // write sent BEFORE it (a late move reply never puts the ticket back), and
  // nothing sent after it (a genuine same-id recreation and its edits apply;
  // wiki tickets use deterministic ids).
  const order = owner ? sendWrite(owner, id) : 0;
  const generation = beginPersist();
  try {
    const answer = await send();
    if (!owner) return answer;
    // Its reply counts only on its own visit and only if no LATER write of
    // the item was applied meanwhile: then (and only then) its place in the
    // order is recorded and the row leaves the cache. A stale reply (A1 on
    // A2, or after a same-id recreation) changes nothing.
    if (generation !== cacheGeneration || !isBoardVisitCurrent(sentOn)) return answer;
    const applied = ledger(writesApplied, owner);
    if (order <= (applied.get(id) ?? 0)) return answer;
    applied.set(id, order);
    try {
      localRevision += 1;
      writeCachedItems(
        readCachedItems().filter((item) => item.id !== id),
        { deletes: [id] },
      );
    } catch (error) {
      console.warn("Action Board could not drop a deleted item from its cache.", error);
    }
    return answer;
  } finally {
    endPersist();
  }
}

/** The backend's words without the transport prefixes Electron and the bridge add. */
export function backendRefusalText(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : String(error || "unknown error");
  return raw
    .replace(/^Error invoking remote method '[^']*':\s*/, "")
    .replace(/^[A-Za-z]*Error:\s*/, "")
    .replace(/^[a-z_]+\.[a-z_]+:\s*/, "");
}

// lens/domains/comments/threads.py CommentSubjectHasThreadsError, as
// action_item_delete words it. Electron passes errors as text only (no code,
// no count field), so this exact sentence is the one format recognised.
const THREADS_REFUSAL =
  /^action item (.+) has (\d+) comment threads?; pass delete_threads to delete them with it$/;

/**
 * The backend's refusal to delete `taskId` because it has comment threads,
 * with the count it names (for the confirmation's wording only), or `null`
 * for any other text, including the same sentence about another task. This
 * never grants anything: only the user's confirmation sends `delete_threads`.
 */
export function commentThreadsBlockingDelete(
  error: unknown,
  taskId: string,
): { count: number } | null {
  const match = THREADS_REFUSAL.exec(backendRefusalText(error));
  if (!match || match[1] !== taskId) return null;
  return { count: Number(match[2]) };
}

function applyPersistedItem(persisted: PersistedActionItem) {
  const item = normalizeActionItem(persisted);
  if (!item) return;
  localRevision += 1;
  const current = readCachedItems();
  const index = current.findIndex((candidate) => candidate.id === item.id);
  writeCachedItems(
    index === -1
      ? [item, ...current]
      : current.map((candidate, position) => (position === index ? item : candidate)),
    { upserts: [item] },
  );
}

export const __actionBoardStoreTest = {
  loadPersistedItems: refreshActionBoardItems,
};

async function persistItemDelta(previous: ActionItem[], next: ActionItem[], generation: number) {
  const previousById = new Map(previous.map((item) => [item.id, item]));
  const nextById = new Map(next.map((item) => [item.id, item]));
  try {
    for (const item of next) {
      if (generation !== cacheGeneration) return;
      const existing = previousById.get(item.id);
      if (!existing) {
        await createActionItem(toPersistedActionItem(item));
      } else if (JSON.stringify(existing) !== JSON.stringify(item)) {
        const delta = diffTicketPatch(
          { ...toPersistedActionItem(existing), ...(existing.lean ? { lean: true } : {}) },
          { ...toPersistedActionItem(item), ...(item.lean ? { lean: true } : {}) },
        );
        if (Object.keys(delta).length > 0) {
          await updateActionItem(item.id, delta);
        }
      }
    }
    for (const item of previous) {
      if (generation !== cacheGeneration) return;
      if (!nextById.has(item.id)) await deleteActionItem(item.id);
    }
  } catch (error) {
    console.warn("Action Board persistence sync failed.", error);
  }
}

function toPersistedActionItem(item: ActionItem): PersistedActionItem {
  const normalized = normalizeActionItem(item) as ActionItem;
  delete normalized.boardLinks;
  delete normalized.plannedReviewerId;
  delete normalized.plannedReviewerSource;
  // What the list left out is not known here, and so it is not written.
  if (normalized.lean) {
    delete normalized.lean;
    delete (normalized as Partial<ActionItem>).description;
  }
  const explicitReviewer =
    typeof item.reviewerId === "string" && item.reviewerId.trim()
      ? { reviewerId: item.reviewerId.trim() }
      : {};
  return {
    ...normalized,
    ...explicitReviewer,
    metadata: Object.fromEntries(
      Object.entries(normalized.metadata).filter((entry): entry is [
        string,
        string | number | boolean | null,
      ] => {
        const value = entry[1];
        return (
          value === null ||
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        );
      }),
    ),
  };
}

// --- Tracks ----------------------------------------------------------------
//
// Tracks (C37) live in the same store, beside the items: one cache key
// (`tracks:cache:revision 1`, every project's tracks from one read), the same window
// listener, the same fences. A read is single-flight with one trailing read;
// its result is applied only if no local track write was made or is still
// persisting and no other window rewrote the cache since it started. Writers
// resolve with exactly what the backend returned (and put it in the cache) or
// reject with the backend's error unchanged, leaving the cache as it was.

export type ActionTracksSource = Pick<
  LensRuntimeContract["actionItems"],
  "listTracks" | "createTrack" | "updateTrack" | "reorderTracks" | "deleteTrack"
>;

const NO_TRACK_SOURCE_ERROR = "Tracks are not available in this window.";

let tracksSource: ActionTracksSource | null = null;
// Bumped whenever the bound source changes (another runtime, or none). A read
// or write publishes into the cache or the status only for the generation it
// started under; a replaced source's late answer, success or failure, is
// dropped there (a write still resolves with its true outcome).
let tracksSourceGeneration = 0;

function bindTracksSource(next: ActionTracksSource | null) {
  if (next === tracksSource) return;
  tracksSource = next;
  tracksSourceGeneration += 1;
}
let trackSubscribers = 0;
let tracksLocalRevision = 0;
let pendingTrackWrites = 0;
let refreshTracksAfterWrites = false;
let tracksRefreshRequested = false;
let tracksRefreshLoop: Promise<void> | null = null;
let tracksReadFailure: string | null = null;
const tracksStatusListeners = new Set<() => void>();
let cachedTracksRead: { fingerprint: string | null; tracks: ActionTrack[] } | null = null;

// A subscriber can hold a memoized snapshot without reading storage again.
// Retire it and any pending list reads before notifying the mounted views.
actionBoardStorage.onPhoneReset?.(() => {
  cacheGeneration++;
  tracksSourceGeneration++;
  clearPendingLocalCacheFlush();
  cancelAllPendingBoardChangedTimers();
  if (useIdbItemCache()) clearActionBoardIdbCache();
  clearBoardEntityStore();
  cachedRead = null;
  assignedRead = null;
  cachedReadFresh = false;
  cachedTracksRead = null;
  itemReadWitness = null;
  boardHeadSeq = 0;
  boardHeadOwner = null;
  boardHeadVisit = -1;
  refreshAfterPersists = false;
  refreshTracksAfterWrites = false;
  refreshRequested = false;
  tracksRefreshRequested = false;
});

function isTrack(value: unknown): value is ActionTrack {
  if (!value || typeof value !== "object") return false;
  const track = value as Partial<ActionTrack>;
  return typeof track.id === "string" && typeof track.project_id === "string";
}

/** Every project's tracks, structurally shared like the items. */
export function readActionBoardTracks(): ActionTrack[] {
  const raw = actionBoardStorage.readText(TRACKS_CACHE_KEY);
  const fingerprint = cacheTextFingerprint(raw);
  if (cachedTracksRead && cachedTracksRead.fingerprint === fingerprint) return cachedTracksRead.tracks;
  const fresh = parseCachedArray(raw).filter(isTrack);
  const previous = new Map((cachedTracksRead?.tracks ?? []).map((track) => [track.id, track] as const));
  const tracks = fresh.map((track) => {
    const known = previous.get(track.id);
    return known && JSON.stringify(known) === JSON.stringify(track) ? known : track;
  });
  cachedTracksRead = { fingerprint, tracks };
  return tracks;
}

/** `stale` means the last tracks read failed; the tracks are the last ones loaded. */
export function readActionBoardTracksStatus(): ProjectActionItemsReadStatus {
  return tracksReadFailure === null
    ? { state: "current" }
    : { state: "stale", error: tracksReadFailure };
}

function setTracksReadFailure(next: string | null) {
  if (next === tracksReadFailure) return;
  tracksReadFailure = next;
  for (const listener of [...tracksStatusListeners]) listener();
}

function writeCachedTracks(tracks: ActionTrack[]): unknown {
  try {
    actionBoardStorage.writeJson(TRACKS_CACHE_KEY, tracks);
    return null;
  } catch (error) {
    console.warn("Action Board could not write its local track cache.", error);
    return error ?? new Error("cache write failed");
  }
}

/**
 * Subscribe to the track cache through `source` (the runtime's actionItems).
 * Holds the store's one backend change listener while subscribed; the
 * returned function is idempotent.
 */
export function subscribeActionBoardTracks(source: ActionTracksSource, refresh: () => void) {
  bindTracksSource(source);
  const unsubscribeCache = actionBoardStorage.subscribe(TRACKS_CACHE_KEY, refresh);
  const statusListener = () => refresh();
  tracksStatusListeners.add(statusListener);
  trackSubscribers += 1;
  retainBackendChangeListener();
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    trackSubscribers = Math.max(0, trackSubscribers - 1);
    if (trackSubscribers === 0) bindTracksSource(null);
    tracksStatusListeners.delete(statusListener);
    unsubscribeCache();
    releaseBackendChangeListener();
  };
}

export function refreshActionBoardTracks(): Promise<ActionTrack[]> {
  tracksRefreshRequested = true;
  if (!tracksRefreshLoop) tracksRefreshLoop = runTracksRefreshLoop();
  return tracksRefreshLoop.then(() => readActionBoardTracks());
}

async function runTracksRefreshLoop(): Promise<void> {
  try {
    while (tracksRefreshRequested) {
      tracksRefreshRequested = false;
      await readTracksOnce();
    }
  } finally {
    tracksRefreshLoop = null;
  }
}

async function readTracksOnce(): Promise<void> {
  // The source is captured for this read; with none bound (no runtime or no
  // subscriber) the read fails visibly instead of reporting current tracks.
  const source = tracksSource;
  if (!source) {
    setTracksReadFailure(NO_TRACK_SOURCE_ERROR);
    return;
  }
  const generation = tracksSourceGeneration;
  const cacheAtStart = cacheGeneration;
  const startedAtRevision = tracksLocalRevision;
  const startedAtCache = cacheTextFingerprint(
    actionBoardStorage.readText(TRACKS_CACHE_KEY),
  );
  // A replaced source's answer is not this generation's: drop it, and read
  // again through the current source if there is one.
  const replaced = () => {
    if (cacheAtStart !== cacheGeneration) return true;
    if (generation === tracksSourceGeneration) return false;
    if (tracksSource) tracksRefreshRequested = true;
    return true;
  };
  let next: ActionTrack[];
  try {
    const result = await source.listTracks();
    next = (Array.isArray(result?.tracks) ? result.tracks : []).filter(isTrack);
  } catch (error) {
    if (replaced()) return;
    console.warn("Action Board could not read its tracks.", error);
    setTracksReadFailure(failureText(error));
    return;
  }
  if (replaced()) return;
  setTracksReadFailure(null);
  if (pendingTrackWrites > 0) {
    refreshTracksAfterWrites = true;
    return;
  }
  if (
    tracksLocalRevision !== startedAtRevision ||
    cacheTextFingerprint(actionBoardStorage.readText(TRACKS_CACHE_KEY)) !==
      startedAtCache
  ) {
    tracksRefreshRequested = true;
    return;
  }
  const cacheFailure = writeCachedTracks(next);
  if (cacheFailure) setTracksReadFailure(`local cache write failed: ${failureText(cacheFailure)}`);
}

// Per track, the order this store sent its updates: an update's result enters
// the cache only if no later update of the same track was cached first.
const trackWritesSent = new Map<string, number>();
const trackWritesCached = new Map<string, number>();

async function writeTrack<T>(
  run: () => Promise<T>,
  applyResult: (result: T) => void,
  trackId?: string,
): Promise<T> {
  const generation = tracksSourceGeneration;
  const order = trackId === undefined ? 0 : (trackWritesSent.get(trackId) ?? 0) + 1;
  if (trackId !== undefined) trackWritesSent.set(trackId, order);
  pendingTrackWrites += 1;
  try {
    const result = await run();
    // The backend write succeeded: that is the outcome, whatever happens to
    // the cache. A write that started under a replaced source does not touch
    // the replacement's cache (and is never retried); the current source's
    // reads show its truth.
    if (generation !== tracksSourceGeneration) return result;
    if (trackId !== undefined) {
      if (order <= (trackWritesCached.get(trackId) ?? 0)) return result;
      trackWritesCached.set(trackId, order);
    }
    try {
      tracksLocalRevision += 1;
      applyResult(result);
    } catch (error) {
      console.warn("Action Board could not cache a track write.", error);
    }
    return result;
  } finally {
    pendingTrackWrites = Math.max(0, pendingTrackWrites - 1);
    if (pendingTrackWrites === 0 && refreshTracksAfterWrites) {
      refreshTracksAfterWrites = false;
      void refreshActionBoardTracks();
    }
  }
}

function upsertCachedTrack(track: ActionTrack) {
  const current = readActionBoardTracks();
  const index = current.findIndex((candidate) => candidate.id === track.id);
  writeCachedTracks(
    index === -1
      ? [...current, track]
      : current.map((candidate, position) => (position === index ? track : candidate)),
  );
}

export function createActionBoardTrack(
  source: ActionTracksSource,
  projectId: string,
  input: ActionTrackCreateInput,
): Promise<ActionTrack> {
  return writeTrack(() => source.createTrack(projectId, input), upsertCachedTrack);
}

export function updateActionBoardTrack(
  source: ActionTracksSource,
  id: string,
  patch: ActionTrackUpdateInput,
): Promise<ActionTrack> {
  return writeTrack(() => source.updateTrack(id, patch), upsertCachedTrack, id);
}

/** `trackIds` must list every track of the project (active and archived) once. */
export function reorderActionBoardTracks(
  source: ActionTracksSource,
  projectId: string,
  trackIds: string[],
): Promise<ActionTrack[]> {
  return writeTrack(
    async () => (await source.reorderTracks(projectId, trackIds)).tracks,
    (tracks) => {
      const others = readActionBoardTracks().filter((track) => track.project_id !== projectId);
      writeCachedTracks([...others, ...tracks]);
    },
  );
}

/**
 * Delete a track. Its tasks stay in the project without a track; the result
 * reports how many (`cleared_task_count`). The item cache drops the track
 * from those tasks at once; the backend's change event re-reads both lists.
 */
export function deleteActionBoardTrack(
  source: ActionTracksSource,
  id: string,
): Promise<ActionTrackDeleteResult> {
  return writeTrack(
    () => source.deleteTrack(id),
    (result) => {
      writeCachedTracks(readActionBoardTracks().filter((track) => track.id !== result.id));
      const items = readCachedItems();
      const cleared: ActionItem[] = [];
      const updated = items.map((item) => {
        if (item.trackId !== result.id) return item;
        const next = { ...item, trackId: null };
        cleared.push(next);
        return next;
      });
      if (cleared.length > 0) {
        localRevision += 1;
        writeCachedItems(updated, { upserts: cleared });
      }
    },
  );
}

export type ActionBoardTracks = {
  initialPending: boolean;
  tracks: ActionTrack[];
  status: ProjectActionItemsReadStatus | { state: "unavailable" };
  create: (projectId: string, input: ActionTrackCreateInput) => Promise<ActionTrack>;
  update: (id: string, patch: ActionTrackUpdateInput) => Promise<ActionTrack>;
  reorder: (projectId: string, trackIds: string[]) => Promise<ActionTrack[]>;
  remove: (id: string) => Promise<ActionTrackDeleteResult>;
};

/**
 * The track cache and its writers, bound to the runtime's actionItems. While
 * `enabled` is false nothing is subscribed or read (a board with no project
 * selected reads no tracks).
 */
export function useActionBoardTracks(enabled = true): ActionBoardTracks {
  // A React hook feeding the store (as Projects does): the runtime is read
  // here, never from the store's plain functions, and each writer below
  // captures it for its one operation.
  const runtime = useLensRuntimeOptional();
  const runtimeSource = runtime?.actionItems ?? null;
  const source = enabled ? runtimeSource : null;
  const [tracks, setTracks] = useState<ActionTrack[]>(() => readActionBoardTracks());
  const [status, setStatus] = useState(readActionBoardTracksStatus);
  const [settledSource, setSettledSource] = useState<ActionTracksSource | null>(null);

  useEffect(() => {
    if (!source) return;
    const refresh = () => {
      setTracks(readActionBoardTracks());
      setStatus(readActionBoardTracksStatus());
    };
    const unsubscribe = subscribeActionBoardTracks(source, refresh);
    refresh();
    let mounted = true;
    const settled = () => { if (mounted) setSettledSource(source); };
    void refreshActionBoardTracks().then(settled, settled);
    return () => { mounted = false; unsubscribe(); };
  }, [source]);

  return useMemo(() => {
    const unavailable = () => Promise.reject(new Error(NO_TRACK_SOURCE_ERROR));
    return {
      tracks,
      initialPending: !!source && source !== settledSource,
      // No runtime is an unavailable state, never "current".
      status: enabled && !runtimeSource ? { state: "unavailable" as const } : status,
      create: (projectId, input) =>
        source ? createActionBoardTrack(source, projectId, input) : unavailable(),
      update: (id, patch) => (source ? updateActionBoardTrack(source, id, patch) : unavailable()),
      reorder: (projectId, trackIds) =>
        source ? reorderActionBoardTracks(source, projectId, trackIds) : unavailable(),
      remove: (id) => (source ? deleteActionBoardTrack(source, id) : unavailable()),
    };
  }, [enabled, runtimeSource, source, settledSource, status, tracks]);
}

// --- Open decisions for the Projects dashboard ------------------------------
//
// The read-only `decisions` source of the project integration (C35, C38,
// C43). The HOST builds each owner: a frozen object holding the scope, the
// page size and a reader already bound to one runtime, so this store never
// resolves a runtime and never widens a read. One state per owner OBJECT
// (identity is the generation; equal values never match), in memory only: no
// storage key or retained cursor. Projects Center follows its bound reader through
// all open pages. Other owners read the first page. Reads happen only while an owner is
// subscribed: on subscribe, on refresh, and on every event of the one window
// listener above. They are single-flight per owner with one trailing read,
// so a burst costs at most two reads and reads apply in the order they
// started. An answer is applied only while the owner is still registered
// with the SAME state object: a released owner's late answer, success or
// failure, is dropped and notifies nobody. A failed read keeps the last rows,
// total and read time as `stale` (never empty, zero or current); with no
// earlier success it is `failed`, an unknown count.

type DecisionOwnerState = {
  listeners: Set<{ listener: () => void }>;
  reading: boolean;
  again: boolean;
  snapshot: ProjectDecisionsSnapshot;
};

const decisionOwners = new Map<ProjectDecisionsOwner, DecisionOwnerState>();

function notifyDecisionOwner(state: DecisionOwnerState) {
  for (const entry of [...state.listeners]) {
    try {
      entry.listener();
    } catch (error) {
      console.warn("Action Board decisions listener failed.", error);
    }
  }
}

function requestDecisionsRead(owner: ProjectDecisionsOwner) {
  const state = decisionOwners.get(owner);
  if (!state) return;
  if (state.reading) {
    state.again = true;
    return;
  }
  state.reading = true;
  void runDecisionsReads(owner, state);
}

async function runDecisionsReads(owner: ProjectDecisionsOwner, state: DecisionOwnerState) {
  try {
    do {
      state.again = false;
      await readDecisionsOnce(owner, state);
    } while (state.again && decisionOwners.get(owner) === state);
  } finally {
    // Same synchronous step as the final loop check: a request made after it
    // starts a new loop instead of being lost.
    state.reading = false;
  }
}

async function readDecisionsOnce(owner: ProjectDecisionsOwner, state: DecisionOwnerState) {
  let next: ProjectDecisionsSnapshot;
  try {
    let page = await owner.readFirstPage();
    if (decisionOwners.get(owner) !== state) return;
    const rows = [...page.decisions];
    const cursors = new Set<string>();
    while (owner.readNextPage && page.has_more) {
      const cursor = page.next_cursor;
      if (!cursor || cursors.has(cursor)) throw new Error("The decisions list could not advance.");
      cursors.add(cursor);
      page = await owner.readNextPage(cursor);
      if (decisionOwners.get(owner) !== state) return;
      rows.push(...page.decisions);
    }
    upsertDecisionEntities(rows);
    next = Object.freeze({
      owner,
      state: "current" as const,
      decisions: Object.freeze(rows),
      openTotal: page.counts.open,
      readAt: Date.now(),
    });
  } catch (error) {
    if (decisionOwners.get(owner) !== state) return;
    const text = backendRefusalText(error);
    reportRendererFailure(
      "action_board.decisions.read_failed",
      "lens.action_board.decisions",
      "open decisions read failed",
      { error, details: { hadPrevious: state.snapshot.state === "current" || state.snapshot.state === "stale" } },
    );
    const previous = state.snapshot;
    next =
      previous.state === "current" || previous.state === "stale"
        ? Object.freeze({
            owner,
            state: "stale" as const,
            decisions: previous.decisions,
            openTotal: previous.openTotal,
            readAt: previous.readAt,
            error: text,
          })
        : Object.freeze({ owner, state: "failed" as const, error: text });
  }
  state.snapshot = next;
  notifyDecisionOwner(state);
}

/**
 * Subscribe a host-made owner. The first subscription creates its state at
 * `loading` and reads; every subscription holds the store's one window
 * listener. The last unsubscribe deletes the state, so nothing more is read
 * or applied for that owner. The returned function is idempotent.
 */
export function subscribeDashboardDecisions(
  owner: ProjectDecisionsOwner,
  listener: () => void,
): () => void {
  let state = decisionOwners.get(owner);
  const created = !state;
  if (!state) {
    state = {
      listeners: new Set(),
      reading: false,
      again: false,
      snapshot: Object.freeze({ owner, state: "loading" as const }),
    };
    decisionOwners.set(owner, state);
  }
  const entry = { listener };
  state.listeners.add(entry);
  retainBackendChangeListener();
  if (created) requestDecisionsRead(owner);
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    const current = decisionOwners.get(owner);
    if (current) {
      current.listeners.delete(entry);
      if (current.listeners.size === 0) decisionOwners.delete(owner);
    }
    releaseBackendChangeListener();
  };
}

/** The owner's snapshot, or `null` when it is not subscribed. Never another owner's. */
export function readDashboardDecisions(owner: ProjectDecisionsOwner): ProjectDecisionsSnapshot | null {
  return decisionOwners.get(owner)?.snapshot ?? null;
}

/** One more coalesced read for a subscribed owner; nothing for any other. */
export function refreshDashboardDecisions(owner: ProjectDecisionsOwner): void {
  requestDecisionsRead(owner);
}

// --- Board instances: the global surface and each project tab --------------
//
// A board instance owns its UI state: route (view, search, filter, track),
// the selected task and whether its detail is open. The global surface keeps
// exactly what it kept before: its route in the pane's params and its
// selection in the `selected` key, read and written through
// `globalActionBoardSelection` (byte-compatible with saved state). A project
// page's Action Board tab gets its own in-memory scope per project: nothing
// is stored, the global key is never read or written, and the tab gets its
// state back when it returns within the session. The DATA is shared: both
// read the one item and track cache under the one window listener (C38).

export type ActionBoardSelection = Readonly<{
  read(): string | null;
  write(id: string): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}>;

export const globalActionBoardSelection: ActionBoardSelection = Object.freeze({
  read: readSelectedActionId,
  write: writeSelectedActionId,
  clear: clearSelectedActionId,
  subscribe: listenSelectedActionIdChange,
});

export type ActionBoardParams = Readonly<Record<string, string>>;

export type ActionBoardInstanceScope = Readonly<{
  selection: ActionBoardSelection;
  readParams(): ActionBoardParams;
  /** Merges string values into the route, as a pane's params update does. */
  writeParams(patch: Record<string, unknown>): void;
  subscribeParams(listener: () => void): () => void;
}>;

function notifyAll(listeners: Set<() => void>) {
  for (const listener of [...listeners]) listener();
}

export function createMemoryBoardScope(initialSelectedId: string | null = null): ActionBoardInstanceScope {
  let selected = initialSelectedId;
  let params: ActionBoardParams = Object.freeze({});
  const selectionListeners = new Set<() => void>();
  const paramListeners = new Set<() => void>();
  const listen = (listeners: Set<() => void>) => (listener: () => void) => {
    const entry = () => listener();
    listeners.add(entry);
    return () => void listeners.delete(entry);
  };
  return Object.freeze({
    selection: Object.freeze({
      read: () => selected,
      write: (id: string) => {
        if (selected === id) return;
        selected = id;
        notifyAll(selectionListeners);
      },
      clear: () => {
        if (selected === null) return;
        selected = null;
        notifyAll(selectionListeners);
      },
      subscribe: listen(selectionListeners),
    }),
    readParams: () => params,
    writeParams: (patch: Record<string, unknown>) => {
      const next: Record<string, string> = { ...params };
      for (const [key, value] of Object.entries(patch)) {
        if (typeof value === "string") next[key] = value;
      }
      if (Object.keys(next).length === Object.keys(params).length && Object.entries(next).every(([key, value]) => params[key] === value)) {
        return;
      }
      params = Object.freeze(next);
      notifyAll(paramListeners);
    },
    subscribeParams: listen(paramListeners),
  });
}

const projectTabScopes = new Map<string, ActionBoardInstanceScope>();

/** The project tab's own board scope for `projectId` (one per project, in memory). */
export function projectTabBoardScope(projectId: string): ActionBoardInstanceScope {
  let scope = projectTabScopes.get(projectId);
  if (!scope) {
    scope = createMemoryBoardScope();
    projectTabScopes.set(projectId, scope);
  }
  return scope;
}

const projectPanelSelections = new Map<string, ActionBoardSelection>();

/**
 * The task open in the Overview's Action Board panel of `projectId` (one per
 * project, in memory). Its own selection: never the project tab's scope nor
 * the global `selected` key.
 */
export function projectPanelSelection(projectId: string): ActionBoardSelection {
  let selection = projectPanelSelections.get(projectId);
  if (!selection) {
    selection = createMemoryBoardScope().selection;
    projectPanelSelections.set(projectId, selection);
  }
  return selection;
}

// --- The Overview panel's view ----------------------------------------------
//
// The Overview's Action Board panel shows its tasks as List or Board. The
// choice is the panel's own, kept in the Action Board's extension storage
// (one value for every project's panel): never the surface's pane params nor
// a project tab's scope. A stored value is read validated: only `list` or
// `kanban`; anything else, or a storage that cannot be read, is Board. The
// panel is its only writer, so its subscribers are notified in memory (no
// window listener).

const OVERVIEW_PANEL_VIEW_KEY = "overview-panel:view:v1";

export type OverviewPanelView = "list" | "kanban";

const overviewPanelViewListeners = new Set<() => void>();
/** A choice the storage refused: kept for this session only. */
let unsavedOverviewPanelView: OverviewPanelView | null = null;

/** The panel's view for a stored or chosen value: `list`, else Board. */
export function overviewPanelView(value: unknown): OverviewPanelView {
  return value === "list" ? "list" : "kanban";
}

export function readOverviewPanelView(): OverviewPanelView {
  if (unsavedOverviewPanelView !== null) return unsavedOverviewPanelView;
  try {
    return overviewPanelView(actionBoardStorage.readText(OVERVIEW_PANEL_VIEW_KEY));
  } catch {
    return "kanban";
  }
}

/** Choose the panel's view. Never throws: a storage failure keeps it for this session and is logged. */
export function writeOverviewPanelView(view: OverviewPanelView): void {
  const next = overviewPanelView(view);
  if (next === readOverviewPanelView()) return;
  try {
    actionBoardStorage.writeText(OVERVIEW_PANEL_VIEW_KEY, next);
    unsavedOverviewPanelView = null;
  } catch (error) {
    unsavedOverviewPanelView = next;
    console.warn("Action Board could not remember the Overview panel's view.", error);
  }
  notifyAll(overviewPanelViewListeners);
}

export function subscribeOverviewPanelView(listener: () => void): () => void {
  const entry = () => listener();
  overviewPanelViewListeners.add(entry);
  return () => void overviewPanelViewListeners.delete(entry);
}

/** Tests only: forget every project tab's board scope, every Overview panel's open task and an unsaved panel view. */
export function resetProjectTabBoardScopesForTest(): void {
  projectTabScopes.clear();
  projectPanelSelections.clear();
  unsavedOverviewPanelView = null;
}

// --- Ticket associations (documents and related tickets) ---------------------

export interface ActionItemAssociationsHandle {
  associations: ActionItemAssociationsResult | null;
  loading: boolean;
  error: string | null;
  refresh(): Promise<void>;
  addDocument(input: { kind: ActionItemDocumentKind; target: string; label?: string; created_by?: string }): Promise<ActionItemDocument>;
  removeDocument(id: string): Promise<boolean>;
  readDocumentImage(documentId: string): Promise<ActionItemDocumentImageResult>;
  addLink(input: { target_item_id: string; kind: ActionItemLinkKind; created_by?: string }): Promise<ActionItemLink>;
  updateLink(input: { id: string; kind: ActionItemLinkKind }): Promise<ActionItemLink>;
  removeLink(id: string): Promise<boolean>;
}

/**
 * Subscribe to a single ticket's associations (linked documents + related
 * tickets) via the current runtime's `actionItems` door. Re-reads automatically
 * on `action_items_changed` (covering both in-app and nudged CLI writes),
 * window focus / visibility, and after mutations. Only updates React state
 * when the serialized payload actually changes.
 */
export function useActionItemAssociations(itemId: string | null): ActionItemAssociationsHandle {
  const actionItems = useLensRuntimeOptional()?.actionItems ?? null;
  const [associations, setAssociations] = useState<ActionItemAssociationsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const lastSigRef = useRef<string | null>(null);
  const lastSummaryRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(
    async (silent = false) => {
      if (!itemId || !actionItems || typeof actionItems.listAssociations !== "function") {
        lastSigRef.current = null;
        lastSummaryRef.current = null;
        setAssociations(null);
        setLoading(false);
        setError(null);
        return;
      }
      const seq = ++seqRef.current;
      if (!silent) setLoading(true);
      try {
        const next = await actionItems.listAssociations(itemId);
        if (!mountedRef.current || seq !== seqRef.current) return;
        const sig = JSON.stringify(next);
        const summaryKey = `${next.blocked}|${next.blocked_by_refs.join(",")}|${next.documents.length}|${next.links.length}`;
        const prevSummary = lastSummaryRef.current;
        if (sig !== lastSigRef.current) {
          lastSigRef.current = sig;
          lastSummaryRef.current = summaryKey;
          setAssociations(next);
          if (prevSummary !== null && prevSummary !== summaryKey) {
            void refreshActionBoardItems();
          }
        }
        setError(null);
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setError(failureText(err));
      } finally {
        if (mountedRef.current && seq === seqRef.current) setLoading(false);
      }
    },
    [actionItems, itemId],
  );

  useEffect(() => {
    lastSigRef.current = null;
    lastSummaryRef.current = null;
    void refresh(false);
    if (!itemId || typeof window === "undefined") return;
    const onChanged = (event: Event) => {
      if (!boardEventMayAffectItem(event, itemId)) return;
      void refresh(true);
    };
    const onFocus = () => {
      void refresh(true);
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        void refresh(true);
      }
    };
    const unsubscribeRefresh = subscribeActionItemsRefresh(onChanged);
    window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      unsubscribeRefresh();
      window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [itemId, refresh]);

  const addDocument = useCallback(
    async (input: { kind: ActionItemDocumentKind; target: string; label?: string; created_by?: string }) => {
      if (!itemId || !actionItems || typeof actionItems.addDocument !== "function") {
        throw new Error("Action item associations are not available in this window.");
      }
      const created = await actionItems.addDocument({ item_id: itemId, ...input });
      await refresh();
      return created;
    },
    [actionItems, itemId, refresh],
  );

  const removeDocument = useCallback(
    async (id: string) => {
      if (!actionItems || typeof actionItems.removeDocument !== "function") {
        throw new Error("Action item associations are not available in this window.");
      }
      const ok = await actionItems.removeDocument(id);
      await refresh();
      return ok;
    },
    [actionItems, refresh],
  );

  const readDocumentImage = useCallback(
    async (documentId: string) => {
      if (!actionItems || typeof actionItems.readDocumentImage !== "function") {
        throw new Error("Action item associations are not available in this window.");
      }
      return actionItems.readDocumentImage(documentId);
    },
    [actionItems],
  );

  const addLink = useCallback(
    async (input: { target_item_id: string; kind: ActionItemLinkKind; created_by?: string }) => {
      if (!itemId || !actionItems || typeof actionItems.addLink !== "function") {
        throw new Error("Action item associations are not available in this window.");
      }
      const created = await actionItems.addLink({ source_item_id: itemId, ...input });
      await refresh();
      return created;
    },
    [actionItems, itemId, refresh],
  );

  const updateLink = useCallback(
    async (input: { id: string; kind: ActionItemLinkKind }) => {
      if (!itemId || !actionItems || typeof actionItems.updateLink !== "function") {
        throw new Error("Action item associations are not available in this window.");
      }
      const updated = await actionItems.updateLink({ ...input, item_id: itemId });
      await refresh();
      return updated;
    },
    [actionItems, itemId, refresh],
  );

  const removeLink = useCallback(
    async (id: string) => {
      if (!actionItems || typeof actionItems.removeLink !== "function") {
        throw new Error("Action item associations are not available in this window.");
      }
      const ok = await actionItems.removeLink(id);
      await refresh();
      return ok;
    },
    [actionItems, refresh],
  );

  return useMemo(
    () => ({
      associations,
      loading,
      error,
      refresh,
      addDocument,
      removeDocument,
      readDocumentImage,
      addLink,
      updateLink,
      removeLink,
    }),
    [associations, loading, error, refresh, addDocument, removeDocument, readDocumentImage, addLink, updateLink, removeLink],
  );
}

// --- Ticket updates -------------------------------------------------

export interface ActionItemUpdatesState {
  updates: ActionItemUpdate[];
  loading: boolean;
  error: string | null;
  addUpdate: (input: Omit<ActionItemUpdateAddInput, "item_id">) => Promise<ActionItemUpdate>;
  refresh: () => Promise<void>;
}

type ListUpdates = NonNullable<NonNullable<LensRuntimeContract["actionItems"]>["listUpdates"]>;
const KNOWN_UPDATES = 64;
const knownUpdates = new WeakMap<ListUpdates, Map<string, ActionItemUpdate[]>>();
const updatesKey = (itemId: string, without: readonly string[]) => JSON.stringify([itemId, ...without]);

function rememberUpdates(list: ListUpdates, key: string, updates: ActionItemUpdate[]): void {
  const known = knownUpdates.get(list) ?? new Map<string, ActionItemUpdate[]>();
  knownUpdates.set(list, known);
  known.delete(key);
  known.set(key, updates);
  for (const oldest of known.keys()) {
    if (known.size <= KNOWN_UPDATES) break;
    known.delete(oldest);
  }
}

/** The updates a ticket opens with. Known ones are not read again: the open ticket asks anew for itself. */
export async function readTicketUpdatesAhead(list: ListUpdates, itemId: string): Promise<void> {
  const without = notesShownElsewhere();
  const key = updatesKey(itemId, without);
  if (knownUpdates.get(list)?.has(key)) return;
  const { updates } = await list(itemId, ...(without.length ? [without] : []));
  if (Array.isArray(updates) && !knownUpdates.get(list)?.has(key)) rememberUpdates(list, key, updates);
}

/**
 * Live updates for one ticket: loads on mount / item change, refreshes on
 * `action_items_changed` (covering both in-app and nudged CLI writes), window
 * focus, and document visibility. Compares serialized payloads so unchanged
 * refreshes trigger zero React state updates or redraws.
 */
export function useActionItemUpdates(itemId: string | null): ActionItemUpdatesState {
  const runtime = useLensRuntimeOptional();
  const actionItems = runtime?.actionItems ?? null;
  const without = useNotesShownElsewhere();
  const list = actionItems?.listUpdates;
  const known = () => (itemId && list && knownUpdates.get(list)?.get(updatesKey(itemId, without))) || null;
  const [updates, setUpdates] = useState<ActionItemUpdate[]>(() => known() ?? []);
  const [loading, setLoading] = useState<boolean>(() => Boolean(itemId) && !known());
  const [error, setError] = useState<string | null>(null);

  const lastSerializedRef = useRef<string>("[]");
  const errorRef = useRef<string | null>(null);
  const generationRef = useRef<number>(0);

  const fetchUpdates = useCallback(
    async (opts: { silent?: boolean } = {}) => {
      if (!itemId || !actionItems || typeof actionItems.listUpdates !== "function") {
        if (lastSerializedRef.current !== "[]") {
          lastSerializedRef.current = "[]";
          setUpdates([]);
        }
        setLoading(false);
        return;
      }
      const gen = generationRef.current;
      if (!opts.silent) setLoading(true);
      try {
        const result = await actionItems.listUpdates(itemId, ...(without.length ? [without] : []));
        if (generationRef.current !== gen) return;
        const list = Array.isArray(result?.updates) ? result.updates : [];
        const serialized = JSON.stringify(list);
        rememberUpdates(actionItems.listUpdates, updatesKey(itemId, without), list);
        if (serialized !== lastSerializedRef.current) {
          lastSerializedRef.current = serialized;
          setUpdates(list);
        }
        if (errorRef.current !== null) {
          errorRef.current = null;
          setError(null);
        }
      } catch (err) {
        if (generationRef.current !== gen) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (errorRef.current !== msg) {
          errorRef.current = msg;
          setError(msg);
        }
      } finally {
        if (generationRef.current === gen && !opts.silent) {
          setLoading(false);
        }
      }
    },
    [actionItems, itemId, without],
  );

  useEffect(() => {
    generationRef.current += 1;
    const before = known();
    lastSerializedRef.current = JSON.stringify(before ?? []);
    setUpdates(before ?? []);
    setError(null);
    if (!itemId || !actionItems || typeof actionItems.listUpdates !== "function") {
      setLoading(false);
      return;
    }
    if (before) setLoading(false);
    void fetchUpdates({ silent: Boolean(before) });

    const onRefresh = (event: Event) => {
      if (!boardEventMayAffectItem(event, itemId)) return;
      void fetchUpdates({ silent: true });
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        void fetchUpdates({ silent: true });
      }
    };

    const unsubscribeRefresh = subscribeActionItemsRefresh(onRefresh);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onRefresh);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      generationRef.current += 1;
      unsubscribeRefresh();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onRefresh);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [actionItems, itemId, fetchUpdates]);

  const addUpdate = useCallback(
    async (input: Omit<ActionItemUpdateAddInput, "item_id">): Promise<ActionItemUpdate> => {
      if (!itemId) {
        throw new Error("Cannot add an update without a ticket id.");
      }
      if (!actionItems || typeof actionItems.addUpdate !== "function") {
        throw new Error("Action item updates are not available in this window.");
      }
      const created = await actionItems.addUpdate({ ...input, item_id: itemId });
      await fetchUpdates({ silent: true });
      return created;
    },
    [actionItems, itemId, fetchUpdates],
  );

  const refresh = useCallback(() => fetchUpdates({ silent: true }), [fetchUpdates]);

  return { updates, loading, error, addUpdate, refresh };
}

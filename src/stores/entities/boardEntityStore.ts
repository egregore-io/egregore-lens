/**
 * One live copy in Lens core for Action Board tickets and decisions.
 *
 * Every surface (reference chips, hover peeks, board rows/cards, detail pages,
 * Mock-ups, Coding, and Decisions) reads from and writes through this store:
 * - Primary index by immutable `id`, secondary index by permanent `ref` (`T-<n>`, `D-<n>`).
 * - Per-entity subscriptions so updating one ticket/decision re-renders only its views.
 * - Explicit `lean` flag preserved across merges; unloaded fields are never treated as empty.
 * - Strict monotonic ordering by `boardSeq` (tickets) and `revision` (decisions) so stale
 *   reads or out-of-order events never overwrite newer state.
 * - Optimistic mutation overlay with automatic rollback on refusal/conflict.
 * - Microtask-batched single/multi-entity fetches (`board.items_get`, `projects.action_decisions_get`)
 *   that never trigger `board.items_list`.
 * - Project-scoped link hydration (`board.items_links`) for phone Mock-ups and Coding.
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import {
  getInstalledLensRuntimeOptional,
  onLensRuntimeInstalled,
} from "@/runtime/LensRuntimeProvider";
import { getBoardLaneEventMeta } from "@/runtime/lanes/boardLane";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import type {
  ActionDecision,
  BoardLink,
  PersistedActionItem,
  ProjectItemLinksResult,
  RefLookupResult,
} from "@/runtime/types/projects";

export type BoardEntityDoor = {
  list?: () => Promise<unknown>;
  get?: (idOrRef: string) => Promise<PersistedActionItem>;
  getBatch?: (input: { ids?: readonly string[]; refs?: readonly string[] }) => Promise<{ items: PersistedActionItem[]; headSeq?: number }>;
  listProjectLinks?: (projectId: string, kinds?: readonly string[]) => Promise<ProjectItemLinksResult>;
  getDecision?: (id: string) => Promise<ActionDecision>;
  getDecisionsBatch?: (input: { ids?: readonly string[]; refs?: readonly string[] }) => Promise<{ decisions: ActionDecision[] }>;
  lookupRef?: (alias: string) => Promise<RefLookupResult>;
};

export type EntityReadResult<T> =
  | { status: "ready"; entity: T }
  | { status: "missing" }
  | { status: "unavailable" };

export type OptimisticHandle<T> = {
  commit(confirmed?: T | null): void;
  rollback(): void;
};

type TicketOptimisticEntry = {
  token: number;
  patch: Partial<PersistedActionItem>;
};

type DecisionOptimisticEntry = {
  token: number;
  patch: Partial<ActionDecision>;
};

type PendingTicketBatch = {
  door: BoardEntityDoor;
  tokens: Set<string>;
  resolvers: Map<string, Array<(result: EntityReadResult<PersistedActionItem>) => void>>;
};

type PendingDecisionBatch = {
  door: BoardEntityDoor;
  tokens: Set<string>;
  resolvers: Map<string, Array<(result: EntityReadResult<ActionDecision>) => void>>;
};

const TICKET_REF_RE = /^T-[1-9]\d*$/i;
const DECISION_REF_RE = /^D-[1-9]\d*$/i;
const ENTITY_BATCH_LIMIT = 200;

const OUTPUT_ONLY_TICKET_KEYS = new Set<string>([
  "id",
  "ref",
  "boardSeq",
  "boardLinks",
  "linkedDocs",
  "childIds",
  "activeReview",
  "latestUpdate",
  "updateCount",
  "assignedAt",
  "statusRaw",
  "blocked",
  "blockedByCount",
  "blockedByRefs",
  "documentCount",
  "linkCount",
  "lean",
  "archivedAt",
  "archivedBy",
  "archiveReason",
  "canonicalItemId",
  "canonicalItemRef",
]);

const LEAN_OMITTED_KEYS = new Set<string>(["description", "boardLinks", "linkedDocs"]);

// Only explicit reference-lookup misses (never generic SQL/shell errors like "no such table" or
// "command not found") qualify as missing on a cold lookup with no held record. Held records are
// NEVER deleted from error text alone — only from authoritative batch omission or structured codes.
const COLD_REF_MISSING_RE = /\breference not found\b|\binvalid reference\b|\bunknown (?:board |action |decision )?item\b|\bunknown decision\b/i;

function isAuthoritativeNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; status?: unknown };
  if (typeof rec.code === "string" && rec.code.trim().toLowerCase() === "not_found") return true;
  if (rec.status === 404) return true;
  return false;
}

// Authoritative records indexed by canonical id.
const ticketsById = new Map<string, PersistedActionItem>();
const ticketIdByRef = new Map<string, string>();
const effectiveTicketsById = new Map<string, PersistedActionItem>();
const missingTicketKeys = new Set<string>();
const staleTicketIds = new Set<string>();

const decisionsById = new Map<string, ActionDecision>();
const decisionIdByRef = new Map<string, string>();
const effectiveDecisionsById = new Map<string, ActionDecision>();
const missingDecisionKeys = new Set<string>();
const staleDecisionIds = new Set<string>();

// Optimistic overlays and in-flight writes per canonical id.
const ticketOptimistic = new Map<string, TicketOptimisticEntry[]>();
const decisionOptimistic = new Map<string, DecisionOptimisticEntry[]>();
const inFlightTicketWrites = new Map<string, number>();
let nextOptimisticToken = 1;

// Per-entity listeners (keyed by canonical id OR uppercased ref).
const ticketListeners = new Map<string, Set<() => void>>();
const decisionListeners = new Map<string, Set<() => void>>();
const projectLinksListeners = new Map<string, Set<() => void>>();

// Project-scoped link hydration tracking ("<projectId>|<surface>").
const hydratedProjectSurfaces = new Map<string, { kinds: readonly string[]; version: number }>();
const staleProjectSurfaces = new Set<string>();
const inFlightProjectLinks = new Map<string, Promise<void>>();
let projectLinksVersion = 0;

// In-flight single/batch fetch deduplication.
const ticketInFlight = new Map<string, Promise<EntityReadResult<PersistedActionItem>>>();
const decisionInFlight = new Map<string, Promise<EntityReadResult<ActionDecision>>>();
const pendingTicketBatches = new Map<BoardEntityDoor, PendingTicketBatch>();
const pendingDecisionBatches = new Map<BoardEntityDoor, PendingDecisionBatch>();

let activeVisit: number | null = null;
let storeEpoch = 0;
let laneListening = false;
let defaultEntityDoorProvider: (() => BoardEntityDoor | null) | null = null;

function normTicketKey(idOrRef: string): string {
  const trimmed = idOrRef.trim();
  return TICKET_REF_RE.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function normDecisionKey(idOrRef: string): string {
  const trimmed = idOrRef.trim();
  return DECISION_REF_RE.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function positiveSeq(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function maxPositiveSeq(a: unknown, b: unknown): number | undefined {
  const best = Math.max(positiveSeq(a), positiveSeq(b));
  return best > 0 ? best : undefined;
}

function resolveTicketId(idOrRef: string): string | null {
  const key = normTicketKey(idOrRef);
  if (!key) return null;
  if (ticketsById.has(key)) return key;
  return ticketIdByRef.get(key.toUpperCase()) ?? null;
}

function resolveDecisionId(idOrRef: string): string | null {
  const key = normDecisionKey(idOrRef);
  if (!key) return null;
  if (decisionsById.has(key)) return key;
  return decisionIdByRef.get(key.toUpperCase()) ?? null;
}

function notifyKeySet(map: Map<string, Set<() => void>>, keys: readonly (string | null | undefined)[]): void {
  const notified = new Set<() => void>();
  for (const raw of keys) {
    if (!raw) continue;
    const listeners = map.get(raw);
    if (!listeners) continue;
    for (const listener of [...listeners]) {
      if (notified.has(listener)) continue;
      notified.add(listener);
      listener();
    }
  }
}

function notifyTicket(id: string, ref?: string | null): void {
  notifyKeySet(ticketListeners, [id, ref ? ref.trim().toUpperCase() : null]);
}

function notifyDecision(id: string, ref?: string | null): void {
  notifyKeySet(decisionListeners, [id, ref ? ref.trim().toUpperCase() : null]);
}

function notifyProjectLinks(projectId: string): void {
  notifyKeySet(projectLinksListeners, [projectId]);
}

function recomputeEffectiveTicket(id: string): void {
  const base = ticketsById.get(id);
  if (!base) {
    effectiveTicketsById.delete(id);
    return;
  }
  const overlays = ticketOptimistic.get(id);
  if (!overlays || overlays.length === 0) {
    effectiveTicketsById.set(id, base);
    return;
  }
  let merged: PersistedActionItem = base;
  for (const entry of overlays) {
    merged = { ...merged, ...entry.patch };
  }
  effectiveTicketsById.set(id, merged);
}

function recomputeEffectiveDecision(id: string): void {
  const base = decisionsById.get(id);
  if (!base) {
    effectiveDecisionsById.delete(id);
    return;
  }
  const overlays = decisionOptimistic.get(id);
  if (!overlays || overlays.length === 0) {
    effectiveDecisionsById.set(id, base);
    return;
  }
  let merged: ActionDecision = base;
  for (const entry of overlays) {
    merged = { ...merged, ...entry.patch };
  }
  effectiveDecisionsById.set(id, merged);
}

/**
 * Monotonic merge of an incoming ticket record over the held record.
 * - Rejects stale `boardSeq` (or stale `updatedAt` when `boardSeq` is absent).
 * - Preserves held `description` and `boardLinks` when a lean update arrives.
 * - Keeps `lean: true` explicitly whenever a newer lean update arrives; drops `lean`
 *   only when a full record arrives or when a lean echo matches the held non-lean version.
 */
export function mergeTicketEntity(
  held: PersistedActionItem | undefined,
  incoming: PersistedActionItem,
  options: { laneSeq?: number } = {},
): { next: PersistedActionItem; changed: boolean } {
  const incomingSeq = maxPositiveSeq(incoming.boardSeq, options.laneSeq);
  const stamped: PersistedActionItem =
    incomingSeq !== undefined && incomingSeq !== incoming.boardSeq
      ? { ...incoming, boardSeq: incomingSeq }
      : incoming;

  if (!held) {
    return { next: stamped, changed: true };
  }

  const heldSeq = positiveSeq(held.boardSeq);
  const nextSeq = positiveSeq(stamped.boardSeq);
  const heldUpd = typeof held.updatedAt === "number" ? held.updatedAt : 0;
  const nextUpd = typeof stamped.updatedAt === "number" ? stamped.updatedAt : 0;

  // 1. Strict monotonic version guard.
  if (heldSeq > 0 && nextSeq > 0) {
    if (nextSeq < heldSeq) {
      return { next: held, changed: false };
    }
    if (nextSeq === heldSeq) {
      if (nextUpd < heldUpd) {
        return { next: held, changed: false };
      }
      if (held.lean && !stamped.lean) {
        const upgraded: PersistedActionItem = { ...stamped };
        delete upgraded.lean;
        return { next: upgraded, changed: true };
      }
    }
  } else {
    if (nextUpd < heldUpd) {
      return { next: held, changed: false };
    }
    if (nextUpd === heldUpd && held.lean && !stamped.lean) {
      const upgraded: PersistedActionItem = { ...stamped };
      delete upgraded.lean;
      return { next: upgraded, changed: true };
    }
  }

  // 2. Lean-over-held merge (explicit lean contract).
  if (stamped.lean) {
    const keepDescription = Boolean(!stamped.description && !stamped.idea && held.description);
    const keepLinks = stamped.boardLinks === undefined && held.boardLinks !== undefined;
    const sameUpdatedAt = heldUpd === nextUpd;
    const merged: PersistedActionItem = {
      ...stamped,
      ...(keepDescription ? { description: held.description } : {}),
      ...(keepLinks ? { boardLinks: held.boardLinks } : {}),
      ...(heldSeq > nextSeq ? { boardSeq: heldSeq } : {}),
    };
    if (!held.lean && sameUpdatedAt) {
      delete merged.lean;
    } else {
      merged.lean = true;
    }
    return { next: merged, changed: true };
  }

  // 3. Full incoming record replaces held (preserving monotonic max boardSeq).
  const full: PersistedActionItem = {
    ...stamped,
    ...(heldSeq > nextSeq ? { boardSeq: heldSeq } : {}),
  };
  delete full.lean;
  return { next: full, changed: true };
}

export function mergeDecisionEntity(
  held: ActionDecision | undefined,
  incoming: ActionDecision,
): { next: ActionDecision; changed: boolean } {
  if (!held) return { next: incoming, changed: true };
  if (incoming.revision < held.revision) return { next: held, changed: false };
  if (incoming.revision === held.revision && incoming.updated_at < held.updated_at) {
    return { next: held, changed: false };
  }
  return { next: incoming, changed: true };
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Compute a minimal changed-fields-only patch from `base` to `draft`.
 * - Never sends unchanged keys or output-only fields.
 * - If either `base` or `draft` is `lean` (and not an idea), never emits
 *   `description`, `boardLinks`, or `linkedDocs`.
 */
export function diffTicketPatch(
  base: Partial<PersistedActionItem> | null | undefined,
  draft: Partial<PersistedActionItem>,
): Partial<PersistedActionItem> {
  const patch: Record<string, unknown> = {};
  const isLean = Boolean(base?.lean || draft.lean);
  const isIdea = Boolean(draft.idea ?? base?.idea);
  for (const [key, nextVal] of Object.entries(draft)) {
    if (OUTPUT_ONLY_TICKET_KEYS.has(key)) continue;
    if (isLean && LEAN_OMITTED_KEYS.has(key) && !(key === "description" && isIdea)) continue;
    const prevVal = base ? (base as Record<string, unknown>)[key] : undefined;
    if (base && stableEqual(prevVal, nextVal)) continue;
    patch[key] = nextVal;
  }
  return patch as Partial<PersistedActionItem>;
}

export type RuntimeLikeForEntityDoor = {
  actionItems?: {
    list?: () => Promise<unknown>;
    get?: (idOrRef: string) => Promise<PersistedActionItem>;
    getBatch?: (input: {
      ids?: readonly string[];
      refs?: readonly string[];
    }) => Promise<{ items: PersistedActionItem[]; headSeq?: number }>;
    listProjectLinks?: (
      projectId: string,
      kinds?: readonly string[],
    ) => Promise<ProjectItemLinksResult>;
    getDecision?: (id: string) => Promise<ActionDecision>;
    getDecisionsBatch?: (input: {
      ids?: readonly string[];
      refs?: readonly string[];
    }) => Promise<{ decisions: ActionDecision[] }>;
  };
  projects?: {
    lookupRef?: (alias: string) => Promise<RefLookupResult>;
  };
};

const entityDoorsByRuntime = new WeakMap<object, BoardEntityDoor>();

function ownMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  key: string,
): T | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
  const val = (obj as Record<string, unknown>)[key];
  return typeof val === "function" ? (val as T) : undefined;
}

/** Build a stable BoardEntityDoor adapter directly from an installed runtime without loading actionBoardStore. */
export function entityDoorFromRuntime(runtime: RuntimeLikeForEntityDoor | null | undefined): BoardEntityDoor | null {
  if (!runtime) return null;
  const cached = entityDoorsByRuntime.get(runtime);
  if (cached) return cached;
  const ai = runtime.actionItems;
  const list = ownMethod<NonNullable<BoardEntityDoor["list"]>>(ai, "list");
  const get = ownMethod<NonNullable<BoardEntityDoor["get"]>>(ai, "get");
  const getBatch = ownMethod<NonNullable<BoardEntityDoor["getBatch"]>>(ai, "getBatch");
  const listProjectLinks = ownMethod<NonNullable<BoardEntityDoor["listProjectLinks"]>>(ai, "listProjectLinks");
  const getDecision = ownMethod<NonNullable<BoardEntityDoor["getDecision"]>>(ai, "getDecision");
  const getDecisionsBatch = ownMethod<NonNullable<BoardEntityDoor["getDecisionsBatch"]>>(ai, "getDecisionsBatch");
  const lookupRef = ownMethod<NonNullable<BoardEntityDoor["lookupRef"]>>(runtime.projects, "lookupRef");
  if (!list && !get && !getBatch && !listProjectLinks && !getDecision && !getDecisionsBatch && !lookupRef) {
    return null;
  }
  const door: BoardEntityDoor = {
    list,
    get,
    getBatch,
    listProjectLinks,
    getDecision,
    getDecisionsBatch,
    lookupRef,
  };
  entityDoorsByRuntime.set(runtime, door);
  return door;
}

/** Register the host's default door provider for background catch-up revalidations. */
export function registerBoardEntityDoorProvider(provider: (() => BoardEntityDoor | null) | null): void {
  defaultEntityDoorProvider = provider;
}

export function resolveDefaultEntityDoor(): BoardEntityDoor | null {
  const explicit = defaultEntityDoorProvider?.() ?? null;
  if (explicit) return explicit;
  return entityDoorFromRuntime(getInstalledLensRuntimeOptional());
}

export function hasBoardEntityDoorProvider(): boolean {
  return defaultEntityDoorProvider !== null || entityDoorFromRuntime(getInstalledLensRuntimeOptional()) !== null;
}

/**
 * Keep the store scoped to the active runtime visit. Switching runtimes clears
 * the previous visit's entities; disconnects within the same visit do NOT.
 */
export function syncBoardEntityVisit(visit: number | null): void {
  if (visit === null || activeVisit === visit) return;
  if (activeVisit !== null && activeVisit !== visit) {
    clearStoreState();
  }
  activeVisit = visit;
}

onLensRuntimeInstalled((_runtime, visit) => {
  syncBoardEntityVisit(visit);
});

function clearStoreState(): void {
  storeEpoch += 1;
  const oldTicketKeys = [...ticketListeners.keys()];
  const oldDecisionKeys = [...decisionListeners.keys()];
  const oldProjectKeys = [...projectLinksListeners.keys()];
  ticketsById.clear();
  ticketIdByRef.clear();
  effectiveTicketsById.clear();
  missingTicketKeys.clear();
  staleTicketIds.clear();
  decisionsById.clear();
  decisionIdByRef.clear();
  effectiveDecisionsById.clear();
  missingDecisionKeys.clear();
  staleDecisionIds.clear();
  ticketOptimistic.clear();
  decisionOptimistic.clear();
  inFlightTicketWrites.clear();
  hydratedProjectSurfaces.clear();
  staleProjectSurfaces.clear();
  inFlightProjectLinks.clear();
  ticketInFlight.clear();
  decisionInFlight.clear();
  pendingTicketBatches.clear();
  pendingDecisionBatches.clear();
  notifyKeySet(ticketListeners, oldTicketKeys);
  notifyKeySet(decisionListeners, oldDecisionKeys);
  notifyKeySet(projectLinksListeners, oldProjectKeys);
}

export function getTicketByIdOrRef(idOrRef: string | null | undefined): PersistedActionItem | null {
  if (!idOrRef) return null;
  const id = resolveTicketId(idOrRef);
  if (!id) return null;
  return effectiveTicketsById.get(id) ?? ticketsById.get(id) ?? null;
}

export function getConfirmedTicketByIdOrRef(idOrRef: string | null | undefined): PersistedActionItem | null {
  if (!idOrRef) return null;
  const id = resolveTicketId(idOrRef);
  if (!id) return null;
  return ticketsById.get(id) ?? null;
}

export function isTicketKnownMissing(idOrRef: string | null | undefined): boolean {
  if (!idOrRef) return false;
  const key = normTicketKey(idOrRef);
  if (resolveTicketId(key)) return false;
  return missingTicketKeys.has(key);
}

export function isTicketStale(idOrRef: string | null | undefined): boolean {
  if (!idOrRef) return false;
  const id = resolveTicketId(idOrRef);
  return id !== null && staleTicketIds.has(id);
}

export function getDecisionByIdOrRef(idOrRef: string | null | undefined): ActionDecision | null {
  if (!idOrRef) return null;
  const id = resolveDecisionId(idOrRef);
  if (!id) return null;
  return effectiveDecisionsById.get(id) ?? decisionsById.get(id) ?? null;
}

export function isDecisionKnownMissing(idOrRef: string | null | undefined): boolean {
  if (!idOrRef) return false;
  const key = normDecisionKey(idOrRef);
  if (resolveDecisionId(key)) return false;
  return missingDecisionKeys.has(key);
}

export function isDecisionStale(idOrRef: string | null | undefined): boolean {
  if (!idOrRef) return false;
  const id = resolveDecisionId(idOrRef);
  return id !== null && staleDecisionIds.has(id);
}

export function beginTicketWrite(idOrRef: string): () => void {
  const id = resolveTicketId(idOrRef) ?? idOrRef.trim();
  if (!id) return () => undefined;
  inFlightTicketWrites.set(id, (inFlightTicketWrites.get(id) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const next = (inFlightTicketWrites.get(id) ?? 1) - 1;
    if (next <= 0) inFlightTicketWrites.delete(id);
    else inFlightTicketWrites.set(id, next);
  };
}

export function upsertTicketEntity(
  incoming: PersistedActionItem,
  options: { laneSeq?: number } = {},
): PersistedActionItem {
  const id = incoming.id?.trim();
  if (!id) return incoming;
  const held = ticketsById.get(id);
  const { next, changed } = mergeTicketEntity(held, incoming, options);
  const wasStale = staleTicketIds.delete(id);
  if (!changed && held) {
    if (wasStale) notifyTicket(id, held.ref);
    return effectiveTicketsById.get(id) ?? held;
  }
  const prevRef = held?.ref?.trim().toUpperCase() ?? null;
  const finalRef = next.ref?.trim().toUpperCase() ?? null;
  ticketsById.set(id, next);
  missingTicketKeys.delete(id);
  if (finalRef) {
    ticketIdByRef.set(finalRef, id);
    missingTicketKeys.delete(finalRef);
  }
  recomputeEffectiveTicket(id);
  notifyTicket(id, finalRef);
  if (prevRef && prevRef !== finalRef) notifyTicket(id, prevRef);
  return effectiveTicketsById.get(id) ?? next;
}

export function upsertTicketEntities(
  items: readonly PersistedActionItem[],
  options: { laneSeq?: number } = {},
): void {
  for (const item of items) {
    upsertTicketEntity(item, options);
  }
}

/**
 * Reconcile a full authoritative `board.items_list` replacement against held tickets:
 * upserts all returned rows and — ONLY when a positive `laneSeq` (`headSeq`) is supplied —
 * retires non-archived held tickets absent from the list whose `boardSeq <= headSeq` and
 * which have no in-flight write or optimistic overlay. Without a `headSeq`, removes nothing.
 */
export function reconcileFullBoardTickets(
  items: readonly PersistedActionItem[],
  options: { laneSeq?: number } = {},
): void {
  const presentIds = new Set<string>();
  for (const item of items) {
    const id = item.id?.trim();
    if (id) presentIds.add(id);
    upsertTicketEntity(item, options);
  }
  const headSeq = positiveSeq(options.laneSeq);
  if (headSeq <= 0) return;
  for (const [id, held] of [...ticketsById.entries()]) {
    if (presentIds.has(id)) continue;
    if (held.archivedAt) continue;
    if (positiveSeq(held.boardSeq) > headSeq) continue;
    if (ticketOptimistic.has(id) || (inFlightTicketWrites.get(id) ?? 0) > 0) continue;
    removeTicketEntity(id);
  }
}

export function removeTicketEntity(idOrRef: string): void {
  const id = resolveTicketId(idOrRef);
  const key = normTicketKey(idOrRef);
  if (!id) {
    missingTicketKeys.add(key);
    notifyKeySet(ticketListeners, [key]);
    return;
  }
  const held = ticketsById.get(id);
  const ref = held?.ref?.trim().toUpperCase() ?? null;
  ticketsById.delete(id);
  effectiveTicketsById.delete(id);
  ticketOptimistic.delete(id);
  staleTicketIds.delete(id);
  missingTicketKeys.add(id);
  if (ref) {
    ticketIdByRef.delete(ref);
    missingTicketKeys.add(ref);
  }
  notifyTicket(id, ref);
}

export function upsertDecisionEntity(incoming: ActionDecision): ActionDecision {
  const id = incoming.id?.trim();
  if (!id) return incoming;
  const held = decisionsById.get(id);
  const { next, changed } = mergeDecisionEntity(held, incoming);
  const wasStale = staleDecisionIds.delete(id);
  if (!changed && held) {
    if (wasStale) notifyDecision(id, held.ref);
    return effectiveDecisionsById.get(id) ?? held;
  }
  const prevRef = held?.ref?.trim().toUpperCase() ?? null;
  const finalRef = next.ref?.trim().toUpperCase() ?? null;
  decisionsById.set(id, next);
  missingDecisionKeys.delete(id);
  if (finalRef) {
    decisionIdByRef.set(finalRef, id);
    missingDecisionKeys.delete(finalRef);
  }
  recomputeEffectiveDecision(id);
  notifyDecision(id, finalRef);
  if (prevRef && prevRef !== finalRef) notifyDecision(id, prevRef);
  return effectiveDecisionsById.get(id) ?? next;
}

export function upsertDecisionEntities(decisions: readonly ActionDecision[]): void {
  for (const decision of decisions) {
    upsertDecisionEntity(decision);
  }
}

export function removeDecisionEntity(idOrRef: string): void {
  const id = resolveDecisionId(idOrRef);
  const key = normDecisionKey(idOrRef);
  if (!id) {
    missingDecisionKeys.add(key);
    notifyKeySet(decisionListeners, [key]);
    return;
  }
  const held = decisionsById.get(id);
  const ref = held?.ref?.trim().toUpperCase() ?? null;
  decisionsById.delete(id);
  effectiveDecisionsById.delete(id);
  decisionOptimistic.delete(id);
  staleDecisionIds.delete(id);
  missingDecisionKeys.add(id);
  if (ref) {
    decisionIdByRef.delete(ref);
    missingDecisionKeys.add(ref);
  }
  notifyDecision(id, ref);
}

export function hasOptimisticTickets(): boolean {
  return ticketOptimistic.size > 0;
}

export function applyOptimisticTicket(
  idOrRef: string,
  patch: Partial<PersistedActionItem>,
): OptimisticHandle<PersistedActionItem> {
  const id = resolveTicketId(idOrRef) ?? idOrRef.trim();
  const token = nextOptimisticToken++;
  const list = ticketOptimistic.get(id) ?? [];
  list.push({ token, patch });
  ticketOptimistic.set(id, list);
  recomputeEffectiveTicket(id);
  notifyTicket(id, ticketsById.get(id)?.ref);

  let settled = false;
  const clearOverlay = (clearOlder: boolean) => {
    const current = ticketOptimistic.get(id);
    if (!current) return;
    const remaining = clearOlder
      ? current.filter((entry) => entry.token > token)
      : current.filter((entry) => entry.token !== token);
    if (remaining.length === 0) ticketOptimistic.delete(id);
    else ticketOptimistic.set(id, remaining);
  };

  return {
    commit(confirmed) {
      if (settled) return;
      settled = true;
      clearOverlay(Boolean(confirmed));
      if (confirmed) {
        upsertTicketEntity(confirmed);
      } else {
        recomputeEffectiveTicket(id);
        notifyTicket(id, ticketsById.get(id)?.ref);
      }
    },
    rollback() {
      if (settled) return;
      settled = true;
      clearOverlay(false);
      recomputeEffectiveTicket(id);
      notifyTicket(id, ticketsById.get(id)?.ref);
    },
  };
}

export function applyOptimisticDecision(
  idOrRef: string,
  patch: Partial<ActionDecision>,
): OptimisticHandle<ActionDecision> {
  const id = resolveDecisionId(idOrRef) ?? idOrRef.trim();
  const token = nextOptimisticToken++;
  const list = decisionOptimistic.get(id) ?? [];
  list.push({ token, patch });
  decisionOptimistic.set(id, list);
  recomputeEffectiveDecision(id);
  notifyDecision(id, decisionsById.get(id)?.ref);

  let settled = false;
  const clearOverlay = (clearOlder: boolean) => {
    const current = decisionOptimistic.get(id);
    if (!current) return;
    const remaining = clearOlder
      ? current.filter((entry) => entry.token > token)
      : current.filter((entry) => entry.token !== token);
    if (remaining.length === 0) decisionOptimistic.delete(id);
    else decisionOptimistic.set(id, remaining);
  };

  return {
    commit(confirmed) {
      if (settled) return;
      settled = true;
      clearOverlay(Boolean(confirmed));
      if (confirmed) {
        upsertDecisionEntity(confirmed);
      } else {
        recomputeEffectiveDecision(id);
        notifyDecision(id, decisionsById.get(id)?.ref);
      }
    },
    rollback() {
      if (settled) return;
      settled = true;
      clearOverlay(false);
      recomputeEffectiveDecision(id);
      notifyDecision(id, decisionsById.get(id)?.ref);
    },
  };
}

export function subscribeTicketEntity(idOrRef: string, listener: () => void): () => void {
  ensureBoardEntityListener();
  const key = normTicketKey(idOrRef);
  let set = ticketListeners.get(key);
  if (!set) {
    set = new Set();
    ticketListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0 && ticketListeners.get(key) === set) {
      ticketListeners.delete(key);
    }
  };
}

export function subscribeDecisionEntity(idOrRef: string, listener: () => void): () => void {
  ensureBoardEntityListener();
  const key = normDecisionKey(idOrRef);
  let set = decisionListeners.get(key);
  if (!set) {
    set = new Set();
    decisionListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0 && decisionListeners.get(key) === set) {
      decisionListeners.delete(key);
    }
  };
}

export function subscribeProjectLinks(projectId: string, listener: () => void): () => void {
  ensureBoardEntityListener();
  let set = projectLinksListeners.get(projectId);
  if (!set) {
    set = new Set();
    projectLinksListeners.set(projectId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0 && projectLinksListeners.get(projectId) === set) {
      projectLinksListeners.delete(projectId);
    }
  };
}

function classifyError(error: unknown, hasHeldRecord: boolean): "missing" | "unavailable" {
  if (isAuthoritativeNotFoundError(error)) return "missing";
  if (hasHeldRecord) return "unavailable";
  const text = error instanceof Error ? error.message : String(error ?? "");
  return COLD_REF_MISSING_RE.test(text) ? "missing" : "unavailable";
}

function flushTicketBatch(door: BoardEntityDoor, epoch: number): void {
  const batch = pendingTicketBatches.get(door);
  if (!batch) return;
  pendingTicketBatches.delete(door);

  const tokens = [...batch.tokens];

  const settleAll = (byToken: Map<string, EntityReadResult<PersistedActionItem>>) => {
    for (const token of tokens) {
      const result = byToken.get(token) ?? { status: "unavailable" };
      const callbacks = batch.resolvers.get(token) ?? [];
      for (const resolve of callbacks) resolve(result);
    }
  };

  void (async () => {
    const out = new Map<string, EntityReadResult<PersistedActionItem>>();
    if (typeof door.getBatch === "function") {
      try {
        const matched = new Map<string, PersistedActionItem>();
        for (let offset = 0; offset < tokens.length; offset += ENTITY_BATCH_LIMIT) {
          const chunk = tokens.slice(offset, offset + ENTITY_BATCH_LIMIT);
          const chunkIds = chunk.filter((t) => !TICKET_REF_RE.test(t));
          const chunkRefs = chunk.filter((t) => TICKET_REF_RE.test(t));
          const res = await door.getBatch({ ids: chunkIds, refs: chunkRefs });
          if (epoch !== storeEpoch) {
            settleAll(out);
            return;
          }
          const items = Array.isArray(res?.items) ? res.items : [];
          for (const item of items) {
            const merged = upsertTicketEntity(item);
            matched.set(merged.id, merged);
            if (merged.ref) matched.set(merged.ref.trim().toUpperCase(), merged);
          }
        }
        for (const token of tokens) {
          const hit = matched.get(token);
          if (hit) {
            out.set(token, { status: "ready", entity: hit });
          } else {
            removeTicketEntity(token);
            out.set(token, { status: "missing" });
          }
        }
        settleAll(out);
        return;
      } catch (error) {
        if (epoch !== storeEpoch) {
          settleAll(out);
          return;
        }
        // If batch verb isn't supported by an older backend, fall through to per-item get/lookupRef.
        const msg = error instanceof Error ? error.message : String(error ?? "");
        if (!/unknown command|not registered|unsupported|does not implement/i.test(msg)) {
          for (const token of tokens) {
            const heldId = resolveTicketId(token);
            const kind = classifyError(error, heldId !== null);
            if (kind === "missing" && isAuthoritativeNotFoundError(error)) {
              removeTicketEntity(token);
            } else if (heldId) {
              staleTicketIds.add(heldId);
              notifyTicket(heldId, ticketsById.get(heldId)?.ref);
            }
            out.set(token, { status: kind });
          }
          settleAll(out);
          return;
        }
      }
    }

    // Fallback for runtimes/tests without board.items_get.
    await Promise.all(
      tokens.map(async (token) => {
        try {
          let found: PersistedActionItem | null = null;
          if (TICKET_REF_RE.test(token) && typeof door.lookupRef === "function") {
            const res = await door.lookupRef(token);
            if (res?.kind === "task" && res.task) found = res.task;
          } else if (typeof door.get === "function") {
            found = await door.get(token);
          } else if (typeof door.lookupRef === "function") {
            const res = await door.lookupRef(token);
            if (res?.kind === "task" && res.task) found = res.task;
          } else {
            out.set(token, { status: "unavailable" });
            return;
          }
          if (epoch !== storeEpoch) return;
          if (found) {
            const merged = upsertTicketEntity(found);
            out.set(token, { status: "ready", entity: merged });
          } else {
            removeTicketEntity(token);
            out.set(token, { status: "missing" });
          }
        } catch (error) {
          if (epoch !== storeEpoch) return;
          const heldId = resolveTicketId(token);
          if (isAuthoritativeNotFoundError(error)) {
            removeTicketEntity(token);
            out.set(token, { status: "missing" });
            return;
          }
          const kind = classifyError(error, heldId !== null);
          if (heldId) {
            staleTicketIds.add(heldId);
            notifyTicket(heldId, ticketsById.get(heldId)?.ref);
          } else if (kind === "missing") {
            missingTicketKeys.add(token);
            notifyKeySet(ticketListeners, [token]);
          }
          out.set(token, { status: kind });
        }
      }),
    );
    settleAll(out);
  })();
}

/**
 * Ensure one ticket (by ID or `T-<n>`) is loaded in the entity store.
 * Concurrent calls in the same microtask coalesce into one `board.items_get` RPC
 * and never trigger `board.items_list`.
 */
export function ensureTicket(
  idOrRef: string,
  door: BoardEntityDoor | null = resolveDefaultEntityDoor(),
  options: { allowLean?: boolean; forceRefresh?: boolean } = {},
): Promise<EntityReadResult<PersistedActionItem>> {
  ensureBoardEntityListener();
  const token = normTicketKey(idOrRef);
  if (!token) return Promise.resolve({ status: "missing" });

  if (!options.forceRefresh) {
    const held = getTicketByIdOrRef(token);
    if (held && !staleTicketIds.has(held.id) && (options.allowLean || !held.lean)) {
      return Promise.resolve({ status: "ready", entity: held });
    }
  }

  if (!door) return Promise.resolve({ status: "unavailable" });

  const flightKey = `${storeEpoch}:${token}`;
  const existing = ticketInFlight.get(flightKey);
  if (existing) return existing;

  const epoch = storeEpoch;
  const promise = new Promise<EntityReadResult<PersistedActionItem>>((resolve) => {
    let batch = pendingTicketBatches.get(door);
    if (!batch) {
      batch = { door, tokens: new Set(), resolvers: new Map() };
      pendingTicketBatches.set(door, batch);
      queueMicrotask(() => flushTicketBatch(door, epoch));
    }
    batch.tokens.add(token);
    const list = batch.resolvers.get(token) ?? [];
    list.push(resolve);
    batch.resolvers.set(token, list);
  }).finally(() => {
    if (ticketInFlight.get(flightKey) === promise) {
      ticketInFlight.delete(flightKey);
    }
  });

  ticketInFlight.set(flightKey, promise);
  return promise;
}

function flushDecisionBatch(door: BoardEntityDoor, epoch: number): void {
  const batch = pendingDecisionBatches.get(door);
  if (!batch) return;
  pendingDecisionBatches.delete(door);

  const tokens = [...batch.tokens];

  const settleAll = (byToken: Map<string, EntityReadResult<ActionDecision>>) => {
    for (const token of tokens) {
      const result = byToken.get(token) ?? { status: "unavailable" };
      const callbacks = batch.resolvers.get(token) ?? [];
      for (const resolve of callbacks) resolve(result);
    }
  };

  void (async () => {
    const out = new Map<string, EntityReadResult<ActionDecision>>();
    if (typeof door.getDecisionsBatch === "function") {
      try {
        const matched = new Map<string, ActionDecision>();
        for (let offset = 0; offset < tokens.length; offset += ENTITY_BATCH_LIMIT) {
          const chunk = tokens.slice(offset, offset + ENTITY_BATCH_LIMIT);
          const chunkIds = chunk.filter((t) => !DECISION_REF_RE.test(t));
          const chunkRefs = chunk.filter((t) => DECISION_REF_RE.test(t));
          const res = await door.getDecisionsBatch({ ids: chunkIds, refs: chunkRefs });
          if (epoch !== storeEpoch) {
            settleAll(out);
            return;
          }
          const decisions = Array.isArray(res?.decisions) ? res.decisions : [];
          for (const decision of decisions) {
            const merged = upsertDecisionEntity(decision);
            matched.set(merged.id, merged);
            if (merged.ref) matched.set(merged.ref.trim().toUpperCase(), merged);
          }
        }
        for (const token of tokens) {
          const hit = matched.get(token);
          if (hit) {
            out.set(token, { status: "ready", entity: hit });
          } else {
            removeDecisionEntity(token);
            out.set(token, { status: "missing" });
          }
        }
        settleAll(out);
        return;
      } catch (error) {
        if (epoch !== storeEpoch) {
          settleAll(out);
          return;
        }
        const msg = error instanceof Error ? error.message : String(error ?? "");
        if (!/unknown command|not registered|unsupported|does not implement/i.test(msg)) {
          for (const token of tokens) {
            const heldId = resolveDecisionId(token);
            const kind = classifyError(error, heldId !== null);
            if (kind === "missing" && isAuthoritativeNotFoundError(error)) {
              removeDecisionEntity(token);
            } else if (heldId) {
              staleDecisionIds.add(heldId);
              notifyDecision(heldId, decisionsById.get(heldId)?.ref);
            }
            out.set(token, { status: kind });
          }
          settleAll(out);
          return;
        }
      }
    }

    // Fallback for runtimes/tests without projects.action_decisions_get.
    await Promise.all(
      tokens.map(async (token) => {
        try {
          let found: ActionDecision | null = null;
          if (DECISION_REF_RE.test(token) && typeof door.lookupRef === "function") {
            const res = await door.lookupRef(token);
            if (res?.kind === "decision" && res.decision && res.decision.ref.toUpperCase() === token) {
              found = res.decision;
            }
          } else if (typeof door.getDecision === "function") {
            found = await door.getDecision(token);
          } else if (typeof door.lookupRef === "function") {
            const res = await door.lookupRef(token);
            if (res?.kind === "decision" && res.decision) found = res.decision;
          } else {
            out.set(token, { status: "unavailable" });
            return;
          }
          if (epoch !== storeEpoch) return;
          if (found) {
            const merged = upsertDecisionEntity(found);
            out.set(token, { status: "ready", entity: merged });
          } else {
            removeDecisionEntity(token);
            out.set(token, { status: "missing" });
          }
        } catch (error) {
          if (epoch !== storeEpoch) return;
          const heldId = resolveDecisionId(token);
          if (isAuthoritativeNotFoundError(error)) {
            removeDecisionEntity(token);
            out.set(token, { status: "missing" });
            return;
          }
          const kind = classifyError(error, heldId !== null);
          if (heldId) {
            staleDecisionIds.add(heldId);
            notifyDecision(heldId, decisionsById.get(heldId)?.ref);
          } else if (kind === "missing") {
            missingDecisionKeys.add(token);
            notifyKeySet(decisionListeners, [token]);
          }
          out.set(token, { status: kind });
        }
      }),
    );
    settleAll(out);
  })();
}

/**
 * Ensure one decision (by ID or `D-<n>`) is loaded in the entity store.
 * Concurrent calls coalesce into one `projects.action_decisions_get` RPC.
 */
export function ensureDecision(
  idOrRef: string,
  door: BoardEntityDoor | null = resolveDefaultEntityDoor(),
  options: { forceRefresh?: boolean } = {},
): Promise<EntityReadResult<ActionDecision>> {
  ensureBoardEntityListener();
  const token = normDecisionKey(idOrRef);
  if (!token) return Promise.resolve({ status: "missing" });

  if (!options.forceRefresh) {
    const held = getDecisionByIdOrRef(token);
    if (held && !staleDecisionIds.has(held.id)) return Promise.resolve({ status: "ready", entity: held });
  }

  if (!door) return Promise.resolve({ status: "unavailable" });

  const flightKey = `${storeEpoch}:${token}`;
  const existing = decisionInFlight.get(flightKey);
  if (existing) return existing;

  const epoch = storeEpoch;
  const promise = new Promise<EntityReadResult<ActionDecision>>((resolve) => {
    let batch = pendingDecisionBatches.get(door);
    if (!batch) {
      batch = { door, tokens: new Set(), resolvers: new Map() };
      pendingDecisionBatches.set(door, batch);
      queueMicrotask(() => flushDecisionBatch(door, epoch));
    }
    batch.tokens.add(token);
    const list = batch.resolvers.get(token) ?? [];
    list.push(resolve);
    batch.resolvers.set(token, list);
  }).finally(() => {
    if (decisionInFlight.get(flightKey) === promise) {
      decisionInFlight.delete(flightKey);
    }
  });

  decisionInFlight.set(flightKey, promise);
  return promise;
}

/**
 * Hydrate active project-scoped links (for phone Mock-ups or Coding) without
 * fetching global `boardLinks` or clearing `lean` on held tickets.
 */
export function ensureProjectSurfaceLinks(
  projectId: string,
  surface: string,
  kinds: readonly string[],
  door: BoardEntityDoor | null = resolveDefaultEntityDoor(),
  options: { forceRefresh?: boolean } = {},
): Promise<void> {
  ensureBoardEntityListener();
  const pid = projectId.trim();
  if (!pid || typeof door?.listProjectLinks !== "function") return Promise.resolve();
  const surfaceKey = `${pid}|${surface}`;
  if (!options.forceRefresh && hydratedProjectSurfaces.has(surfaceKey) && !staleProjectSurfaces.has(surfaceKey)) {
    return Promise.resolve();
  }
  const existing = inFlightProjectLinks.get(surfaceKey);
  if (existing) return existing;

  const epoch = storeEpoch;
  const kindSet = new Set(kinds);
  const flight = door
    .listProjectLinks(pid, kinds)
    .then((result) => {
      if (epoch !== storeEpoch) return;
      const linksByItem = result?.linksByItemId ?? {};
      for (const [id, held] of ticketsById.entries()) {
        if (held.egregoreProjectId !== pid) continue;
        const incoming = linksByItem[id] ?? [];
        const preservedOtherKinds = (held.boardLinks ?? []).filter((link) => !kindSet.has(link.kind));
        const combined: BoardLink[] = [...preservedOtherKinds, ...incoming];
        const next: PersistedActionItem = {
          ...held,
          boardLinks: combined,
        };
        ticketsById.set(id, next);
        recomputeEffectiveTicket(id);
        notifyTicket(id, next.ref);
      }
      projectLinksVersion += 1;
      staleProjectSurfaces.delete(surfaceKey);
      hydratedProjectSurfaces.set(surfaceKey, { kinds: [...kinds], version: projectLinksVersion });
      notifyProjectLinks(pid);
    })
    .catch(() => {
      // Leave unhydrated so the surface can show its honest fallback / retry on reconnect.
    })
    .finally(() => {
      if (inFlightProjectLinks.get(surfaceKey) === flight) {
        inFlightProjectLinks.delete(surfaceKey);
      }
    });

  inFlightProjectLinks.set(surfaceKey, flight);
  return flight;
}

export function hasHydratedProjectSurfaceLinks(projectId: string, surface: string): boolean {
  return hydratedProjectSurfaces.has(`${projectId.trim()}|${surface}`);
}

export function getProjectLinksVersion(): number {
  return projectLinksVersion;
}

function isPersistedTicketLike(value: unknown): value is PersistedActionItem {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.id === "string" && rec.id.trim().length > 0 && typeof rec.status === "string";
}

function isDecisionLike(value: unknown): value is ActionDecision {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === "string" &&
    rec.id.trim().length > 0 &&
    typeof rec.ref === "string" &&
    typeof rec.revision === "number" &&
    typeof rec.state === "string"
  );
}

function revalidateSubscribedEntities(): void {
  const door = resolveDefaultEntityDoor();
  if (!door) return;
  // Only push direct entity batch/get reads when the door has entity read verbs;
  // legacy `lookupRef`-only runtimes are already coalesced by `referenceData.ts`.
  if (door.getBatch || door.get) {
    for (const key of ticketListeners.keys()) {
      void ensureTicket(key, door, { forceRefresh: true });
    }
  }
  if (door.getDecisionsBatch || door.getDecision) {
    for (const key of decisionListeners.keys()) {
      void ensureDecision(key, door, { forceRefresh: true });
    }
  }
  for (const [surfaceKey, info] of [...hydratedProjectSurfaces.entries()]) {
    const sep = surfaceKey.indexOf("|");
    if (sep <= 0) continue;
    const projectId = surfaceKey.slice(0, sep);
    const surface = surfaceKey.slice(sep + 1);
    if ((projectLinksListeners.get(projectId)?.size ?? 0) > 0) {
      void ensureProjectSurfaceLinks(projectId, surface, info.kinds, door, { forceRefresh: true });
    }
  }
}

/**
 * Ingest one `LENS_ACTION_ITEMS_REFRESH_EVENT` event directly into the entity store.
 * Exported for deterministic testing and called by the single shared window listener.
 */
export function ingestBoardEntityEvent(event: Event): void {
  const detail =
    event instanceof CustomEvent && event.detail && typeof event.detail === "object"
      ? (event.detail as Record<string, unknown>)
      : null;
  if (!detail) return;

  if (missedEvents(detail)) {
    // Disconnect/reconnect catch-up: keep held entities visible (never blank), mark ALL held
    // records as needing revalidation on first use, and immediately re-read actively subscribed
    // items/decisions in one batch.
    for (const [id, item] of ticketsById.entries()) {
      staleTicketIds.add(id);
      notifyTicket(id, item.ref);
    }
    for (const [id, dec] of decisionsById.entries()) {
      staleDecisionIds.add(id);
      notifyDecision(id, dec.ref);
    }
    for (const surfaceKey of hydratedProjectSurfaces.keys()) staleProjectSurfaces.add(surfaceKey);
    // What was missing before the gap may have been created during it. A key on screen is read
    // again below and keeps its answer until then; any other key is asked for at its next use.
    for (const key of missingTicketKeys) if (!ticketListeners.has(key)) missingTicketKeys.delete(key);
    for (const key of missingDecisionKeys) if (!decisionListeners.has(key)) missingDecisionKeys.delete(key);
    revalidateSubscribedEntities();
    return;
  }

  const kind = typeof detail.kind === "string" ? detail.kind.trim().toLowerCase() : "";
  if (detail.jira === true || kind === "jira" || kind === "track") return;

  const laneSeq = getBoardLaneEventMeta(event)?.laneSeq;

  // 1. Full decision payload pushed on the lane.
  if (isDecisionLike(detail.decision)) {
    upsertDecisionEntity(detail.decision);
    return;
  }
  if (kind === "decision") {
    const decId = typeof detail.decisionId === "string" ? detail.decisionId : typeof detail.id === "string" ? detail.id : null;
    if (detail.deleted === true && decId) {
      removeDecisionEntity(decId);
      return;
    }
    if (decId) {
      const door = resolveDefaultEntityDoor();
      const held = getDecisionByIdOrRef(decId);
      if (door && (held || decisionListeners.has(decId) || (typeof detail.ref === "string" && decisionListeners.has(detail.ref.toUpperCase())))) {
        void ensureDecision(decId, door, { forceRefresh: true });
      }
    }
    return;
  }

  // 2. Full hydrated ticket payload pushed on the lane.
  if (isPersistedTicketLike(detail.item)) {
    upsertTicketEntity(detail.item, { laneSeq });
    return;
  }

  // 3. Ticket deletion.
  const ticketId =
    typeof detail.itemId === "string" && detail.itemId.trim()
      ? detail.itemId.trim()
      : typeof detail.id === "string" && detail.id.trim()
        ? detail.id.trim()
        : null;
  const ticketRef = typeof detail.ref === "string" && detail.ref.trim() ? detail.ref.trim().toUpperCase() : null;

  if (detail.deleted === true) {
    if (ticketId) removeTicketEntity(ticketId);
    else if (ticketRef) removeTicketEntity(ticketRef);
    return;
  }

  // 4. Status-only transition fallback when no full item accompanied the event.
  // Always derive from the CONFIRMED record in `ticketsById` (never `getTicketByIdOrRef`,
  // which overlays in-flight optimistic edits) so a later rollback never leaves refused values.
  const after = detail.after && typeof detail.after === "object" ? (detail.after as Record<string, unknown>) : null;
  const nextStatus = after && typeof after.status === "string" ? after.status : null;
  if (nextStatus && (ticketId || ticketRef)) {
    const resolvedId = resolveTicketId(ticketId ?? ticketRef ?? "");
    const confirmed = resolvedId ? ticketsById.get(resolvedId) ?? null : null;
    if (confirmed) {
      const patched: PersistedActionItem = {
        ...confirmed,
        status: nextStatus as PersistedActionItem["status"],
        ...(typeof detail.title === "string" && detail.title.trim() ? { title: detail.title } : {}),
        ...(after && "owner" in after && typeof after.owner === "string" ? { owner: after.owner } : {}),
        ...(laneSeq && laneSeq > positiveSeq(confirmed.boardSeq) ? { boardSeq: laneSeq } : {}),
      };
      upsertTicketEntity(patched, { laneSeq });
    }
    return;
  }

  // 5. Link changes for a held/observed project refresh its surface links if active.
  if (kind === "link" && ticketId) {
    const held = getTicketByIdOrRef(ticketId);
    const door = resolveDefaultEntityDoor();
    if (held && door && (door.getBatch || door.get)) {
      void ensureTicket(ticketId, door, { forceRefresh: true });
    }
  }
}

export function ensureBoardEntityListener(): void {
  if (laneListening || typeof window === "undefined") return;
  laneListening = true;
  window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, ingestBoardEntityEvent);
}

/** React hook: subscribe to one ticket by ID or `T-<n>` without triggering `board.items_list`. */
export function useBoardTicketEntity(
  idOrRef: string | null | undefined,
  door: BoardEntityDoor | null = null,
  options: { allowLean?: boolean; enabled?: boolean; revalidateOnMount?: boolean } = {},
): { ticket: PersistedActionItem | null; missing: boolean } {
  const key = idOrRef ? normTicketKey(idOrRef) : null;
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeTicketEntity(key, listener) : () => undefined),
    [key],
  );
  const readTicket = useCallback(() => (key ? getTicketByIdOrRef(key) : null), [key]);
  const readMissing = useCallback(() => (key ? isTicketKnownMissing(key) : false), [key]);
  const readStale = useCallback(() => (key ? isTicketStale(key) : false), [key]);
  const ticket = useSyncExternalStore(subscribe, readTicket, readTicket);
  const missing = useSyncExternalStore(subscribe, readMissing, readMissing);
  const stale = useSyncExternalStore(subscribe, readStale, readStale);
  const enabled = options.enabled ?? true;
  const allowLean = options.allowLean ?? false;
  const revalidateOnMount = options.revalidateOnMount ?? false;

  useEffect(() => {
    const effectiveDoor = door ?? resolveDefaultEntityDoor();
    if (!key || !enabled || !effectiveDoor || !revalidateOnMount) return;
    void ensureTicket(key, effectiveDoor, { allowLean, forceRefresh: true });
  }, [key, enabled, door, allowLean, revalidateOnMount]);

  useEffect(() => {
    const effectiveDoor = door ?? resolveDefaultEntityDoor();
    if (!key || !enabled || !effectiveDoor) return;
    if (ticket && !stale && (allowLean || !ticket.lean)) return;
    if (missing) return;
    void ensureTicket(key, effectiveDoor, { allowLean });
  }, [key, enabled, door, ticket, stale, allowLean, missing]);

  return { ticket, missing };
}

/** React hook: subscribe to one decision by ID or `D-<n>`. */
export function useBoardDecisionEntity(
  idOrRef: string | null | undefined,
  door: BoardEntityDoor | null = null,
  options: { enabled?: boolean } = {},
): { decision: ActionDecision | null; missing: boolean } {
  const key = idOrRef ? normDecisionKey(idOrRef) : null;
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeDecisionEntity(key, listener) : () => undefined),
    [key],
  );
  const readDecision = useCallback(() => (key ? getDecisionByIdOrRef(key) : null), [key]);
  const readMissing = useCallback(() => (key ? isDecisionKnownMissing(key) : false), [key]);
  const readStale = useCallback(() => (key ? isDecisionStale(key) : false), [key]);
  const decision = useSyncExternalStore(subscribe, readDecision, readDecision);
  const missing = useSyncExternalStore(subscribe, readMissing, readMissing);
  const stale = useSyncExternalStore(subscribe, readStale, readStale);
  const enabled = options.enabled ?? true;

  useEffect(() => {
    const effectiveDoor = door ?? resolveDefaultEntityDoor();
    if (!key || !enabled || !effectiveDoor) return;
    if ((decision && !stale) || missing) return;
    void ensureDecision(key, effectiveDoor);
  }, [key, enabled, door, decision, stale, missing]);

  return { decision, missing };
}

/** Clear all held entity records, optimistic overlays, and in-flight batches (e.g. phone cache reset). */
export function clearBoardEntityStore(): void {
  clearStoreState();
}

/** Tests only: clear all entity records, optimistic overlays, and in-flight batches. */
export function resetBoardEntityStoreForTests(): void {
  activeVisit = null;
  defaultEntityDoorProvider = null;
  clearStoreState();
}

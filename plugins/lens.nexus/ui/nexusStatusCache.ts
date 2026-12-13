import { phoneCacheActive, phoneStorage, subscribePhoneCacheReset } from "@/lib/phoneCache";
import type { NexusMember, NexusRuntime, NexusThread } from "./model";
import type { RuntimeSnapshotRow } from "./runtimeSnapshot";

const FLEET_CACHE_STORAGE_KEY = "lens.nexus.fleetStatusCache.v1";
const RUNTIME_CACHE_STORAGE_KEY = "lens.nexus.runtimeSnapshotCache.v1";
const MAX_CACHED_GATEWAYS = 4;
const MAX_CACHED_MEMBERS = 256;
const MAX_CACHED_THREADS = 128;
const MAX_CACHED_RUNTIMES = 256;
const MAX_CACHED_BRIEFS = 64;
const FLUSH_DEBOUNCE_MS = 1_500;

export type CachedFleetEntry = {
  gatewayUrl: string;
  viewerKey: string;
  savedAt: number;
  members: NexusMember[];
  threads: NexusThread[];
  runtimes: NexusRuntime[];
};

export type CachedRuntimeSnapshotEntry = {
  gatewayUrl: string;
  viewerKey: string;
  agentId: string;
  runtimeId: string;
  savedAt: number;
  runtime: RuntimeSnapshotRow | null;
  runtimes: RuntimeSnapshotRow[];
};

export function viewerCacheKey(
  status: { localOperatorName?: string | null; localOperatorProject?: string | null } | null | undefined,
): string {
  if (!status) return "";
  return `${status.localOperatorName ?? ""}\0${status.localOperatorProject ?? ""}`;
}

function normalizeGatewayKey(gatewayUrl: string | null | undefined): string {
  return typeof gatewayUrl === "string" ? gatewayUrl.trim().replace(/\/+$/, "") : "";
}

function fleetCacheKey(gatewayUrl: string, viewerKey: string): string {
  return `${normalizeGatewayKey(gatewayUrl)}\0${viewerKey}`;
}

function runtimeCacheKey(
  gatewayUrl: string,
  viewerKey: string,
  agentId: string,
  runtimeId: string,
): string {
  return `${normalizeGatewayKey(gatewayUrl)}\0${viewerKey}\0${agentId.trim()}\0${runtimeId.trim()}`;
}

function cacheStorage() {
  try {
    if (typeof window === "undefined") return;
    if (phoneCacheActive()) return phoneStorage;
    // An unpaired phone or blocked IndexedDB must never fall back to plaintext.
    if (!window.document?.documentElement.hasAttribute("data-lens-mobile")) return window.localStorage;
  } catch {
    return;
  }
}

let fleetLoaded = false;
let fleetMap = new Map<string, CachedFleetEntry>();
let lastGatewayUrl: string | null = null;
let fleetFlushTimer: ReturnType<typeof setTimeout> | null = null;

let runtimeLoaded = false;
let runtimeMap = new Map<string, CachedRuntimeSnapshotEntry>();
let runtimeFlushTimer: ReturnType<typeof setTimeout> | null = null;

let unloadHookAttached = false;

function attachUnloadFlush(): void {
  if (unloadHookAttached || typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return;
  }
  unloadHookAttached = true;
  window.addEventListener("pagehide", flushNexusStatusCacheNow);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeMember(raw: unknown): NexusMember | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.name !== "string" || !raw.name.trim()) return null;
  if (typeof raw.sessionId !== "string") return null;
  return {
    agentId: typeof raw.agentId === "string" ? raw.agentId : null,
    identity: typeof raw.identity === "string" ? raw.identity : undefined,
    name: raw.name,
    sessionId: raw.sessionId,
    agent: typeof raw.agent === "string" ? raw.agent : "",
    role: typeof raw.role === "string" ? raw.role : null,
    tier: typeof raw.tier === "string" ? raw.tier : null,
    kind: typeof raw.kind === "string" ? raw.kind : null,
    jobRole: typeof raw.jobRole === "string" ? raw.jobRole : null,
    presence: typeof raw.presence === "string" ? raw.presence : "offline",
    currentWork: typeof raw.currentWork === "string" ? raw.currentWork : null,
    remote: raw.remote === true ? true : undefined,
    node: typeof raw.node === "string" ? raw.node : null,
    remoteName: typeof raw.remoteName === "string" ? raw.remoteName : null,
    subagents: Array.isArray(raw.subagents) ? raw.subagents : undefined,
  };
}

function sanitizeThread(raw: unknown): NexusThread | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.name !== "string" || !raw.name.trim()) return null;
  return {
    name: raw.name,
    ...(typeof raw.threadId === "string" && raw.threadId.trim() ? { threadId: raw.threadId } : {}),
    members: Array.isArray(raw.members)
      ? raw.members.filter((entry): entry is string => typeof entry === "string")
      : [],
    lastAt: typeof raw.lastAt === "number" ? raw.lastAt : null,
  };
}

function sanitizeRuntime(raw: unknown): NexusRuntime | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.runtimeId !== "string" || typeof raw.agentId !== "string") return null;
  return {
    runtimeId: raw.runtimeId,
    agentId: raw.agentId,
    harness: typeof raw.harness === "string" ? raw.harness : "unknown",
    cwd: typeof raw.cwd === "string" ? raw.cwd : null,
    transport: typeof raw.transport === "string" ? raw.transport : null,
    model: typeof raw.model === "string" ? raw.model : null,
    presence: typeof raw.presence === "string" ? raw.presence : "offline",
    active: typeof raw.active === "boolean" ? raw.active : undefined,
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
    stoppedAt: typeof raw.stoppedAt === "number" ? raw.stoppedAt : null,
    lastHeartbeat: typeof raw.lastHeartbeat === "number" ? raw.lastHeartbeat : null,
  };
}

function sanitizeRuntimeSnapshotRow(raw: unknown): RuntimeSnapshotRow | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.runtimeId !== "string" ||
    typeof raw.agentId !== "string" ||
    typeof raw.harness !== "string" ||
    typeof raw.presence !== "string" ||
    typeof raw.active !== "boolean" ||
    typeof raw.startedAt !== "number"
  ) {
    return null;
  }
  return {
    runtimeId: raw.runtimeId,
    agentId: raw.agentId,
    harness: raw.harness,
    presence: raw.presence as RuntimeSnapshotRow["presence"],
    active: raw.active,
    startedAt: raw.startedAt,
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(typeof raw.transport === "string" ? { transport: raw.transport } : {}),
    ...(typeof raw.stoppedAt === "number" ? { stoppedAt: raw.stoppedAt } : {}),
    ...(typeof raw.lastHeartbeat === "number" ? { lastHeartbeat: raw.lastHeartbeat } : {}),
    ...(isPlainRecord(raw.modelReport) ? { modelReport: raw.modelReport as RuntimeSnapshotRow["modelReport"] } : {}),
  };
}

function ensureFleetLoaded(): void {
  if (fleetLoaded) return;
  fleetLoaded = true;
  const storage = cacheStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(FLEET_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.gateways)) {
      return;
    }
    if (typeof parsed.lastGatewayUrl === "string" && parsed.lastGatewayUrl.trim()) {
      lastGatewayUrl = normalizeGatewayKey(parsed.lastGatewayUrl);
    }
    for (const item of parsed.gateways.slice(0, MAX_CACHED_GATEWAYS)) {
      if (!isPlainRecord(item)) continue;
      const gw = normalizeGatewayKey(item.gatewayUrl as string | undefined);
      if (!gw) continue;
      const viewerKey = typeof item.viewerKey === "string" ? item.viewerKey : "";
      const members = Array.isArray(item.members)
        ? item.members.slice(0, MAX_CACHED_MEMBERS).map(sanitizeMember).filter((m): m is NexusMember => m !== null)
        : [];
      const threads = Array.isArray(item.threads)
        ? item.threads.slice(0, MAX_CACHED_THREADS).map(sanitizeThread).filter((t): t is NexusThread => t !== null)
        : [];
      const runtimes = Array.isArray(item.runtimes)
        ? item.runtimes.slice(0, MAX_CACHED_RUNTIMES).map(sanitizeRuntime).filter((r): r is NexusRuntime => r !== null)
        : [];
      fleetMap.set(fleetCacheKey(gw, viewerKey), {
        gatewayUrl: gw,
        viewerKey,
        savedAt: typeof item.savedAt === "number" ? item.savedAt : 0,
        members,
        threads,
        runtimes,
      });
    }
  } catch {
    // Corrupt local cache is ignored cleanly; live Gateway reads will repopulate it.
  }
}

function ensureRuntimeLoaded(): void {
  if (runtimeLoaded) return;
  runtimeLoaded = true;
  const storage = cacheStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(RUNTIME_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      return;
    }
    for (const item of parsed.entries.slice(0, MAX_CACHED_BRIEFS)) {
      if (!isPlainRecord(item)) continue;
      const gw = normalizeGatewayKey(item.gatewayUrl as string | undefined);
      const viewerKey = typeof item.viewerKey === "string" ? item.viewerKey : null;
      const agentId = typeof item.agentId === "string" ? item.agentId.trim() : "";
      const runtimeId = typeof item.runtimeId === "string" ? item.runtimeId.trim() : "";
      if (!gw || viewerKey === null || !agentId) continue;
      const runtimes = Array.isArray(item.runtimes)
        ? item.runtimes.map(sanitizeRuntimeSnapshotRow).filter((r): r is RuntimeSnapshotRow => r !== null)
        : [];
      const runtime = sanitizeRuntimeSnapshotRow(item.runtime);
      runtimeMap.set(runtimeCacheKey(gw, viewerKey, agentId, runtimeId), {
        gatewayUrl: gw,
        viewerKey,
        agentId,
        runtimeId,
        savedAt: typeof item.savedAt === "number" ? item.savedAt : 0,
        runtime,
        runtimes,
      });
    }
  } catch {
    // Ignore corrupt runtime cache entries.
  }
}

function writeFleetToStorage(): void {
  const storage = cacheStorage();
  if (!storage) return;
  try {
    const gateways = [...fleetMap.values()]
      .sort((a, b) => b.savedAt - a.savedAt)
      .slice(0, MAX_CACHED_GATEWAYS)
      .map((entry) => ({
        gatewayUrl: entry.gatewayUrl,
        viewerKey: entry.viewerKey,
        savedAt: entry.savedAt,
        members: entry.members.slice(0, MAX_CACHED_MEMBERS).map((m) => ({
          agentId: m.agentId,
          ...(m.identity ? { identity: m.identity } : {}),
          name: m.name,
          sessionId: m.sessionId,
          agent: m.agent,
          role: m.role,
          ...(m.tier != null ? { tier: m.tier } : {}),
          ...(m.kind != null ? { kind: m.kind } : {}),
          ...(m.jobRole != null ? { jobRole: m.jobRole } : {}),
          presence: m.presence,
          currentWork: m.currentWork,
          ...(m.remote ? { remote: true } : {}),
          ...(m.node != null ? { node: m.node } : {}),
          ...(m.remoteName != null ? { remoteName: m.remoteName } : {}),
        })),
        threads: entry.threads.slice(0, MAX_CACHED_THREADS).map((t) => ({
          name: t.name,
          ...(t.threadId ? { threadId: t.threadId } : {}),
          members: t.members,
          lastAt: t.lastAt,
        })),
        runtimes: entry.runtimes.slice(0, MAX_CACHED_RUNTIMES).map((r) => ({
          runtimeId: r.runtimeId,
          agentId: r.agentId,
          harness: r.harness,
          cwd: r.cwd ?? null,
          transport: r.transport ?? null,
          model: r.model ?? null,
          presence: r.presence,
          ...(r.active !== undefined ? { active: r.active } : {}),
          startedAt: r.startedAt,
          stoppedAt: r.stoppedAt ?? null,
          lastHeartbeat: r.lastHeartbeat ?? null,
        })),
      }));
    storage.setItem(
      FLEET_CACHE_STORAGE_KEY,
      JSON.stringify({ version: 1, lastGatewayUrl, gateways }),
    );
  } catch {
    // Quota or restricted storage must never break live updates.
  }
}

function writeRuntimeToStorage(): void {
  const storage = cacheStorage();
  if (!storage) return;
  try {
    const entries = [...runtimeMap.values()]
      .sort((a, b) => b.savedAt - a.savedAt)
      .slice(0, MAX_CACHED_BRIEFS);
    storage.setItem(
      RUNTIME_CACHE_STORAGE_KEY,
      JSON.stringify({ version: 1, entries }),
    );
  } catch {
    // Ignore storage quota errors.
  }
}

function scheduleFleetFlush(): void {
  if (!cacheStorage()) return;
  // Phone pagehide cannot finish an asynchronous IndexedDB transaction.
  if (phoneCacheActive()) return writeFleetToStorage();
  attachUnloadFlush();
  if (fleetFlushTimer !== null) return;
  fleetFlushTimer = setTimeout(() => {
    fleetFlushTimer = null;
    writeFleetToStorage();
  }, FLUSH_DEBOUNCE_MS);
}

function scheduleRuntimeFlush(): void {
  if (!cacheStorage()) return;
  if (phoneCacheActive()) return writeRuntimeToStorage();
  attachUnloadFlush();
  if (runtimeFlushTimer !== null) return;
  runtimeFlushTimer = setTimeout(() => {
    runtimeFlushTimer = null;
    writeRuntimeToStorage();
  }, FLUSH_DEBOUNCE_MS);
}

export function flushNexusStatusCacheNow(): void {
  if (fleetFlushTimer !== null) {
    clearTimeout(fleetFlushTimer);
    fleetFlushTimer = null;
    writeFleetToStorage();
  }
  if (runtimeFlushTimer !== null) {
    clearTimeout(runtimeFlushTimer);
    runtimeFlushTimer = null;
    writeRuntimeToStorage();
  }
}

/** Read the last cached fleet snapshot for a specific Gateway + viewer from memory (loaded once). */
export function readCachedFleetStatus(
  gatewayUrl: string | null | undefined,
  viewerKey = "",
): CachedFleetEntry | null {
  ensureFleetLoaded();
  const gw = normalizeGatewayKey(gatewayUrl);
  if (!gw) return null;
  return fleetMap.get(fleetCacheKey(gw, viewerKey)) ?? null;
}

/** Return the most recently cached Gateway URL, if any. */
export function readLastCachedGatewayUrl(): string | null {
  ensureFleetLoaded();
  return lastGatewayUrl;
}

/** Update the in-memory fleet cache for a Gateway + viewer and schedule a debounced localStorage write. */
export function writeCachedFleetStatus(
  gatewayUrl: string | null | undefined,
  data: { members: readonly NexusMember[]; threads: readonly NexusThread[]; runtimes: readonly NexusRuntime[] },
  viewerKey = "",
): void {
  ensureFleetLoaded();
  const gw = normalizeGatewayKey(gatewayUrl);
  if (!gw) return;
  const key = fleetCacheKey(gw, viewerKey);
  lastGatewayUrl = gw;
  fleetMap.delete(key);
  fleetMap.set(key, {
    gatewayUrl: gw,
    viewerKey,
    savedAt: Date.now(),
    members: [...data.members],
    threads: [...data.threads],
    runtimes: [...data.runtimes],
  });
  while (fleetMap.size > MAX_CACHED_GATEWAYS) {
    const oldest = fleetMap.keys().next().value;
    if (oldest === undefined) break;
    fleetMap.delete(oldest);
  }
  scheduleFleetFlush();
}

/** Read the last accepted runtime snapshot for an agent/runtime + viewer from memory (loaded once). */
export function readCachedRuntimeSnapshot(
  gatewayUrl: string | null | undefined,
  agentId: string | null | undefined,
  runtimeId: string | null | undefined,
  viewerKey = "",
): CachedRuntimeSnapshotEntry | null {
  ensureRuntimeLoaded();
  const gw = normalizeGatewayKey(gatewayUrl);
  const agent = typeof agentId === "string" ? agentId.trim() : "";
  const rt = typeof runtimeId === "string" ? runtimeId.trim() : "";
  if (!gw || !agent) return null;
  return runtimeMap.get(runtimeCacheKey(gw, viewerKey, agent, rt)) ?? null;
}

/** Cache a newly accepted runtime snapshot in memory (isolated by gateway + viewer) and schedule a debounced persist. */
export function writeCachedRuntimeSnapshot(
  gatewayUrl: string | null | undefined,
  agentId: string | null | undefined,
  runtimeId: string | null | undefined,
  data: { runtime: RuntimeSnapshotRow | null; runtimes: readonly RuntimeSnapshotRow[] },
  viewerKey = "",
): void {
  ensureRuntimeLoaded();
  const gw = normalizeGatewayKey(gatewayUrl);
  const agent = typeof agentId === "string" ? agentId.trim() : "";
  const rt = typeof runtimeId === "string" ? runtimeId.trim() : "";
  if (!gw || !agent) return;
  const key = runtimeCacheKey(gw, viewerKey, agent, rt);
  runtimeMap.delete(key);
  runtimeMap.set(key, {
    gatewayUrl: gw,
    viewerKey,
    agentId: agent,
    runtimeId: rt,
    savedAt: Date.now(),
    runtime: data.runtime,
    runtimes: [...data.runtimes],
  });
  while (runtimeMap.size > MAX_CACHED_BRIEFS) {
    const oldest = runtimeMap.keys().next().value;
    if (oldest === undefined) break;
    runtimeMap.delete(oldest);
  }
  scheduleRuntimeFlush();
}

/** Invalidate a cached runtime snapshot (e.g. unauthorized, notFound, or agent deleted). */
export function clearCachedRuntimeSnapshot(
  gatewayUrl: string | null | undefined,
  agentId: string | null | undefined,
  runtimeId?: string | null,
  viewerKey?: string,
): void {
  ensureRuntimeLoaded();
  const gw = normalizeGatewayKey(gatewayUrl);
  const agent = typeof agentId === "string" ? agentId.trim() : "";
  if (!gw || !agent) return;
  let removed = false;
  if (typeof viewerKey === "string" && typeof runtimeId === "string") {
    removed = runtimeMap.delete(runtimeCacheKey(gw, viewerKey, agent, runtimeId));
  } else {
    const rtFilter = typeof runtimeId === "string" ? runtimeId.trim() : null;
    for (const [key, entry] of [...runtimeMap.entries()]) {
      if (
        entry.gatewayUrl === gw &&
        entry.agentId === agent &&
        (viewerKey === undefined || entry.viewerKey === viewerKey) &&
        (rtFilter === null || entry.runtimeId === rtFilter)
      ) {
        runtimeMap.delete(key);
        removed = true;
      }
    }
  }
  if (removed) scheduleRuntimeFlush();
}

function resetNexusStatusCache(): void {
  if (fleetFlushTimer !== null) {
    clearTimeout(fleetFlushTimer);
    fleetFlushTimer = null;
  }
  if (runtimeFlushTimer !== null) {
    clearTimeout(runtimeFlushTimer);
    runtimeFlushTimer = null;
  }
  fleetLoaded = false;
  fleetMap = new Map();
  lastGatewayUrl = null;
  runtimeLoaded = false;
  runtimeMap = new Map();
}

subscribePhoneCacheReset(resetNexusStatusCache);
export const resetNexusStatusCacheForTest = resetNexusStatusCache;

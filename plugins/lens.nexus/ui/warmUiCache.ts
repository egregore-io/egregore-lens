// Bounded, event-invalidated warm UI caches shared between `runtime.ts`
// (Gateway push invalidation) and `AgentAutoApprove` / `useAgentGrants`.
import type { PluginContext } from "./plugin-api";

export const WARM_UI_CACHE_TTL_MS = 30_000;

export type CachedAutoApproveEntry = {
  enabled: boolean;
  revision: number;
  cachedAtMs: number;
};

export type CachedAgentGrantsEntry = {
  sourceEpoch: unknown;
  driver: unknown;
  agentId: string;
  config: unknown;
  library: unknown;
  hubEffective?: unknown;
  toolRequirements?: unknown;
  cachedAtMs: number;
};

const AUTO_APPROVE_CACHE_MAX = 64;
const AGENT_GRANTS_CACHE_MAX = 64;

const autoApproveCacheByCtx = new WeakMap<PluginContext, Map<string, CachedAutoApproveEntry>>();
const autoApproveListenersByCtx = new WeakMap<PluginContext, Set<() => void>>();

const agentGrantsCacheByUi = new WeakMap<object, Map<string, CachedAgentGrantsEntry>>();
const agentGrantsListenersByUi = new WeakMap<object, Set<() => void>>();

export function getAutoApproveWarmCache(ctx: PluginContext): Map<string, CachedAutoApproveEntry> {
  let cache = autoApproveCacheByCtx.get(ctx);
  if (!cache) {
    cache = new Map();
    autoApproveCacheByCtx.set(ctx, cache);
  }
  return cache;
}

export function setAutoApproveWarmEntry(
  ctx: PluginContext,
  key: string,
  entry: CachedAutoApproveEntry,
): void {
  const cache = getAutoApproveWarmCache(ctx);
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > AUTO_APPROVE_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function subscribeAutoApproveInvalidation(
  ctx: PluginContext,
  listener: () => void,
): () => void {
  let listeners = autoApproveListenersByCtx.get(ctx);
  if (!listeners) {
    listeners = new Set();
    autoApproveListenersByCtx.set(ctx, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

export function invalidateAutoApproveCache(ctx: PluginContext): void {
  autoApproveCacheByCtx.get(ctx)?.clear();
  const listeners = autoApproveListenersByCtx.get(ctx);
  if (listeners) {
    for (const listener of [...listeners]) listener();
  }
}

export function getAgentGrantsWarmCache(ui: object): Map<string, CachedAgentGrantsEntry> {
  let cache = agentGrantsCacheByUi.get(ui);
  if (!cache) {
    cache = new Map();
    agentGrantsCacheByUi.set(ui, cache);
  }
  return cache;
}

export function setAgentGrantsWarmEntry(
  ui: object,
  key: string,
  entry: CachedAgentGrantsEntry,
): void {
  const cache = getAgentGrantsWarmCache(ui);
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > AGENT_GRANTS_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function subscribeAgentGrantsInvalidation(
  ui: object,
  listener: () => void,
): () => void {
  let listeners = agentGrantsListenersByUi.get(ui);
  if (!listeners) {
    listeners = new Set();
    agentGrantsListenersByUi.set(ui, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

/**
 * Invalidate cached `useAgentGrants` entries for one `agentId` across ALL
 * `runtimeCwd` variants (when `agentId` is specified), or clear the entire
 * cache (when a global/project/role scope or Gateway metadata/permissions
 * push invalidates all agents).
 */
export function invalidateAgentGrantsCache(
  ui: object,
  agentId?: string,
  options?: { skipListener?: (() => void) | null },
): void {
  const cache = agentGrantsCacheByUi.get(ui);
  if (cache) {
    if (agentId) {
      for (const [key, entry] of [...cache.entries()]) {
        if (entry.agentId === agentId) cache.delete(key);
      }
    } else {
      cache.clear();
    }
  }
  const listeners = agentGrantsListenersByUi.get(ui);
  if (listeners) {
    for (const listener of [...listeners]) {
      if (listener === options?.skipListener) continue;
      listener();
    }
  }
}

/**
 * Per-kind store for script system identities on this machine.
 *
 * Shared across mounted Jobs views so two viewers trigger ONE read. Filled by
 * a single named adapter (`createLegacyScriptIdentitiesAdapter`) over
 * `system_identities_list` and `system_identity_show`, renewed by pushed
 * `loops_changed` events, optional `NexusStore` `sourceEpoch` changes,
 * explicit invalidation after revoke/restore, and reopen stale-while-revalidate.
 *
 * Bridge seam: replace `createLegacyScriptIdentitiesAdapter` once the local
 * Nexus -> Lens bridge streams script identity events.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { isLocalOrBridgeGatewayUrl } from "./bridgeMcpGrants";
import { subscribeLoopsChanged, type LoopsBackend } from "./loopsApi";
import type { NexusUi } from "./runtime";
import { readScriptIdentitiesOverSdk, type SystemIdentity } from "./systemIdentities";

type ListReply = { available: boolean; identities?: SystemIdentity[] };
type ShowReply = { available: boolean; identity?: SystemIdentity };

export type ScriptIdentitiesReadResult = Readonly<
  | { supported: false }
  | { supported: true; identities: readonly SystemIdentity[] }
>;

export type ScriptIdentitiesAdapter = Readonly<{
  readIdentities: () => Promise<ScriptIdentitiesReadResult>;
  subscribeInvalidation: (listener: () => void) => () => void;
  getSourceKey?: () => string;
}>;

export type ScriptIdentitiesSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unsupported" | "unavailable";
  identities: readonly SystemIdentity[];
  observedAt: number | null;
  revision: number;
}>;

const EMPTY_IDENTITIES: readonly SystemIdentity[] = [];

const IDLE_SNAPSHOT: ScriptIdentitiesSnapshot = {
  status: "idle",
  identities: EMPTY_IDENTITIES,
  observedAt: null,
  revision: 0,
};

function scriptIdentitySourceKey(ui?: NexusUi): string {
  const snap = ui?.store?.getSnapshot?.();
  return [
    snap?.status?.connected ? "1" : "0",
    snap?.sourceEpoch ?? 0,
    snap?.status?.gatewayUrl?.trim() ?? "",
    snap?.status?.sourceGeneration?.trim() ?? "",
    snap?.gatewayOffline ? "1" : "0",
  ].join("\0");
}

/**
 * Adapter for script system identities. Uses the local Nexus SDK
 * `ScriptIdentity` object via `ui.ctx.nexus.connect()` when available,
 * without falling back to local Gateway HTTP.
 */
export function createLegacyScriptIdentitiesAdapter(
  backend: LoopsBackend,
  ui?: NexusUi,
): ScriptIdentitiesAdapter {
  return {
    getSourceKey: ui ? () => scriptIdentitySourceKey(ui) : undefined,
    async readIdentities(): Promise<ScriptIdentitiesReadResult> {
      if (typeof ui?.ctx?.nexus?.connect === "function") {
        const startKey = scriptIdentitySourceKey(ui);
        const gatewayUrl = ui.store?.getSnapshot?.().status?.gatewayUrl;
        if (gatewayUrl && !isLocalOrBridgeGatewayUrl(gatewayUrl)) {
          return { supported: false };
        }
        const result = await readScriptIdentitiesOverSdk(ui);
        if (scriptIdentitySourceKey(ui) !== startKey) {
          const currentUrl = ui.store?.getSnapshot?.().status?.gatewayUrl;
          if (currentUrl && !isLocalOrBridgeGatewayUrl(currentUrl)) {
            return { supported: false };
          }
        }
        return result;
      }
      const list = await backend.invoke<ListReply>("system_identities_list");
      if (!list?.available || !Array.isArray(list.identities)) {
        return { supported: false };
      }
      const detailed = await Promise.all(
        list.identities.map(async (identity) => {
          try {
            const shown = await backend.invoke<ShowReply>("system_identity_show", {
              name: identity.name,
            });
            return shown?.available && shown.identity ? shown.identity : identity;
          } catch {
            return identity;
          }
        }),
      );
      return { supported: true, identities: detailed };
    },
    subscribeInvalidation(listener: () => void) {
      const unsubLoops = subscribeLoopsChanged(() => {
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          listener();
        }
      });
      let unsubEpoch = () => {};
      if (typeof ui?.store?.subscribe === "function") {
        let lastKey = scriptIdentitySourceKey(ui);
        unsubEpoch = ui.store.subscribe(() => {
          const nextKey = scriptIdentitySourceKey(ui);
          if (nextKey !== lastKey) {
            lastKey = nextKey;
            listener();
          }
        });
      }
      return () => {
        unsubLoops();
        unsubEpoch();
      };
    },
  };
}

export class ScriptIdentitiesStore {
  private readonly adapter: ScriptIdentitiesAdapter;
  private snapshot: ScriptIdentitiesSnapshot = IDLE_SNAPSHOT;
  private failed = false;
  private needsOpenRefresh = false;
  private inFlight: Promise<void> | null = null;
  private pendingRescan = false;
  private generation = 0;
  private lastSourceKey: string;
  private readonly listeners = new Set<() => void>();
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: ScriptIdentitiesAdapter) {
    this.adapter = adapter;
    this.lastSourceKey = adapter.getSourceKey?.() ?? "";
  }

  private syncSourceState(notify: boolean): boolean {
    const nextKey = this.adapter.getSourceKey?.() ?? "";
    if (nextKey === this.lastSourceKey) return false;
    this.lastSourceKey = nextKey;
    this.generation += 1;
    this.inFlight = null;
    this.pendingRescan = false;
    this.failed = false;
    this.needsOpenRefresh = this.listeners.size === 0;
    const nextSnapshot: ScriptIdentitiesSnapshot = {
      status: this.listeners.size > 0 ? "loading" : "idle",
      identities: EMPTY_IDENTITIES,
      observedAt: null,
      revision: this.snapshot.revision + 1,
    };
    this.snapshot = nextSnapshot;
    if (notify) {
      for (const listener of [...this.listeners]) listener();
    }
    return true;
  }

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = this.adapter.subscribeInvalidation(() => {
      this.invalidate();
    });
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    this.listeners.clear();
  }

  getSnapshot(): ScriptIdentitiesSnapshot {
    this.syncSourceState(false);
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    this.syncSourceState(false);
    this.attachInvalidation();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.snapshot.status !== "idle") {
        this.needsOpenRefresh = true;
      }
    };
  }

  ensureLoaded(): void {
    this.attachInvalidation();
    const sourceChanged = this.syncSourceState(true);
    if (this.inFlight) return;
    if (
      !sourceChanged &&
      this.snapshot.status !== "idle" &&
      !this.failed &&
      !this.needsOpenRefresh
    ) {
      return;
    }
    this.failed = false;
    this.needsOpenRefresh = false;
    this.refresh();
  }

  invalidate(): void {
    const sourceChanged = this.syncSourceState(true);
    this.failed = false;
    if (this.listeners.size === 0) {
      this.generation += 1;
      this.inFlight = null;
      this.pendingRescan = false;
      this.needsOpenRefresh = true;
      return;
    }
    this.needsOpenRefresh = false;
    if (!sourceChanged && this.inFlight) {
      this.pendingRescan = true;
      return;
    }
    this.refresh();
  }

  private refresh(): void {
    const gen = ++this.generation;
    this.pendingRescan = false;
    if (this.snapshot.status === "idle") {
      this.commit({
        status: "loading",
        identities: EMPTY_IDENTITIES,
        observedAt: null,
      });
    }
    const run = this.adapter
      .readIdentities()
      .then((result) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = false;
        if (!result.supported) {
          this.commit({
            status: "unsupported",
            identities: EMPTY_IDENTITIES,
            observedAt: Date.now(),
          });
        } else {
          this.commit({
            status: "ready",
            identities: result.identities,
            observedAt: Date.now(),
          });
        }
        if (this.pendingRescan && this.listeners.size > 0) {
          this.pendingRescan = false;
          this.refresh();
        }
      })
      .catch(() => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        if (this.snapshot.status !== "ready") {
          this.commit({
            status: "unavailable",
            identities: EMPTY_IDENTITIES,
            observedAt: null,
          });
        }
        if (this.pendingRescan && this.listeners.size > 0) {
          this.pendingRescan = false;
          this.refresh();
        }
      });
    this.inFlight = run;
  }

  private commit(next: Omit<ScriptIdentitiesSnapshot, "revision">): void {
    this.snapshot = {
      ...next,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByBackend = new WeakMap<LoopsBackend, ScriptIdentitiesStore>();

export function getScriptIdentitiesStore(
  backend: LoopsBackend,
  ui?: NexusUi,
): ScriptIdentitiesStore {
  let store = storesByBackend.get(backend);
  if (!store) {
    store = new ScriptIdentitiesStore(
      createLegacyScriptIdentitiesAdapter(backend, ui),
    );
    storesByBackend.set(backend, store);
  }
  return store;
}

export function setScriptIdentitiesStoreForTest(
  backend: LoopsBackend,
  store: ScriptIdentitiesStore | null,
): void {
  const prev = storesByBackend.get(backend);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByBackend.set(backend, store);
  else storesByBackend.delete(backend);
}

export function useScriptIdentitiesFact(
  backend: LoopsBackend,
  options?: { ui?: NexusUi; enabled?: boolean },
): ScriptIdentitiesSnapshot & { refresh: () => void } {
  const enabled = options?.enabled ?? true;
  const store = getScriptIdentitiesStore(backend, options?.ui);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => {};
      return store.subscribe(onStoreChange);
    },
    [store, enabled],
  );

  const getSnapshot = useCallback(
    () => (enabled ? store.getSnapshot() : IDLE_SNAPSHOT),
    [store, enabled],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!enabled) return;
    store.ensureLoaded();
  }, [store, enabled]);

  const refresh = useCallback(() => {
    store.invalidate();
  }, [store]);

  return { ...snapshot, refresh };
}

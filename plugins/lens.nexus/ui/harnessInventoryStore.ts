/**
 * Per-kind store for harness installation availability and per-harness model
 * catalogs.
 *
 * Shared across the Harness page, Agents page, and launch flows so multiple
 * mounted views share ONE `harness_availability` read and ONE `harness_models`
 * read per harness. Filled by a single named adapter
 * (`createLegacyHarnessInventoryAdapter`), renewed by `NexusStore`
 * `sourceEpoch` changes, explicit refresh, and reopen stale-while-revalidate.
 * Zero timers, zero polling. A failed read retries once on the next open.
 *
 * Bridge seam: replace `createLegacyHarnessInventoryAdapter` once the local
 * Nexus -> Lens bridge streams harness availability, versions, and model lists.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { HarnessModels, LaunchableHarness } from "./model";
import type { NexusUi } from "./runtime";

export type HarnessAvailabilityRow = Readonly<{
  kind: LaunchableHarness;
  installed: boolean;
  launchable: Readonly<{ headed: boolean; headless: boolean }>;
  signedInState: "signed_in" | "signed_out" | "unknown";
  /** Optional forward-compatible version field when Nexus reports CLI versions. */
  version?: string | null;
}>;

export type HarnessAvailabilityPayload = Readonly<{
  checkedAtMs?: number;
  harnesses: readonly HarnessAvailabilityRow[];
}>;

export type HarnessAvailabilitySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unsupported" | "unavailable";
  checkedAtMs: number | null;
  harnesses: readonly HarnessAvailabilityRow[];
  observedAt: number | null;
  revision: number;
}>;

export type HarnessModelsEntrySnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unsupported" | "unavailable";
  catalog: HarnessModels | null;
  observedAt: number | null;
  revision: number;
}>;

export type HarnessInventoryAdapter = Readonly<{
  readAvailability: () => Promise<HarnessAvailabilityPayload | null>;
  readModels: (
    kind: LaunchableHarness,
    options?: { refresh?: boolean },
  ) => Promise<HarnessModels | null>;
  subscribeInvalidation: (listener: () => void) => () => void;
  subscribeAuthorityTransition?: (
    listener: (phase: "replacing" | "published") => void,
  ) => () => void;
  isAuthorityTransitioning?: () => boolean;
}>;

const EMPTY_HARNESSES: readonly HarnessAvailabilityRow[] = [];

const IDLE_AVAILABILITY: HarnessAvailabilitySnapshot = {
  status: "idle",
  checkedAtMs: null,
  harnesses: EMPTY_HARNESSES,
  observedAt: null,
  revision: 0,
};

const IDLE_MODELS: HarnessModelsEntrySnapshot = {
  status: "idle",
  catalog: null,
  observedAt: null,
  revision: 0,
};

function isValidAvailability(
  value: unknown,
): value is HarnessAvailabilityPayload {
  return Boolean(
    value &&
      typeof value === "object" &&
      Array.isArray((value as HarnessAvailabilityPayload).harnesses),
  );
}

function isValidHarnessModels(value: unknown): value is HarnessModels {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as HarnessModels).kind === "string" &&
      Array.isArray((value as HarnessModels).models),
  );
}

function authoritySignatureOf(ui: NexusUi): string {
  const snap = ui.store?.getSnapshot?.();
  const status = snap?.status;
  return [
    snap?.sourceEpoch ?? 0,
    status?.connected ? "1" : "0",
    status?.recordingMode ?? "",
    status?.gatewayUrl?.trim() ?? "",
    status?.localGatewayUrl?.trim() ?? "",
    status?.nodeId?.trim() ?? "",
    status?.sourceGeneration?.trim() ?? "",
    snap?.gatewayOffline ? "1" : "0",
  ].join("\0");
}

/**
 * Named legacy adapter over today's `harness_availability` and
 * `harness_models` commands. One instance per `NexusUi`; renewed on
 * `NexusStore` two-stage authority transitions and publication.
 */
export function createLegacyHarnessInventoryAdapter(
  ui: NexusUi,
): HarnessInventoryAdapter {
  return {
    isAuthorityTransitioning(): boolean {
      return Boolean(ui.store?.replacingPublishedAuthority);
    },
    async readAvailability(): Promise<HarnessAvailabilityPayload | null> {
      const readBridge = (ui as { readHarnessAvailability?: () => Promise<HarnessAvailabilityPayload | null> }).readHarnessAvailability;
      if (typeof readBridge === "function") {
        const result = await readBridge.call(ui);
        if (result === null) return null;
        if (!isValidAvailability(result)) {
          throw new Error("Invalid harness availability response");
        }
        return result;
      }
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") return null;
      const result = await invoke<HarnessAvailabilityPayload | null>(
        "harness_availability",
        {},
      );
      if (result === null) return null;
      if (!isValidAvailability(result)) {
        throw new Error("Invalid harness availability response");
      }
      return result;
    },
    async readModels(
      kind: LaunchableHarness,
      options?: { refresh?: boolean },
    ): Promise<HarnessModels | null> {
      const readBridge = (
        ui as {
          readHarnessModels?: (
            k: LaunchableHarness,
            opts?: { refresh?: boolean },
          ) => Promise<HarnessModels | null>;
        }
      ).readHarnessModels;
      if (typeof readBridge === "function") {
        const result = await readBridge.call(ui, kind, options);
        if (result === null) return null;
        if (!isValidHarnessModels(result)) {
          throw new Error("Invalid harness models response");
        }
        return result;
      }
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") return null;
      const result = await invoke<HarnessModels | null>(
        "harness_models",
        { kind, ...(options?.refresh ? { refresh: true } : {}) },
        { read: true },
      );
      if (result === null) return null;
      if (!isValidHarnessModels(result)) {
        throw new Error("Invalid harness models response");
      }
      return result;
    },
    subscribeInvalidation(_listener: () => void) {
      return () => {};
    },
    subscribeAuthorityTransition(
      listener: (phase: "replacing" | "published") => void,
    ) {
      if (typeof ui.store?.subscribe !== "function") return () => {};
      let lastReplacing = Boolean(ui.store.replacingPublishedAuthority);
      let lastKey = authoritySignatureOf(ui);
      return ui.store.subscribe(() => {
        const nextReplacing = Boolean(ui.store.replacingPublishedAuthority);
        const nextKey = authoritySignatureOf(ui);
        if (nextReplacing) {
          if (!lastReplacing || nextKey !== lastKey) {
            lastReplacing = true;
            lastKey = nextKey;
            listener("replacing");
          }
          return;
        }
        if (lastReplacing || nextKey !== lastKey) {
          lastReplacing = false;
          lastKey = nextKey;
          listener("published");
        }
      });
    },
  };
}

type InternalModelsEntry = {
  snapshot: HarnessModelsEntrySnapshot;
  failed: boolean;
  needsOpenRefresh: boolean;
  inFlight: Promise<void> | null;
  generation: number;
  listeners: Set<() => void>;
};

export class HarnessInventoryStore {
  private readonly adapter: HarnessInventoryAdapter;
  private availabilitySnapshot: HarnessAvailabilitySnapshot = IDLE_AVAILABILITY;
  private availabilityFailed = false;
  private availabilityNeedsOpenRefresh = false;
  private availabilityInFlight: Promise<void> | null = null;
  private availabilityGeneration = 0;
  private readonly availabilityListeners = new Set<() => void>();

  private readonly modelsEntries = new Map<LaunchableHarness, InternalModelsEntry>();
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: HarnessInventoryAdapter) {
    this.adapter = adapter;
  }

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    const unsubInv = this.adapter.subscribeInvalidation(() => {
      this.invalidateAll();
    });
    const unsubTransition = this.adapter.subscribeAuthorityTransition?.((phase) => {
      if (phase === "replacing") {
        this.clearForAuthorityTransition();
      } else {
        this.invalidateAll();
      }
    });
    this.unsubscribeInvalidation = () => {
      unsubInv();
      unsubTransition?.();
    };
  }

  private getOrCreateModels(kind: LaunchableHarness): InternalModelsEntry {
    let entry = this.modelsEntries.get(kind);
    if (!entry) {
      entry = {
        snapshot: IDLE_MODELS,
        failed: false,
        needsOpenRefresh: false,
        inFlight: null,
        generation: 0,
        listeners: new Set(),
      };
      this.modelsEntries.set(kind, entry);
    }
    return entry;
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    this.availabilityListeners.clear();
    for (const entry of this.modelsEntries.values()) {
      entry.listeners.clear();
    }
  }

  getAvailabilitySnapshot(): HarnessAvailabilitySnapshot {
    return this.availabilitySnapshot;
  }

  subscribeAvailability(listener: () => void): () => void {
    this.availabilityListeners.add(listener);
    this.attachInvalidation();
    return () => {
      this.availabilityListeners.delete(listener);
      if (
        this.availabilityListeners.size === 0 &&
        this.availabilitySnapshot.status !== "idle"
      ) {
        this.availabilityNeedsOpenRefresh = true;
      }
    };
  }

  ensureAvailabilityLoaded(): void {
    this.attachInvalidation();
    if (this.adapter.isAuthorityTransitioning?.()) {
      if (this.availabilitySnapshot.status === "idle") {
        this.commitAvailability({
          status: "loading",
          checkedAtMs: null,
          harnesses: EMPTY_HARNESSES,
          observedAt: null,
        });
      }
      return;
    }
    if (this.availabilityInFlight) return;
    if (
      this.availabilitySnapshot.status !== "idle" &&
      !this.availabilityFailed &&
      !this.availabilityNeedsOpenRefresh
    ) {
      return;
    }
    this.availabilityFailed = false;
    this.availabilityNeedsOpenRefresh = false;
    this.refreshAvailability();
  }

  getModelsSnapshot(kind: LaunchableHarness): HarnessModelsEntrySnapshot {
    return this.modelsEntries.get(kind)?.snapshot ?? IDLE_MODELS;
  }

  subscribeModels(kind: LaunchableHarness, listener: () => void): () => void {
    const entry = this.getOrCreateModels(kind);
    entry.listeners.add(listener);
    this.attachInvalidation();
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && entry.snapshot.status !== "idle") {
        entry.needsOpenRefresh = true;
      }
    };
  }

  ensureModelsLoaded(kind: LaunchableHarness): void {
    this.attachInvalidation();
    const entry = this.getOrCreateModels(kind);
    if (this.adapter.isAuthorityTransitioning?.()) {
      if (entry.snapshot.status === "idle") {
        this.commitModels(entry, {
          status: "loading",
          catalog: null,
          observedAt: null,
        });
      }
      return;
    }
    if (entry.inFlight) return;
    if (
      entry.snapshot.status !== "idle" &&
      !entry.failed &&
      !entry.needsOpenRefresh
    ) {
      return;
    }
    entry.failed = false;
    entry.needsOpenRefresh = false;
    this.refreshModels(kind, entry, false);
  }

  private clearForAuthorityTransition(): void {
    this.availabilityFailed = false;
    this.availabilityGeneration += 1;
    this.availabilityInFlight = null;
    if (this.availabilityListeners.size === 0) {
      this.availabilityNeedsOpenRefresh = true;
      this.availabilitySnapshot = {
        ...IDLE_AVAILABILITY,
        revision: this.availabilitySnapshot.revision + 1,
      };
    } else {
      this.availabilityNeedsOpenRefresh = false;
      this.commitAvailability({
        status: "loading",
        checkedAtMs: null,
        harnesses: EMPTY_HARNESSES,
        observedAt: null,
      });
    }
    for (const entry of this.modelsEntries.values()) {
      entry.failed = false;
      entry.generation += 1;
      entry.inFlight = null;
      if (entry.listeners.size === 0) {
        entry.needsOpenRefresh = true;
        entry.snapshot = {
          ...IDLE_MODELS,
          revision: entry.snapshot.revision + 1,
        };
      } else {
        entry.needsOpenRefresh = false;
        this.commitModels(entry, {
          status: "loading",
          catalog: null,
          observedAt: null,
        });
      }
    }
  }

  invalidateAll(): void {
    if (this.adapter.isAuthorityTransitioning?.()) {
      this.clearForAuthorityTransition();
      return;
    }
    this.availabilityFailed = false;
    this.availabilityGeneration += 1;
    this.availabilityInFlight = null;
    if (this.availabilityListeners.size === 0) {
      this.availabilityNeedsOpenRefresh = true;
      this.availabilitySnapshot = {
        ...IDLE_AVAILABILITY,
        revision: this.availabilitySnapshot.revision + 1,
      };
    } else {
      this.availabilityNeedsOpenRefresh = false;
      this.commitAvailability({
        status: "loading",
        checkedAtMs: null,
        harnesses: EMPTY_HARNESSES,
        observedAt: null,
      });
      this.refreshAvailability();
    }
    for (const [kind, entry] of this.modelsEntries.entries()) {
      entry.failed = false;
      entry.generation += 1;
      entry.inFlight = null;
      if (entry.listeners.size === 0) {
        entry.needsOpenRefresh = true;
        entry.snapshot = {
          ...IDLE_MODELS,
          revision: entry.snapshot.revision + 1,
        };
      } else {
        entry.needsOpenRefresh = false;
        this.commitModels(entry, {
          status: "loading",
          catalog: null,
          observedAt: null,
        });
        this.refreshModels(kind, entry, false);
      }
    }
  }

  invalidateAvailability(): void {
    if (this.adapter.isAuthorityTransitioning?.()) {
      this.clearForAuthorityTransition();
      return;
    }
    this.availabilityFailed = false;
    if (this.availabilityListeners.size === 0) {
      this.availabilityGeneration += 1;
      this.availabilityInFlight = null;
      this.availabilityNeedsOpenRefresh = true;
      return;
    }
    this.availabilityNeedsOpenRefresh = false;
    this.refreshAvailability();
  }

  invalidateModels(kind: LaunchableHarness, forceRemoteRefresh = false): void {
    if (this.adapter.isAuthorityTransitioning?.()) {
      this.clearForAuthorityTransition();
      return;
    }
    const entry = this.modelsEntries.get(kind);
    if (!entry) return;
    entry.failed = false;
    if (entry.listeners.size === 0) {
      entry.generation += 1;
      entry.inFlight = null;
      entry.needsOpenRefresh = true;
      return;
    }
    entry.needsOpenRefresh = false;
    this.refreshModels(kind, entry, forceRemoteRefresh);
  }

  private refreshAvailability(): void {
    const gen = ++this.availabilityGeneration;
    if (this.availabilitySnapshot.status === "idle") {
      this.commitAvailability({
        status: "loading",
        checkedAtMs: null,
        harnesses: EMPTY_HARNESSES,
        observedAt: null,
      });
    }
    const run = this.adapter
      .readAvailability()
      .then((payload) => {
        if (gen !== this.availabilityGeneration) return;
        this.availabilityInFlight = null;
        this.availabilityFailed = false;
        if (payload === null) {
          this.commitAvailability({
            status: "unsupported",
            checkedAtMs: null,
            harnesses: EMPTY_HARNESSES,
            observedAt: Date.now(),
          });
          return;
        }
        this.commitAvailability({
          status: "ready",
          checkedAtMs: payload.checkedAtMs ?? null,
          harnesses: payload.harnesses,
          observedAt: Date.now(),
        });
      })
      .catch(() => {
        if (gen !== this.availabilityGeneration) return;
        this.availabilityInFlight = null;
        this.availabilityFailed = true;
        if (this.availabilitySnapshot.status === "ready") return;
        this.commitAvailability({
          status: "unavailable",
          checkedAtMs: null,
          harnesses: EMPTY_HARNESSES,
          observedAt: null,
        });
      });
    this.availabilityInFlight = run;
  }

  private refreshModels(
    kind: LaunchableHarness,
    entry: InternalModelsEntry,
    forceRemoteRefresh: boolean,
  ): void {
    const gen = ++entry.generation;
    if (entry.snapshot.status === "idle") {
      this.commitModels(entry, {
        status: "loading",
        catalog: null,
        observedAt: null,
      });
    }
    const run = this.adapter
      .readModels(kind, { refresh: forceRemoteRefresh })
      .then((catalog) => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = false;
        if (catalog === null) {
          this.commitModels(entry, {
            status: "unsupported",
            catalog: null,
            observedAt: Date.now(),
          });
          return;
        }
        this.commitModels(entry, {
          status: "ready",
          catalog,
          observedAt: Date.now(),
        });
      })
      .catch(() => {
        if (gen !== entry.generation) return;
        entry.inFlight = null;
        entry.failed = true;
        if (entry.snapshot.status === "ready") return;
        this.commitModels(entry, {
          status: "unavailable",
          catalog: null,
          observedAt: null,
        });
      });
    entry.inFlight = run;
  }

  private commitAvailability(
    next: Omit<HarnessAvailabilitySnapshot, "revision">,
  ): void {
    this.availabilitySnapshot = {
      ...next,
      revision: this.availabilitySnapshot.revision + 1,
    };
    for (const listener of [...this.availabilityListeners]) listener();
  }

  private commitModels(
    entry: InternalModelsEntry,
    next: Omit<HarnessModelsEntrySnapshot, "revision">,
  ): void {
    entry.snapshot = {
      ...next,
      revision: entry.snapshot.revision + 1,
    };
    for (const listener of [...entry.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, HarnessInventoryStore>();

export function getHarnessInventoryStore(ui: NexusUi): HarnessInventoryStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new HarnessInventoryStore(createLegacyHarnessInventoryAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setHarnessInventoryStoreForTest(
  ui: NexusUi,
  store: HarnessInventoryStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function useHarnessAvailabilityFact(
  ui: NexusUi,
  options?: { enabled?: boolean },
): HarnessAvailabilitySnapshot & { refresh: () => void } {
  const enabled = options?.enabled ?? true;
  const store = getHarnessInventoryStore(ui);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled ? store.subscribeAvailability(onStoreChange) : () => {},
    [store, enabled],
  );

  const getSnapshot = useCallback(
    () => (enabled ? store.getAvailabilitySnapshot() : IDLE_AVAILABILITY),
    [store, enabled],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!enabled) return;
    store.ensureAvailabilityLoaded();
  }, [store, enabled]);

  const refresh = useCallback(() => {
    store.invalidateAvailability();
  }, [store]);

  return { ...snapshot, refresh };
}

export function useHarnessModelsFact(
  ui: NexusUi,
  kind: LaunchableHarness | null,
  options?: { enabled?: boolean },
): HarnessModelsEntrySnapshot & { refresh: () => void } {
  const enabled = Boolean((options?.enabled ?? true) && kind);
  const store = getHarnessInventoryStore(ui);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      enabled && kind ? store.subscribeModels(kind, onStoreChange) : () => {},
    [store, kind, enabled],
  );

  const getSnapshot = useCallback(
    () => (enabled && kind ? store.getModelsSnapshot(kind) : IDLE_MODELS),
    [store, kind, enabled],
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!enabled || !kind) return;
    store.ensureModelsLoaded(kind);
  }, [store, kind, enabled]);

  const refresh = useCallback(() => {
    if (kind) store.invalidateModels(kind, true);
  }, [store, kind]);

  return { ...snapshot, refresh };
}

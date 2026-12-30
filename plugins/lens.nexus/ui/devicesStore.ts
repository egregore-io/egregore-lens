/**
 * Per-kind store for owner devices, pending enrollment requests, owner
 * passkeys/auth state, and remote-access policy ("The way in").
 *
 * Shared across Settings > Machines & Devices and any status indicator so
 * multiple mounted viewers share ONE read and ONE state snapshot. Backed by a
 * single named legacy adapter (`createLegacyDevicesAdapter`) over
 * `createDevicesApi`, invalidated by `DEVICES_CHANGED` and `NexusStore`
 * `sourceEpoch` / gateway changes. Reopen refreshes measurements while keeping
 * previous readings visible until the new response lands; failed reads retry
 * once on next open. Zero polling timers.
 *
 * Bridge seam: replace `createLegacyDevicesAdapter` once the local
 * Nexus -> Lens bridge streams device enrollment, passkey, and remote-access
 * events directly.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  createDevicesApi,
  formatDeviceError,
  type DevicesOverview,
  type OwnerAuthState,
} from "./devicesApi";
import type { NexusUi } from "./runtime";

export const DEVICES_CHANGED = "lens:nexus-devices-changed";

export function notifyDevicesChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(DEVICES_CHANGED));
  }
}

export type DevicesReadResult = Readonly<{
  overview: DevicesOverview | null;
  ownerAuth: OwnerAuthState | null;
  error?: string | null;
}>;

export type DevicesAdapter = Readonly<{
  readDevices: () => Promise<DevicesReadResult>;
  subscribeInvalidation: (listener: () => void) => () => void;
  subscribeAuthorityChange?: (listener: () => void) => () => void;
}>;

export type DevicesStoreSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  overview: DevicesOverview | null;
  ownerAuth: OwnerAuthState | null;
  error: string | null;
  observedAt: number | null;
  revision: number;
}>;

const INITIAL_SNAPSHOT: DevicesStoreSnapshot = {
  status: "idle",
  overview: null,
  ownerAuth: null,
  error: null,
  observedAt: null,
  revision: 0,
};

function activeGatewayUrl(ui: NexusUi): string | null {
  const snap = ui.store?.getSnapshot?.();
  if (!snap?.status?.connected || snap.gatewayOffline) return null;
  const url = snap.status.gatewayUrl?.trim() ?? "";
  if (snap.status.recordingMode === "bridge" || url === "bridge://local") {
    const proven = snap.status.localGatewayUrl?.trim() ?? "";
    return proven && proven !== "bridge://local" ? proven : null;
  }
  return url || null;
}

function authorityKeyOf(ui: NexusUi): string {
  const snap = ui.store?.getSnapshot?.();
  return [
    activeGatewayUrl(ui) ?? "",
    snap?.status?.localGatewayUrl?.trim() ?? "",
    snap?.status?.recordingMode ?? "",
    snap?.sourceEpoch ?? 0,
    snap?.status?.sourceGeneration?.trim() ?? "",
    snap?.status?.writeAuthenticated === true ? "1" : "0",
    snap?.gatewayOffline ? "1" : "0",
  ].join("\0");
}

/**
 * Single named legacy adapter over `createDevicesApi` (`devices_overview` +
 * `owner_auth_state`).
 */
export function createLegacyDevicesAdapter(ui: NexusUi): DevicesAdapter {
  return {
    async readDevices(): Promise<DevicesReadResult> {
      const backend = ui.ctx?.backend;
      const gatewayUrl = activeGatewayUrl(ui);
      if (!backend || !gatewayUrl) {
        return { overview: null, ownerAuth: null, error: null };
      }
      const api = createDevicesApi(backend, gatewayUrl);
      const [overviewRes, ownerAuthRes] = await Promise.allSettled([
        api.getOverview(),
        api.getOwnerAuthState(),
      ]);
      if (overviewRes.status === "rejected") {
        throw new Error(formatDeviceError(overviewRes.reason));
      }
      const ownerAuth =
        ownerAuthRes.status === "fulfilled" &&
        ownerAuthRes.value &&
        typeof ownerAuthRes.value.ownerEnrolled === "boolean"
          ? ownerAuthRes.value
          : null;
      return {
        overview: overviewRes.value,
        ownerAuth,
        error: null,
      };
    },
    subscribeInvalidation(listener: () => void) {
      if (typeof window === "undefined") return () => {};
      window.addEventListener(DEVICES_CHANGED, listener);
      return () => {
        window.removeEventListener(DEVICES_CHANGED, listener);
      };
    },
    subscribeAuthorityChange(listener: () => void) {
      if (typeof ui.store?.subscribe !== "function") return () => {};
      let lastKey = authorityKeyOf(ui);
      return ui.store.subscribe(() => {
        const nextKey = authorityKeyOf(ui);
        if (nextKey !== lastKey) {
          lastKey = nextKey;
          listener();
        }
      });
    },
  };
}

export class DevicesStore {
  private readonly adapter: DevicesAdapter;
  private snapshot: DevicesStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private failed = false;
  private needsOpenRefresh = false;
  private generation = 0;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: DevicesAdapter) {
    this.adapter = adapter;
  }

  getSnapshot = (): DevicesStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.attachInvalidation();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.snapshot.status !== "idle") {
        this.needsOpenRefresh = true;
      }
    };
  };

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    const unsubInv = this.adapter.subscribeInvalidation(() => {
      this.handleInvalidation(false);
    });
    const unsubAuth = this.adapter.subscribeAuthorityChange?.(() => {
      this.handleInvalidation(true);
    });
    this.unsubscribeInvalidation = () => {
      unsubInv();
      unsubAuth?.();
    };
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    this.listeners.clear();
  }

  ensureLoaded(): void {
    this.attachInvalidation();
    if (this.inFlight) return;
    if (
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

  refreshNow(): void {
    this.attachInvalidation();
    this.failed = false;
    this.needsOpenRefresh = false;
    this.refresh();
  }

  private handleInvalidation(authorityChanged = false): void {
    this.failed = false;
    if (this.listeners.size === 0) {
      this.generation += 1;
      this.inFlight = null;
      this.needsOpenRefresh = true;
      if (authorityChanged) {
        this.snapshot = {
          ...INITIAL_SNAPSHOT,
          revision: this.snapshot.revision + 1,
        };
      }
      return;
    }
    this.needsOpenRefresh = false;
    if (authorityChanged) {
      this.commit({
        status: "loading",
        overview: null,
        ownerAuth: null,
        error: null,
        observedAt: null,
      });
    }
    this.refresh(authorityChanged);
  }

  private refresh(clearOnUnavailable = false): void {
    const gen = ++this.generation;
    if (this.snapshot.status === "idle") {
      this.commit({
        status: "loading",
        overview: this.snapshot.overview,
        ownerAuth: this.snapshot.ownerAuth,
        error: null,
        observedAt: this.snapshot.observedAt,
      });
    }
    const run = this.adapter
      .readDevices()
      .then((result) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = false;
        if (!result.overview) {
          if (this.snapshot.status === "ready" && !clearOnUnavailable) return;
          this.commit({
            status: "unavailable",
            overview: null,
            ownerAuth: result.ownerAuth,
            error: result.error ?? null,
            observedAt: null,
          });
          return;
        }
        this.commit({
          status: "ready",
          overview: result.overview,
          ownerAuth: result.ownerAuth,
          error: null,
          observedAt: Date.now(),
        });
      })
      .catch((error) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        const message = formatDeviceError(error);
        if (this.snapshot.status === "ready") {
          this.commit({
            status: "ready",
            overview: this.snapshot.overview,
            ownerAuth: this.snapshot.ownerAuth,
            error: message,
            observedAt: this.snapshot.observedAt,
          });
          return;
        }
        this.commit({
          status: "unavailable",
          overview: null,
          ownerAuth: null,
          error: message,
          observedAt: null,
        });
      });
    this.inFlight = run;
  }

  private commit(next: Omit<DevicesStoreSnapshot, "revision">): void {
    this.snapshot = {
      ...next,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, DevicesStore>();

export function getDevicesStore(ui: NexusUi): DevicesStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new DevicesStore(createLegacyDevicesAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setDevicesStoreForTest(
  ui: NexusUi,
  store: DevicesStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function useDevicesFact(
  ui: NexusUi,
  options?: { enabled?: boolean },
): DevicesStoreSnapshot {
  const enabled = options?.enabled !== false;
  const store = useMemo(() => getDevicesStore(ui), [ui]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => INITIAL_SNAPSHOT,
  );

  useEffect(() => {
    if (!enabled) return;
    store.ensureLoaded();
  }, [store, enabled]);

  return snapshot;
}

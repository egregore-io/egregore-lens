/**
 * Per-kind store for Gateway connection probe results and local node/version
 * metadata.
 *
 * Shared across Settings > Nexus and Machines & Devices so multiple mounted
 * views share one read and one snapshot. Backed by a single named legacy
 * adapter (`createLegacyNexusConnectionAdapter`) over `gateway_probe` and
 * `links_list`, invalidated strictly by `NexusStore` `sourceEpoch` and
 * `subscribePeerLinksChanged` events — zero polling.
 *
 * Bridge seam: replace `createLegacyNexusConnectionAdapter` once the local
 * Nexus -> Lens bridge exposes local node metadata and gateway health probes
 * directly on the connection stream.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { cleanNexusVersion, subscribePeerLinksChanged } from "./linksApi";
import type { NexusUi } from "./runtime";

export type GatewayProbeResult = Readonly<{
  reachable: boolean;
  latencyMs: number | null;
  name: string | null;
  status: "ok" | "degraded" | null;
  error: string | null;
}>;

export type GatewayProbeState =
  | Readonly<{ kind: "idle" }>
  | Readonly<{ kind: "testing"; targetUrl: string }>
  | Readonly<{ kind: "done"; targetUrl: string; probe: GatewayProbeResult }>
  | Readonly<{ kind: "unavailable"; targetUrl: string }>
  | Readonly<{ kind: "failed"; targetUrl: string; message: string }>;

export type LocalGatewayMetadata = Readonly<{
  localNode: string | null;
  localNexusVersion: string | null;
}>;

export type NexusConnectionAdapter = Readonly<{
  readLocalMetadata: () => Promise<LocalGatewayMetadata | null>;
  probeGateway: (url: string) => Promise<GatewayProbeResult>;
  saveGatewayUrl: (url: string | null) => Promise<void>;
  subscribeInvalidation: (listener: () => void) => () => void;
}>;

export type NexusConnectionStoreSnapshot = Readonly<{
  metadataStatus: "idle" | "loading" | "ready" | "unavailable";
  localNode: string | null;
  localNexusVersion: string | null;
  lastKnownLatencyMs: number | null;
  probe: GatewayProbeState;
  revision: number;
}>;

const INITIAL_SNAPSHOT: NexusConnectionStoreSnapshot = {
  metadataStatus: "idle",
  localNode: null,
  localNexusVersion: null,
  lastKnownLatencyMs: null,
  probe: { kind: "idle" },
  revision: 0,
};

function isMissingCommandError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /unknown command|not found|no such command|unsupported|not registered/i.test(
    text,
  );
}

/**
 * Single named legacy adapter over `links_list`, `gateway_probe`, and
 * `set_gateway_url`.
 */
export function createLegacyNexusConnectionAdapter(
  ui: NexusUi,
): NexusConnectionAdapter {
  return {
    async readLocalMetadata(): Promise<LocalGatewayMetadata | null> {
      const invoke = ui.ctx?.backend?.invoke;
      const snap = ui.store?.getSnapshot?.();
      const gatewayUrl = snap?.status?.connected
        ? (snap.status.gatewayUrl?.trim() ?? null)
        : null;
      if (typeof invoke !== "function" || !gatewayUrl || snap?.gatewayOffline) {
        return null;
      }
      const res = await invoke<{
        node?: string | null;
        localNexusVersion?: string | null;
      }>("links_list", { expectedGatewayUrl: gatewayUrl });
      const localNode =
        typeof res?.node === "string" && res.node.trim() ? res.node.trim() : null;
      const localNexusVersion = cleanNexusVersion(res?.localNexusVersion);
      return { localNode, localNexusVersion };
    },

    async probeGateway(url: string): Promise<GatewayProbeResult> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("unknown command: gateway_probe");
      }
      const raw = await invoke<{
        reachable?: boolean;
        latencyMs?: number | null;
        name?: string | null;
        status?: "ok" | "degraded" | null;
        error?: string | null;
      }>("gateway_probe", { url });
      return {
        reachable: raw?.reachable === true,
        latencyMs:
          typeof raw?.latencyMs === "number" && Number.isFinite(raw.latencyMs)
            ? raw.latencyMs
            : null,
        name: typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : null,
        status: raw?.status === "ok" || raw?.status === "degraded" ? raw.status : null,
        error: typeof raw?.error === "string" && raw.error.trim() ? raw.error.trim() : null,
      };
    },

    async saveGatewayUrl(url: string | null): Promise<void> {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Gateway settings backend is unavailable");
      }
      const current = ui.store?.getSnapshot?.().status?.gatewayUrl ?? null;
      await invoke("set_gateway_url", { url });
      if (!url || url !== current) {
        ui.store?.noteAuthorityChange?.();
      }
      await ui.store?.refresh?.();
    },

    subscribeInvalidation(listener: () => void) {
      const cleanups: Array<() => void> = [];
      cleanups.push(subscribePeerLinksChanged(listener));
      if (typeof ui.store?.subscribe === "function") {
        let lastKey = authorityKeyOf(ui);
        cleanups.push(
          ui.store.subscribe(() => {
            const nextKey = authorityKeyOf(ui);
            if (nextKey !== lastKey) {
              lastKey = nextKey;
              listener();
            }
          }),
        );
      }
      return () => {
        for (const off of cleanups) off();
      };
    },
  };
}

function authorityKeyOf(ui: NexusUi): string {
  const snap = ui.store?.getSnapshot?.();
  return [
    snap?.sourceEpoch ?? 0,
    snap?.status?.gatewayUrl ?? "",
    snap?.status?.connected ? "1" : "0",
    snap?.gatewayOffline ? "1" : "0",
  ].join("\0");
}

export class NexusConnectionStore {
  private readonly adapter: NexusConnectionAdapter;
  private snapshot: NexusConnectionStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private failed = false;
  private generation = 0;
  private probeGeneration = 0;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: NexusConnectionAdapter) {
    this.adapter = adapter;
  }

  getSnapshot = (): NexusConnectionStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.attachInvalidation();
    return () => {
      this.listeners.delete(listener);
    };
  };

  private attachInvalidation(): void {
    if (this.unsubscribeInvalidation) return;
    this.unsubscribeInvalidation = this.adapter.subscribeInvalidation(() => {
      this.handleInvalidation();
    });
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    this.listeners.clear();
  }

  ensureMetadataLoaded(): void {
    this.attachInvalidation();
    if (this.inFlight) return;
    if (this.snapshot.metadataStatus !== "idle" && !this.failed) return;
    this.failed = false;
    this.refreshMetadata();
  }

  clearProbe(): void {
    this.probeGeneration += 1;
    if (this.snapshot.probe.kind === "idle") return;
    this.commit({
      ...this.snapshot,
      probe: { kind: "idle" },
    });
  }

  async runProbe(targetUrl: string, currentGatewayUrl?: string | null): Promise<void> {
    const clean = targetUrl.trim();
    if (!clean) return;
    const probeGen = ++this.probeGeneration;
    this.commit({
      ...this.snapshot,
      probe: { kind: "testing", targetUrl: clean },
    });
    try {
      const probe = await this.adapter.probeGateway(clean);
      if (probeGen !== this.probeGeneration) return;
      const latency =
        probe.reachable &&
        typeof probe.latencyMs === "number" &&
        (!currentGatewayUrl || clean === currentGatewayUrl.trim())
          ? probe.latencyMs
          : this.snapshot.lastKnownLatencyMs;
      this.commit({
        ...this.snapshot,
        lastKnownLatencyMs: latency,
        probe: { kind: "done", targetUrl: clean, probe },
      });
    } catch (error) {
      if (probeGen !== this.probeGeneration) return;
      this.commit({
        ...this.snapshot,
        probe: isMissingCommandError(error)
          ? { kind: "unavailable", targetUrl: clean }
          : {
              kind: "failed",
              targetUrl: clean,
              message: error instanceof Error ? error.message : String(error),
            },
      });
    }
  }

  async saveGatewayUrl(url: string | null): Promise<void> {
    await this.adapter.saveGatewayUrl(url);
    this.clearProbe();
    this.handleInvalidation();
  }

  private handleInvalidation(): void {
    this.failed = false;
    this.generation += 1;
    this.inFlight = null;
    if (this.listeners.size === 0) {
      this.commit({
        metadataStatus: "idle",
        localNode: null,
        localNexusVersion: null,
        lastKnownLatencyMs: null,
        probe: { kind: "idle" },
      });
      return;
    }
    this.refreshMetadata();
  }

  private refreshMetadata(): void {
    const gen = ++this.generation;
    if (this.snapshot.metadataStatus === "idle") {
      this.commit({
        ...this.snapshot,
        metadataStatus: "loading",
      });
    }
    const run = this.adapter
      .readLocalMetadata()
      .then((metadata) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        if (!metadata) {
          this.commit({
            ...this.snapshot,
            metadataStatus: "unavailable",
            localNode: null,
            localNexusVersion: null,
          });
          return;
        }
        this.commit({
          ...this.snapshot,
          metadataStatus: "ready",
          localNode: metadata.localNode,
          localNexusVersion: metadata.localNexusVersion,
        });
      })
      .catch(() => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        this.commit({
          ...this.snapshot,
          metadataStatus: "unavailable",
        });
      });
    this.inFlight = run;
  }

  private commit(
    next: Omit<NexusConnectionStoreSnapshot, "revision">,
  ): void {
    this.snapshot = {
      ...next,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, NexusConnectionStore>();

export function getNexusConnectionStore(ui: NexusUi): NexusConnectionStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new NexusConnectionStore(createLegacyNexusConnectionAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setNexusConnectionStoreForTest(
  ui: NexusUi,
  store: NexusConnectionStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function useNexusConnectionFact(
  ui: NexusUi,
  options?: { enabled?: boolean },
): NexusConnectionStoreSnapshot {
  const enabled = options?.enabled !== false;
  const store = useMemo(() => getNexusConnectionStore(ui), [ui]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => INITIAL_SNAPSHOT,
  );

  useEffect(() => {
    if (!enabled) return;
    store.ensureMetadataLoaded();
  }, [store, enabled]);

  return snapshot;
}

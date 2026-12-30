/**
 * Per-kind store for linked peer computers, active invitations, local node
 * metadata, and per-node shared-thread details.
 *
 * Shared across Settings > Machines & Devices and any peer-link consumer via
 * `WeakMap<NexusUi, PeerLinksStore>`. Backed by ONE named legacy adapter
 * (`createLegacyPeerLinksAdapter`) over `createPeerLinksApi`, renewed strictly
 * by `subscribePeerLinksChanged` (`peer-links.changed` lane event) and
 * `NexusStore` `sourceEpoch` / gateway authority events — zero polling.
 *
 * Bridge seam: replace `createLegacyPeerLinksAdapter` once the local
 * Nexus -> Lens bridge streams peer links, invitations, and shared channels
 * directly.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  cleanNexusVersion,
  createPeerLinksApi,
  formatPeerLinkError,
  subscribePeerLinksChanged,
  type PeerInvite,
  type PeerLink,
  type PeerLinkDetailResult,
} from "./linksApi";
import type { NexusUi } from "./runtime";

export type PeerLinksReadResult = Readonly<{
  localNode: string | null;
  ownerName: string | null;
  fingerprint: string | null;
  localNexusVersion: string | null;
  links: readonly PeerLink[];
  invites: readonly PeerInvite[];
}>;

export type PeerLinksAdapter = Readonly<{
  readLinksAndInvites: () => Promise<PeerLinksReadResult | null>;
  readLinkDetail: (node: string) => Promise<PeerLinkDetailResult | null>;
  subscribeInvalidation: (listener: () => void) => () => void;
  subscribeAuthorityChange?: (listener: () => void) => () => void;
}>;

export type PeerLinksStoreSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  localNode: string | null;
  ownerName: string | null;
  fingerprint: string | null;
  localNexusVersion: string | null;
  links: readonly PeerLink[];
  invites: readonly PeerInvite[];
  detailsByNode: Readonly<Record<string, PeerLinkDetailResult>>;
  error: string | null;
  observedAt: number | null;
  revision: number;
}>;

const EMPTY_LINKS: readonly PeerLink[] = [];
const EMPTY_INVITES: readonly PeerInvite[] = [];
const EMPTY_DETAILS: Readonly<Record<string, PeerLinkDetailResult>> = {};

const INITIAL_SNAPSHOT: PeerLinksStoreSnapshot = {
  status: "idle",
  localNode: null,
  ownerName: null,
  fingerprint: null,
  localNexusVersion: null,
  links: EMPTY_LINKS,
  invites: EMPTY_INVITES,
  detailsByNode: EMPTY_DETAILS,
  error: null,
  observedAt: null,
  revision: 0,
};

function activePeerGatewayUrl(ui: NexusUi): string | null {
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
    activePeerGatewayUrl(ui) ?? "",
    snap?.status?.localGatewayUrl?.trim() ?? "",
    snap?.status?.recordingMode ?? "",
    snap?.sourceEpoch ?? 0,
    snap?.status?.sourceGeneration?.trim() ?? "",
    snap?.gatewayOffline ? "1" : "0",
  ].join("\0");
}

/**
 * Single named legacy adapter over `createPeerLinksApi` (`links_list`,
 * `link_invites_list`, `link_detail`).
 */
export function createLegacyPeerLinksAdapter(ui: NexusUi): PeerLinksAdapter {
  const activeGateway = () => activePeerGatewayUrl(ui);
  return {
    async readLinksAndInvites(): Promise<PeerLinksReadResult | null> {
      const backend = ui.ctx?.backend;
      const gatewayUrl = activeGateway();
      if (!backend || !gatewayUrl) return null;
      const api = createPeerLinksApi(backend, gatewayUrl);
      const [linksRes, invitesRes] = await Promise.allSettled([
        api.listLinks(),
        api.listInvites(),
      ]);
      if (linksRes.status === "rejected") {
        throw new Error(formatPeerLinkError(linksRes.reason));
      }
      const list = linksRes.value;
      const invites =
        invitesRes.status === "fulfilled" && Array.isArray(invitesRes.value?.invites)
          ? invitesRes.value.invites
          : EMPTY_INVITES;
      return {
        localNode: list.node?.trim() || null,
        ownerName: list.ownerName?.trim() || null,
        fingerprint: list.fingerprint?.trim() || null,
        localNexusVersion: cleanNexusVersion(list.localNexusVersion),
        links: Array.isArray(list.links) ? list.links : EMPTY_LINKS,
        invites,
      };
    },
    async readLinkDetail(node: string): Promise<PeerLinkDetailResult | null> {
      const backend = ui.ctx?.backend;
      const gatewayUrl = activeGateway();
      if (!backend || !gatewayUrl || !node.trim()) return null;
      return createPeerLinksApi(backend, gatewayUrl).getLinkDetail(node.trim());
    },
    subscribeInvalidation(listener: () => void) {
      return subscribePeerLinksChanged(listener);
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

export class PeerLinksStore {
  private readonly adapter: PeerLinksAdapter;
  private snapshot: PeerLinksStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private detailInFlight = new Map<string, Promise<void>>();
  private failed = false;
  private needsOpenRefresh = false;
  private generation = 0;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: PeerLinksAdapter) {
    this.adapter = adapter;
  }

  getSnapshot = (): PeerLinksStoreSnapshot => this.snapshot;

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

  ensureDetailLoaded(node: string): void {
    const clean = node.trim();
    if (!clean) return;
    if (this.snapshot.detailsByNode[clean] || this.detailInFlight.has(clean)) {
      return;
    }
    const gen = this.generation;
    const run = this.adapter
      .readLinkDetail(clean)
      .then((detail) => {
        if (gen !== this.generation || !detail) return;
        this.commit({
          ...this.snapshot,
          detailsByNode: {
            ...this.snapshot.detailsByNode,
            [clean]: detail,
          },
        });
      })
      .catch(() => {})
      .finally(() => {
        if (this.detailInFlight.get(clean) === run) {
          this.detailInFlight.delete(clean);
        }
      });
    this.detailInFlight.set(clean, run);
  }

  refreshNow(): void {
    this.attachInvalidation();
    this.failed = false;
    this.needsOpenRefresh = false;
    this.refresh();
  }

  private handleInvalidation(authorityChanged = false): void {
    this.failed = false;
    this.detailInFlight.clear();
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
        localNode: null,
        ownerName: null,
        fingerprint: null,
        localNexusVersion: null,
        links: EMPTY_LINKS,
        invites: EMPTY_INVITES,
        detailsByNode: EMPTY_DETAILS,
        error: null,
        observedAt: null,
      });
    }
    this.refresh(authorityChanged);
  }

  private refresh(clearOnUnavailable = false): void {
    const gen = ++this.generation;
    this.detailInFlight.clear();
    if (this.snapshot.status === "idle") {
      this.commit({
        ...this.snapshot,
        status: "loading",
        error: null,
      });
    }
    const run = this.adapter
      .readLinksAndInvites()
      .then((result) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = false;
        if (!result) {
          if (this.snapshot.status === "ready" && !clearOnUnavailable) return;
          this.commit({
            status: "unavailable",
            localNode: null,
            ownerName: null,
            fingerprint: null,
            localNexusVersion: null,
            links: EMPTY_LINKS,
            invites: EMPTY_INVITES,
            detailsByNode: EMPTY_DETAILS,
            error: null,
            observedAt: null,
          });
          return;
        }
        this.commit({
          status: "ready",
          localNode: result.localNode,
          ownerName: result.ownerName,
          fingerprint: result.fingerprint,
          localNexusVersion: result.localNexusVersion,
          links: result.links,
          invites: result.invites,
          detailsByNode: EMPTY_DETAILS,
          error: null,
          observedAt: Date.now(),
        });
      })
      .catch((error) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        const message = formatPeerLinkError(error);
        if (this.snapshot.status === "ready") {
          this.commit({
            ...this.snapshot,
            error: message,
          });
          return;
        }
        this.commit({
          status: "unavailable",
          localNode: null,
          ownerName: null,
          fingerprint: null,
          localNexusVersion: null,
          links: EMPTY_LINKS,
          invites: EMPTY_INVITES,
          detailsByNode: EMPTY_DETAILS,
          error: message,
          observedAt: null,
        });
      });
    this.inFlight = run;
  }

  private commit(next: Omit<PeerLinksStoreSnapshot, "revision">): void {
    this.snapshot = {
      ...next,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, PeerLinksStore>();

export function getPeerLinksStore(ui: NexusUi): PeerLinksStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new PeerLinksStore(createLegacyPeerLinksAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setPeerLinksStoreForTest(
  ui: NexusUi,
  store: PeerLinksStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function usePeerLinksFact(
  ui: NexusUi,
  options?: { enabled?: boolean; detailNode?: string | null },
): PeerLinksStoreSnapshot {
  const enabled = options?.enabled !== false;
  const detailNode = options?.detailNode?.trim() || null;
  const store = useMemo(() => getPeerLinksStore(ui), [ui]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => INITIAL_SNAPSHOT,
  );

  useEffect(() => {
    if (!enabled) return;
    store.ensureLoaded();
  }, [store, enabled]);

  useEffect(() => {
    if (!enabled || !detailNode) return;
    store.ensureDetailLoaded(detailNode);
  }, [store, enabled, detailNode]);

  return snapshot;
}

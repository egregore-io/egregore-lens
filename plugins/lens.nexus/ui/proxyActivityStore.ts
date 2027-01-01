/**
 * Per-kind store for Gateway proxy request activity and routing policy.
 *
 * Backed by one named legacy adapter (`createLegacyProxyActivityAdapter`) over
 * `admin_proxy_activity` and `admin_proxy_policy`. Shared across mounted views
 * via `WeakMap<NexusUi, ProxyActivityStore>`. Reopen refreshes stale
 * measurements while keeping previous values standing until the new response
 * arrives; invalidated on `sourceEpoch` / explicit change events — zero timers.
 *
 * Bridge seam: replace `createLegacyProxyActivityAdapter` once the local
 * Nexus -> Lens bridge streams proxy activity and routing policy events.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { NexusUi } from "./runtime";

export const PROXY_ACTIVITY_CHANGED = "lens:nexus-proxy-activity-changed";

export type ProxyActivityPoint = Readonly<{
  start: string;
  count: number;
  errors: number;
}>;

export type ProxyActivityRoute = Readonly<{
  sessionId: string | null;
  agentId: string | null;
  agentName: string | null;
  harness: string | null;
  accountRef: string | null;
  active: boolean;
  witnessed: boolean;
  startedAt: string | null;
  lastRequestAt: string | null;
  requestCount: number;
  errorCount: number;
}>;

export type ProxyActivityReport = Readonly<{
  available: true;
  windowHours: number | null;
  bucket: string | null;
  start: string | null;
  end: string | null;
  proxyStatus: "active" | "configured" | "not_configured";
  requestsTotal: number;
  errorsTotal: number;
  points: readonly ProxyActivityPoint[];
  routes: readonly ProxyActivityRoute[];
}>;

export type ProxyPolicyRule = Readonly<{
  id: string;
  title: string;
  summary: string | null;
  readOnly: boolean;
}>;

export type ProxyPolicyReport = Readonly<{
  available: true;
  mode: string;
  fallbackMode: string | null;
  proxyConfigured: boolean;
  configuredProtocols: readonly string[];
  accountRouting: Readonly<{
    mode: string | null;
    summary: string | null;
    immutablePerSession?: boolean;
  }> | null;
  secretRedaction: Readonly<{
    enabled: boolean;
    bodyFreeTelemetry: boolean;
  }>;
  rules: readonly ProxyPolicyRule[];
}>;

export type ProxyActivityReadResult = Readonly<{
  activity: ProxyActivityReport | null;
  policy: ProxyPolicyReport | null;
  readFailed?: boolean;
}>;

export type ProxyActivityAdapter = Readonly<{
  readProxyActivity: () => Promise<ProxyActivityReadResult>;
  subscribeInvalidation: (listener: () => void) => () => void;
}>;

export type ProxyActivityStoreSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  activity: ProxyActivityReport | null;
  policy: ProxyPolicyReport | null;
  observedAt: number | null;
  revision: number;
}>;

const INITIAL_SNAPSHOT: ProxyActivityStoreSnapshot = {
  status: "idle",
  activity: null,
  policy: null,
  observedAt: null,
  revision: 0,
};

function isActivityReport(value: unknown): value is ProxyActivityReport {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<ProxyActivityReport>;
  return (
    v.available === true &&
    typeof v.requestsTotal === "number" &&
    Array.isArray(v.points) &&
    Array.isArray(v.routes)
  );
}

function isPolicyReport(value: unknown): value is ProxyPolicyReport {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<ProxyPolicyReport>;
  return v.available === true && typeof v.mode === "string" && Array.isArray(v.rules);
}

/** The traffic reads go through Nexus discovery to the Gateway, also when
 * chats run over the bridge. In bridge mode there is a Gateway to ask only
 * while Nexus reports a local Gateway address; otherwise the Gateway must be
 * connected and not offline. */
export function canReadProxyActivity(snapshot: {
  gatewayOffline?: boolean;
  status?: {
    connected?: boolean;
    recordingMode?: string | null;
    localGatewayUrl?: string | null;
  } | null;
} | null | undefined): boolean {
  const status = snapshot?.status;
  if (!status) return false;
  if (status.recordingMode === "bridge") {
    const local = status.localGatewayUrl?.trim() ?? "";
    return local !== "" && local !== "bridge://local";
  }
  return status.connected === true && !snapshot?.gatewayOffline;
}

function proxyActivitySourceKey(ui: NexusUi): string {
  const snap = ui.store?.getSnapshot?.();
  return `${snap?.sourceEpoch ?? 0} ${canReadProxyActivity(snap)}`;
}

export function createLegacyProxyActivityAdapter(
  ui: NexusUi,
): ProxyActivityAdapter {
  return {
    async readProxyActivity(): Promise<ProxyActivityReadResult> {
      const invoke = ui.ctx?.backend?.invoke;
      const snap = ui.store?.getSnapshot?.();
      if (typeof invoke !== "function" || !canReadProxyActivity(snap)) {
        return { activity: null, policy: null, readFailed: false };
      }
      let readFailed = false;
      const [activityRaw, policyRaw] = await Promise.all([
        invoke<unknown>("admin_proxy_activity", {
          windowHours: 24,
          bucket: "30m",
        }).catch(() => {
          readFailed = true;
          return null;
        }),
        invoke<unknown>("admin_proxy_policy", {}).catch(() => {
          readFailed = true;
          return null;
        }),
      ]);
      return {
        activity: isActivityReport(activityRaw) ? activityRaw : null,
        policy: isPolicyReport(policyRaw) ? policyRaw : null,
        readFailed,
      };
    },
    subscribeInvalidation(listener: () => void) {
      const cleanups: Array<() => void> = [];
      if (typeof window !== "undefined") {
        window.addEventListener(PROXY_ACTIVITY_CHANGED, listener);
        cleanups.push(() =>
          window.removeEventListener(PROXY_ACTIVITY_CHANGED, listener),
        );
      }
      if (typeof ui.store?.subscribe === "function") {
        let lastSource = proxyActivitySourceKey(ui);
        cleanups.push(
          ui.store.subscribe(() => {
            const nextSource = proxyActivitySourceKey(ui);
            if (nextSource !== lastSource) {
              lastSource = nextSource;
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

export class ProxyActivityStore {
  private readonly adapter: ProxyActivityAdapter;
  private snapshot: ProxyActivityStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private failed = false;
  private needsOpenRefresh = false;
  private generation = 0;
  private unsubscribeInvalidation: (() => void) | null = null;

  constructor(adapter: ProxyActivityAdapter) {
    this.adapter = adapter;
  }

  getSnapshot = (): ProxyActivityStoreSnapshot => this.snapshot;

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

  private handleInvalidation(): void {
    this.failed = false;
    if (this.listeners.size === 0) {
      this.generation += 1;
      this.inFlight = null;
      this.needsOpenRefresh = true;
      return;
    }
    this.needsOpenRefresh = false;
    this.refresh();
  }

  private refresh(): void {
    const gen = ++this.generation;
    if (this.snapshot.status === "idle") {
      this.commit({
        status: "loading",
        activity: this.snapshot.activity,
        policy: this.snapshot.policy,
        observedAt: this.snapshot.observedAt,
      });
    }
    const run = this.adapter
      .readProxyActivity()
      .then((result) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = Boolean(result.readFailed);
        if (!result.activity && !result.policy) {
          if (this.snapshot.status === "ready") return;
          this.commit({
            status: "unavailable",
            activity: null,
            policy: null,
            observedAt: null,
          });
          return;
        }
        this.commit({
          status: "ready",
          activity: result.activity,
          policy: result.policy,
          observedAt: Date.now(),
        });
      })
      .catch(() => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        if (this.snapshot.status === "ready") return;
        this.commit({
          status: "unavailable",
          activity: null,
          policy: null,
          observedAt: null,
        });
      });
    this.inFlight = run;
  }

  private commit(
    next: Pick<
      ProxyActivityStoreSnapshot,
      "status" | "activity" | "policy" | "observedAt"
    >,
  ): void {
    this.snapshot = {
      status: next.status,
      activity: next.activity,
      policy: next.policy,
      observedAt: next.observedAt,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, ProxyActivityStore>();

export function getProxyActivityStore(ui: NexusUi): ProxyActivityStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new ProxyActivityStore(createLegacyProxyActivityAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setProxyActivityStoreForTest(
  ui: NexusUi,
  store: ProxyActivityStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

export function useProxyActivityFact(
  ui: NexusUi,
  options?: { enabled?: boolean },
): ProxyActivityStoreSnapshot {
  const enabled = options?.enabled !== false;
  const store = useMemo(() => getProxyActivityStore(ui), [ui]);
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

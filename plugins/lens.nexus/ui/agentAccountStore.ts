/**
 * Per-kind store for agent accounts and allowance windows, keyed by agent ID.
 *
 * Shared across the Chat Header Card, Agent Brief, and Agent Page so multiple
 * mounted views for the same agent share ONE read and ONE state snapshot.
 * Filled by a single named adapter (`createLegacyAgentAccountAdapter`) over
 * today's Nexus manager API, renewed only by `ACCOUNTS_CHANGED` and
 * source-epoch events — never by opening/reopening a pane. A failed read
 * retries once on a subsequent open.
 *
 * Bridge seam: replace `createLegacyAgentAccountAdapter` once the
 * local Nexus -> Lens bridge streams account bindings and allowance windows.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  AgentAccountSummaryFact,
  SessionRunningAccountFact,
} from "./agentSessionFacts";
import { selectAgentAccountSummary } from "./agentSessionSelectors";
import { sameHarness } from "./accountSignIn";
import { isLivePresence, remoteNodeOf, type NexusRuntime } from "./model";
import {
  ACCOUNTS_CHANGED,
  createNexusManagerClient,
  type AccountView,
} from "./nexusManagerApi";
import type { NexusUi } from "./runtime";

export type AgentAccountsReadResult = Readonly<{
  providerAvailable: boolean;
  accounts: readonly AccountView[];
  canRemove?: boolean;
}>;

export type AgentAccountAdapter = Readonly<{
  readAccounts: () => Promise<AgentAccountsReadResult>;
  attachAccount?: (agentId: string, accountId: string) => Promise<void>;
  subscribeInvalidation: (listener: () => void) => () => void;
  subscribeAuthorityTransition?: (listener: (replacing: boolean) => void) => () => void;
  isReplacingAuthority?: () => boolean;
}>;

export type AgentAccountStoreSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  accounts: readonly AccountView[];
  canRemove?: boolean;
  observedAt?: number | null;
  revision: number;
}>;

const EMPTY_ACCOUNTS: readonly AccountView[] = [];

const INITIAL_SNAPSHOT: AgentAccountStoreSnapshot = {
  status: "idle",
  accounts: EMPTY_ACCOUNTS,
  observedAt: null,
  revision: 0,
};

const UNKNOWN_LOGIN_SENTINELS = new Set(["unknown-login", "unknown"]);
const HOST_OWN_LOGIN_SENTINELS = new Set([
  "host_default",
  "host-default",
  "this computer's login",
]);
const OPAQUE_ACCOUNT_ID_RE = /^(acc|acct|agt|id|usr|org|sub)_[A-Za-z0-9_-]{6,}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isOpaqueAccountId(value: string): boolean {
  const trimmed = value.trim();
  return OPAQUE_ACCOUNT_ID_RE.test(trimmed) || UUID_RE.test(trimmed);
}

function readableLabel(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  if (UNKNOWN_LOGIN_SENTINELS.has(trimmed.toLowerCase())) return null;
  if (isOpaqueAccountId(trimmed)) return null;
  return trimmed;
}

type ObservedLoginClassification =
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "host_own" }>
  | Readonly<{ kind: "named"; observed: string }>;

function classifyObservedLogin(
  raw: string | null | undefined,
): ObservedLoginClassification {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { kind: "unknown" };
  const lowered = trimmed.toLowerCase();
  if (UNKNOWN_LOGIN_SENTINELS.has(lowered)) return { kind: "unknown" };
  if (HOST_OWN_LOGIN_SENTINELS.has(lowered)) return { kind: "host_own" };
  if (isOpaqueAccountId(trimmed)) return { kind: "unknown" };
  return { kind: "named", observed: trimmed };
}

function uniqueMatch<T>(items: readonly T[]): T | null {
  return items.length === 1 ? (items[0] ?? null) : null;
}

function pickAllowancePercentLeft(account: AccountView | null): number | null {
  if (!account || account.usage.stale) return null;
  const percents = account.usage.windows
    .map((w) => w.percentLeft)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (percents.length === 0) return null;
  return Math.max(0, Math.min(100, Math.round(Math.min(...percents))));
}

/**
 * Named legacy adapter over today's `createNexusManagerClient`.
 * One instance per `NexusUi` store; renewed by `ACCOUNTS_CHANGED` and
 * `NexusStore` sourceEpoch changes.
 */
export function createLegacyAgentAccountAdapter(ui: NexusUi): AgentAccountAdapter {
  const client = ui.ctx?.backend ? createNexusManagerClient(ui.ctx.backend, { waitForLocalSource: () => typeof ui.waitForLocalAgentSource === "function" ? ui.waitForLocalAgentSource(null, null) : Promise.resolve("remote" as const) }) : null;
  return {
    async readAccounts() {
      if (!client) {
        return { providerAvailable: false, accounts: [] };
      }
      const response = await client.listAccounts();
      return {
        providerAvailable: Boolean(response.providerAvailable),
        accounts: Array.isArray(response.accounts) ? response.accounts : [],
        canRemove: response.canRemove === true,
      };
    },
    async attachAccount(agentId: string, accountId: string) {
      if (!client) throw new Error("Account management backend is unavailable");
      await client.attachIdentityAccount(agentId, accountId, true);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
      }
    },
    subscribeInvalidation(listener: () => void) {
      const cleanups: Array<() => void> = [];
      if (typeof window !== "undefined") {
        window.addEventListener(ACCOUNTS_CHANGED, listener);
        cleanups.push(() => window.removeEventListener(ACCOUNTS_CHANGED, listener));
      }
      if (typeof ui.bridgeAccounts?.subscribe === "function") {
        cleanups.push(ui.bridgeAccounts.subscribe(listener));
      }
      return () => {
        for (const off of cleanups) off();
      };
    },
    isReplacingAuthority() {
      return Boolean(ui.store?.replacingPublishedAuthority);
    },
    subscribeAuthorityTransition(listener: (replacing: boolean) => void) {
      if (typeof ui.store?.subscribe !== "function") return () => {};
      let lastEpoch = ui.store.getSnapshot?.().sourceEpoch;
      let lastReplacing = Boolean(ui.store.replacingPublishedAuthority);
      return ui.store.subscribe(() => {
        const nextEpoch = ui.store.getSnapshot?.().sourceEpoch;
        const nextReplacing = Boolean(ui.store.replacingPublishedAuthority);
        if (nextEpoch !== lastEpoch || nextReplacing !== lastReplacing) {
          lastEpoch = nextEpoch;
          lastReplacing = nextReplacing;
          listener(nextReplacing);
        }
      });
    },
  };
}

export class AgentAccountStore {
  private readonly adapter: AgentAccountAdapter;
  private snapshot: AgentAccountStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private failed = false;
  private needsOpenRefresh = false;
  private generation = 0;
  private unsubscribeInvalidation: (() => void) | null = null;
  private unsubscribeAuthority: (() => void) | null = null;

  constructor(adapter: AgentAccountAdapter) {
    this.adapter = adapter;
  }

  getSnapshot = (): AgentAccountStoreSnapshot => this.snapshot;

  /**
   * Stable reference to the ready accounts list (`EMPTY_ACCOUNTS` whenever
   * idle, loading, or unavailable) so consumers that only enrich a running
   * session from ready accounts never re-render on idle -> loading transitions.
   */
  getReadyAccounts = (): readonly AccountView[] =>
    this.snapshot.status === "ready" ? this.snapshot.accounts : EMPTY_ACCOUNTS;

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
    if (!this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation = this.adapter.subscribeInvalidation(() => {
        this.handleInvalidation();
      });
    }
    if (!this.unsubscribeAuthority && this.adapter.subscribeAuthorityTransition) {
      this.unsubscribeAuthority = this.adapter.subscribeAuthorityTransition((replacing) => {
        this.handleAuthorityTransition(replacing);
      });
    }
  }

  dispose(): void {
    if (this.unsubscribeInvalidation) {
      this.unsubscribeInvalidation();
      this.unsubscribeInvalidation = null;
    }
    if (this.unsubscribeAuthority) {
      this.unsubscribeAuthority();
      this.unsubscribeAuthority = null;
    }
    this.listeners.clear();
  }

  /**
   * Ensures account usage is fresh when the first viewer opens (keeping
   * previous readings standing until the new response arrives), while sharing
   * ONE read across all simultaneously mounted viewers. A failed read retries
   * once on a subsequent open. No timers.
   */
  ensureLoaded(): void {
    this.attachInvalidation();
    if (this.adapter.isReplacingAuthority?.()) {
      if (this.snapshot.accounts.length > 0 || this.snapshot.status !== "loading") {
        this.commit({ status: "loading", accounts: EMPTY_ACCOUNTS, observedAt: null });
      }
      return;
    }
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

  private handleAuthorityTransition(replacing: boolean): void {
    this.generation += 1;
    this.inFlight = null;
    this.failed = false;
    if (replacing) {
      this.needsOpenRefresh = this.listeners.size === 0;
      this.commit({
        status: this.listeners.size > 0 ? "loading" : "idle",
        accounts: EMPTY_ACCOUNTS,
        observedAt: null,
      });
      return;
    }
    if (this.listeners.size === 0) {
      this.needsOpenRefresh = true;
      this.commit({ status: "idle", accounts: EMPTY_ACCOUNTS, observedAt: null });
      return;
    }
    this.needsOpenRefresh = false;
    this.commit({ status: "loading", accounts: EMPTY_ACCOUNTS, observedAt: null });
    this.refresh();
  }

  private handleInvalidation(): void {
    if (this.adapter.isReplacingAuthority?.()) {
      this.handleAuthorityTransition(true);
      return;
    }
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
    const requestGen = ++this.generation;
    if (this.snapshot.status === "idle") {
      this.commit({
        status: "loading",
        accounts: this.snapshot.accounts,
        observedAt: this.snapshot.observedAt,
      });
    }
    const run = this.adapter
      .readAccounts()
      .then((result) => {
        if (requestGen !== this.generation) return;
        this.inFlight = null;
        this.failed = false;
        if (!result.providerAvailable) {
          this.commit({ status: "unavailable", accounts: [], observedAt: null });
          return;
        }
        this.commit({
          status: "ready",
          accounts: result.accounts,
          canRemove: result.canRemove === true,
          observedAt: Date.now(),
        });
      })
      .catch(() => {
        if (requestGen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        if (this.snapshot.status === "ready") return;
        this.commit({ status: "unavailable", accounts: [], observedAt: null });
      });
    this.inFlight = run;
  }

  async attachAccount(agentId: string, accountId: string): Promise<void> {
    if (!this.adapter.attachAccount) {
      throw new Error("Account attachment is unavailable");
    }
    await this.adapter.attachAccount(agentId, accountId);
  }

  private commit(
    next: Pick<AgentAccountStoreSnapshot, "status" | "accounts" | "canRemove" | "observedAt">,
  ): void {
    this.snapshot = {
      status: next.status,
      accounts: next.accounts,
      ...(next.canRemove !== undefined ? { canRemove: next.canRemove } : {}),
      observedAt: next.observedAt,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of [...this.listeners]) listener();
  }
}

const storesByUi = new WeakMap<NexusUi, AgentAccountStore>();

export function getAgentAccountStore(ui: NexusUi): AgentAccountStore {
  let store = storesByUi.get(ui);
  if (!store) {
    store = new AgentAccountStore(createLegacyAgentAccountAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function setAgentAccountStoreForTest(
  ui: NexusUi,
  store: AgentAccountStore | null,
): void {
  const prev = storesByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) storesByUi.set(ui, store);
  else storesByUi.delete(ui);
}

/**
 * Pure per-agent projection from the shared accounts store snapshot.
 */
export function selectAgentAccountFromStore(
  snapshot: AgentAccountStoreSnapshot,
  agentId: string | null | undefined,
  harness: string,
  stale: boolean,
): AgentAccountSummaryFact {
  const id = agentId?.trim() || null;
  if (!id) {
    return { status: "unavailable", accountLabel: null, windows: [], stale };
  }
  if (snapshot.status === "idle" || snapshot.status === "loading") {
    return { status: "loading", accountLabel: null, windows: [], stale };
  }
  if (snapshot.status === "unavailable") {
    return { status: "unavailable", accountLabel: null, windows: [], stale };
  }
  const matching = snapshot.accounts.filter(
    (account) => sameHarness(account.harness, harness) && account.status !== "archived",
  );
  const current = matching.find((account) =>
    account.attachedIdentities.some((identity) => identity.agentId === id),
  );
  return selectAgentAccountSummary({
    current,
    accounts: matching,
    stale,
  });
}

/**
 * Extracts the running session's reported sign-in name from one runtime row:
 * 1. When `accountLoginName` is present on the row (Nexus 0.3.4+), use ONLY
 *    `accountLoginName` — a `null` value stays unknown and NEVER falls back to
 *    `accountLoginHandle`.
 * 2. Only when `accountLoginName` is absent (older Nexus), fall back to
 *    `accountLoginHandle`.
 */
export function extractRuntimeObservedLogin(
  runtime: Pick<NexusRuntime, "accountLoginName" | "accountLoginHandle"> | null | undefined,
): string | null {
  if (!runtime) return null;
  if (
    Object.prototype.hasOwnProperty.call(runtime, "accountLoginName") &&
    runtime.accountLoginName !== undefined
  ) {
    return runtime.accountLoginName;
  }
  return runtime.accountLoginHandle ?? null;
}

/**
 * The number of the account that the last request of this process ran on, as Nexus saw it.
 * A reading from before the present start says nothing about it.
 */
export function selectRuntimeAccountId(runtime: Pick<NexusRuntime, "modelReport" | "startedAt"> | null | undefined): string | null {
  const field = (value: unknown, name: string): unknown =>
    value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
  const telemetry = field(runtime?.modelReport, "telemetry");
  for (const kind of ["usage", "quota"]) {
    const slot = field(telemetry, kind);
    const id = field(slot, "accountRef");
    const seen = field(field(field(slot, "observation"), "metadata"), "observedAt");
    if (typeof id !== "string" || !isOpaqueAccountId(id)) continue;
    if (typeof seen === "number" && typeof runtime?.startedAt === "number" && seen < runtime.startedAt) continue;
    return id.trim();
  }
  return null;
}

/**
 * Pure projection of the account a running session actually runs on.
 *
 * Reads `accountLoginName` when present (never falling back on `null`), and
 * `accountLoginHandle` only when `accountLoginName` is absent:
 * - Never displays an opaque ID or `"unknown-login"`.
 * - Never shows the assigned/next-start account as if it were running.
 * - Shows `"host_own"` ("This computer's login") ONLY when Nexus explicitly reports it.
 * - Matches against the shared `AgentAccountStore` (local sessions only) to
 *   resolve the friendly account name, allowance window, and any differing
 *   `nextStartName`.
 */
export function selectSessionRunningAccount(input: {
  runtime: NexusRuntime | null | undefined;
  agentId: string | null | undefined;
  harness: string;
  remote: boolean;
  node?: string | null;
  offline: boolean;
  stale: boolean;
  accountsSnapshot: AgentAccountStoreSnapshot;
}): SessionRunningAccountFact {
  const { runtime, agentId, harness, remote, node, offline, stale, accountsSnapshot } = input;
  if (offline) {
    return { kind: "unknown", runningName: null, percentLeft: null, nextStartName: null };
  }

  const runtimeLiveForRemote =
    !remote ||
    Boolean(
      runtime &&
        runtime.active === true &&
        runtime.stoppedAt == null &&
        isLivePresence(runtime.presence) &&
        node &&
        remoteNodeOf(runtime) === remoteNodeOf({ node }),
    );
  const rawLogin =
    runtime && runtime.stoppedAt == null && runtimeLiveForRemote
      ? extractRuntimeObservedLogin(runtime)
      : null;

  const classified = classifyObservedLogin(rawLogin);

  // Remote sessions never look up local accounts on this computer.
  if (remote) {
    if (classified.kind === "named") {
      return {
        kind: "named",
        runningName: classified.observed,
        percentLeft: null,
        nextStartName: null,
      };
    }
    return {
      kind: classified.kind,
      runningName: null,
      percentLeft: null,
      nextStartName: null,
    };
  }

  const id = agentId?.trim() || null;
  const roster =
    accountsSnapshot.status === "ready"
      ? accountsSnapshot.accounts.filter(
          (account) => account.status !== "archived" && sameHarness(account.harness, harness),
        )
      : [];
  const bound = id
    ? uniqueMatch(
        roster.filter((account) =>
          account.attachedIdentities.some((identity) => identity.agentId === id),
        ),
      )
    : null;
  const boundName = readableLabel(bound?.label);

  if (classified.kind === "named") {
    const observedLower = classified.observed.toLowerCase();
    const matched = uniqueMatch(
      roster.filter(
        (account) =>
          account.expectedHandle?.trim().toLowerCase() === observedLower ||
          account.label.trim().toLowerCase() === observedLower,
      ),
    );
    if (matched) {
      const displayName = readableLabel(matched.label) ?? classified.observed;
      const percentLeft = !stale ? pickAllowancePercentLeft(matched) : null;
      const nextStartName = bound && bound.id !== matched.id ? boundName : null;
      return {
        kind: "named",
        runningName: displayName,
        percentLeft,
        nextStartName,
      };
    }
    const boundMatchesObserved =
      bound != null &&
      (bound.expectedHandle?.trim().toLowerCase() === observedLower ||
        bound.label.trim().toLowerCase() === observedLower);
    return {
      kind: "named",
      runningName: classified.observed,
      percentLeft: null,
      nextStartName: bound && !boundMatchesObserved ? boundName : null,
    };
  }

  if (classified.kind === "host_own") {
    const hostAccount = uniqueMatch(
      roster.filter((account) => account.profileMode === "host_default"),
    );
    const percentLeft = !stale ? pickAllowancePercentLeft(hostAccount) : null;
    const nextStartName =
      bound && bound.profileMode !== "host_default" ? boundName : null;
    return {
      kind: "host_own",
      runningName: null,
      percentLeft,
      nextStartName,
    };
  }

  // Nexus gave no name, but the number of the account that was used: the list knows its name.
  const usedId = rawLogin && isOpaqueAccountId(rawLogin) ? rawLogin.trim() : runtime?.stoppedAt == null ? selectRuntimeAccountId(runtime) : null;
  const used = usedId ? uniqueMatch(roster.filter((account) => account.id === usedId)) : null;
  const usedName = readableLabel(used?.label) ?? readableLabel(used?.expectedHandle);
  if (used && usedName) {
    return {
      kind: "named",
      runningName: usedName,
      percentLeft: !stale ? pickAllowancePercentLeft(used) : null,
      nextStartName: bound && bound.id !== used.id ? boundName : null,
    };
  }

  // Unknown running login: NEVER pretend `bound` is running; show `nextStartName` below if assigned.
  return {
    kind: "unknown",
    runningName: null,
    percentLeft: null,
    nextStartName: boundName,
  };
}

export type AgentAccountDetailFact = Readonly<{
  summary: AgentAccountSummaryFact;
  current: AccountView | null;
  accounts: readonly AccountView[];
}>;

export function useAgentAccountDetail(
  ui: NexusUi,
  agentId: string | null | undefined,
  harness: string,
  options?: { remote?: boolean; stale?: boolean },
): AgentAccountDetailFact {
  const scopedAgentId = !options?.remote ? agentId?.trim() || null : null;
  const store = useMemo(() => getAgentAccountStore(ui), [ui]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => INITIAL_SNAPSHOT,
  );

  useEffect(() => {
    if (!scopedAgentId) return;
    store.ensureLoaded();
  }, [store, scopedAgentId]);

  const stale = Boolean(options?.stale);
  return useMemo(() => {
    const summary = selectAgentAccountFromStore(snapshot, scopedAgentId, harness, stale);
    if (!scopedAgentId || snapshot.status !== "ready") {
      return { summary, current: null, accounts: [] };
    }
    const matching = snapshot.accounts.filter(
      (account) => sameHarness(account.harness, harness) && account.status !== "archived",
    );
    const current =
      matching.find((account) =>
        account.attachedIdentities.some((identity) => identity.agentId === scopedAgentId),
      ) ?? null;
    return { summary, current, accounts: matching };
  }, [snapshot, scopedAgentId, harness, stale]);
}

export function useAgentAccountsFact(
  ui: NexusUi,
  options?: { enabled?: boolean },
): AgentAccountStoreSnapshot {
  const enabled = options?.enabled !== false;
  const store = useMemo(() => getAgentAccountStore(ui), [ui]);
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

export function useAgentAccountFact(
  ui: NexusUi,
  agentId: string | null | undefined,
  harness: string,
  options?: { remote?: boolean; stale?: boolean },
): AgentAccountSummaryFact {
  return useAgentAccountDetail(ui, agentId, harness, options).summary;
}

export function useSessionRunningAccountFact(
  ui: NexusUi,
  runtime: NexusRuntime | null | undefined,
  agentId: string | null | undefined,
  harness: string,
  options?: { remote?: boolean; node?: string | null; offline?: boolean; stale?: boolean },
): SessionRunningAccountFact {
  const remote = Boolean(options?.remote);
  const offline = Boolean(options?.offline);
  const stale = Boolean(options?.stale);
  const scopedAgentId = !remote ? agentId?.trim() || null : null;
  const store = useMemo(() => getAgentAccountStore(ui), [ui]);
  const readyAccounts = useSyncExternalStore(
    store.subscribe,
    store.getReadyAccounts,
    () => EMPTY_ACCOUNTS,
  );

  useEffect(() => {
    if (!scopedAgentId || offline) return;
    store.ensureLoaded();
  }, [store, scopedAgentId, offline]);

  return useMemo(
    () =>
      selectSessionRunningAccount({
        runtime,
        agentId: scopedAgentId,
        harness,
        remote,
        node: options?.node,
        offline,
        stale,
        accountsSnapshot:
          readyAccounts === EMPTY_ACCOUNTS
            ? INITIAL_SNAPSHOT
            : { status: "ready", accounts: readyAccounts, revision: 1 },
      }),
    [runtime, scopedAgentId, harness, remote, options?.node, offline, stale, readyAccounts],
  );
}

export async function attachAgentAccountCommand(
  ui: NexusUi,
  agentId: string,
  accountId: string,
): Promise<void> {
  const store = getAgentAccountStore(ui);
  await store.attachAccount(agentId, accountId);
}

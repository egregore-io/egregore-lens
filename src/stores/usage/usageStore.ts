import {
  parseActiveProviderAgentsResult,
  type ActiveProviderAgentsResult,
  type KeyProvider,
  type OAuthProvider,
  type ResetOutcome,
  type UsageDashboard,
  type UsageProvider,
  type UsageTransport,
} from "@/runtime/types/usage";

type View = UsageDashboard & { loading: boolean; error: string | null; readFailed: boolean };

export class UsageStore {
  private view: View = { accounts: [], warn: 40, alert: 15, loading: true, error: null, readFailed: false };
  private readonly listeners = new Set<() => void>();
  private pending: Promise<void> | null = null;
  private changes: Promise<void> = Promise.resolve();
  private revision = 0;
  private users = 0;
  private readonly redemptions = new Map<number, Promise<ResetOutcome>>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly api: UsageTransport | null) {}
  snapshot = () => this.view;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  private publish(changes: Partial<View>) {
    this.view = { ...this.view, ...changes };
    for (const notify of this.listeners) notify();
  }

  mount = () => {
    if (++this.users === 1 && this.api) {
      const revision = this.revision;
      void this.api.dashboard()
        .then(data => {
          if (revision === this.revision) this.publish({ ...data, loading: false, error: null });
        })
        .catch(() => {})
        .finally(() => { if (this.users) void this.refresh(); });
      this.timer = setInterval(() => { void this.refresh(); }, 60_000);
    } else if (!this.api && this.view.loading) {
      this.publish({ error: "Usage monitoring is unavailable.", loading: false });
    }
    return () => { if (--this.users === 0) clearInterval(this.timer); };
  };

  refresh = (): Promise<void> => {
    if (this.pending) return this.pending;
    if (!this.api) return Promise.resolve();
    const revision = this.revision;
    this.pending = this.api.refresh()
      .then(data => {
        if (revision === this.revision) this.publish({ ...data, loading: false, error: null, readFailed: false });
      })
      .catch(() => {
        // A settings write cannot make a failed read current. Keep freshness
        // independent of settings errors and preserve the authentic readings.
        this.publish({ readFailed: true, ...(revision === this.revision
          ? { error: "Usage check unavailable.", loading: false } : {}) });
      })
      .finally(() => { this.pending = null; });
    return this.pending;
  };

  private update(change: (api: UsageTransport) => Promise<UsageDashboard>) {
    if (!this.api) return Promise.reject(new Error("Usage monitoring is unavailable."));
    const api = this.api;
    this.revision++;
    const result = this.changes.then(async () => {
      try {
        const data = await change(api);
        this.revision++;
        this.publish({ ...data, loading: false, error: null });
      } catch {
        this.publish({ error: "Could not save usage settings." });
        throw new Error("Could not save usage settings.");
      }
    });
    this.changes = result.catch(() => {});
    return result;
  }

  setEnabled = (provider: UsageProvider, enabled: boolean, slot = 1) =>
    this.update(api => api.setEnabled(provider, enabled, slot));
  setThresholds = (warn: number, alert: number) =>
    this.update(api => api.setThresholds(warn, alert));
  addAccount = async (provider: UsageProvider) => {
    let slot: number;
    await this.update(async api => {
      const result = await api.addAccount(provider);
      slot = result.slot;
      return result.dashboard;
    });
    return slot!;
  };
  removeAccount = async (provider: UsageProvider, slot: number, confirmedVersion: string | null) => {
    const changedMessage = "Account changed. Confirm removal again.";
    let changed = false;
    await this.update(async api => {
      try {
        return await api.removeAccount(provider, slot, confirmedVersion);
      } catch (error) {
        const message = error instanceof Error ? error.message : error;
        if (typeof message !== "string" || !message.includes(changedMessage)) throw error;
        // Refresh the replacement's display before offering another confirmation.
        changed = true;
        return api.dashboard();
      }
    });
    if (changed) throw new Error(changedMessage);
  };
  renameAccount = async (provider: UsageProvider, slot: number, label: string | null) => {
    await this.update(api => {
      if (typeof api.renameAccount !== "function") {
        throw new Error("Account renaming is unavailable.");
      }
      return api.renameAccount(provider, slot, label);
    });
  };
  private async requestFirstReading() {
    // An earlier in-flight check may have started before this login existed.
    if (this.pending) await this.pending;
    await this.refresh();
  }

  connectKey = async (provider: KeyProvider, slot: number, key: string) => {
    await this.update(api => api.connectKey(provider, slot, key));
    void this.requestFirstReading();
  };

  beginSignIn = async (provider: OAuthProvider, slot: number) => {
    if (!this.api) throw new Error("Sign-in unavailable.");
    const result = await this.api.beginSignIn(provider, slot);
    if (result.status === "complete") {
      await this.update(api => api.dashboard());
      void this.requestFirstReading();
    }
    return result;
  };
  completeSignIn = async (provider: OAuthProvider, slot: number, loginId: string) => {
    if (!this.api) throw new Error("Sign-in unavailable.");
    const result = await this.api.completeSignIn(provider, slot, loginId);
    if (result.status === "complete") {
      await this.update(api => api.dashboard());
      void this.requestFirstReading();
    }
    return result;
  };
  cancelSignIn = async (provider: OAuthProvider, slot: number, loginId: string) => {
    if (!this.api) throw new Error("Sign-in unavailable.");
    return this.api.cancelSignIn(provider, slot, loginId);
  };

  redeemReset = (slot: number, version: string, requestId: string): Promise<ResetOutcome> => {
    const account = () => this.view.accounts.find(a => a.provider === "codex" && a.slot === slot);
    const row = account();
    if (!this.api || this.view.readFailed || !row?.enabled || !row.connected || row.stale || row.auth_state !== "ok" || row.account_version !== version ||
        !row.reset_credits || (row.reset_credits.applicable_count ?? row.reset_credits.available_count) <= 0 ||
        row.reset_credits.available_count <= 0) {
      return Promise.resolve("refused");
    }
    // A second surface cannot initiate a concurrent spend for this same slot.
    if (this.redemptions.has(slot)) return Promise.resolve("refused");
    const revision = ++this.revision;
    const operation = this.api.redeemReset(slot, version, requestId).then(result => {
      if (revision === this.revision && account()?.account_version === version) {
        this.revision++;
        this.publish({...result.dashboard, loading: false, error: null});
      }
      return result.outcome;
    }).finally(() => { this.redemptions.delete(slot); });
    this.redemptions.set(slot, operation);
    return operation;
  };

  listActiveAgents = async (provider: string): Promise<ActiveProviderAgentsResult> => {
    if (!this.api || typeof this.api.listActiveAgents !== "function") {
      return { status: "unavailable", reason: "port_unavailable", agents: [] };
    }
    try {
      const result = await this.api.listActiveAgents(provider);
      return parseActiveProviderAgentsResult(result);
    } catch {
      return { status: "unavailable", reason: "request_failed", agents: [] };
    }
  };
}

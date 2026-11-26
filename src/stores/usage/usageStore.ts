import type { NativeUsageProvider, UsageDashboard, UsageProvider, UsageTransport } from "@/runtime/types/usage";

type View = UsageDashboard & { loading: boolean; error: string | null };

export class UsageStore {
  private view: View = { accounts: [], warn: 40, alert: 15, loading: true, error: null };
  private readonly listeners = new Set<() => void>();
  private pending: Promise<void> | null = null;
  private changes: Promise<void> = Promise.resolve();
  private revision = 0;
  private resetId: string | null = null;
  private resetting = false;
  private users = 0;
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
        if (revision === this.revision) this.publish({ ...data, loading: false, error: null });
      })
      .catch(() => { if (revision === this.revision) this.publish({ error: "Usage check unavailable.", loading: false }); })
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
  addProfile = (provider: NativeUsageProvider) => this.update(api => api.addProfile(provider));
  removeProfile = (provider: NativeUsageProvider, slot: number) =>
    this.update(api => api.removeProfile(provider, slot));

  resetCodex = async () => {
    if (!this.api || this.resetting) throw new Error("Reset unavailable.");
    this.resetId ??= crypto.randomUUID();
    this.resetting = true;
    try {
      const outcome = await this.api.redeem(this.resetId);
      this.resetId = null;
      this.revision++;
      await this.api.dashboard().then(data => this.publish({ ...data, error: null }))
        .catch(() => this.publish({ error: "Refresh to see updated credit availability." }));
      return outcome;
    } finally {
      this.resetting = false;
    }
  };
}

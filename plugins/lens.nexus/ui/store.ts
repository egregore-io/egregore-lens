// The nexus data layer — PROJECTIONS over `ctx.backend.invoke`, never truth
// (the gateway/daemon is authoritative). No polling: reads happen on surface
// demand; live updates arrive via the observe stream (P1.5) and session
// events. Framework-free: React surfaces subscribe via `subscribe()`.

import type { PluginContext } from "./plugin-api";
import type {
  NexusMember,
  NexusRuntime,
  NexusStatus,
  NexusThread,
} from "./model";

export type NexusSnapshot = {
  status: NexusStatus | null;
  threads: readonly NexusThread[];
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  /** Load/refresh failures, keyed by read — surfaces render these LOUDLY. */
  errors: Readonly<Record<string, string>>;
  loading: boolean;
};

const EMPTY: NexusSnapshot = {
  status: null,
  threads: [],
  members: [],
  runtimes: [],
  errors: {},
  loading: false,
};

export class NexusStore {
  private snapshot: NexusSnapshot = EMPTY;
  private listeners = new Set<() => void>();

  constructor(private readonly ctx: PluginContext) {}

  getSnapshot = (): NexusSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private commit(patch: Partial<NexusSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** One refresh cycle: status first (gateway down = first-class state that
   * short-circuits the rest), then the reads in parallel. */
  async refresh(): Promise<void> {
    this.commit({ loading: true });
    let status: NexusStatus;
    try {
      status = await this.ctx.backend.invoke<NexusStatus>("status");
    } catch (error) {
      this.ctx.fail("nexus.status", error);
      this.commit({
        loading: false,
        status: {
          configured: false, connected: false, error: String(error),
        },
      });
      return;
    }
    if (!status.connected) {
      this.commit({ loading: false, status, errors: {} });
      return;
    }
    const errors: Record<string, string> = {};
    const [threads, members, runtimes] = await Promise.all([
      this.read<{ threads: NexusThread[] }>("threads", errors),
      this.read<{ members: NexusMember[] }>("members", errors),
      this.read<{ runtimes: NexusRuntime[] }>("runtimes", errors),
    ]);
    this.commit({
      loading: false,
      status,
      threads: threads?.threads ?? this.snapshot.threads,
      members: members?.members ?? this.snapshot.members,
      runtimes: runtimes?.runtimes ?? this.snapshot.runtimes,
      errors,
    });
  }

  async threadHistory(
    name: string,
    limit?: number,
  ): Promise<readonly { from: string; when: number; summary: string | null; body: string }[]> {
    const result = await this.ctx.backend.invoke<{
      entries: { from: string; when: number; summary: string | null; body: string }[];
    }>("thread_history", limit === undefined ? { name } : { name, limit });
    return result.entries;
  }

  private async read<T>(
    verb: string,
    errors: Record<string, string>,
  ): Promise<T | null> {
    try {
      return await this.ctx.backend.invoke<T>(verb);
    } catch (error) {
      errors[verb] = String(error);
      this.ctx.fail(`nexus.${verb}`, error);
      return null;
    }
  }
}

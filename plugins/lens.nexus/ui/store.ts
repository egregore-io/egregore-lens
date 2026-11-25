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
import { memberIdentity } from "./model";

export type NexusAvatar = {
  kind: "identicon";
  identity: string;
  seed: string;
};

export type NexusSnapshot = {
  status: NexusStatus | null;
  threads: readonly NexusThread[];
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  avatars: ReadonlyMap<string, NexusAvatar>;
  conversationRevisions: Readonly<Record<string, number>>;
  /** Load/refresh failures, keyed by read — surfaces render these LOUDLY. */
  errors: Readonly<Record<string, string>>;
  loading: boolean;
  /**
   * Advanced by this store in the very commit that publishes a different
   * source or authority: connected or not, the Gateway, write authority,
   * the local operator's name or project (and an operator identity change
   * noted by the owner). Never derived from renders: A, B and back to A are
   * two advances even if nothing paints in between. (Optional only so
   * hand-built snapshots stay valid; this store always sets it.)
   */
  sourceEpoch?: number;
  /** The source epoch whose own members read produced `members`, or null
   * when the current epoch has not read its roster (an older roster may
   * still be shown, but proves no author for this source). */
  rosterEpoch?: number | null;
};

const EMPTY: NexusSnapshot = {
  status: null,
  threads: [],
  members: [],
  runtimes: [],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
  sourceEpoch: 0,
  rosterEpoch: null,
};

/** What a source epoch is: connected or not, and to what, as whom. */
function sourceAuthorityKey(status: NexusStatus | null): string | null {
  if (status?.connected !== true || !status.gatewayUrl) return null;
  return JSON.stringify([
    status.gatewayUrl,
    status.writeAuthenticated === true,
    status.localOperatorName ?? null,
    status.localOperatorProject ?? null,
  ]);
}

export class NexusStore {
  private snapshot: NexusSnapshot = EMPTY;
  private listeners = new Set<() => void>();
  private refreshInFlight: Promise<void> | null = null;
  private fleetRevision = 0;
  private memberLivePatches = new Map<
    string,
    {
      revision: number;
      presence?: string;
      currentWork?: string | null;
    }
  >();

  constructor(private readonly ctx: PluginContext) {}

  getSnapshot = (): NexusSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private commit(
    patch: Partial<NexusSnapshot>,
    options: { rosterRead?: boolean } = {},
  ): void {
    let next = { ...this.snapshot, ...patch };
    if ("status" in patch) {
      const key = sourceAuthorityKey(patch.status ?? null);
      // A status already announced (its epoch already begun) is not a second change.
      if (key !== sourceAuthorityKey(this.snapshot.status) && key !== this.announcedAuthority) {
        next = { ...next, sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1, rosterEpoch: null };
      }
      this.announcedAuthority = undefined;
    }
    if (options.rosterRead) next = { ...next, rosterEpoch: next.sourceEpoch ?? 0 };
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  // The authority a returned status named, already given its own epoch but
  // not yet published (it is published with its roster).
  private announcedAuthority: string | null | undefined = undefined;

  /** A status that names another source or authority begins a new source
   * epoch at once, retiring the old authority's answers, while the status
   * itself waits to be published with its own roster. */
  private announceAuthority(status: NexusStatus): void {
    const key = sourceAuthorityKey(status);
    if (key === sourceAuthorityKey(this.snapshot.status) || key === this.announcedAuthority) return;
    this.announcedAuthority = key;
    this.snapshot = { ...this.snapshot, sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1, rosterEpoch: null };
    for (const listener of this.listeners) listener();
  }

  /** An operator identity change the owner knows of (sign-in as someone
   * else): a new source epoch, with no roster proved for it yet. */
  noteAuthorityChange(): void {
    this.snapshot = { ...this.snapshot, sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1, rosterEpoch: null };
    for (const listener of this.listeners) listener();
  }

  /** The generic bus lane: every subscribed reserved `sys.*` developer event
   * arrives here verbatim (bridged by the backend as `ctx.events.on("fleet")`);
   * this router keys on `kind`. Today: `agent_lifecycle` (sys.fleet.status) —
   * `status` patches the matching member's presence in place; `spawned`/
   * `removed` change the roster's shape, so they trigger ONE re-read —
   * event-driven, not polled. New kinds = new arms, the transport is done. */
  applyBusEvent(event: {
    kind?: string;
    lifecycle?: string;
    sessionId?: string;
    currentWork?: string | null;
    thread?: string;
    dm?: string;
    data?: { presence?: string };
  }): void {
    if (event.kind === "message") {
      const key = event.thread
        ? `thread:${event.thread}`
        : event.dm
          ? `dm:${event.dm}`
          : null;
      if (!key) return;
      this.commit({
        conversationRevisions: {
          ...this.snapshot.conversationRevisions,
          [key]: (this.snapshot.conversationRevisions[key] ?? 0) + 1,
        },
      });
      return;
    }
    if (event.kind !== "agent_lifecycle") return;
    // Presence-bearing transitions. `status` carries the new presence inline and is
    // patched in place below; the daemon's lifecycle transitions (`started`/`resume`
    // when a session revives, `stopped`/`offline` when it dies — e.g. the boot
    // presume-dead pass after a daemon restart) carry NO presence payload, so the
    // roster must be re-read. Ignoring them froze the rail on stale "offline" rows
    // after every daemon bounce (2026-07-11) while REST truth said online.
    if (
      event.lifecycle === "spawned" ||
      event.lifecycle === "removed" ||
      event.lifecycle === "started" ||
      event.lifecycle === "resume" ||
      event.lifecycle === "stopped" ||
      event.lifecycle === "offline" ||
      event.lifecycle === "rename" ||
      event.lifecycle === "resync"
    ) {
      void this.refresh();
      return;
    }
    if (event.lifecycle !== "status") return;
    const presence = event.data?.presence;
    const hasCurrentWork = Object.prototype.hasOwnProperty.call(
      event,
      "currentWork",
    );
    if (!event.sessionId || (typeof presence !== "string" && !hasCurrentWork)) {
      return;
    }
    const revision = ++this.fleetRevision;
    if (this.memberLivePatches.size >= 2048) this.memberLivePatches.clear();
    const previousPatch = this.memberLivePatches.get(event.sessionId);
    this.memberLivePatches.set(event.sessionId, {
      ...previousPatch,
      revision,
      ...(typeof presence === "string" ? { presence } : {}),
      ...(hasCurrentWork ? { currentWork: event.currentWork ?? null } : {}),
    });
    let changed = false;
    let matched = false;
    const members = this.snapshot.members.map((member) => {
      if (member.sessionId !== event.sessionId) {
        return member;
      }
      matched = true;
      const nextPresence =
        typeof presence === "string" ? presence : member.presence;
      const nextCurrentWork = hasCurrentWork
        ? (event.currentWork ?? null)
        : member.currentWork;
      if (
        member.presence === nextPresence &&
        member.currentWork === nextCurrentWork
      ) {
        return member;
      }
      changed = true;
      return {
        ...member,
        presence: nextPresence,
        currentWork: nextCurrentWork,
      };
    });
    if (!matched) {
      void this.refresh();
      return;
    }
    if (changed) this.commit({ members });
  }

  /** One refresh cycle: status first (gateway down = first-class state that
   * short-circuits the rest), then the reads in parallel. */
  refresh(): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const pending = this.refreshOnce();
    this.refreshInFlight = pending;
    const clear = () => {
      if (this.refreshInFlight === pending) this.refreshInFlight = null;
    };
    void pending.then(clear, clear);
    return pending;
  }

  private async refreshOnce(): Promise<void> {
    const fleetRevisionAtStart = this.fleetRevision;
    this.commit({ loading: true });
    let status: NexusStatus;
    try {
      status = await this.ctx.backend.invoke<NexusStatus>("status");
    } catch (error) {
      this.ctx.fail("nexus.status", error);
      this.commit({
        loading: false,
        status: {
          configured: false,
          connected: false,
          error: String(error),
        },
      });
      return;
    }
    if (!status.connected) {
      this.commit({ loading: false, status, errors: {} });
      return;
    }
    // A status that names another source or authority retires the old one at
    // once (a new source epoch), not after unrelated reads come back. The
    // status itself is still published only with its own roster.
    this.announceAuthority(status);
    // Every read below belongs to the authority this refresh started under; if
    // it is retired before they return, they prove no roster for the new one.
    const startedUnder = this.snapshot.sourceEpoch;
    // Bulk /runtimes has no live route (per-agent only) — sessions derive
    // from members (each member row IS an agent session lane).
    const errors: Record<string, string> = {};
    const [threads, members] = await Promise.all([
      this.read<{ threads: NexusThread[] }>("threads", errors),
      this.read<{ members: NexusMember[] }>("members", errors),
    ]);
    const stillCurrent = this.snapshot.sourceEpoch === startedUnder;
    const refreshedMembers = members?.members ?? this.snapshot.members;
    const reconciledMembers = refreshedMembers.map((member) => {
      const live = this.memberLivePatches.get(member.sessionId);
      if (!live || live.revision <= fleetRevisionAtStart) return member;
      return {
        ...member,
        ...(live.presence !== undefined ? { presence: live.presence } : {}),
        ...(Object.prototype.hasOwnProperty.call(live, "currentWork")
          ? { currentWork: live.currentWork ?? null }
          : {}),
      };
    });
    this.commit(
      {
        loading: false,
        status,
        threads: threads?.threads ?? this.snapshot.threads,
        members: reconciledMembers,
        avatars: buildAvatars(reconciledMembers),
        errors,
      },
      // Only this refresh's own members read, under the authority still
      // current, proves its roster: a retired completion proves nothing.
      { rosterRead: members !== null && stillCurrent },
    );
  }

  /** `expectedGatewayUrl`: a linked thread's captured Gateway. The backend
   * refuses the read unless it is exactly the Gateway it resolves to. */
  async threadHistory(
    name: string,
    limit?: number,
    expectedGatewayUrl?: string,
    opts?: { after?: number; before?: number },
  ): Promise<
    readonly {
      messageId?: string | null;
      from: string;
      when: number;
      summary: string | null;
      body: string;
      replies?: unknown;
      replyCount?: unknown;
      reply_count?: unknown;
      replyAuthors?: unknown;
      reply_authors?: unknown;
      repliers?: unknown;
      lastReplyAt?: unknown;
      last_reply_at?: unknown;
      lastAt?: unknown;
    }[]
  > {
    const result = await this.ctx.backend.invoke<{
      entries: {
        messageId?: string | null;
        from: string;
        when: number;
        summary: string | null;
        body: string;
        replies?: unknown;
        replyCount?: unknown;
        reply_count?: unknown;
        replyAuthors?: unknown;
        reply_authors?: unknown;
        repliers?: unknown;
        lastReplyAt?: unknown;
        last_reply_at?: unknown;
        lastAt?: unknown;
      }[];
    }>("thread_history", {
      name,
      ...(limit === undefined ? {} : { limit }),
      ...(expectedGatewayUrl === undefined ? {} : { expectedGatewayUrl }),
      ...(opts?.after === undefined ? {} : { after: opts.after }),
      ...(opts?.before === undefined ? {} : { before: opts.before }),
    });
    return result.entries;
  }

  /** Read-only lookup of Lens's persisted channel history copy (T-200). */
  async threadHistoryCached(
    name: string,
    limit?: number,
    expectedGatewayUrl?: string,
  ): Promise<
    readonly {
      messageId?: string | null;
      from: string;
      when: number;
      summary: string | null;
      body: string;
      replies?: unknown;
      replyCount?: unknown;
      reply_count?: unknown;
      replyAuthors?: unknown;
      reply_authors?: unknown;
      repliers?: unknown;
      lastReplyAt?: unknown;
      last_reply_at?: unknown;
      lastAt?: unknown;
    }[]
  > {
    const result = await this.ctx.backend.invoke<{
      entries: {
        messageId?: string | null;
        from: string;
        when: number;
        summary: string | null;
        body: string;
        replies?: unknown;
        replyCount?: unknown;
        reply_count?: unknown;
        replyAuthors?: unknown;
        reply_authors?: unknown;
        repliers?: unknown;
        lastReplyAt?: unknown;
        last_reply_at?: unknown;
        lastAt?: unknown;
      }[];
    }>("thread_history_cached", {
      name,
      ...(limit === undefined ? {} : { limit }),
      ...(expectedGatewayUrl === undefined ? {} : { expectedGatewayUrl }),
    });
    return result.entries ?? [];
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

function buildAvatars(
  members: readonly NexusMember[],
): ReadonlyMap<string, NexusAvatar> {
  const avatars = new Map<string, NexusAvatar>();
  for (const member of members) {
    const identity = memberIdentity(member);
    avatars.set(identity, {
      kind: "identicon",
      identity,
      seed: identity,
    });
  }
  return avatars;
}

export function avatarForMember(
  member: NexusMember,
  avatars: ReadonlyMap<string, NexusAvatar>,
): NexusAvatar {
  const identity = memberIdentity(member);
  return (
    avatars.get(identity) ?? {
      kind: "identicon",
      identity,
      seed: identity,
    }
  );
}

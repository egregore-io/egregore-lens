// The nexus data layer — PROJECTIONS over `ctx.backend.invoke`, never truth
// (the gateway/daemon is authoritative). No polling: reads happen on surface
// demand; live updates arrive via the observe stream (P1.5) and session
// events. Framework-free: React surfaces subscribe via `subscribe()`.

import type { PluginContext } from "./plugin-api";
import type {
  NexusMember,
  NexusRuntime,
  NexusStatus,
  NexusSubagent,
  NexusThread,
} from "./model";
import { memberIdentity } from "./model";
import { normalizeGatewayUrl } from "./runtimeSnapshotState";
import { normalizeNexusSubagents } from "@/ui/features/subagents";

export type NexusAvatar = {
  kind: "identicon";
  identity: string;
  seed: string;
};

export type NexusSnapshot = {
  status: NexusStatus | null;
  /** The proved viewer's last in-memory view during a scoped transport outage. */
  gatewayOffline?: boolean;
  /** True after a thrown non-transport status() invoke failure so runtime retries automatically (T-1082). */
  statusRetryPending?: boolean;
  threads: readonly NexusThread[];
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  /** True only when `runtimes` came from a fresh, un-truncated live fleet read. */
  runtimesAuthoritative?: boolean;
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

export type RecoveryProbe = {
  key: string;
  sessionId?: string;
  thread?: string;
  read: () => Promise<void>;
};

export type ChannelMembershipSource = Readonly<{
  gatewayUrl: string;
  sourceEpoch: number;
  threadId?: string;
}>;

export type DestructiveAgentConsent = Readonly<{
  gatewayUrl?: string | null;
  sourceEpoch?: number;
  rosterEpoch?: number | null;
  sourceGeneration?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
}>;

/**
 * True when the snapshot's connected authority has a current members roster
 * for its `sourceEpoch` (with no members read error). During an authority
 * handoff (`announceAuthority` / `noteAuthorityChange`), `sourceEpoch`
 * advances and `rosterEpoch` clears to `null` while previous status/members
 * remain visible — this returns false until the replacement authority's own
 * roster read completes. Hand-built test fixtures that omit both epoch fields
 * remain admitted.
 */
export function isRosterCurrentForAuthority(snapshot: NexusSnapshot): boolean {
  if (snapshot.gatewayOffline || snapshot.status?.connected !== true) return false;
  if (snapshot.errors.members !== undefined) return false;
  if (
    (snapshot.sourceEpoch !== undefined || snapshot.rosterEpoch !== undefined) &&
    snapshot.rosterEpoch !== (snapshot.sourceEpoch ?? 0)
  ) {
    return false;
  }
  return true;
}

/**
 * True when the snapshot's connected authority has a current threads list for
 * its `sourceEpoch` (with no threads read error). Separate from members so a
 * failed threads read never authorizes channel mutations from retained rows.
 */
export function isThreadsCurrentForAuthority(snapshot: NexusSnapshot): boolean {
  if (snapshot.gatewayOffline || snapshot.status?.connected !== true) return false;
  if (snapshot.errors.threads !== undefined) return false;
  if (
    (snapshot.sourceEpoch !== undefined || snapshot.rosterEpoch !== undefined) &&
    snapshot.rosterEpoch !== (snapshot.sourceEpoch ?? 0)
  ) {
    return false;
  }
  return true;
}

export function membershipThread(snapshot: NexusSnapshot, name: string, source: ChannelMembershipSource) {
  if (!snapshot.status?.connected || snapshot.status.gatewayUrl !== source.gatewayUrl ||
      (snapshot.sourceEpoch ?? 0) !== source.sourceEpoch || snapshot.rosterEpoch !== snapshot.sourceEpoch ||
      snapshot.errors.threads !== undefined) return undefined;
  const thread = snapshot.threads.find(candidate => candidate.name === name);
  if (!thread) return undefined;
  if (source.threadId !== undefined) {
    const currentId = thread.threadId?.trim() || "";
    if (!currentId || currentId !== source.threadId) return undefined;
  }
  return thread;
}

/** The Gateway's fleet read returns active runtimes only; this caps one refresh's rows. */
const MAX_RUNTIME_ROWS = 512;

const EMPTY: NexusSnapshot = {
  status: null,
  threads: [],
  members: [],
  runtimes: [],
  runtimesAuthoritative: false,
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
  sourceEpoch: 0,
  rosterEpoch: null,
};

function normalizedSourceGeneration(
  status: Pick<NexusStatus, "sourceGeneration"> | null | undefined,
): string {
  return status?.sourceGeneration?.trim() || "";
}

/** What a source epoch is: connected or not, to what, as whom, and under which backend sourceGeneration. */
function sourceAuthorityKey(status: NexusStatus | null): string | null {
  if (status?.connected !== true || !status.gatewayUrl) return null;
  return JSON.stringify([
    status.gatewayUrl,
    status.writeAuthenticated === true,
    status.agentLifecycleAuthorized === true,
    status.localOperatorName ?? null,
    status.localOperatorProject ?? null,
    normalizedSourceGeneration(status),
  ]);
}

function viewerAuthorityKeyFromStatus(status: NexusStatus | null): string | null {
  if (status?.connected !== true || !status.gatewayUrl) return null;
  return viewerAuthorityKey(
    status.gatewayUrl,
    status.writeAuthenticated === true,
    status.localOperatorName,
    status.localOperatorProject,
  );
}

export function viewerAuthorityKey(gateway: string, authenticated: boolean, name?: string | null, project?: string | null): string {
  return JSON.stringify([gateway, authenticated, name ?? null, project ?? null]);
}

type DeletedAgentTombstone = {
  gatewayUrl: string | null;
  agentId: string | null;
  sessionId: string | null;
  sessionIds: Set<string>;
};

export class NexusStore {
  private snapshot: NexusSnapshot = EMPTY;
  private listeners = new Set<() => void>();
  private offlineViewer: NexusStatus | null = null;
  private readonly recoveryProbes = new Map<string, RecoveryProbe>();
  private offlineReadEpoch: number | undefined;
  private recoveryFailureRevision = 0;
  private refreshInFlight: Promise<void> | null = null;
  private refreshFollowUp: {
    promise: Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  } | null = null;
  private refreshPending = false;
  private refreshCanQueuePending = false;
  private disposed = false;
  private refreshSeq = 0;
  private lastProvedRefresh: { seq: number; sourceEpoch: number | undefined; status: NexusStatus } | null = null;
  private fleetRevision = 0;
  private deletedAgentTombstones: DeletedAgentTombstone[] = [];
  private memberLivePatches = new Map<
    string,
    {
      revision: number;
      presence?: string;
      currentWork?: string | null;
    }
  >();
  private runtimeLivePatches = new Map<
    string,
    {
      revision: number;
      subagents: readonly NexusSubagent[];
    }
  >();

  constructor(private readonly ctx: PluginContext) {}

  dispose(): void {
    this.disposed = true;
    this.refreshPending = false;
    this.refreshCanQueuePending = false;
    this.refreshInFlight = null;
    const followUp = this.refreshFollowUp;
    this.refreshFollowUp = null;
    followUp?.resolve();
  }

  getSnapshot = (): NexusSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Immediately remove a deleted agent identity from the local snapshot and
   * tombstone its exact `(agentId, sessionId)` so a trailing refresh cannot
   * resurrect a stale ghost row before the Gateway reconcile tick runs.
   * Never matches by mutable display name alone.
   */
  retireDeletedAgent(target: {
    gatewayUrl?: string | null;
    agentId?: string | null;
    sessionId?: string | null;
  }): void {
    const agentId = target.agentId?.trim() || null;
    const sessionId = target.sessionId?.trim() || null;
    if (!agentId && !sessionId) return;
    const gatewayUrl =
      target.gatewayUrl === undefined
        ? (this.snapshot.status === null
            ? null
            : (this.snapshot.status.gatewayUrl?.trim() ?? ""))
        : (target.gatewayUrl === null ? null : target.gatewayUrl.trim());
    const existing = this.deletedAgentTombstones.find(
      (entry) =>
        entry.gatewayUrl === gatewayUrl &&
        entry.agentId === agentId &&
        (agentId !== null || entry.sessionId === sessionId),
    );
    if (existing) {
      if (sessionId) {
        existing.sessionId ??= sessionId;
        existing.sessionIds.add(sessionId);
      }
    } else {
      if (this.deletedAgentTombstones.length >= 512) {
        this.deletedAgentTombstones.shift();
      }
      this.deletedAgentTombstones.push({
        gatewayUrl,
        agentId,
        sessionId,
        sessionIds: new Set(sessionId ? [sessionId] : []),
      });
    }
    if (sessionId) {
      this.memberLivePatches.delete(sessionId);
      this.runtimeLivePatches.delete(sessionId);
    }
    if (this.snapshot.status === null) return;
    const activeGateway = this.snapshot.status.gatewayUrl?.trim() ?? "";
    if (gatewayUrl !== null && gatewayUrl !== activeGateway) return;
    const filteredMembers = this.snapshot.members.filter(
      (member) => !this.isMemberTombstoned(member, activeGateway),
    );
    if (filteredMembers.length === this.snapshot.members.length) return;
    const nextMembers = sameRows(
      this.snapshot.members,
      filteredMembers,
      memberRowKey,
    );
    this.commit({
      members: nextMembers,
      avatars: buildAvatars(nextMembers),
    });
  }

  hasDeletedAgentTombstone(target: {
    gatewayUrl?: string | null;
    agentId?: string | null;
    sessionId?: string | null;
  }): boolean {
    const agentId = target.agentId?.trim() || null;
    const sessionId = target.sessionId?.trim() || null;
    if (!agentId && !sessionId) return false;
    const gatewayUrl =
      target.gatewayUrl === undefined
        ? (this.snapshot.status === null
            ? null
            : (this.snapshot.status.gatewayUrl?.trim() ?? ""))
        : (target.gatewayUrl === null ? null : target.gatewayUrl.trim());
    return this.deletedAgentTombstones.some((tombstone) => {
      if (
        tombstone.gatewayUrl !== null &&
        gatewayUrl !== null &&
        tombstone.gatewayUrl !== gatewayUrl
      ) {
        return false;
      }
      if (agentId) {
        return tombstone.agentId === agentId;
      }
      return Boolean(
        sessionId &&
          (tombstone.sessionId === sessionId || tombstone.sessionIds.has(sessionId)),
      );
    });
  }

  private isMemberTombstoned(member: NexusMember, gatewayUrl: string): boolean {
    return this.deletedAgentTombstones.some((tombstone) =>
      matchesDeletedAgentTombstone(tombstone, gatewayUrl, member),
    );
  }

  private commit(
    patch: Partial<NexusSnapshot>,
    options: { rosterRead?: boolean } = {},
  ): void {
    if (this.disposed) return;
    let next = { ...this.snapshot, ...patch };
    if ("status" in patch) {
      const key = sourceAuthorityKey(patch.status ?? null);
      // A status already announced (its epoch already begun) is not a second change.
      if (key !== sourceAuthorityKey(this.snapshot.status) && key !== this.announcedAuthority) {
        next = { ...next, sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1, rosterEpoch: null };
      }
      if (
        !("conversationRevisions" in patch) &&
        normalizeGatewayUrl(patch.status?.gatewayUrl ?? "") !==
          normalizeGatewayUrl(this.snapshot.status?.gatewayUrl ?? "")
      ) {
        next = { ...next, conversationRevisions: {} };
      }
      this.announcedAuthority = undefined;
      this.announcedViewerAuthority = undefined;
    }
    if (options.rosterRead) next = { ...next, rosterEpoch: next.sourceEpoch ?? 0 };
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  // The authority a returned status named, already given its own epoch but
  // not yet published (it is published with its roster).
  private announcedAuthority: string | null | undefined = undefined;
  private announcedViewerAuthority: string | null | undefined = undefined;

  /** The status response retires a different viewer immediately, even before
   * the first roster publishes it. Only a genuinely cold store has no proof yet. */
  get cacheAuthority(): string | null | undefined {
    if (this.announcedAuthority !== undefined) return this.announcedViewerAuthority;
    if (!this.snapshot.status && !this.snapshot.sourceEpoch) return undefined;
    return viewerAuthorityKeyFromStatus(this.offlineViewer ?? this.snapshot.status);
  }

  /** A published viewer has been retired while the next status awaits its roster. */
  get replacingPublishedAuthority(): boolean {
    return this.snapshot.status !== null && this.announcedAuthority !== undefined;
  }

  /** Only a previously proved viewer can retain their view. The exact URL
   * must come from this read, and an obsolete request cannot start an outage. */
  reportGatewayFailure(error: unknown, gateway: string | null | undefined,
    epoch: number | undefined, probe?: RecoveryProbe): boolean {
    if (this.disposed) return false;
    if (!gateway || (epoch !== this.snapshot.sourceEpoch &&
        !(this.offlineViewer && epoch === this.offlineReadEpoch))) return false;
    if (isGatewayTransportFailure(error, gateway)) return this.holdOffline(gateway, String(error), probe);
    // These two diagnostics omit the URL. An exact queue/history request
    // still names its intended Gateway. Keep that read gated while status
    // confirms the source; a different viewer or ambiguous outage revokes it.
    const diagnostic = gatewayDiagnostic(error);
    if (!noHealthyGateway(diagnostic) && diagnostic !== "Gateway saved history unavailable: TransportError")
      return false;
    if (probe) {
      const alreadyHeld = this.offlineViewer !== null;
      if (this.holdOffline(gateway, diagnostic, probe)) {
        if (!alreadyHeld) void this.refresh();
        return true;
      }
    }
    if (this.snapshot.status?.connected && gateway === this.snapshot.status.gatewayUrl)
      void this.refresh();
    return false;
  }

  private holdOffline(gateway: string, error: string, probe?: RecoveryProbe): boolean {
    if (this.disposed) return false;
    const viewer = this.offlineViewer ?? this.snapshot.status;
    if (this.replacingPublishedAuthority || !viewer?.connected || !viewer.writeAuthenticated ||
        !viewer.localOperatorName || !viewer.localOperatorProject || viewer.gatewayUrl !== gateway) return false;
    if (!this.offlineViewer && this.snapshot.rosterEpoch !== this.snapshot.sourceEpoch) return false;
    if (probe) {
      this.recoveryProbes.set(probe.key, probe);
      this.recoveryFailureRevision++;
    }
    if (!this.offlineViewer) {
      this.offlineReadEpoch = this.snapshot.sourceEpoch;
      this.offlineViewer = viewer;
      this.commit({ gatewayOffline: true, loading: false, errors: {}, runtimesAuthoritative: false,
        status: { ...viewer, connected: false, writeAuthenticated: false, error } });
    }
    return true;
  }

  private revokeOfflineView(): void {
    if (this.disposed) return;
    this.offlineViewer = null;
    this.recoveryProbes.clear();
    this.offlineReadEpoch = undefined;
    this.commit({ gatewayOffline: false, status: { connected: false, configured: false, writeAuthenticated: false },
      members: [], threads: [], runtimes: [], runtimesAuthoritative: false, avatars: new Map(),
      conversationRevisions: {}, rosterEpoch: null, sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1 });
  }

  /** A status that names another source or authority begins a new source
   * epoch at once, retiring the old authority's answers, while the status
   * itself waits to be published with its own roster. */
  private announceAuthority(status: NexusStatus): void {
    if (this.disposed) return;
    const key = sourceAuthorityKey(status);
    if (this.offlineViewer) {
      if (key === sourceAuthorityKey(this.offlineViewer)) return;
      this.revokeOfflineView();
    }
    if (key === sourceAuthorityKey(this.snapshot.status) || key === this.announcedAuthority) return;
    this.announcedAuthority = key;
    this.announcedViewerAuthority = viewerAuthorityKeyFromStatus(status);
    this.snapshot = { ...this.snapshot, sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1, rosterEpoch: null };
    for (const listener of this.listeners) listener();
  }

  /** An operator identity change the owner knows of (sign-in as someone
   * else): a new source epoch, with no roster proved for it yet. */
  noteAuthorityChange(): void {
    if (this.disposed) return;
    // A refresh requested for the new Gateway/credentials must not join the
    // old authority's in-flight status or queue probe.
    this.refreshInFlight = null;
    this.refreshPending = false;
    this.refreshCanQueuePending = false;
    const followUp = this.refreshFollowUp;
    this.refreshFollowUp = null;
    followUp?.resolve();
    this.announcedAuthority = undefined;
    this.announcedViewerAuthority = undefined;
    if (this.offlineViewer) { this.revokeOfflineView(); return; }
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
    subagents?: unknown;
    thread?: string;
    dm?: string;
    from?: string;
    gatewayUrl?: string;
    state?: string;
    data?: { presence?: string; subagents?: unknown };
  }): void {
    if (this.disposed) return;
    if (event.kind === "gateway_connection") {
      // A dropped socket requests evidence; it cannot itself retire a viewer.
      // Ignore a delayed stream signal for a Gateway this view has left.
      if (event.state === "disconnected" && typeof event.gatewayUrl === "string" &&
          event.gatewayUrl && event.gatewayUrl === this.snapshot.status?.gatewayUrl)
        void this.refresh();
      return;
    }
    if (this.snapshot.gatewayOffline) return;
    if (typeof event.gatewayUrl === "string" && event.gatewayUrl.trim()) {
      const activeGateway = normalizeGatewayUrl(this.snapshot.status?.gatewayUrl ?? "");
      if (!activeGateway || normalizeGatewayUrl(event.gatewayUrl) !== activeGateway) {
        return;
      }
    }
    if (event.kind === "message") {
      if (event.thread === "ticket-updates") return;
      const dmPeer = event.dm
        ? event.from && event.from !== event.dm
          ? event.from
          : event.dm
        : null;
      const key = event.thread
        ? `thread:${event.thread}`
        : dmPeer
          ? `dm:${dmPeer}`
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
    const activeGateway = this.snapshot.status?.gatewayUrl?.trim() ?? "";
    if (
      event.sessionId &&
      this.deletedAgentTombstones.some(
        (tombstone) =>
          (tombstone.gatewayUrl === null ||
            tombstone.gatewayUrl === activeGateway) &&
          (tombstone.sessionId === event.sessionId ||
            tombstone.sessionIds.has(event.sessionId!)),
      )
    ) {
      return;
    }
    const presence = event.data?.presence;
    const hasCurrentWork = Object.prototype.hasOwnProperty.call(
      event,
      "currentWork",
    );
    const rawHasSubagents =
      Object.prototype.hasOwnProperty.call(event, "subagents") ||
      (event.data !== undefined && Object.prototype.hasOwnProperty.call(event.data, "subagents"));
    const rawSubagents =
      event.data !== undefined && Object.prototype.hasOwnProperty.call(event.data, "subagents")
        ? event.data.subagents
        : event.subagents;
    const nextSubagents = rawHasSubagents
      ? normalizeNexusSubagents(rawSubagents)
      : undefined;
    const hasSubagents = nextSubagents !== undefined;
    if (!event.sessionId || (typeof presence !== "string" && !hasCurrentWork && !hasSubagents)) {
      return;
    }
    const revision = ++this.fleetRevision;
    if (typeof presence === "string" || hasCurrentWork) {
      if (this.memberLivePatches.size >= 2048) this.memberLivePatches.clear();
      const previousPatch = this.memberLivePatches.get(event.sessionId);
      this.memberLivePatches.set(event.sessionId, {
        ...previousPatch,
        revision,
        ...(typeof presence === "string" ? { presence } : {}),
        ...(hasCurrentWork ? { currentWork: event.currentWork ?? null } : {}),
      });
    }
    if (hasSubagents) {
      if (this.runtimeLivePatches.size >= 2048) this.runtimeLivePatches.clear();
      this.runtimeLivePatches.set(event.sessionId, {
        revision,
        subagents: nextSubagents,
      });
    }
    let membersChanged = false;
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
      const resolvedSubagents = hasSubagents ? nextSubagents : member.subagents;
      if (
        member.presence === nextPresence &&
        member.currentWork === nextCurrentWork &&
        sameValue(member.subagents, resolvedSubagents) === member.subagents
      ) {
        return member;
      }
      membersChanged = true;
      return {
        ...member,
        presence: nextPresence,
        currentWork: nextCurrentWork,
        ...(hasSubagents ? { subagents: resolvedSubagents } : {}),
      };
    });
    let runtimesChanged = false;
    const runtimes = hasSubagents
      ? this.snapshot.runtimes.map((runtime) => {
          if (runtime.runtimeId !== event.sessionId) {
            return runtime;
          }
          if (sameValue(runtime.subagents, nextSubagents) === runtime.subagents) {
            return runtime;
          }
          runtimesChanged = true;
          return {
            ...runtime,
            subagents: nextSubagents,
          };
        })
      : this.snapshot.runtimes;
    if (!matched) {
      if (runtimesChanged) this.commit({ runtimes });
      void this.refresh();
      return;
    }
    if (membersChanged || runtimesChanged) {
      this.commit({
        ...(membersChanged ? { members } : {}),
        ...(runtimesChanged ? { runtimes } : {}),
      });
    }
  }

  /** One refresh cycle: status first (gateway down = first-class state that
   * short-circuits the rest), then the reads in parallel. */
  /** T-967: sequence number of the most recently STARTED refresh (see provedStatusSince). */
  refreshSequence(): number {
    return this.refreshSeq;
  }

  /**
   * T-967: the status a refresh that STARTED after `since` published together with its own roster,
   * under the source epoch that is still current (an unchanged status freshly revalidated counts).
   * Null when no such refresh has completed: a refresh that joined an older in-flight cycle, returned
   * early because its epoch was retired, or failed proves nothing, and the visible snapshot may then
   * still hold an obsolete status.
   */
  provedStatusSince(since: number): NexusStatus | null {
    const proof = this.lastProvedRefresh;
    if (proof === null || proof.seq <= since) return null;
    if (proof.sourceEpoch !== this.snapshot.sourceEpoch || !isRosterCurrentForAuthority(this.snapshot)) return null;
    return proof.status;
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.refreshInFlight) {
      if (!this.refreshCanQueuePending) {
        return this.refreshInFlight;
      }
      this.refreshPending = true;
      if (!this.refreshFollowUp) {
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        this.refreshFollowUp = { promise, resolve, reject };
      }
      return this.refreshFollowUp.promise;
    }
    return this.startRefreshCycle();
  }

  private startRefreshCycle(): Promise<void> {
    this.refreshPending = false;
    this.refreshCanQueuePending = false;
    const pending = this.refreshOnce();
    this.refreshInFlight = pending;
    queueMicrotask(() => {
      if (!this.disposed && this.refreshInFlight === pending) {
        this.refreshCanQueuePending = true;
      }
    });
    const settle = (ok: boolean, error?: unknown) => {
      if (this.refreshInFlight !== pending) return;
      this.refreshInFlight = null;
      this.refreshCanQueuePending = false;
      const shouldFollowUp = this.refreshPending && !this.disposed;
      this.refreshPending = false;
      const followUp = this.refreshFollowUp;
      this.refreshFollowUp = null;
      if (shouldFollowUp && followUp) {
        const next = this.startRefreshCycle();
        next.then(followUp.resolve, followUp.reject);
        return;
      }
      if (followUp) {
        if (ok) followUp.resolve();
        else followUp.reject(error);
      }
    };
    void pending.then(
      () => settle(true),
      (error) => settle(false, error),
    );
    return pending;
  }

  private async refreshOnce(confirmedStatus?: NexusStatus): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.refreshSeq;
    const recovering = Boolean(this.offlineViewer || confirmedStatus);
    const fleetRevisionAtStart = this.fleetRevision;
    // Only a cold store shows loading. Once a status is shown, a background
    // refresh keeps showing it until the answer arrives (no loading flash).
    if (this.snapshot.status === null) this.commit({ loading: true });
    const requestEpoch = this.snapshot.sourceEpoch;
    let status: NexusStatus;
    try {
      status = confirmedStatus ?? await this.ctx.backend.invoke<NexusStatus>("status");
    } catch (error) {
      if (this.disposed || requestEpoch !== this.snapshot.sourceEpoch) return;
      if (this.reportGatewayFailure(error, this.snapshot.status?.gatewayUrl, requestEpoch)) return;
      if (this.offlineViewer) this.revokeOfflineView();
      this.ctx.fail("nexus.status", error);
      this.commit({
        loading: false,
        statusRetryPending: true,
        status: {
          configured: false,
          connected: false,
          error: String(error),
        },
      });
      return;
    }
    if (this.disposed || requestEpoch !== this.snapshot.sourceEpoch) return;
    if (!status.connected) {
      const unavailable = status.offlineGatewayUrl ||
        (status.gatewayUrl && isGatewayTransportFailure(status.error, status.gatewayUrl) ? status.gatewayUrl : null);
      const previous = this.offlineViewer ?? this.snapshot.status;
      const sameViewer = (!status.gatewayUrl || status.gatewayUrl === unavailable) &&
        (!status.localOperatorName || status.localOperatorName === previous?.localOperatorName) &&
        (!status.localOperatorProject || status.localOperatorProject === previous?.localOperatorProject);
      if (unavailable && sameViewer && this.holdOffline(unavailable, status.error ?? "Gateway offline")) return;
      if (this.offlineViewer) this.revokeOfflineView();
      this.commitChanged({
        loading: false,
        ...(this.snapshot.statusRetryPending ? { statusRetryPending: false } : {}),
        status: sameValue(this.snapshot.status, status),
        errors: sameValue(this.snapshot.errors, {}),
      });
      return;
    }
    // A status that names another source or authority retires the old one at
    // once (a new source epoch), not after unrelated reads come back. The
    // status itself is still published only with its own roster.
    this.announceAuthority(status);
    // Every read below belongs to the authority this refresh started under; if
    // it is retired before they return, they prove no roster for the new one.
    const startedUnder = this.snapshot.sourceEpoch;
    // Sessions derive from members (each member row IS an agent session lane).
    // The fleet /runtimes read adds bounded runtime evidence for the same Gateway.
    const errors: Record<string, string> = {};
    const rosterArgs = status.gatewayUrl ? {
      expectedGatewayUrl: status.gatewayUrl,
      ...(recovering && status.writeAuthenticated && status.localOperatorName && status.localOperatorProject ? { expectedViewer: { localOperatorName: status.localOperatorName,
        localOperatorProject: status.localOperatorProject } } : {}),
    } : undefined;
    const [threads, members, runtimesResult] = await Promise.all([
      this.read<{ threads: NexusThread[] }>("threads", errors, rosterArgs),
      this.read<{ members: NexusMember[] }>("members", errors, rosterArgs),
      this.readRuntimes(rosterArgs),
    ]);
    const runtimes = runtimesResult.rows;
    if (this.disposed || this.snapshot.sourceEpoch !== startedUnder) return;
    const gateway = status.gatewayUrl;
    const failures = Object.values(errors);
    if (gateway && failures.length && failures.every(error => isGatewayTransportFailure(error, gateway)) &&
        this.holdOffline(gateway, failures[0]!)) return;
    if (this.offlineViewer) {
      // This recovery already confirmed the same viewer. A failed resolution
      // on a subsequent read leaves the view held for the next status check.
      if (gateway && failures.length && failures.every(error =>
        isGatewayTransportFailure(error, gateway) || noHealthyGateway(error))) return;
      if (!threads || !members) {
        this.revokeOfflineView();
        this.commit({ status: { ...status, connected: false, writeAuthenticated: false, error: Object.values(errors)[0] }, errors });
        return;
      }
      const checkedRevision = this.recoveryFailureRevision;
      try {
        for (const probe of this.recoveryProbes.values()) {
          if (probe.sessionId && !members.members.some(member => member.sessionId === probe.sessionId)) continue;
          if (probe.thread && !threads.threads.some(thread => thread.name === probe.thread)) continue;
          await probe.read();
          if (this.disposed || startedUnder !== this.snapshot.sourceEpoch) return;
        }
        // A slow history or roster read can outlive the sign-in that began
        // recovery. Confirm the viewer immediately before enabling writes.
        const latest = await this.ctx.backend.invoke<NexusStatus>("status");
        if (this.disposed || startedUnder !== this.snapshot.sourceEpoch) return;
        if (sourceAuthorityKey(latest) !== sourceAuthorityKey(status)) return this.refreshOnce(latest);
        // A previously issued read can still report a failure during a probe
        // or the final status check. Retry its scope before enabling writes.
        if (this.recoveryFailureRevision !== checkedRevision) return;
      } catch (error) {
        if (this.disposed || startedUnder !== this.snapshot.sourceEpoch) return;
        if (gateway && (isGatewayTransportFailure(error, gateway) || noHealthyGateway(error) ||
            gatewayDiagnostic(error) === "Gateway saved history unavailable: TransportError")) return;
        this.revokeOfflineView();
        this.commit({ status: { ...status, connected: false, writeAuthenticated: false, error: String(error) } });
        return;
      }
      this.offlineViewer = null;
      this.recoveryProbes.clear();
      this.offlineReadEpoch = undefined;
    }
    const currentGateway = status.gatewayUrl?.trim() ?? "";
    if (this.deletedAgentTombstones.length > 0) {
      for (const tombstone of this.deletedAgentTombstones) {
        if (tombstone.gatewayUrl === null) {
          tombstone.gatewayUrl = currentGateway;
        }
      }
      if (members !== null) {
        const rawMembers = members.members;
        for (const tombstone of this.deletedAgentTombstones) {
          if (tombstone.gatewayUrl !== currentGateway || !tombstone.agentId) {
            continue;
          }
          for (const member of rawMembers) {
            const memberAgentId = member.agentId?.trim() || null;
            const memberSessionId = member.sessionId?.trim() || null;
            if (memberAgentId === tombstone.agentId && memberSessionId) {
              tombstone.sessionIds.add(memberSessionId);
            }
          }
        }
        this.deletedAgentTombstones = this.deletedAgentTombstones.filter(
          (tombstone) =>
            tombstone.gatewayUrl !== currentGateway ||
            rawMembers.some((member) =>
              matchesDeletedAgentTombstone(tombstone, currentGateway, member),
            ),
        );
      }
    }
    const visibleServerMembers = (members?.members ?? this.snapshot.members).filter(
      (member) => !this.isMemberTombstoned(member, currentGateway),
    );
    const refreshedMembers = visibleServerMembers.map((member) => {
      if (member.subagents === undefined) return member;
      const subagents = normalizeNexusSubagents(member.subagents);
      if (subagents) return { ...member, subagents };
      const { subagents: _dropped, ...rest } = member;
      return rest;
    });
    const reconciledMembers = refreshedMembers.map((member) => {
      const live = this.memberLivePatches.get(member.sessionId);
      const subagentsPatch = this.runtimeLivePatches.get(member.sessionId);
      const applyLive = Boolean(live && live.revision > fleetRevisionAtStart);
      const applySubagents = Boolean(
        subagentsPatch && subagentsPatch.revision > fleetRevisionAtStart,
      );
      if (!applyLive && !applySubagents) return member;
      return {
        ...member,
        ...(applyLive && live?.presence !== undefined ? { presence: live.presence } : {}),
        ...(applyLive && live && Object.prototype.hasOwnProperty.call(live, "currentWork")
          ? { currentWork: live.currentWork ?? null }
          : {}),
        ...(applySubagents && subagentsPatch
          ? { subagents: subagentsPatch.subagents }
          : {}),
      };
    });
    const reconciledRuntimes = runtimes.map((runtime) => {
      const runtimeId = runtime.runtimeId;
      if (!runtimeId) return runtime;
      const subagentsPatch = this.runtimeLivePatches.get(runtimeId);
      if (!subagentsPatch || subagentsPatch.revision <= fleetRevisionAtStart) {
        return runtime;
      }
      return {
        ...runtime,
        subagents: subagentsPatch.subagents,
      };
    });
    if (this.disposed || this.snapshot.sourceEpoch !== startedUnder) return;
    // Unchanged answers keep the shown identities (the list, and each row
    // that did not change), so views and their keyed rows see no change.
    const previous = this.snapshot;
    const nextMembers = sameRows(previous.members, reconciledMembers, memberRowKey);
    this.commitChanged(
      {
        loading: false,
        gatewayOffline: false,
        ...(previous.statusRetryPending ? { statusRetryPending: false } : {}),
        status: sameValue(previous.status, status),
        threads: threads ? sameRows(previous.threads, threads.threads, threadRowKey) : previous.threads,
        members: nextMembers,
        runtimes: sameValue(previous.runtimes, reconciledRuntimes),
        runtimesAuthoritative: runtimesResult.authoritative,
        avatars: nextMembers === previous.members ? previous.avatars : buildAvatars(nextMembers),
        errors: sameValue(previous.errors, errors),
      },
      // Only this refresh's own members read, under the authority still
      // current, proves its roster: a retired completion proves nothing.
      { rosterRead: members !== null },
    );
    if (members !== null && this.snapshot.sourceEpoch === startedUnder) {
      this.lastProvedRefresh = { seq, sourceEpoch: startedUnder, status };
    }
  }

  /** `commit`, unless every field (and the roster proof) is already what the
   * snapshot holds: then nothing is published and no view redraws. */
  private commitChanged(
    patch: Partial<NexusSnapshot>,
    options: { rosterRead?: boolean } = {},
  ): void {
    const current = this.snapshot;
    const unchanged =
      (Object.keys(patch) as (keyof NexusSnapshot)[]).every((key) => Object.is(patch[key], current[key])) &&
      (!options.rosterRead || current.rosterEpoch === (current.sourceEpoch ?? 0)) &&
      // A status that was announced (its epoch begun) is published with it.
      !("status" in patch && this.announcedAuthority !== undefined);
    if (unchanged) return;
    this.commit(patch, options);
  }

  /** `expectedGatewayUrl`: a linked thread's captured Gateway. The backend
   * refuses the read unless it is exactly the Gateway it resolves to. */
  async threadHistory(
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
    }>("thread_history", {
      name,
      ...(limit === undefined ? {} : { limit }),
      ...(expectedGatewayUrl === undefined ? {} : { expectedGatewayUrl }),
    });
    return result.entries;
  }

  /** Runtime rows are evidence, not roster: a failed or malformed read yields
   * none (fail closed) and reports no roster error. Bounded by MAX_RUNTIME_ROWS. */
  private async readRuntimes(
    args?: object,
  ): Promise<{ rows: readonly NexusRuntime[]; authoritative: boolean }> {
    try {
      const payload = await this.ctx.backend.invoke<{ runtimes?: unknown }>("runtimes", args);
      if (this.disposed || !payload || !Array.isArray(payload.runtimes)) {
        return { rows: [], authoritative: false };
      }
      const raw = payload.runtimes;
      const truncated = raw.length > MAX_RUNTIME_ROWS;
      const rows = raw
        .filter((row): row is NexusRuntime => Boolean(row) && typeof row === "object")
        .slice(0, MAX_RUNTIME_ROWS)
        .map((row) => {
          if (row.subagents === undefined) return row;
          const subagents = normalizeNexusSubagents(row.subagents);
          if (subagents) return { ...row, subagents };
          const { subagents: _dropped, ...rest } = row;
          return rest;
        });
      return { rows, authoritative: !truncated };
    } catch {
      return { rows: [], authoritative: false };
    }
  }

  private async read<T>(
    verb: string,
    errors: Record<string, string>,
    args?: object,
  ): Promise<T | null> {
    try {
      return await this.ctx.backend.invoke<T>(verb, args);
    } catch (error) {
      if (this.disposed) return null;
      errors[verb] = String(error);
      const status = this.offlineViewer ?? this.snapshot.status;
      if (!status?.gatewayUrl || !status.writeAuthenticated || !status.localOperatorName ||
          !status.localOperatorProject || !isGatewayTransportFailure(error, status.gatewayUrl))
        this.ctx.fail(`nexus.${verb}`, error);
      return null;
    }
  }
}

function matchesDeletedAgentTombstone(
  tombstone: DeletedAgentTombstone,
  gatewayUrl: string,
  member: NexusMember,
): boolean {
  if (tombstone.gatewayUrl !== null && tombstone.gatewayUrl !== gatewayUrl) {
    return false;
  }
  const memberAgentId = member.agentId?.trim() || null;
  const memberSessionId = member.sessionId?.trim() || null;
  if (tombstone.agentId) {
    if (memberAgentId) return memberAgentId === tombstone.agentId;
    return Boolean(
      memberSessionId && tombstone.sessionIds.has(memberSessionId),
    );
  }
  if (tombstone.sessionId) {
    return (
      !memberAgentId &&
      (memberSessionId === tombstone.sessionId ||
        Boolean(memberSessionId && tombstone.sessionIds.has(memberSessionId)))
    );
  }
  return false;
}

/** Recognize the bridge's transport diagnostics, never denial or stale-binding errors. */
export function gatewayDiagnostic(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : String(error ?? "");
  // Electron prepends its IPC method and the Python bridge prepends the wire
  // command. Strip those exact envelopes before classifying the upstream error.
  return message
    .replace(/^Error: /, "")
    .replace(/^Error invoking remote method 'lens:invoke': Error: /, "")
    .replace(/^nexus\.[a-z_]+: /, "");
}

/**
 * True only when a delete rejection positively identifies that the target
 * agent identity is already absent on the daemon/Gateway. Generic 404 route
 * misses ("no route for ..."), bare `not_found` / `-32003`, RPC method misses,
 * auth/permission, 5xx/transport, conflict, and invalid-input errors always
 * return false.
 */
export function isAgentAlreadyGoneError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const rawStatus = record.status ?? record.statusCode ?? record.httpStatus;
    if (typeof rawStatus === "number" && rawStatus !== 404 && rawStatus !== 200) {
      return false;
    }
    const resource =
      typeof record.resource === "string"
        ? record.resource.trim().toLowerCase()
        : "";
    if (
      record.code === "agent_not_found" ||
      ((rawStatus === "not_found" || record.code === "not_found") &&
        resource === "agent")
    ) {
      return true;
    }
  }
  const text = gatewayDiagnostic(error).trim();
  if (!text) return false;
  if (
    /^nexus gateway (?!404\b)\d{3}\b/i.test(text) ||
    /^nexus gateway unreachable at /i.test(text) ||
    text.startsWith("no healthy nexus gateway — candidates tried: ") ||
    /\bno\s+route\b|\broute\s+not\s+found\b|\bmethod\s+not\s+found\b|\b-32601\b/i.test(
      text,
    )
  ) {
    return false;
  }
  if (/\bthat\s+agent\s+no\s+longer\s+exists\b/i.test(text)) return true;
  if (
    /\bagent(?:\s+[^\s]+)?\s+(?:no\s+longer\s+exists|not\s+found|absent|does\s+not\s+exist)\b|\bnot\s+found\s*:\s*(?:agent|session|identity|member)\b/i.test(
      text,
    )
  ) {
    return true;
  }
  if (/\bagent_not_found\b/i.test(text)) return true;
  return false;
}

function noHealthyGateway(error: unknown): boolean {
  return gatewayDiagnostic(error).startsWith("no healthy nexus gateway — candidates tried: ");
}

function isGatewayTransportFailure(error: unknown, gateway: string): boolean {
  const text = gatewayDiagnostic(error);
  const unreachable = `nexus gateway unreachable at ${gateway}`;
  return text === unreachable || text.startsWith(`${unreachable}:`) ||
    /^nexus gateway (502|503|504) on \/[a-z]/i.test(text);
}

/** `previous` when `next` holds the same plain data, else `next`. Bridge
 * answers are plain JSON, so their serialisation is their value. */
function sameValue<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous;
  try {
    return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
  } catch {
    return next;
  }
}

/** The new rows, reusing each previous row whose value did not change; the
 * previous list itself when every row, and their order, is unchanged. */
function sameRows<T>(
  previous: readonly T[],
  next: readonly T[],
  keyOf: (row: T) => string,
): readonly T[] {
  const byKey = new Map<string, T>();
  for (const row of previous) {
    const key = keyOf(row);
    if (!byKey.has(key)) byKey.set(key, row);
  }
  let reusedAll = previous.length === next.length;
  const rows = next.map((row, index) => {
    const old = byKey.get(keyOf(row));
    const kept = old === undefined ? row : sameValue(old, row);
    if (kept !== previous[index]) reusedAll = false;
    return kept;
  });
  return reusedAll ? previous : rows;
}

function threadRowKey(thread: NexusThread): string {
  return String(thread.name);
}

function memberRowKey(member: NexusMember): string {
  return JSON.stringify([member.agentId ?? null, member.sessionId ?? null, member.name ?? null]);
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

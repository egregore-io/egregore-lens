import { localAgentAlias, nexusAddress, sameNexus } from "@/lib/nexusIdentity";
// The nexus data layer — PROJECTIONS over `ctx.backend.invoke`, never truth
// (the gateway/daemon is authoritative). No polling: reads happen on surface
// demand; live updates arrive via the observe stream (P1.5) and session
// events. Framework-free: React surfaces subscribe via `subscribe()`.

import { logAgentActivityTransition } from "./agentActivity";
import type { PluginContext } from "./plugin-api";
import { publishTicketOwnerNames } from "@/lib/ticketOwnerNamesCache";
import { phoneCacheActive } from "@/lib/phoneCache";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import type {
  NexusMember,
  NexusRuntime,
  NexusStatus,
  NexusSubagent,
  NexusThread,
} from "./model";
import { isHumanMember, isRemoteMember, memberIdentity } from "./model";
import { emitNexusPluginLog } from "./chatStreamLog";
import { normalizeGatewayUrl } from "./runtimeSnapshotState";
import { normalizeNexusSubagents } from "@/ui/features/subagents";
import {
  clearCachedRuntimeSnapshot,
  readCachedFleetStatus,
  viewerCacheKey,
  writeCachedFleetStatus,
} from "./nexusStatusCache";
import {
  canBridgeTakeOverLocalNode,
  isBridgeOnlyAuthority,
  isLocalHttpGatewayUrl,
  LOCAL_BRIDGE_AUTHORITY,
  readPersistedLocalNodeAddress,
  writePersistedLocalNodeAddress,
  type BridgeFleetUpdate,
  type BridgeOpenQuestion,
} from "./bridgeAgents";

export type NexusAvatar =
  | {
      kind: "identicon";
      identity: string;
      seed: string;
      palette?: string;
    }
  | {
      kind: "image";
      identity: string;
      /** Fallback identicon seed so text/identicon-only surfaces stay type-safe. */
      seed: string;
      mime: "image/png" | "image/jpeg" | "image/webp";
      dataUrl: string;
    };

export type LocalNexusFailure = {
  state: string;
  reason: string;
  details: string;
  logFilePath: string | null;
};

export type LocalOlderDaemon = {
  managed?: boolean;
  npmManaged?: boolean;
  npmUpdateAvailable?: boolean;
  npmLatestVersion?: string | null;
  updateKind?: "npm" | "bundled" | "appimage" | "manual" | null;
  updateCommand?: string | null;
  servicePath?: string | null;
  pid: number | null;
  detectedVersion: string | null;
  expectedVersion: string | null;
  reason: string;
  details: string;
};

export type LocalIncompatibleStore = {
  storePath: string;
  reason: string;
  summary: string;
  details: string;
};

export type NexusSnapshot = {
  status: NexusStatus | null;
  /** The proved viewer's last in-memory view during a scoped transport outage. */
  gatewayOffline?: boolean;
  /** Presentation only. A supervisor event cannot authorize a Gateway read. */
  localOwnerNotice?: string | null;
  localStarting?: boolean;
  /** Nexus did not come up in the time it had. What was sent meanwhile goes back to the person. */
  localStartEnded?: boolean;
  /** True while the bundled daemon is starting on a fresh install for the first time. */
  localFirstStart?: boolean;
  /** Terminal supervisor failure (e.g. crash loop or version mismatch) surfaced immediately with details. */
  localFailure?: LocalNexusFailure | null;
  /** An older Nexus daemon is answering on this computer and needs operator action. */
  localOlderDaemon?: LocalOlderDaemon | null;
  /** An older store Nexus cannot open; surfaced read-only with folder path and reason. */
  localIncompatibleStore?: LocalIncompatibleStore | null;
  /** Latest sanitized startup diagnostics for "Copy details" on timeout or failure. */
  localStartupDetails?: string | null;
  /** Last supervised origin, only during desktop startup. Never a connection target. */
  bootGateway?: string;
  /** True when the connected Gateway rejected sys.agent.lifecycle as unsupported (pre-). */
  gatewayPushUnsupported?: boolean;
  gatewayPushUnsupportedError?: string | null;
  /** True after a thrown non-transport status invoke failure so runtime retries automatically. */
  statusRetryPending?: boolean;
  threads: readonly NexusThread[];
  members: readonly NexusMember[];
  runtimes: readonly NexusRuntime[];
  /** True only when `runtimes` came from a fresh, un-truncated live fleet read. */
  runtimesAuthoritative?: boolean;
  runtimesReadStartedAt?: number;
  /** Open questions reported per agent by the local bridge roster/live stream. */
  bridgeOpenQuestions?: Readonly<Record<string, readonly BridgeOpenQuestion[]>>;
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
  /** True when the displayed fleet rows were hydrated from the local cache
   * before this epoch's authoritative Gateway roster read completed. */
  hydratedFromCache?: boolean;
};

export type NexusAgentSelector = {
  agentId?: string | null;
  sessionId?: string | null;
  name?: string | null;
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
  node?: string | null;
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
  if (snapshot.hydratedFromCache || snapshot.gatewayOffline || snapshot.status?.connected !== true) return false;
  if (snapshot.errors.members !== undefined) return false;
  if (
    (snapshot.sourceEpoch !== undefined || snapshot.rosterEpoch !== undefined) &&
    snapshot.rosterEpoch !== (snapshot.sourceEpoch ?? 0)
  ) {
    return false;
  }
  return true;
}

/** Resolve one saved agent only. The bridge roster and its selected address
 * are published together for this node, even after discovery disappears. */
export function localAgentLink(
  snapshot: NexusSnapshot,
  saved: string,
  target: { agentId: string; node?: unknown; sessionId?: unknown },
): boolean {
  const status = snapshot.status;
  if (status?.recordingMode !== "bridge" || !status.nodeId?.trim() ||
      !isRosterCurrentForAuthority(snapshot) || !status.gatewayUrl) return false;
  const selected = status.gatewayUrl;
  if (selected !== LOCAL_BRIDGE_AUTHORITY &&
      (nexusAddress(saved) !== nexusAddress(selected) || status.localGatewayUrl)) return false;
  return localAgentAlias(saved, LOCAL_BRIDGE_AUTHORITY, target, snapshot.members.map(member => ({
    agentId: member.agentId ?? "", sessionId: member.sessionId,
    local: member.kind === "agent" && !isHumanMember(member) && !isRemoteMember(member),
  })));
}

/**
 * True when the snapshot's connected authority has a current threads list for
 * its `sourceEpoch` (with no threads read error). Separate from members so a
 * failed threads read never authorizes channel mutations from retained rows.
 */
export function isThreadsCurrentForAuthority(snapshot: NexusSnapshot): boolean {
  if (snapshot.hydratedFromCache || snapshot.gatewayOffline || snapshot.status?.connected !== true) return false;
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

/** Who is looking. On this computer it stays the same person while Nexus is away and nothing can be sent:
 * the open chats keep their rows. What may be sent is decided by the status and its source epoch. */
function viewerAuthorityKeyFromStatus(status: NexusStatus | null): string | null {
  if (status?.connected !== true || !status.gatewayUrl) return null;
  return viewerAuthorityKey(
    status.gatewayUrl,
    status.writeAuthenticated === true || status.gatewayUrl === LOCAL_BRIDGE_AUTHORITY,
    status.localOperatorName,
    status.localOperatorProject,
  );
}

function hasPhoneViewer(status: NexusStatus): boolean {
  return Boolean(status.connected && status.writeAuthenticated === true &&
    status.localOperatorName?.trim() && status.localOperatorProject?.trim());
}

export function viewerAuthorityKey(gateway: string, authenticated: boolean, name?: string | null, project?: string | null): string {
  return JSON.stringify([gateway, authenticated, name ?? null, project ?? null]);
}

/** Whether a draft written by `held` still belongs to whoever is here now. A Nexus that is away for a moment
 * names nobody, and nobody is not another person: only another proved one ends it. */
export function keepsDraftOfViewer(held: string | null | undefined, now: string | null | undefined, localGateway?: string | null): boolean {
  if (!held || !now || held === now) return true;
  const [heldGateway, , heldName, heldProject] = JSON.parse(held) as [string, boolean, string | null, string | null];
  const [gateway, , name, project] = JSON.parse(now) as [string, boolean, string | null, string | null];
  if (!sameNexus(heldGateway, gateway, localGateway)) return false;
  return (name === null || name === heldName) && (project === null || project === heldProject);
}

type DeletedAgentTombstone = {
  gatewayUrl: string | null;
  agentId: string | null;
  sessionId: string | null;
  node: string | null;
  sessionIds: Set<string>;
};

/**
 * Trailing coalescing window for bursty `sys.fleet.status` live patches.
 * First status update in a quiet window commits synchronously (0 ms latency);
 * subsequent updates inside the window accumulate in `memberLivePatches` /
 * `runtimeLivePatches` and flush together in one commit. Shaped so 's
 * local status cache can layer directly on top of the live-patch overlay.
 */
const DEFAULT_STATUS_COALESCE_MS = 160;
const DEFAULT_MESSAGE_COALESCE_MS = 50;
/**
 * Gateway `members/events` pushes `roster.changed` (`fleet-roster`,
 * `runtimes`) alongside inline `fleet.event` presence/subagent updates. Coalesce
 * echo bursts and skip redundant `status`/`threads` calls when already connected.
 */
const DEFAULT_INLINE_STATUS_ECHO_WINDOW_MS = 2_000;
const DEFAULT_ROSTER_STATUS_ECHO_COALESCE_MS = 15_000;
const DEFAULT_ROSTER_RUNTIME_COALESCE_MS = 10_000;
const DEFAULT_ROSTER_STRUCTURAL_DEBOUNCE_MS = 350;
const DEFAULT_STATUS_FALLBACK_REVALIDATE_MS = 60_000;
const DEFAULT_THREADS_FALLBACK_REVALIDATE_MS = 60_000;
const DEFAULT_UNKNOWN_SESSION_REFRESH_COOLDOWN_MS = 30_000;

export type NexusStoreOptions = {
  /** Override trailing coalesce window for `agent_lifecycle: status` bursts (0 disables). */
  statusCoalesceMs?: number;
  /** Override trailing coalesce window for `message` conversationRevisions bursts (0 disables). */
  messageCoalesceMs?: number;
  /** Override echo window after an inline status patch during which roster.changed coalesces slowly. */
  inlineStatusEchoWindowMs?: number;
  /** Override trailing coalesce delay for roster.changed echoes of inline status patches. */
  rosterStatusEchoCoalesceMs?: number;
  /** Override minimum spacing for repeated bare `["fleet-roster", "runtimes"]` projection ticks. */
  rosterRuntimeCoalesceMs?: number;
  /** Override trailing debounce delay for structural roster.changed bursts. */
  rosterStructuralDebounceMs?: number;
  /** Override slow-fallback interval for re-checking nexus.status on scoped roster refreshes. */
  statusFallbackRevalidateMs?: number;
  /** Override slow-fallback interval for re-checking nexus.threads on scoped roster refreshes. */
  threadsFallbackRevalidateMs?: number;
  /** Override per-sessionId cooldown for repeated unknown-session fleet.event refreshes. */
  unknownSessionRefreshCooldownMs?: number;
};

function memberStructureEqual(a: NexusMember, b: NexusMember): boolean {
  if (a === b) return true;
  return (
    a.agentId === b.agentId &&
    a.sessionId === b.sessionId &&
    a.name === b.name &&
    a.agent === b.agent &&
    a.role === b.role &&
    a.jobRole === b.jobRole &&
    a.tier === b.tier &&
    a.kind === b.kind &&
    a.remote === b.remote &&
    a.node === b.node &&
    a.remoteName === b.remoteName
  );
}

export class NexusStore {
  private snapshot: NexusSnapshot = EMPTY;
  private listeners = new Set<() => void>();
  private structureListeners = new Set<() => void>();
  private agentListenersBySession = new Map<string, Set<() => void>>();
  private agentListenersByAgent = new Map<string, Set<() => void>>();
  private agentListenersByName = new Map<string, Set<() => void>>();
  private allAgentListeners = new Set<() => void>();
  private offlineViewer: NexusStatus | null = null;
  private readonly recoveryProbes = new Map<string, RecoveryProbe>();
  private offlineReadEpoch: number | undefined;
  private recoveryFailureRevision = 0;
  private refreshInFlight: Promise<void> | null = null;
  private initialSource: Promise<void> | null = null;

  // Pane mounts and supervisor events share the same first status request.
  // Neither may start a Gateway read while Python is selecting bridge mode.
  waitForInitialSource(selection: Promise<void>): void {
    this.initialSource = selection;
    void selection.then(() => {
      if (this.initialSource === selection) this.initialSource = null;
    });
  }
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
      turnActive?: boolean;
      backgroundTasks?: number;
    }
  >();
  private runtimeLivePatches = new Map<
    string,
    {
      revision: number;
      subagents: readonly NexusSubagent[];
    }
  >();
  private readonly statusCoalesceMs: number;
  private readonly messageCoalesceMs: number;
  private readonly inlineStatusEchoWindowMs: number;
  private readonly rosterStatusEchoCoalesceMs: number;
  private readonly rosterRuntimeCoalesceMs: number;
  private readonly rosterStructuralDebounceMs: number;
  private readonly statusFallbackRevalidateMs: number;
  private readonly threadsFallbackRevalidateMs: number;
  private readonly unknownSessionRefreshCooldownMs: number;
  private pendingStatusSessionIds = new Set<string>();
  private statusCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatusCommitAt = 0;
  private pendingConversationRevisions = new Map<string, number>();
  private conversationCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastConversationCommitAt = 0;
  private lastInlineStatusPatchAt = 0;
  private lastRosterRefreshAt = 0;
  private lastStatusVerifiedAt = 0;
  private lastThreadsRefreshedAt = 0;
  private unknownSessionRefreshAt = new Map<string, number>();
  private rosterRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private rosterRefreshDeadline = 0;
  private pendingRosterKeys = new Set<string>();
  private rosterCoalescedCount = 0;
  private scopedRefreshInFlight: Promise<void> | null = null;
  private commitVersion = 0;
  private structureVersion = 0;
  private agentAuthorityVersion = 0;
  private agentVersionBySession = new Map<string, number>();
  private agentVersionByAgent = new Map<string, number>();
  private agentVersionByName = new Map<string, number>();

  constructor(private readonly ctx: PluginContext, options?: NexusStoreOptions) {
    this.statusCoalesceMs =
      options?.statusCoalesceMs !== undefined
        ? Math.max(0, options.statusCoalesceMs)
        : DEFAULT_STATUS_COALESCE_MS;
    this.messageCoalesceMs =
      options?.messageCoalesceMs !== undefined
        ? Math.max(0, options.messageCoalesceMs)
        : DEFAULT_MESSAGE_COALESCE_MS;
    this.inlineStatusEchoWindowMs =
      options?.inlineStatusEchoWindowMs !== undefined
        ? Math.max(0, options.inlineStatusEchoWindowMs)
        : DEFAULT_INLINE_STATUS_ECHO_WINDOW_MS;
    this.rosterStatusEchoCoalesceMs =
      options?.rosterStatusEchoCoalesceMs !== undefined
        ? Math.max(0, options.rosterStatusEchoCoalesceMs)
        : DEFAULT_ROSTER_STATUS_ECHO_COALESCE_MS;
    this.rosterRuntimeCoalesceMs =
      options?.rosterRuntimeCoalesceMs !== undefined
        ? Math.max(0, options.rosterRuntimeCoalesceMs)
        : DEFAULT_ROSTER_RUNTIME_COALESCE_MS;
    this.rosterStructuralDebounceMs =
      options?.rosterStructuralDebounceMs !== undefined
        ? Math.max(0, options.rosterStructuralDebounceMs)
        : DEFAULT_ROSTER_STRUCTURAL_DEBOUNCE_MS;
    this.statusFallbackRevalidateMs =
      options?.statusFallbackRevalidateMs !== undefined
        ? Math.max(0, options.statusFallbackRevalidateMs)
        : DEFAULT_STATUS_FALLBACK_REVALIDATE_MS;
    this.threadsFallbackRevalidateMs =
      options?.threadsFallbackRevalidateMs !== undefined
        ? Math.max(0, options.threadsFallbackRevalidateMs)
        : DEFAULT_THREADS_FALLBACK_REVALIDATE_MS;
    this.unknownSessionRefreshCooldownMs =
      options?.unknownSessionRefreshCooldownMs !== undefined
        ? Math.max(0, options.unknownSessionRefreshCooldownMs)
        : DEFAULT_UNKNOWN_SESSION_REFRESH_COOLDOWN_MS;
  }

  private lastRuntimesObservedAt: number | undefined;
  private readonly runtimesObservedListeners = new Set<
    (event: {
      gatewayUrl: string;
      runtimes: readonly NexusRuntime[];
      authoritative: boolean;
      observedAt: number;
    }) => void
  >();

  get lastRuntimesReadStartedAt(): number | undefined {
    return this.lastRuntimesObservedAt;
  }

  onRuntimesObserved(
    listener: (event: {
      gatewayUrl: string;
      runtimes: readonly NexusRuntime[];
      authoritative: boolean;
      observedAt: number;
    }) => void,
  ): () => void {
    this.runtimesObservedListeners.add(listener);
    return () => {
      this.runtimesObservedListeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.runtimesObservedListeners.clear();
    this.clearPendingStatusFlush();
    this.clearPendingConversationFlush();
    this.clearPendingRosterRefresh();
    this.unknownSessionRefreshAt.clear();
    this.refreshPending = false;
    this.refreshCanQueuePending = false;
    this.refreshInFlight = null;
    this.scopedRefreshInFlight = null;
    const followUp = this.refreshFollowUp;
    this.refreshFollowUp = null;
    followUp?.resolve();
  }

  private clearPendingRosterRefresh(): void {
    if (this.rosterRefreshTimer !== null) {
      clearTimeout(this.rosterRefreshTimer);
      this.rosterRefreshTimer = null;
    }
    this.rosterRefreshDeadline = 0;
    this.pendingRosterKeys.clear();
    this.rosterCoalescedCount = 0;
  }

  private clearPendingStatusFlush(): void {
    if (this.statusCoalesceTimer !== null) {
      clearTimeout(this.statusCoalesceTimer);
      this.statusCoalesceTimer = null;
    }
    this.pendingStatusSessionIds.clear();
  }

  private clearPendingConversationFlush(): void {
    if (this.conversationCoalesceTimer !== null) {
      clearTimeout(this.conversationCoalesceTimer);
      this.conversationCoalesceTimer = null;
    }
    this.pendingConversationRevisions.clear();
  }

  /**
   * Report whether a coalesced conversation revision increment is already
   * queued to flush for the given key, so mounted panes can skip a redundant
   * mid-burst history read and read once after the trailing commit lands.
   */
  hasPendingConversationRevision(key: string): boolean {
    return (this.pendingConversationRevisions.get(key) ?? 0) > 0;
  }

  /**
   * Commit all buffered `conversationRevisions` increments in a single snapshot
   * pass so bursty message-notice storms collapse into one listener fan-out.
   */
  flushPendingConversationRevisions(): void {
    if (this.conversationCoalesceTimer !== null) {
      clearTimeout(this.conversationCoalesceTimer);
      this.conversationCoalesceTimer = null;
    }
    if (this.disposed || this.pendingConversationRevisions.size === 0) {
      this.pendingConversationRevisions.clear();
      return;
    }
    const next: Record<string, number> = { ...this.snapshot.conversationRevisions };
    for (const [key, delta] of this.pendingConversationRevisions) {
      next[key] = (next[key] ?? 0) + delta;
    }
    this.pendingConversationRevisions.clear();
    this.lastConversationCommitAt = Date.now();
    this.commit({ conversationRevisions: next });
  }

  /**
   * Apply all buffered `memberLivePatches` / `runtimeLivePatches` for
   * `pendingStatusSessionIds` in a single snapshot pass and commit once.
   * Exposed so cache persistence or callers can flush deterministically.
   */
  flushPendingStatusPatches(): void {
    if (this.statusCoalesceTimer !== null) {
      clearTimeout(this.statusCoalesceTimer);
      this.statusCoalesceTimer = null;
    }
    if (this.disposed || this.pendingStatusSessionIds.size === 0) {
      this.pendingStatusSessionIds.clear();
      return;
    }
    const dirty = new Set(this.pendingStatusSessionIds);
    this.pendingStatusSessionIds.clear();
    if (this.snapshot.gatewayOffline) return;

    let membersChanged = false;
    const members = this.snapshot.members.map((member) => {
      const sid = member.sessionId;
      if (!sid || !dirty.has(sid)) return member;
      const mp = this.memberLivePatches.get(sid);
      const rp = this.runtimeLivePatches.get(sid);
      if (!mp && !rp) return member;
      const nextPresence = mp?.presence !== undefined ? mp.presence : member.presence;
      const nextCurrentWork =
        mp && Object.prototype.hasOwnProperty.call(mp, "currentWork")
          ? (mp.currentWork ?? null)
          : member.currentWork;
      const resolvedSubagents = rp ? rp.subagents : member.subagents;
      const nextTurnActive =
        mp && Object.prototype.hasOwnProperty.call(mp, "turnActive")
          ? mp.turnActive
          : member.turnActive;
      const nextBackgroundTasks =
        mp && Object.prototype.hasOwnProperty.call(mp, "backgroundTasks")
          ? mp.backgroundTasks
          : member.backgroundTasks;
      if (
        member.presence === nextPresence &&
        member.currentWork === nextCurrentWork &&
        member.turnActive === nextTurnActive &&
        member.backgroundTasks === nextBackgroundTasks &&
        sameValue(member.subagents, resolvedSubagents) === member.subagents
      ) {
        return member;
      }
      membersChanged = true;
      return {
        ...member,
        presence: nextPresence,
        currentWork: nextCurrentWork,
        ...(nextTurnActive !== undefined ? { turnActive: nextTurnActive } : {}),
        ...(nextBackgroundTasks !== undefined ? { backgroundTasks: nextBackgroundTasks } : {}),
        ...(rp ? { subagents: resolvedSubagents } : {}),
      };
    });

    let runtimesChanged = false;
    const hasRuntimePatches = [...dirty].some((sid) => this.runtimeLivePatches.has(sid));
    const runtimes = hasRuntimePatches
      ? this.snapshot.runtimes.map((runtime) => {
          const sid = runtime.runtimeId;
          if (!sid || !dirty.has(sid)) return runtime;
          const rp = this.runtimeLivePatches.get(sid);
          if (!rp) return runtime;
          if (sameValue(runtime.subagents, rp.subagents) === runtime.subagents) {
            return runtime;
          }
          runtimesChanged = true;
          return {
            ...runtime,
            subagents: rp.subagents,
          };
        })
      : this.snapshot.runtimes;

    if (membersChanged || runtimesChanged) {
      this.lastStatusCommitAt = Date.now();
      this.commit({
        ...(membersChanged ? { members } : {}),
        ...(runtimesChanged ? { runtimes } : {}),
      });
    }
  }

  getSnapshot = (): NexusSnapshot => this.snapshot;

  /** Monotonic version incremented ONLY on structural fleet changes (never volatile status churn). */
  getStructureVersion = (): number => this.structureVersion;

  /**
   * Pure, deterministic version token for `useSyncExternalStore` per-agent
   * subscriptions. Updated unconditionally during `commit()` so mutations
   * occurring between React render and subscribe are never missed.
   */
  getAgentVersion = (selector: NexusAgentSelector): string => {
    const sid = selector.sessionId?.trim() || null;
    const aid = selector.agentId?.trim() || null;
    const name = selector.name?.trim() || null;
    if (!sid && !aid && !name) {
      return `all:${this.commitVersion}`;
    }
    const sv = sid ? (this.agentVersionBySession.get(sid) ?? 0) : 0;
    const av = aid ? (this.agentVersionByAgent.get(aid) ?? 0) : 0;
    const nv = name ? (this.agentVersionByName.get(name) ?? 0) : 0;
    return `${this.agentAuthorityVersion}:${sv}:${av}:${nv}`;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Subscribe only to structural fleet changes (member additions/removals/renames/jobRole,
   * threads, Gateway status/offline/loading/errors/epochs). Volatile single-agent status
   * updates (presence, currentWork, subagents) and conversationRevisions do NOT fire this
   * listener, so list shells never redraw every row when one agent changes state.
   */
  subscribeFleetStructure = (listener: () => void): (() => void) => {
    this.structureListeners.add(listener);
    return () => this.structureListeners.delete(listener);
  };

  /**
   * Subscribe only to status/runtime changes for ONE specific agent (plus Gateway
   * connection/authority transitions), so a status update on agent A never redraws
   * agent B's row, chat header, or Session Brief.
   */
  subscribeAgent = (
    selector: NexusAgentSelector,
    listener: () => void,
  ): (() => void) => {
    const sid = selector.sessionId?.trim() || null;
    const aid = selector.agentId?.trim() || null;
    const name = selector.name?.trim() || null;
    if (!sid && !aid && !name) {
      return this.subscribe(listener);
    }
    const addTo = (map: Map<string, Set<() => void>>, key: string) => {
      let bucket = map.get(key);
      if (!bucket) {
        bucket = new Set();
        map.set(key, bucket);
      }
      bucket.add(listener);
    };
    const removeFrom = (map: Map<string, Set<() => void>>, key: string) => {
      const bucket = map.get(key);
      if (!bucket) return;
      bucket.delete(listener);
      if (bucket.size === 0) map.delete(key);
    };
    if (sid) addTo(this.agentListenersBySession, sid);
    if (aid) addTo(this.agentListenersByAgent, aid);
    if (name) addTo(this.agentListenersByName, name);
    this.allAgentListeners.add(listener);
    return () => {
      if (sid) removeFrom(this.agentListenersBySession, sid);
      if (aid) removeFrom(this.agentListenersByAgent, aid);
      if (name) removeFrom(this.agentListenersByName, name);
      this.allAgentListeners.delete(listener);
    };
  };

  private notifyScopedListeners(prev: NexusSnapshot, next: NexusSnapshot): void {
    this.commitVersion += 1;
    const authorityChanged =
      prev.status !== next.status ||
      prev.gatewayOffline !== next.gatewayOffline ||
      prev.localOwnerNotice !== next.localOwnerNotice ||
      prev.localStarting !== next.localStarting ||
      prev.localStartEnded !== next.localStartEnded ||
      prev.localFirstStart !== next.localFirstStart ||
      prev.localFailure !== next.localFailure ||
      prev.localOlderDaemon !== next.localOlderDaemon ||
      prev.localIncompatibleStore !== next.localIncompatibleStore ||
      prev.localStartupDetails !== next.localStartupDetails ||
      prev.bootGateway !== next.bootGateway ||
      prev.gatewayPushUnsupported !== next.gatewayPushUnsupported ||
      prev.sourceEpoch !== next.sourceEpoch ||
      prev.rosterEpoch !== next.rosterEpoch;

    let membersStructurallyChanged = prev.members.length !== next.members.length;
    if (!membersStructurallyChanged && prev.members !== next.members) {
      for (let i = 0; i < prev.members.length; i += 1) {
        if (!memberStructureEqual(prev.members[i]!, next.members[i]!)) {
          membersStructurallyChanged = true;
          break;
        }
      }
    }
    const structureChanged =
      authorityChanged ||
      membersStructurallyChanged ||
      prev.loading !== next.loading ||
      prev.errors !== next.errors ||
      prev.threads !== next.threads ||
      prev.runtimesAuthoritative !== next.runtimesAuthoritative ||
      prev.hydratedFromCache !== next.hydratedFromCache;
    if (structureChanged) {
      this.structureVersion += 1;
      if (this.structureListeners.size > 0) {
        for (const listener of [...this.structureListeners]) listener();
      }
    }

    if (authorityChanged) {
      this.agentAuthorityVersion += 1;
      this.agentVersionBySession.clear();
      this.agentVersionByAgent.clear();
      this.agentVersionByName.clear();
      if (this.allAgentListeners.size > 0) {
        for (const listener of [...this.allAgentListeners]) listener();
      }
      return;
    }

    const toNotify = new Set<() => void>();
    const bumpVersion = (map: Map<string, number>, key: string) => {
      if (map.size >= 1024 && !map.has(key)) {
        map.clear();
        this.agentAuthorityVersion += 1;
      }
      map.set(key, (map.get(key) ?? 0) + 1);
    };
    const collectByKeys = (
      sessionId: string | null | undefined,
      agentId: string | null | undefined,
      name: string | null | undefined,
    ) => {
      if (sessionId) {
        bumpVersion(this.agentVersionBySession, sessionId);
        this.agentListenersBySession.get(sessionId)?.forEach((fn) => toNotify.add(fn));
      }
      if (agentId) {
        bumpVersion(this.agentVersionByAgent, agentId);
        this.agentListenersByAgent.get(agentId)?.forEach((fn) => toNotify.add(fn));
      }
      if (name) {
        bumpVersion(this.agentVersionByName, name);
        this.agentListenersByName.get(name)?.forEach((fn) => toNotify.add(fn));
      }
    };

    if (prev.members !== next.members) {
      const prevByKey = new Map<string, NexusMember>();
      for (const m of prev.members) prevByKey.set(memberRowKey(m), m);
      const seenKeys = new Set<string>();
      for (const m of next.members) {
        const key = memberRowKey(m);
        seenKeys.add(key);
        const before = prevByKey.get(key);
        if (before !== m) {
          collectByKeys(m.sessionId, m.agentId, m.name);
          if (before) collectByKeys(before.sessionId, before.agentId, before.name);
        }
      }
      for (const [key, before] of prevByKey) {
        if (!seenKeys.has(key)) {
          collectByKeys(before.sessionId, before.agentId, before.name);
        }
      }
    }

    if (prev.runtimes !== next.runtimes) {
      const prevRtByKey = new Map<string, NexusRuntime>();
      for (const rt of prev.runtimes) prevRtByKey.set(`${rt.agentId}\0${rt.runtimeId}`, rt);
      const seenRt = new Set<string>();
      for (const rt of next.runtimes) {
        const key = `${rt.agentId}\0${rt.runtimeId}`;
        seenRt.add(key);
        if (prevRtByKey.get(key) !== rt) {
          collectByKeys(rt.runtimeId, rt.agentId, null);
        }
      }
      for (const [key, before] of prevRtByKey) {
        if (!seenRt.has(key)) {
          collectByKeys(before.runtimeId, before.agentId, null);
        }
      }
    }

    for (const listener of toNotify) listener();
  }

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
    node?: string | null;
  }): void {
    const agentId = target.agentId?.trim() || null;
    const sessionId = target.sessionId?.trim() || null;
    const node = target.node?.trim().toLowerCase() || null;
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
        entry.node === node &&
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
        node,
        sessionIds: new Set(sessionId ? [sessionId] : []),
      });
    }
    if (sessionId) {
      this.memberLivePatches.delete(sessionId);
      this.runtimeLivePatches.delete(sessionId);
      this.pendingStatusSessionIds.delete(sessionId);
    }
    if (agentId) {
      clearCachedRuntimeSnapshot(
        gatewayUrl ?? this.snapshot.status?.gatewayUrl ?? null,
        agentId,
        sessionId ?? undefined,
      );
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
    node?: string | null;
  }): boolean {
    const agentId = target.agentId?.trim() || null;
    const sessionId = target.sessionId?.trim() || null;
    const node = target.node?.trim().toLowerCase() || null;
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
      if (tombstone.node !== node) {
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

  private pushUnsupportedGateway: string | null = null;
  private pendingPushCapability: {
    gatewayUrl: string;
    supported: boolean;
    error: string | null;
  } | null = null;

  private commit(
    patch: Partial<NexusSnapshot>,
    options: { rosterRead?: boolean } = {},
  ): void {
    if (this.disposed) return;
    let next = { ...this.snapshot, ...patch };
    const nextGateway = normalizeGatewayUrl(next.status?.gatewayUrl ?? "");
    if (!next.gatewayOffline && next.status?.connected === true && nextGateway) {
      if (patch.status?.gatewayPushUnsupported === true) {
        this.pushUnsupportedGateway = nextGateway;
        next = {
          ...next,
          gatewayPushUnsupported: true,
          gatewayPushUnsupportedError:
            typeof patch.status.gatewayPushUnsupportedError === "string" &&
            patch.status.gatewayPushUnsupportedError.trim()
              ? patch.status.gatewayPushUnsupportedError.trim()
              : null,
        };
      }
      if (this.pendingPushCapability !== null) {
        const pending = this.pendingPushCapability;
        this.pendingPushCapability = null;
        if (pending.gatewayUrl === nextGateway) {
          if (!pending.supported) {
            this.pushUnsupportedGateway = nextGateway;
            next = {
              ...next,
              gatewayPushUnsupported: true,
              gatewayPushUnsupportedError: pending.error,
            };
          } else {
            this.pushUnsupportedGateway = null;
            next = {
              ...next,
              gatewayPushUnsupported: false,
              gatewayPushUnsupportedError: null,
            };
          }
        }
      }
    }
    if (
      next.gatewayPushUnsupported &&
      (next.gatewayOffline ||
        next.status?.connected !== true ||
        (this.pushUnsupportedGateway !== null &&
          nextGateway !== this.pushUnsupportedGateway))
    ) {
      this.pushUnsupportedGateway = null;
      next = {
        ...next,
        gatewayPushUnsupported: false,
        gatewayPushUnsupportedError: null,
      };
    }
    if ("status" in patch) {
      const key = sourceAuthorityKey(patch.status ?? null);
      // A status already announced (its epoch already begun) is not a second change.
      if (key !== sourceAuthorityKey(this.snapshot.status) && key !== this.announcedAuthority) {
        next = { ...next, sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1, rosterEpoch: null };
        this.clearPendingStatusFlush();
        this.clearPendingConversationFlush();
      }
      if (
        !("conversationRevisions" in patch) &&
        normalizeGatewayUrl(patch.status?.gatewayUrl ?? "") !==
          normalizeGatewayUrl(this.snapshot.status?.gatewayUrl ?? "")
      ) {
        next = { ...next, conversationRevisions: {} };
        this.clearPendingStatusFlush();
        this.clearPendingConversationFlush();
      }
      this.announcedAuthority = undefined;
      this.announcedStatus = undefined;
    }
    if (patch.gatewayOffline === true || options.rosterRead) {
      this.clearPendingStatusFlush();
    }
    if (options.rosterRead) {
      next = { ...next, rosterEpoch: next.sourceEpoch ?? 0, hydratedFromCache: false };
    }
    const prev = this.snapshot;
    this.snapshot = next;
    // Persist the live in-memory fleet snapshot (debounced) whenever we have an
    // authoritative roster or live status patch on top of it.
    if (
      !next.gatewayOffline &&
      next.status?.connected === true &&
      next.status.gatewayUrl &&
      (!phoneCacheActive() || hasPhoneViewer(next.status)) &&
      next.rosterEpoch === (next.sourceEpoch ?? 0) &&
      (options.rosterRead ||
        next.members !== prev.members ||
        next.threads !== prev.threads ||
        next.runtimes !== prev.runtimes)
    ) {
      writeCachedFleetStatus(
        next.status.gatewayUrl,
        { members: next.members, threads: next.threads, runtimes: next.runtimes },
        viewerCacheKey(next.status),
      );
    }
    if (next.members !== prev.members) {
      const fleetOwners: Array<{ id: string; label: string }> = [];
      const seenFleet = new Set<string>();
      for (const m of next.members) {
        if (m.kind === "human" || m.agent === "human") continue;
        const id = (m.agentId ?? "").trim();
        const label = (m.name ?? "").trim();
        if (!id || !label || seenFleet.has(id)) continue;
        seenFleet.add(id);
        fleetOwners.push({ id, label });
      }
      if (fleetOwners.length > 0) {
        publishTicketOwnerNames("__nexus_fleet__", fleetOwners);
      }
    }
    for (const listener of this.listeners) listener();
    this.notifyScopedListeners(prev, next);
  }

  // The authority a returned status named, already given its own epoch but
  // not yet published (it is published with its roster).
  private announcedAuthority: string | null | undefined = undefined;
  private announcedStatus?: NexusStatus;
  private lastKnownLocalGatewayUrl: string | null = null;
  private discoveredGateway: string | null = null;
  private discoveredGatewayNodeId: string | null = null;
  private bridgeSourceGeneration: string | null = null;
  private bridgeGenerationRetryEpoch: number | null = null;
  private statusInFlightCount = 0;

  /** True while a live status read is currently in flight. */
  get statusInFlight(): boolean {
    return this.statusInFlightCount > 0;
  }
  private lastKnownLocalNodeId: string | null = null;
  private lastGatewayProbeConnected: boolean | null = null;
  private bridgeAgentsSource: {
    isActive(): boolean;
    nodeId(): string | null;
    refresh(): Promise<void>;
    isSendReady?: () => boolean;
    isLifecycleReady?: () => boolean;
    isTerminalReady?: () => boolean;
    isAgentOpsReady?: () => boolean;
  } | null = null;
  private bridgeChannelsSource: {
    isActive(): boolean;
    refresh(): Promise<void>;
  } | null = null;

  setBridgeChannelsSource(
    source: {
      isActive(): boolean;
      refresh(): Promise<void>;
    } | null,
  ): void {
    this.bridgeChannelsSource = source;
  }

  private useBridgeForThreads(status: NexusStatus, useBridgeAgents: boolean): boolean {
    return (
      isBridgeOnlyAuthority(status.gatewayUrl) ||
      Boolean(useBridgeAgents && this.bridgeChannelsSource?.isActive())
    );
  }

  private recordLocalNodeAddress(
    nodeId: string | null | undefined,
    url: string | null | undefined,
  ): void {
    const cleanNode = (nodeId ?? "").trim();
    const cleanUrl = (url ?? "").trim();
    if (isLocalHttpGatewayUrl(cleanUrl)) {
      const normalized = normalizeGatewayUrl(cleanUrl);
      if (normalized) {
        this.lastKnownLocalGatewayUrl = normalized;
        if (cleanNode) {
          this.lastKnownLocalNodeId = cleanNode;
          writePersistedLocalNodeAddress(cleanNode, normalized);
        }
      }
    } else if (cleanNode && cleanUrl && cleanUrl !== LOCAL_BRIDGE_AUTHORITY) {
      const normalized = normalizeGatewayUrl(cleanUrl);
      if (normalized) {
        writePersistedLocalNodeAddress(cleanNode, normalized);
      }
    }
  }

  /**
   * Returns the proven-alive Gateway URL for Gateway history reads, or null
   * when no reachable Gateway is known.
   *
   * In local bridge mode (`recordingMode === "bridge"` / `bridge://local`),
   * this comes strictly from the proven-alive `localGatewayUrl` reported by
   * the backend (`discoveredGateway`) rather than inferring unavailability
   * from the connection kind.
   */
  gatewayHistoryUrl(): string | null {
    if (this.snapshot.gatewayOffline) return null;
    if (this.lastGatewayProbeConnected === false) return null;
    if (this.discoveredGateway) return this.discoveredGateway;
    const status = this.snapshot.status;
    if (!status || status.connected !== true) return null;
    if (isLocalHttpGatewayUrl(status.localGatewayUrl)) {
      return normalizeGatewayUrl(status.localGatewayUrl!);
    }
    if (status.recordingMode === "bridge") return null;
    const url = status.gatewayUrl?.trim();
    if (!url || url.startsWith("bridge://")) return null;
    return normalizeGatewayUrl(url);
  }

  /**
   * True when a real Nexus Gateway is currently reachable for Gateway history
   * reads (direct Gateway mode or local bridge with a proven-alive localGatewayUrl).
   */
  isGatewayHistoryAvailable(): boolean {
    return this.gatewayHistoryUrl() !== null;
  }

  /** True once `nexus.status` has completed at least one probe (or offline transition). */
  hasProbedGatewayStatus(): boolean {
    return this.lastGatewayProbeConnected !== null;
  }

  /** The remembered or proven local Gateway address for a node, if one is known. */
  knownLocalAddressForNode(nodeId?: string | null): string | null {
    const node = (nodeId ?? this.snapshot.status?.nodeId ?? "").trim();
    return node ? this.knownGatewayUrlForNode(node) : null;
  }

  private knownGatewayUrlForNode(bridgeNodeId: string): string | null {
    // Prefer a freshly probed, proven-alive local Gateway URL for the same node
    // over stale in-memory or persisted addresses (e.g. after a local Gateway port change).
    if (
      this.discoveredGateway &&
      (!this.discoveredGatewayNodeId || this.discoveredGatewayNodeId === bridgeNodeId)
    ) {
      return this.discoveredGateway;
    }
    const currentStatus = this.snapshot.status;
    if (
      currentStatus?.nodeId?.trim() === bridgeNodeId &&
      currentStatus.gatewayUrl &&
      currentStatus.gatewayUrl !== LOCAL_BRIDGE_AUTHORITY
    ) {
      return normalizeGatewayUrl(currentStatus.gatewayUrl);
    }
    if (
      currentStatus?.nodeId?.trim() === bridgeNodeId &&
      currentStatus.offlineGatewayUrl &&
      currentStatus.offlineGatewayUrl !== LOCAL_BRIDGE_AUTHORITY
    ) {
      return normalizeGatewayUrl(currentStatus.offlineGatewayUrl);
    }
    if (this.lastKnownLocalNodeId === bridgeNodeId && this.lastKnownLocalGatewayUrl) {
      return this.lastKnownLocalGatewayUrl;
    }
    const persisted = readPersistedLocalNodeAddress();
    if (persisted && persisted.nodeId === bridgeNodeId) {
      return normalizeGatewayUrl(persisted.gatewayUrl);
    }
    if (persisted && persisted.nodeId !== bridgeNodeId) return null;
    if (
      currentStatus?.connected !== true &&
      isLocalHttpGatewayUrl(currentStatus?.offlineGatewayUrl)
    ) {
      return normalizeGatewayUrl(currentStatus!.offlineGatewayUrl!);
    }
    if (isLocalHttpGatewayUrl(this.snapshot.bootGateway)) {
      return normalizeGatewayUrl(this.snapshot.bootGateway!);
    }
    return null;
  }

  private omitErrorKeys(
    current: Readonly<Record<string, string>>,
    keys: readonly string[],
  ): Readonly<Record<string, string>> {
    let changed = false;
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(current)) {
      if (keys.includes(k)) {
        changed = true;
        continue;
      }
      next[k] = v;
    }
    return changed ? next : current;
  }

  attachBridgeAgents(
    source: {
      isActive(): boolean;
      nodeId(): string | null;
      refresh(): Promise<void>;
      isSendReady?: () => boolean;
      isLifecycleReady?: () => boolean;
      isTerminalReady?: () => boolean;
      isAgentOpsReady?: () => boolean;
    } | null,
  ): void {
    this.bridgeAgentsSource = source;
  }

  /** Re-sync writeAuthenticated and agentLifecycleAuthorized when the local bridge switches or capabilities change. */
  syncBridgeSendAuth(): void {
    if (this.disposed) return;
    const status = this.snapshot.status;
    if (!status?.connected) return;
    const bridgeOwned =
      status.recordingMode === "bridge" || status.gatewayUrl === LOCAL_BRIDGE_AUTHORITY;
    const bridgeSendReady = this.bridgeAgentsSource?.isSendReady?.() === true;
    const bridgeLifecycleReady = this.bridgeAgentsSource?.isLifecycleReady?.() === true;
    const bridgeTerminalReady = this.bridgeAgentsSource?.isTerminalReady?.() === true;
    const bridgeAgentOpsReady = this.bridgeAgentsSource?.isAgentOpsReady?.() === true;
    const localBridgeMatch =
      bridgeOwned ||
      (this.bridgeAgentsSource?.isActive() === true &&
        Boolean(status.nodeId?.trim()) &&
        this.bridgeAgentsSource.nodeId() === status.nodeId?.trim());
    if (
      localBridgeMatch &&
      (bridgeSendReady || bridgeLifecycleReady || bridgeTerminalReady || bridgeAgentOpsReady)
    ) {
      const nextWrite = status.writeAuthenticated === true || bridgeSendReady;
      const nextLifecycle = status.agentLifecycleAuthorized === true || bridgeLifecycleReady;
      const nextLaunchModel = status.launchModelAvailable === true || (bridgeOwned && bridgeLifecycleReady);
      const nextReturnStarting = status.returnWhenStartingAvailable === true || (bridgeOwned && bridgeLifecycleReady);
      const nextLocalTerminals = status.localAgentTerminals === true || bridgeTerminalReady;
      const nextAvatar = status.agentAvatarAvailable === true || bridgeAgentOpsReady;
      if (
        (status.writeAuthenticated === true) === nextWrite &&
        (status.agentLifecycleAuthorized === true) === nextLifecycle &&
        (status.launchModelAvailable === true) === nextLaunchModel &&
        (status.returnWhenStartingAvailable === true) === nextReturnStarting &&
        (status.localAgentTerminals === true) === nextLocalTerminals &&
        (status.agentAvatarAvailable === true) === nextAvatar
      ) {
        return;
      }
      const nextStatus: NexusStatus = {
        ...status,
        ...(nextWrite ? { writeAuthenticated: true } : {}),
        ...(nextLifecycle ? { agentLifecycleAuthorized: true } : {}),
        ...(nextLaunchModel ? { launchModelAvailable: true } : {}),
        ...(nextReturnStarting ? { returnWhenStartingAvailable: true } : {}),
        ...(nextLocalTerminals ? { localAgentTerminals: true } : {}),
        ...(nextAvatar ? { agentAvatarAvailable: true } : {}),
      };
      this.commitChanged({ status: sameValue(this.snapshot.status, nextStatus) });
      return;
    }
    if (!bridgeOwned) return;
    if (status.writeAuthenticated !== true && status.agentLifecycleAuthorized !== true) return;
    const nextStatus: NexusStatus = {
      ...status,
      writeAuthenticated: undefined,
      agentLifecycleAuthorized: undefined,
    };
    this.commitChanged({ status: sameValue(this.snapshot.status, nextStatus) });
  }

  /** Record a bridge agent-list read failure without clearing unrelated errors or pretending the list is empty. */
  applyBridgeRosterError(message: string): void {
    if (this.disposed) return;
    const currentStatus = this.snapshot.status;
    if (
      currentStatus?.connected === true &&
      !canBridgeTakeOverLocalNode({
        bridgeNodeId: this.bridgeAgentsSource?.nodeId(),
        gatewayStatus: currentStatus,
      })
    ) {
      return;
    }
    const previous = this.snapshot;
    const nextErrors =
      previous.errors.members === message
        ? previous.errors
        : { ...previous.errors, members: message };
    this.commitChanged({
      loading: false,
      errors: sameValue(previous.errors, nextErrors),
    });
  }

  /** Apply a local bridge agent roster/status snapshot into the single fleet store. */
  applyBridgeRoster(update: BridgeFleetUpdate): void {
    if (this.disposed) return;
    const currentStatus = this.snapshot.status;
    const bridgeNodeId = update.viewer?.nodeId?.trim() || null;
    if (!canBridgeTakeOverLocalNode({ bridgeNodeId, gatewayStatus: currentStatus })) {
      // Different node (e.g., loopback tunnel to another computer) or missing node id:
      // never hijack an active Gateway; if Gateway is disconnected and bridge omitted nodeId, fail loudly.
      if (currentStatus?.connected !== true && !bridgeNodeId) {
        this.applyBridgeRosterError("Could not confirm which Nexus node this bridge belongs to.");
      }
      return;
    }
    const localOperatorName = update.viewer?.localOperatorName?.trim() || null;
    const localOperatorProject = update.viewer?.localOperatorProject?.trim() || null;
    if (!localOperatorName || !localOperatorProject || !bridgeNodeId) {
      this.applyBridgeRosterError("Could not confirm your identity on Nexus.");
      return;
    }
    const knownAddress = this.knownGatewayUrlForNode(bridgeNodeId);
    const resolvedGatewayUrl = nexusAddress(LOCAL_BRIDGE_AUTHORITY, knownAddress);
    if (knownAddress) {
      this.recordLocalNodeAddress(bridgeNodeId, knownAddress);
    }
    const bridgeSendReady = this.bridgeAgentsSource?.isSendReady?.() === true;
    const bridgeLifecycleReady = this.bridgeAgentsSource?.isLifecycleReady?.() === true;
    const bridgeTerminalReady = this.bridgeAgentsSource?.isTerminalReady?.() === true;
    const bridgeAgentOpsReady = this.bridgeAgentsSource?.isAgentOpsReady?.() === true;
    const nextStatus: NexusStatus =
      // A Gateway grant and source generation cannot authorize the local bridge.
      currentStatus?.connected === true &&
      currentStatus.recordingMode !== "gateway" &&
      currentStatus.nodeId?.trim() === bridgeNodeId
        ? {
            ...currentStatus,
            recordingMode: "bridge",
            nodeId: bridgeNodeId,
            gatewayUrl: resolvedGatewayUrl,
            localGatewayUrl: this.discoveredGateway,
            ...(this.bridgeSourceGeneration
              ? { sourceGeneration: this.bridgeSourceGeneration }
              : currentStatus.sourceGeneration
                ? { sourceGeneration: currentStatus.sourceGeneration }
                : {}),
            localOperatorName,
            localOperatorProject,
            ...(currentStatus.writeAuthenticated === true || bridgeSendReady
              ? { writeAuthenticated: true }
              : {}),
            ...(currentStatus.agentLifecycleAuthorized === true || bridgeLifecycleReady
              ? { agentLifecycleAuthorized: true }
              : {}),
            ...(currentStatus.launchModelAvailable === true ||
            (resolvedGatewayUrl === LOCAL_BRIDGE_AUTHORITY && bridgeLifecycleReady)
              ? { launchModelAvailable: true }
              : {}),
            ...(currentStatus.returnWhenStartingAvailable === true ||
            (resolvedGatewayUrl === LOCAL_BRIDGE_AUTHORITY && bridgeLifecycleReady)
              ? { returnWhenStartingAvailable: true }
              : {}),
            ...(currentStatus.localAgentTerminals === true || bridgeTerminalReady
              ? { localAgentTerminals: true }
              : {}),
            ...(currentStatus.agentAvatarAvailable === true || bridgeAgentOpsReady
              ? { agentAvatarAvailable: true }
              : {}),
          }
        : {
            configured: true,
            connected: true,
            nodeId: bridgeNodeId,
            recordingMode: "bridge",
            gatewayUrl: resolvedGatewayUrl,
            localGatewayUrl: this.discoveredGateway,
            ...(this.bridgeSourceGeneration ? { sourceGeneration: this.bridgeSourceGeneration } : {}),
            localOperatorName,
            localOperatorProject,
            ...(bridgeSendReady ? { writeAuthenticated: true } : {}),
            ...(bridgeLifecycleReady
              ? {
                  agentLifecycleAuthorized: true,
                  launchModelAvailable: true,
                  returnWhenStartingAvailable: true,
                }
              : {}),
            ...(bridgeTerminalReady ? { localAgentTerminals: true } : {}),
            ...(bridgeAgentOpsReady ? { agentAvatarAvailable: true } : {}),
          };
    if (this.offlineViewer) this.revokeOfflineView();
    this.announceAuthority(nextStatus);
    const currentGateway = nextStatus.gatewayUrl?.trim() ?? "";
    const visibleMembers = update.members.filter(
      (member) => !this.isMemberTombstoned(member, currentGateway),
    );
    const previous = this.snapshot;
    const nextMembers = sameRows(previous.members, visibleMembers, memberRowKey);
    const nextRuntimes = sameValue(previous.runtimes, update.runtimes);
    const nextQuestions = sameValue(previous.bridgeOpenQuestions, update.openQuestionsByAgent);
    const nextErrors = this.omitErrorKeys(previous.errors, ["members"]);
    this.commitChanged(
      {
        loading: false,
        gatewayOffline: false,
        ...(previous.statusRetryPending ? { statusRetryPending: false } : {}),
        ...(previous.hydratedFromCache ? { hydratedFromCache: false } : {}),
        status: sameValue(previous.status, nextStatus),
        members: nextMembers,
        runtimes: nextRuntimes,
        runtimesAuthoritative: true,
        avatars: nextMembers === previous.members ? previous.avatars : buildAvatars(nextMembers),
        bridgeOpenQuestions: nextQuestions,
        errors: sameValue(previous.errors, nextErrors),
      },
      { rosterRead: true },
    );
    const now = Date.now();
    this.lastProvedRefresh = {
      seq: ++this.refreshSeq,
      sourceEpoch: this.snapshot.sourceEpoch ?? 0,
      status: nextStatus,
    };
    this.lastStatusVerifiedAt = now;
    this.lastRosterRefreshAt = now;
  }

  /** Apply a local bridge channel list update into the single fleet store. */
  applyBridgeThreads(threads: readonly NexusThread[]): void {
    if (this.disposed) return;
    const currentStatus = this.snapshot.status;
    if (
      currentStatus?.connected === true &&
      !canBridgeTakeOverLocalNode({
        bridgeNodeId: this.bridgeAgentsSource?.nodeId(),
        gatewayStatus: currentStatus,
      })
    ) {
      return;
    }
    const previous = this.snapshot;
    const nextThreads = sameRows(previous.threads, threads, threadRowKey);
    const nextErrors = this.omitErrorKeys(previous.errors, ["threads"]);
    this.lastThreadsRefreshedAt = Date.now();
    this.commitChanged({
      threads: nextThreads,
      errors: sameValue(previous.errors, nextErrors),
    });
  }

  /** Bump a channel's live revision & lastAt when a bridge `live.message` arrives. */
  bumpBridgeThreadRevision(threadName: string, lastAt?: number): void {
    if (this.disposed) return;
    const clean = threadName.trim();
    if (!clean) return;
    const previous = this.snapshot;
    const key = `thread:${clean}`;
    const nextRevs: Record<string, number> = {
      ...previous.conversationRevisions,
      [key]: (previous.conversationRevisions[key] ?? 0) + 1,
    };
    let nextThreads = previous.threads;
    if (typeof lastAt === "number" && Number.isFinite(lastAt)) {
      const idx = previous.threads.findIndex((t) => t.name === clean);
      if (idx >= 0) {
        const cur = previous.threads[idx]!;
        if (cur.lastAt === null || lastAt >= cur.lastAt) {
          const copy = [...previous.threads];
          copy[idx] = { ...cur, lastAt };
          nextThreads = copy;
        }
      }
    }
    this.commitChanged({
      threads: nextThreads,
      conversationRevisions: nextRevs,
    });
  }

  // A cold phone can already paint its exact cached roster while the live
  // roster loads. Use the same live status proof for display reads only;
  // actions still require the fully published snapshot.
  get cacheStatus(): NexusStatus | null {
    return this.replacingPublishedAuthority ? null : this.announcedStatus ?? this.snapshot.status;
  }

  /** Only a confirmed phone viewer can browse exact saved pages before the
   * first roster arrives. This never publishes status or proves a live lane. */
  get phoneRosterPreviewGateway(): string | null {
    const status = this.announcedStatus;
    if (this.disposed || !this.snapshot.hydratedFromCache || this.snapshot.status ||
        this.snapshot.gatewayOffline || !phoneCacheActive() || status?.recordingMode !== "gateway" ||
        !hasPhoneViewer(status)) return null;
    return status.gatewayUrl ?? null;
  }

  private retireColdRoster(): Partial<NexusSnapshot> {
    return this.snapshot.hydratedFromCache && !this.snapshot.status
      ? { members: [], threads: [], runtimes: [], avatars: new Map(), hydratedFromCache: false }
      : {};
  }

  /** The status response retires a different viewer immediately, even before
   * the first roster publishes it. Only a genuinely cold store has no proof yet. */
  get cacheAuthority(): string | null | undefined {
    if (this.announcedStatus) return viewerAuthorityKeyFromStatus(this.announcedStatus);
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
    const currentStatus = this.snapshot.status;
    if (
      currentStatus?.recordingMode === "bridge" ||
      currentStatus?.gatewayUrl === LOCAL_BRIDGE_AUTHORITY
    ) {
      return false;
    }
    if (!gateway || (epoch !== this.snapshot.sourceEpoch &&
        !(this.offlineViewer && epoch === this.offlineReadEpoch))) return false;
    if (isGatewayTransportFailure(error, gateway) || isMobileTransportFailure(error)) {
      return this.holdOffline(
        gateway,
        isMobileTransportFailure(error) ? "Reconnecting to Gateway…" : String(error),
        probe,
      );
    }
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

  /** Hold the currently proved viewer read-only during a mobile/transport reconnect. */
  holdOfflineForTransport(error = "Reconnecting to Gateway…"): boolean {
    const viewer = this.offlineViewer ?? this.snapshot.status;
    if (!viewer?.gatewayUrl) return false;
    return this.holdOffline(viewer.gatewayUrl, error);
  }

  private holdOffline(gateway: string, error: string, probe?: RecoveryProbe): boolean {
    if (this.disposed) return false;
    const viewer = this.offlineViewer ?? this.snapshot.status;
    if (
      viewer?.recordingMode === "bridge" ||
      viewer?.gatewayUrl === LOCAL_BRIDGE_AUTHORITY
    ) {
      return false;
    }
    if (this.replacingPublishedAuthority || !viewer?.connected || !viewer.writeAuthenticated ||
        !viewer.localOperatorName || !viewer.localOperatorProject || viewer.gatewayUrl !== gateway) return false;
    if (!this.offlineViewer && this.snapshot.rosterEpoch !== this.snapshot.sourceEpoch) return false;
    if (probe) {
      this.recoveryProbes.set(probe.key, probe);
      this.recoveryFailureRevision++;
    }
    if (!this.offlineViewer) {
      this.lastGatewayProbeConnected = false;
      this.discoveredGateway = null;
      this.discoveredGatewayNodeId = null;
      this.bridgeSourceGeneration = null;
      this.clearPendingConversationFlush();
      this.offlineReadEpoch = this.snapshot.sourceEpoch;
      this.offlineViewer = viewer;
      this.commit({ gatewayOffline: true, loading: false, errors: {}, runtimesAuthoritative: false,
        status: { ...viewer, connected: false, writeAuthenticated: false, error } });
    }
    return true;
  }

  private revokeOfflineView(): void {
    if (this.disposed) return;
    this.clearPendingConversationFlush();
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
      // A restarted Gateway rotates sourceGeneration while keeping the
      // same proved viewer (Gateway URL + minted operator name/project + writeAuth).
      // Preserve the held offline view through recovery probes instead of blanking.
      const sameProvedOfflineViewer =
        key === sourceAuthorityKey(this.offlineViewer) ||
        (viewerAuthorityKeyFromStatus(status) !== null &&
          viewerAuthorityKeyFromStatus(status) === viewerAuthorityKeyFromStatus(this.offlineViewer) &&
          Boolean(
            status.writeAuthenticated &&
            status.localOperatorName?.trim() &&
            status.localOperatorProject?.trim(),
          ));
      if (sameProvedOfflineViewer) return;
      this.revokeOfflineView();
    }
    if (key === sourceAuthorityKey(this.snapshot.status) || key === this.announcedAuthority) return;
    this.announcedAuthority = key;
    this.announcedStatus = status;
    this.clearPendingRosterRefresh();
    this.unknownSessionRefreshAt.clear();
    this.lastStatusVerifiedAt = 0;
    this.lastRosterRefreshAt = 0;
    this.lastThreadsRefreshedAt = 0;
    const prev = this.snapshot;
    this.snapshot = { ...this.snapshot, ...this.retireColdRoster(),
      sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1, rosterEpoch: null };
    for (const listener of this.listeners) listener();
    this.notifyScopedListeners(prev, this.snapshot);
  }

  /** An operator identity change the owner knows of (sign-in as someone
   * else): a new source epoch, with no roster proved for it yet. */
  noteAuthorityChange(): void {
    if (this.disposed) return;
    // A refresh requested for the new Gateway/credentials must not join the
    // old authority's in-flight status or queue probe.
    this.refreshInFlight = null;
    this.scopedRefreshInFlight = null;
    this.clearPendingRosterRefresh();
    this.unknownSessionRefreshAt.clear();
    this.lastStatusVerifiedAt = 0;
    this.lastRosterRefreshAt = 0;
    this.lastThreadsRefreshedAt = 0;
    this.refreshPending = false;
    this.refreshCanQueuePending = false;
    const followUp = this.refreshFollowUp;
    this.refreshFollowUp = null;
    followUp?.resolve();
    this.announcedAuthority = undefined;
    this.announcedStatus = undefined;
    if (this.offlineViewer) { this.revokeOfflineView(); return; }
    this.pushUnsupportedGateway = null;
    this.pendingPushCapability = null;
    const prev = this.snapshot;
    this.snapshot = {
      ...this.snapshot,
      ...this.retireColdRoster(),
      sourceEpoch: (this.snapshot.sourceEpoch ?? 0) + 1,
      rosterEpoch: null,
      ...(this.snapshot.gatewayPushUnsupported
        ? { gatewayPushUnsupported: false, gatewayPushUnsupportedError: null }
        : {}),
    };
    for (const listener of this.listeners) listener();
    this.notifyScopedListeners(prev, this.snapshot);
  }

  /** The generic bus lane: every subscribed reserved `sys.*` developer event
   * arrives here verbatim (on the lens.nexus/agents lane, B1);
   * this router keys on `kind`. Today: `agent_lifecycle` (sys.fleet.status) —
   * `status` patches the matching member's presence in place; `spawned`/
   * `removed` change the roster's shape, so they trigger ONE re-read —
   * event-driven, not polled. New kinds = new arms, the transport is done. */
  applyBusEvent(event: {
    kind?: string;
    topic?: string;
    lifecycle?: string;
    sessionId?: string;
    currentWork?: string | null;
    subagents?: unknown;
    turnActive?: boolean;
    backgroundTasks?: number;
    thread?: string;
    dm?: string;
    from?: string;
    gatewayUrl?: string;
    state?: string;
    supported?: boolean;
    error?: string;
    data?: {
      t?: string;
      presence?: string;
      error?: string;
      currentWork?: string | null;
      subagents?: unknown;
      turnActive?: boolean;
      backgroundTasks?: number;
    };
  }): void {
    if (this.disposed) return;
    if (event.kind === "gateway_connection") {
      // A dropped socket requests evidence; it cannot itself retire a viewer.
      // Ignore a delayed stream signal for a Gateway this view has left.
      if (typeof event.gatewayUrl === "string" &&
          event.gatewayUrl && event.gatewayUrl === this.snapshot.status?.gatewayUrl) {
        if (event.state === "disconnected") {
          void this.refresh();
        } else if (
          event.state === "connected" &&
          (this.snapshot.gatewayOffline || !this.snapshot.status?.connected)
        ) {
          void this.refresh();
        }
      }
      return;
    }
    if (this.snapshot.gatewayOffline) return;
    if (event.kind === "gateway_push_capability") {
      const activeGateway = normalizeGatewayUrl(this.snapshot.status?.gatewayUrl ?? "");
      const eventGateway =
        typeof event.gatewayUrl === "string" ? normalizeGatewayUrl(event.gatewayUrl) : "";
      const errorText =
        typeof event.error === "string" && event.error.trim() ? event.error.trim() : null;
      if (this.snapshot.status?.connected !== true || !activeGateway) {
        // Cold-boot race: buffer until status.connected commits for the matching Gateway.
        if (eventGateway && typeof event.supported === "boolean") {
          this.pendingPushCapability = {
            gatewayUrl: eventGateway,
            supported: event.supported,
            error: event.supported ? null : errorText,
          };
        }
        return;
      }
      if (eventGateway && eventGateway !== activeGateway) {
        return;
      }
      this.pendingPushCapability = null;
      if (event.supported === false) {
        this.pushUnsupportedGateway = activeGateway;
        if (
          this.snapshot.gatewayPushUnsupported !== true ||
          this.snapshot.gatewayPushUnsupportedError !== errorText
        ) {
          this.commit({
            gatewayPushUnsupported: true,
            gatewayPushUnsupportedError: errorText,
          });
        }
      } else if (event.supported === true) {
        this.pushUnsupportedGateway = null;
        if (this.snapshot.gatewayPushUnsupported) {
          this.commit({
            gatewayPushUnsupported: false,
            gatewayPushUnsupportedError: null,
          });
        }
      }
      return;
    }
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
      this.pendingConversationRevisions.set(
        key,
        (this.pendingConversationRevisions.get(key) ?? 0) + 1,
      );
      const now = Date.now();
      const withinWindow =
        this.messageCoalesceMs > 0 &&
        this.lastConversationCommitAt > 0 &&
        now - this.lastConversationCommitAt < this.messageCoalesceMs;
      if (!withinWindow) {
        this.flushPendingConversationRevisions();
        return;
      }
      if (this.conversationCoalesceTimer === null) {
        const waitMs = Math.max(
          1,
          this.messageCoalesceMs - (now - this.lastConversationCommitAt),
        );
        this.conversationCoalesceTimer = setTimeout(() => {
          this.conversationCoalesceTimer = null;
          this.flushPendingConversationRevisions();
        }, waitMs);
      }
      return;
    }
    if (event.kind !== "agent_lifecycle") return;
    if (event.topic === "sys.agent.lifecycle" || event.data?.t === "agent.lifecycle") {
      return;
    }
    // Presence-bearing transitions. `status` carries the new presence inline and is
    // patched in place below; the daemon's lifecycle transitions (`started`/`resume`
    // when a session revives, `stopped`/`offline` when it dies — e.g. the boot
    // presume-dead pass after a daemon restart) carry NO presence payload, so the
    // roster must be re-read. Ignoring them froze the rail on stale "offline" rows
    // after every daemon bounce while REST truth said online.
    if (
      event.lifecycle === "spawned" ||
      event.lifecycle === "removed" ||
      event.lifecycle === "started" ||
      event.lifecycle === "resume" ||
      event.lifecycle === "mode_switched" ||
      event.lifecycle === "stopped" ||
      event.lifecycle === "offline" ||
      event.lifecycle === "rename" ||
      event.lifecycle === "resync"
    ) {
      if (event.lifecycle === "spawned" || event.lifecycle === "removed") {
        this.unknownSessionRefreshAt.clear();
      }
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
    const rawHasCurrentWork =
      Object.prototype.hasOwnProperty.call(event, "currentWork") ||
      (event.data !== undefined &&
        Object.prototype.hasOwnProperty.call(event.data, "currentWork"));
    const rawCurrentWork = Object.prototype.hasOwnProperty.call(
      event,
      "currentWork",
    )
      ? event.currentWork
      : event.data?.currentWork;
    const erroredDetail =
      presence === "errored"
        ? (typeof event.data?.error === "string" && event.data.error.trim()
            ? event.data.error.trim()
            : typeof event.error === "string" && event.error.trim()
              ? event.error.trim()
              : undefined)
        : undefined;
    const matchedMemberBefore = event.sessionId
      ? this.snapshot.members.find(
          (member) => member.sessionId === event.sessionId,
        )
      : undefined;
    const clearStaleErrorWork =
      !rawHasCurrentWork &&
      presence === "online" &&
      matchedMemberBefore?.presence === "errored";
    const hasCurrentWork =
      rawHasCurrentWork || erroredDetail !== undefined || clearStaleErrorWork;
    const resolvedCurrentWork = rawHasCurrentWork
      ? (rawCurrentWork ?? null)
      : erroredDetail !== undefined
        ? erroredDetail
        : null;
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
    const rawTurnActive =
      typeof event.data?.turnActive === "boolean"
        ? event.data.turnActive
        : typeof event.turnActive === "boolean"
          ? event.turnActive
          : undefined;
    const rawBackgroundTasks =
      typeof event.data?.backgroundTasks === "number"
        ? event.data.backgroundTasks
        : typeof event.backgroundTasks === "number"
          ? event.backgroundTasks
          : undefined;
    const hasTurnActive = rawTurnActive !== undefined;
    const hasBackgroundTasks = rawBackgroundTasks !== undefined;
    if (
      !event.sessionId ||
      (typeof presence !== "string" &&
        !hasCurrentWork &&
        !hasSubagents &&
        !hasTurnActive &&
        !hasBackgroundTasks)
    ) {
      return;
    }
    const revision = ++this.fleetRevision;
    if (typeof presence === "string" || hasCurrentWork || hasTurnActive || hasBackgroundTasks) {
      if (this.memberLivePatches.size >= 2048) this.memberLivePatches.clear();
      const previousPatch = this.memberLivePatches.get(event.sessionId);
      this.memberLivePatches.set(event.sessionId, {
        ...previousPatch,
        revision,
        ...(typeof presence === "string" ? { presence } : {}),
        ...(hasCurrentWork ? { currentWork: resolvedCurrentWork } : {}),
        ...(hasTurnActive ? { turnActive: rawTurnActive } : {}),
        ...(hasBackgroundTasks ? { backgroundTasks: rawBackgroundTasks } : {}),
      });
    }
    if (hasSubagents) {
      if (this.runtimeLivePatches.size >= 2048) this.runtimeLivePatches.clear();
      this.runtimeLivePatches.set(event.sessionId, {
        revision,
        subagents: nextSubagents,
      });
    }
    const matchedMember = this.snapshot.members.find(
      (member) => member.sessionId === event.sessionId,
    );
    const matched = matchedMember !== undefined;
    if (!matched) {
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
      if (runtimesChanged) this.commit({ runtimes });
      // first sighting of an unmatched session refreshes immediately,
      // but repeated status ticks for a non-member/ephemeral runtime must not
      // trigger an unbounded refresh storm.
      const now = Date.now();
      const lastUnknownRefresh = this.unknownSessionRefreshAt.get(event.sessionId) ?? 0;
      if (
        this.unknownSessionRefreshCooldownMs === 0 ||
        now - lastUnknownRefresh >= this.unknownSessionRefreshCooldownMs
      ) {
        if (this.unknownSessionRefreshAt.size >= 512) this.unknownSessionRefreshAt.clear();
        this.unknownSessionRefreshAt.set(event.sessionId, now);
        void this.refresh();
      }
      return;
    }
    this.lastInlineStatusPatchAt = Date.now();
    this.pendingStatusSessionIds.add(event.sessionId);
    const presenceChanged =
      typeof presence === "string" && matchedMember.presence !== presence;
    if (typeof presence === "string") {
      logAgentActivityTransition({
        sessionId: event.sessionId,
        agent: matchedMember.name,
        nextState: presence,
        source: "presence",
      });
    }
    const documentHidden =
      typeof document !== "undefined" && Boolean(document.hidden);
    const now = Date.now();
    const withinWindow =
      !presenceChanged &&
      !documentHidden &&
      this.statusCoalesceMs > 0 &&
      this.lastStatusCommitAt > 0 &&
      now - this.lastStatusCommitAt < this.statusCoalesceMs;
    if (!withinWindow) {
      this.flushPendingStatusPatches();
      return;
    }
    if (this.statusCoalesceTimer === null) {
      const waitMs = Math.max(1, this.statusCoalesceMs - (now - this.lastStatusCommitAt));
      this.statusCoalesceTimer = setTimeout(() => {
        this.statusCoalesceTimer = null;
        this.flushPendingStatusPatches();
      }, waitMs);
    }
  }

  /** Seed a newly launched `"starting"` member before the next roster refresh
   * catches up so its chat and fleet entry appear at once. Never overwrites an
   * already-present member or crosses Gateways. */
  seedStartingMember(input: {
    name: string;
    agentId: string;
    sessionId: string;
    agent: string;
    project?: string | null;
    role?: string | null;
    gatewayUrl?: string | null;
  }): void {
    if (this.disposed || this.snapshot.gatewayOffline) return;
    const expectedGateway = input.gatewayUrl
      ? normalizeGatewayUrl(input.gatewayUrl)
      : "";
    const activeGateway = normalizeGatewayUrl(
      this.snapshot.status?.gatewayUrl ?? "",
    );
    if (expectedGateway && activeGateway && expectedGateway !== activeGateway) {
      return;
    }
    if (
      this.snapshot.members.some(
        (member) => member.sessionId === input.sessionId,
      )
    ) {
      return;
    }
    const livePatch = this.memberLivePatches.get(input.sessionId);
    const seeded: NexusMember = {
      agentId: input.agentId,
      name: input.name,
      sessionId: input.sessionId,
      agent: input.agent,
      role: input.role ?? null,
      ...(input.project ? { project: input.project } : {}),
      presence: livePatch?.presence ?? "starting",
      currentWork:
        livePatch && Object.prototype.hasOwnProperty.call(livePatch, "currentWork")
          ? (livePatch.currentWork ?? null)
          : null,
    };
    this.commit({ members: [...this.snapshot.members, seeded] });
  }

  /** One refresh cycle: status first (gateway down = first-class state that
   * short-circuits the rest), then the reads in parallel. */
  /** sequence number of the most recently STARTED refresh (see provedStatusSince). */
  refreshSequence(): number {
    return this.refreshSeq;
  }

  /**
   * the status a refresh that STARTED after `since` published together with its own roster,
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

  watchDesktopStartup(host: NonNullable<Window["lensElectron"]>): () => void {
    if (!host.onNexusStatus) return () => {};
    const STARTUP_GRACE_MS = 120_000;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastHealthyBootId: string | null = null;
    let grace = true;
    let startupExpired = false;
    const bootCutoff = setTimeout(() => {
      grace = false;
      if (this.snapshot.bootGateway) this.commit({ bootGateway: undefined });
    }, 20_000);
    let startupCutoff: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      startupExpired = true;
      if (this.snapshot.localStarting || this.snapshot.localFirstStart) {
        this.commit({ localStarting: false, localFirstStart: false, localStartEnded: true });
      }
    }, STARTUP_GRACE_MS);
    const armStartupCutoff = (ms: number) => {
      if (startupCutoff) clearTimeout(startupCutoff);
      startupCutoff = setTimeout(() => {
        startupExpired = true;
        if (this.snapshot.localStarting || this.snapshot.localFirstStart) {
          this.commit({ localStarting: false, localFirstStart: false, localStartEnded: true });
        }
      }, Math.max(0, ms));
    };
    // A local Gateway can answer status before desktop enrollment permits
    // roster reads. Keep the bounded startup retry alive through that gap.
    const localRosterPending = () => isLocalHttpGatewayUrl(this.snapshot.status?.gatewayUrl)
      && this.snapshot.status?.connected && !isRosterCurrentForAuthority(this.snapshot);
    const connected = () => this.snapshot.status?.connected && !this.snapshot.gatewayOffline && !localRosterPending();
    const update = (starting: boolean, firstStart = false) => {
      if (starting && startupExpired) return;
      const nextFirst = starting && firstStart;
      if (this.snapshot.localStartEnded && (starting || connected())) this.commit({ localStartEnded: false });
      if (!!this.snapshot.localStarting !== starting || !!this.snapshot.localFirstStart !== nextFirst) {
        this.commit({ localStarting: starting, localFirstStart: nextFirst });
      }
    };
    const formatSupervisorDetails = (
      status: Parameters<Parameters<typeof host.onNexusStatus>[0]>[0],
    ): string => {
      const lines = [
        status.lensVersion ? `Lens: ${status.lensVersion}` : "",
        status.nexusVersion || status.expectedNexusVersion
          ? `Nexus: ${status.nexusVersion ?? status.expectedNexusVersion}`
          : "",
        `State: ${status.state} (${status.ownership})`,
        status.lastHealth?.reason ? `Health: ${status.lastHealth.reason}` : "",
        status.lastError ? `Error: ${status.lastError}` : "",
        status.failureDetail && status.failureDetail !== status.lastError
          ? `Details:\n${status.failureDetail}`
          : "",
        status.logFilePath ? `Log: ${status.logFilePath}` : "",
      ].filter(Boolean);
      return lines.join("\n");
    };
    const receive: Parameters<typeof host.onNexusStatus>[0] = status => {
      const current = ++revision;
      clearTimeout(timer);
      if (grace && status.bundledGatewayUrl && !this.snapshot.bootGateway) {
        const normalizedBoot = normalizeGatewayUrl(status.bundledGatewayUrl);
        this.recordLocalNodeAddress(null, normalizedBoot);
        this.commit({ bootGateway: normalizedBoot });
      }
      const localOwnerNotice = status.state === "healthy" ? status.ownerNotice ?? null : null;
      if ((this.snapshot.localOwnerNotice ?? null) !== localOwnerNotice) this.commit({ localOwnerNotice });
      const nextDetails = formatSupervisorDetails(status) || null;

      if (status.state === "older_daemon") {
        const nextOlder: LocalOlderDaemon = {
          npmManaged: status.olderDaemon?.npmManaged,
          npmUpdateAvailable: status.olderDaemon?.npmUpdateAvailable,
          npmLatestVersion: status.olderDaemon?.npmLatestVersion ?? null,
          updateKind: status.olderDaemon?.updateKind ?? null,
          updateCommand: status.olderDaemon?.updateCommand ?? null,
          servicePath: status.olderDaemon?.servicePath,
          managed: status.olderDaemon?.reason === "external_service",
          pid: status.olderDaemon?.pid ?? status.pid ?? null,
          detectedVersion: status.olderDaemon?.detectedVersion ?? null,
          expectedVersion: status.olderDaemon?.expectedVersion ?? status.expectedNexusVersion ?? null,
          reason: status.lastError || "An older Nexus is running.",
          details: status.olderDaemon?.details || nextDetails || "An older Nexus is running.",
        };
        this.commit({
          localStarting: false,
          localFirstStart: false,
          localFailure: null,
          localOlderDaemon: nextOlder,
          localIncompatibleStore: null,
          localStartupDetails: nextDetails,
        });
        return;
      }

      if (status.state === "incompatible_store" && status.incompatibleStore) {
        const nextIncompatible: LocalIncompatibleStore = {
          storePath: status.incompatibleStore.storePath,
          reason: status.incompatibleStore.reason,
          summary: status.incompatibleStore.summary,
          details: status.incompatibleStore.details || nextDetails || status.incompatibleStore.summary,
        };
        this.commit({
          localStarting: false,
          localFirstStart: false,
          localFailure: null,
          localOlderDaemon: null,
          localIncompatibleStore: nextIncompatible,
          localStartupDetails: nextDetails,
        });
        return;
      }

      if (status.state === "failed" || status.state === "version_mismatch" || status.state === "unbundled") {
        const nextFailure: LocalNexusFailure = {
          state: status.state,
          reason: status.lastError || `Nexus could not start (${status.state}).`,
          details: nextDetails || status.lastError || `State: ${status.state}`,
          logFilePath: status.logFilePath ?? null,
        };
        this.commit({
          localStarting: false,
          localFirstStart: false,
          localOlderDaemon: null,
          localIncompatibleStore: null,
          localFailure: nextFailure,
          localStartupDetails: nextDetails,
        });
        return;
      }

      if (
        this.snapshot.localFailure ||
        this.snapshot.localOlderDaemon ||
        this.snapshot.localIncompatibleStore ||
        this.snapshot.localStartupDetails !== nextDetails
      ) {
        this.commit({
          localFailure: null,
          localOlderDaemon: null,
          localIncompatibleStore: null,
          localStartupDetails: nextDetails,
        });
      }

      const supervised = status.ownership === "supervised";
      const settingUp = status.state === "unhealthy" && status.lastHealth?.reason === "gateway_not_published";
      let young = !startupExpired;
      const anchorMs =
        typeof status.startupAttemptStartedAt === "number" && Number.isFinite(status.startupAttemptStartedAt)
          ? status.startupAttemptStartedAt
          : typeof status.startedAt === "number" && Number.isFinite(status.startedAt)
            ? status.startedAt
            : null;
      if (anchorMs !== null) {
        const remaining = STARTUP_GRACE_MS - (Date.now() - anchorMs);
        young = remaining > 0;
        if (young) {
          startupExpired = false;
          armStartupCutoff(remaining);
        } else {
          startupExpired = true;
        }
      }
      const starting = supervised && young && (status.state === "starting" || status.state === "restarting" || settingUp);
      const firstStart = Boolean(status.firstStart);
      if (!starting && !startupExpired) startupExpired = false;
      if (!supervised || status.state !== "healthy") update(starting, firstStart);
      else if (this.snapshot.localStartEnded) this.commit({ localStartEnded: false });
      const nextBootId =
        typeof status.daemonBootId === "string" && status.daemonBootId.trim()
          ? status.daemonBootId.trim()
          : null;
      const daemonRestarted = Boolean(
        status.state === "healthy" &&
          nextBootId &&
          lastHealthyBootId &&
          nextBootId !== lastHealthyBootId,
      );
      if (status.state === "healthy" && nextBootId) {
        lastHealthyBootId = nextBootId;
      }
      if (connected()) {
        update(false, false);
        if (daemonRestarted) void this.refresh();
        return;
      }
      const adoptedRecovery =
        status.state === "healthy" &&
        (Boolean(this.snapshot.gatewayOffline) || daemonRestarted || localRosterPending());
      if (!this.snapshot.bootGateway && !adoptedRecovery && (!supervised || status.state !== "healthy")) return;
      // Do not wait for offline backoff. Only the ordinary status + roster
      // refresh establishes a viewer. A negative Python health probe lasts 2s.
      const read = async (retry: boolean) => {
        try { await this.refresh(); } catch { /* The store reports read errors. */ }
        if (revision !== current) return;
        if (!connected() && (retry || this.snapshot.bootGateway)) {
          timer = setTimeout(() => void read(false), 2100);
        } else update(!connected() && starting, firstStart);
      };
      if (status.state === "healthy") void read(true);
      else timer = setTimeout(() => void read(false), 2100);
    };
    const unsubscribe = host.onNexusStatus(receive);
    void host.getNexusStatus?.().then(status => {
      if (!revision) receive(status);
    }).catch(() => {});
    return () => { ++revision; clearTimeout(timer); clearTimeout(bootCutoff); if (startupCutoff) clearTimeout(startupCutoff); unsubscribe(); };
  }

  // Restoring several panes is one read, even across separate React commits.
  // Explicit retries and invalidations still queue a trailing refresh.
  refreshForMount(): Promise<void> {
    return this.refreshInFlight ?? this.refresh();
  }

  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.clearPendingRosterRefresh();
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

  /**
   * Event-driven roster refresh triggered by Gateway `members/events`
   * (`roster.changed`). Coalesces rapid bursts and presence-echo updates so
   * already-applied inline `fleet.event` patches do not storm the Gateway with
   * full 4-endpoint refreshes; skips `status` and `threads` when healthy.
   */
  refreshFromRosterEvent(details?: { keys?: readonly string[]; resync?: boolean }): void {
    if (this.disposed) return;
    const keys =
      details?.keys && details.keys.length > 0
        ? details.keys
        : ["fleet-roster", "runtimes"];
    const resync = details?.resync === true;
    const status = this.snapshot.status;
    if (
      resync ||
      !status?.connected ||
      this.offlineViewer !== null ||
      !isRosterCurrentForAuthority(this.snapshot)
    ) {
      this.clearPendingRosterRefresh();
      void this.refresh();
      return;
    }
    for (const key of keys) this.pendingRosterKeys.add(key);
    const now = Date.now();
    const onlyPresenceEchoKeys = keys.every(
      (k) => k === "fleet-roster" || k === "runtimes",
    );
    const isStatusEcho =
      onlyPresenceEchoKeys &&
      this.lastInlineStatusPatchAt > 0 &&
      now - this.lastInlineStatusPatchAt < this.inlineStatusEchoWindowMs;
    const remainingRuntimeCoalesceMs =
      onlyPresenceEchoKeys &&
      !isStatusEcho &&
      this.rosterRuntimeCoalesceMs > 0 &&
      this.lastRosterRefreshAt > 0
        ? Math.max(0, this.rosterRuntimeCoalesceMs - (now - this.lastRosterRefreshAt))
        : 0;
    const delayMs = isStatusEcho
      ? this.rosterStatusEchoCoalesceMs
      : Math.max(this.rosterStructuralDebounceMs, remainingRuntimeCoalesceMs);
    const desiredAt = now + delayMs;
    if (this.rosterRefreshTimer !== null) {
      this.rosterCoalescedCount += 1;
      if (desiredAt < this.rosterRefreshDeadline) {
        clearTimeout(this.rosterRefreshTimer);
        this.rosterRefreshDeadline = desiredAt;
        this.rosterRefreshTimer = setTimeout(() => {
          this.rosterRefreshTimer = null;
          this.rosterRefreshDeadline = 0;
          void this.flushRosterRefresh();
        }, delayMs);
      }
      return;
    }
    if (delayMs === 0) {
      void this.flushRosterRefresh();
      return;
    }
    this.rosterRefreshDeadline = desiredAt;
    this.rosterRefreshTimer = setTimeout(() => {
      this.rosterRefreshTimer = null;
      this.rosterRefreshDeadline = 0;
      void this.flushRosterRefresh();
    }, delayMs);
  }

  private async flushRosterRefresh(): Promise<void> {
    if (this.disposed) return;
    const keys = new Set(this.pendingRosterKeys);
    const coalesced = this.rosterCoalescedCount;
    this.pendingRosterKeys.clear();
    this.rosterCoalescedCount = 0;
    if (this.refreshInFlight) {
      return;
    }
    const status = this.snapshot.status;
    const now = Date.now();
    if (
      !status?.connected ||
      this.offlineViewer !== null ||
      !isRosterCurrentForAuthority(this.snapshot) ||
      (this.statusFallbackRevalidateMs > 0 &&
        now - this.lastStatusVerifiedAt >= this.statusFallbackRevalidateMs)
    ) {
      emitNexusPluginLog({
        component: "lens.nexus.fleet",
        event: "nexus.roster.refresh_flush",
        level: "debug",
        outcome: "ok",
        summary: `roster.changed full refresh (coalesced=${coalesced})`,
        data: { mode: "full", coalesced, keys: [...keys] },
      });
      await this.refresh();
      return;
    }
    if (this.scopedRefreshInFlight) {
      for (const key of keys) this.pendingRosterKeys.add(key);
      this.rosterCoalescedCount += coalesced + 1;
      return;
    }
    const pending = this.refreshScoped(status, keys, coalesced);
    this.scopedRefreshInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.scopedRefreshInFlight === pending) {
        this.scopedRefreshInFlight = null;
      }
      if (!this.disposed && this.pendingRosterKeys.size > 0 && this.rosterRefreshTimer === null) {
        const trailing = [...this.pendingRosterKeys];
        this.pendingRosterKeys.clear();
        this.refreshFromRosterEvent({ keys: trailing, resync: false });
      }
    }
  }

  private async refreshScoped(
    status: NexusStatus,
    keys: ReadonlySet<string>,
    coalesced: number,
  ): Promise<void> {
    const startedUnder = this.snapshot.sourceEpoch;
    const fleetRevisionAtStart = this.fleetRevision;
    const now = Date.now();
    this.lastRosterRefreshAt = now;
    const useBridgeAgents = Boolean(
      this.bridgeAgentsSource?.isActive() &&
        canBridgeTakeOverLocalNode({
          bridgeNodeId: this.bridgeAgentsSource.nodeId(),
          gatewayStatus: status,
        }),
    );
    const includeMembers =
      !useBridgeAgents &&
      (keys.has("fleet-roster") ||
        keys.has("agent-metadata") ||
        [...keys].some((k) => k.startsWith("agent-metadata:")));
    const includeRuntimes = !useBridgeAgents && keys.has("runtimes");
    const useBridgeThreads = this.useBridgeForThreads(status, useBridgeAgents);
    const includeThreads =
      !useBridgeThreads &&
      (keys.has("threads") ||
        (this.threadsFallbackRevalidateMs > 0 &&
          now - this.lastThreadsRefreshedAt >= this.threadsFallbackRevalidateMs));
    if (!includeMembers && !includeRuntimes && !includeThreads) return;

    emitNexusPluginLog({
      component: "lens.nexus.fleet",
      event: "nexus.roster.refresh_scoped",
      level: "debug",
      outcome: "ok",
      summary: `roster.changed scoped refresh members=${includeMembers} runtimes=${includeRuntimes} threads=${includeThreads} (coalesced=${coalesced})`,
      data: {
        coalesced,
        keys: [...keys],
        includeMembers,
        includeRuntimes,
        includeThreads,
        skippedStatus: true,
      },
    });

    const errors: Record<string, string> = {};
    const rosterArgs = status.gatewayUrl
      ? { expectedGatewayUrl: status.gatewayUrl }
      : undefined;
    const [threads, members, runtimesResult] = await Promise.all([
      includeThreads
        ? this.read<{ threads: NexusThread[] }>("threads", errors, rosterArgs)
        : Promise.resolve(null),
      includeMembers
        ? this.read<{ members: NexusMember[] }>("members", errors, rosterArgs)
        : Promise.resolve(null),
      includeRuntimes
        ? this.readRuntimes(rosterArgs)
        : Promise.resolve(null),
    ]);
    if (this.disposed || this.snapshot.sourceEpoch !== startedUnder) return;
    const gateway = status.gatewayUrl;
    const failures = Object.values(errors);
    if (
      gateway &&
      failures.length &&
      failures.every(
        (error) =>
          isGatewayTransportFailure(error, gateway) ||
          isMobileTransportFailure(error),
      ) &&
      this.holdOffline(gateway, failures[0]!)
    ) {
      return;
    }

    const previous = this.snapshot;
    const currentGateway = status.gatewayUrl?.trim() ?? "";
    let nextMembers = previous.members;
    if (members !== null) {
      if (this.deletedAgentTombstones.length > 0) {
        const rawMembers = members.members;
        for (const tombstone of this.deletedAgentTombstones) {
          if (tombstone.gatewayUrl === null) tombstone.gatewayUrl = currentGateway;
          if (tombstone.gatewayUrl !== currentGateway || !tombstone.agentId) continue;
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
      const visibleServerMembers = members.members.filter(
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
      nextMembers = sameRows(previous.members, reconciledMembers, memberRowKey);
    }

    let nextRuntimes = previous.runtimes;
    let nextRuntimesAuthoritative = previous.runtimesAuthoritative;
    if (runtimesResult !== null) {
      const reconciledRuntimes = runtimesResult.rows.map((runtime) => {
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
      nextRuntimes = sameValue(previous.runtimes, reconciledRuntimes);
      nextRuntimesAuthoritative = runtimesResult.authoritative;
    }

    const nextThreads =
      threads !== null
        ? sameRows(previous.threads, threads.threads, threadRowKey)
        : previous.threads;
    if (threads !== null) {
      this.lastThreadsRefreshedAt = Date.now();
    }
    const mergedErrors: Record<string, string> = { ...previous.errors };
    if (includeThreads) {
      if (errors.threads !== undefined) mergedErrors.threads = errors.threads;
      else delete mergedErrors.threads;
    }
    if (includeMembers) {
      if (errors.members !== undefined) mergedErrors.members = errors.members;
      else delete mergedErrors.members;
    }

    this.commitChanged(
      {
        ...(includeThreads ? { threads: nextThreads } : {}),
        ...(includeMembers
          ? {
              members: nextMembers,
              avatars: nextMembers === previous.members ? previous.avatars : buildAvatars(nextMembers),
            }
          : {}),
        ...(includeRuntimes
          ? {
              runtimes: nextRuntimes,
              runtimesAuthoritative: nextRuntimesAuthoritative,
            }
          : {}),
        errors: sameValue(previous.errors, mergedErrors),
      },
      { rosterRead: includeMembers && members !== null },
    );
  }

  private retireStaleDiscovery(): void {
    const status = this.snapshot.status;
    if (status?.recordingMode === "bridge" && status.localGatewayUrl &&
        status.localGatewayUrl !== this.discoveredGateway) {
      // Drop write authority before an asynchronous roster refresh can stall.
      this.commitChanged({ status: { ...status, localGatewayUrl: null } });
    }
  }

  private async refreshOnce(confirmedStatus?: NexusStatus): Promise<void> {
    if (this.disposed) return;
    if (this.initialSource) {
      await this.initialSource;
      if (this.disposed) return;
    }
    const seq = ++this.refreshSeq;
    const recovering = Boolean(this.offlineViewer || confirmedStatus);
    const fleetRevisionAtStart = this.fleetRevision;
    // Only a cold store shows loading. Once a status is shown, a background
    // refresh keeps showing it until the answer arrives (no loading flash).
    if (this.snapshot.status === null) this.commit({ loading: true });
    const requestEpoch = this.snapshot.sourceEpoch;
    let status: NexusStatus;
    this.statusInFlightCount += 1;
    try {
      status = confirmedStatus ?? await this.ctx.backend.invoke<NexusStatus>("status");
    } catch (error) {
      if (this.disposed || requestEpoch !== this.snapshot.sourceEpoch) return;
      this.lastGatewayProbeConnected = false;
      this.discoveredGateway = null;
      this.discoveredGatewayNodeId = null;
      this.bridgeSourceGeneration = null;
      this.retireStaleDiscovery();
      if (this.bridgeAgentsSource?.isActive()) {
        await this.bridgeAgentsSource.refresh();
        return;
      }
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
    } finally {
      this.statusInFlightCount = Math.max(0, this.statusInFlightCount - 1);
    }
    if (this.disposed) return;
    // The first socket roster can win the race with discovery. In that case
    // refresh that roster, never publish a stale Gateway response over it.
    const bridge = status.recordingMode === "bridge";
    if (requestEpoch !== this.snapshot.sourceEpoch &&
        !(bridge && this.snapshot.status?.recordingMode === "bridge" &&
          (this.snapshot.status.gatewayUrl === LOCAL_BRIDGE_AUTHORITY ||
            isLocalHttpGatewayUrl(this.snapshot.status.gatewayUrl)))) {
      const currentEpoch = this.snapshot.sourceEpoch ?? 0;
      if (
        this.snapshot.status?.recordingMode === "bridge" &&
        this.snapshot.status.connected === true &&
        !this.snapshot.status.sourceGeneration?.trim() &&
        !this.bridgeSourceGeneration &&
        this.bridgeGenerationRetryEpoch !== currentEpoch
      ) {
        this.bridgeGenerationRetryEpoch = currentEpoch;
        // Re-read status under bridge mode when a pre-bridge read resolves after the roster.
        void this.refresh();
      }
      return;
    }
    const discovered = bridge && isLocalHttpGatewayUrl(status.localGatewayUrl)
      ? normalizeGatewayUrl(status.localGatewayUrl!) : null;
    const discoveredNodeId = discovered
      ? (status.nodeId?.trim() || null)
      : null;
    this.discoveredGateway = discovered;
    this.discoveredGatewayNodeId = discoveredNodeId;
    const nextBridgeGen =
      bridge && status.connected === true && status.sourceGeneration?.trim()
        ? status.sourceGeneration.trim()
        : null;
    this.bridgeSourceGeneration = nextBridgeGen;
    if (nextBridgeGen) this.bridgeGenerationRetryEpoch = null;
    this.retireStaleDiscovery();
    const nextProbeConnected = Boolean(
      status.connected && (!bridge || discovered !== null),
    );
    if (discovered && discoveredNodeId) {
      this.recordLocalNodeAddress(discoveredNodeId, discovered);
    }
    this.recordLocalNodeAddress(status.nodeId, status.gatewayUrl ?? status.offlineGatewayUrl);
    if (!status.connected) {
      this.lastGatewayProbeConnected = false;
      const bridgeNodeId = this.bridgeAgentsSource?.nodeId();
      if (
        this.bridgeAgentsSource?.isActive() &&
        (!bridgeNodeId || canBridgeTakeOverLocalNode({ bridgeNodeId, gatewayStatus: status }))
      ) {
        await this.bridgeAgentsSource.refresh();
        return;
      }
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
    if (status.recordingMode === "bridge") {
      if (
        nextBridgeGen &&
        this.snapshot.status?.recordingMode === "bridge" &&
        this.snapshot.status.connected === true &&
        !this.snapshot.status.sourceGeneration?.trim()
      ) {
        // Publish the bridge sourceGeneration immediately even if roster refresh skips or lags.
        this.commitChanged({
          status: { ...this.snapshot.status, sourceGeneration: nextBridgeGen },
        });
      }
      if (this.bridgeAgentsSource?.isActive()) {
        await this.bridgeAgentsSource.refresh();
      }
      this.lastGatewayProbeConnected = nextProbeConnected;
      return;
    }
    this.lastGatewayProbeConnected = nextProbeConnected;
    // A status that names another source or authority retires the old one at
    // once (a new source epoch), not after unrelated reads come back. The
    // status itself is still published only with its own roster.
    this.announceAuthority(status);
    // Every read below belongs to the authority this refresh started under; if
    // it is retired before they return, they prove no roster for the new one.
    const startedUnder = this.snapshot.sourceEpoch;
    // On a cold boot/reload, paint immediately from the in-memory local
    // status cache for this exact Gateway + viewer while the authoritative reads
    // run in the background (keeping rosterEpoch null until proved).
    if (
      this.snapshot.members.length === 0 &&
      this.snapshot.threads.length === 0 &&
      !this.offlineViewer &&
      (!phoneCacheActive() || (this.snapshot.status === null && hasPhoneViewer(status))) &&
      status.gatewayUrl
    ) {
      const cached = readCachedFleetStatus(status.gatewayUrl, viewerCacheKey(status));
      if (cached && (cached.members.length > 0 || cached.threads.length > 0)) {
        const gw = status.gatewayUrl.trim();
        const visibleCachedMembers = cached.members.filter(
          (member) => !this.isMemberTombstoned(member, gw),
        );
        this.lastRuntimesObservedAt = undefined;
        this.commit({
          members: visibleCachedMembers,
          threads: cached.threads,
          runtimes: cached.runtimes,
          avatars: buildAvatars(visibleCachedMembers),
          hydratedFromCache: true,
        });
      }
    }
    // Sessions derive from members (each member row IS an agent session lane).
    // The fleet /runtimes read adds bounded runtime evidence for the same Gateway.
    const errors: Record<string, string> = {};
    const rosterArgs = status.gatewayUrl ? {
      expectedGatewayUrl: status.gatewayUrl,
      ...(recovering && status.writeAuthenticated && status.localOperatorName && status.localOperatorProject ? { expectedViewer: { localOperatorName: status.localOperatorName,
        localOperatorProject: status.localOperatorProject } } : {}),
    } : undefined;
    const useBridgeForLocalAgents = Boolean(
      this.bridgeAgentsSource?.isActive() &&
        canBridgeTakeOverLocalNode({
          bridgeNodeId: this.bridgeAgentsSource.nodeId(),
          gatewayStatus: status,
        }),
    );
    if (useBridgeForLocalAgents) {
      const useBridgeThreads = this.useBridgeForThreads(status, true);
      const [threads] = await Promise.all([
        useBridgeThreads
          ? Promise.resolve(null)
          : this.read<{ threads: NexusThread[] }>("threads", errors, rosterArgs),
        this.bridgeAgentsSource!.refresh(),
        ...(useBridgeThreads && this.bridgeChannelsSource?.isActive()
          ? [this.bridgeChannelsSource.refresh()]
          : []),
      ]);
      if (this.disposed || this.snapshot.sourceEpoch !== startedUnder) return;
      const previous = this.snapshot;
      const mergedErrors: Record<string, string> = { ...previous.errors };
      if (threads !== null) delete mergedErrors.threads;
      else if (errors.threads) mergedErrors.threads = errors.threads;
      this.commitChanged(
        {
          loading: false,
          gatewayOffline: false,
          ...(previous.statusRetryPending ? { statusRetryPending: false } : {}),
          status: sameValue(previous.status, status),
          threads: threads ? sameRows(previous.threads, threads.threads, threadRowKey) : previous.threads,
          ...(previous.hydratedFromCache ? { hydratedFromCache: false } : {}),
          errors: sameValue(previous.errors, mergedErrors),
        },
        { rosterRead: !mergedErrors.members },
      );
      if (threads !== null && this.snapshot.sourceEpoch === startedUnder) {
        this.lastThreadsRefreshedAt = Date.now();
      }
      return;
    }
    const runtimesReadStartedAt = Date.now();
    const [threads, members, runtimesResult] = await Promise.all([
      this.read<{ threads: NexusThread[] }>("threads", errors, rosterArgs),
      this.read<{ members: NexusMember[] }>("members", errors, rosterArgs),
      this.readRuntimes(rosterArgs),
    ]);
    const runtimes = runtimesResult.rows;
    if (this.disposed || this.snapshot.sourceEpoch !== startedUnder) return;
    const gateway = status.gatewayUrl;
    const failures = Object.values(errors);
    if (gateway && failures.length && failures.every(error =>
        isGatewayTransportFailure(error, gateway) || isMobileTransportFailure(error)) &&
        this.holdOffline(gateway, failures[0]!)) return;
    if (this.offlineViewer) {
      // This recovery already confirmed the same viewer. A failed resolution
      // on a subsequent read leaves the view held for the next status check.
      if (gateway && failures.length && failures.every(error =>
        isGatewayTransportFailure(error, gateway) || isMobileTransportFailure(error) || noHealthyGateway(error))) return;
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
        if (gateway && (isGatewayTransportFailure(error, gateway) || isMobileTransportFailure(error) || noHealthyGateway(error) ||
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
    // A failed first read must not promote a cached row to live evidence
    // alongside a connected status. Retention applies to proved rows only.
    const fromCache = this.snapshot.hydratedFromCache === true;
    const visibleServerMembers = (members?.members ?? (fromCache ? [] : this.snapshot.members)).filter(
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
    this.lastRuntimesObservedAt = runtimesReadStartedAt;
    const committed = this.commitChanged(
      {
        loading: false,
        gatewayOffline: false,
        ...(previous.statusRetryPending ? { statusRetryPending: false } : {}),
        status: sameValue(previous.status, status),
        threads: threads ? sameRows(previous.threads, threads.threads, threadRowKey) : fromCache ? [] : previous.threads,
        ...(fromCache ? { hydratedFromCache: false } : {}),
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
    if (!committed && status.connected === true && status.gatewayUrl) {
      const event = {
        gatewayUrl: status.gatewayUrl,
        runtimes: this.snapshot.runtimes,
        authoritative: runtimesResult.authoritative,
        observedAt: runtimesReadStartedAt,
      };
      for (const listener of [...this.runtimesObservedListeners]) listener(event);
    }
    if (members !== null && this.snapshot.sourceEpoch === startedUnder) {
      this.lastProvedRefresh = { seq, sourceEpoch: startedUnder, status };
      const now = Date.now();
      this.lastStatusVerifiedAt = now;
      this.lastRosterRefreshAt = now;
    }
    if (threads !== null && this.snapshot.sourceEpoch === startedUnder) {
      this.lastThreadsRefreshedAt = Date.now();
    }
  }

  /** `commit`, unless every field (and the roster proof) is already what the
   * snapshot holds: then nothing is published and no view redraws. */
  private commitChanged(
    patch: Partial<NexusSnapshot>,
    options: { rosterRead?: boolean } = {},
  ): boolean {
    const current = this.snapshot;
    const unchanged =
      (Object.keys(patch) as (keyof NexusSnapshot)[]).every((key) => Object.is(patch[key], current[key])) &&
      (!options.rosterRead || current.rosterEpoch === (current.sourceEpoch ?? 0)) &&
      // A status that was announced (its epoch begun) is published with it.
      !("status" in patch && this.announcedAuthority !== undefined);
    if (unchanged) return false;
    this.commit(patch, options);
    return true;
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
    if (isBridgeOnlyAuthority(expectedGatewayUrl ?? this.snapshot.status?.gatewayUrl)) {
      return [];
    }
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
    }, { read: true });
    return result.entries;
  }

  /** Runtime rows are evidence, not roster: a failed or malformed read yields
   * none (fail closed) and reports no roster error. Bounded by MAX_RUNTIME_ROWS. */
  private async readRuntimes(
    args?: object,
  ): Promise<{ rows: readonly NexusRuntime[]; authoritative: boolean }> {
    try {
      const payload = await this.ctx.backend.invoke<{ runtimes?: unknown }>("runtimes", args, { read: true });
      if (this.disposed || !payload || !Array.isArray(payload.runtimes)) {
        return { rows: [], authoritative: false };
      }
      const raw = payload.runtimes;
      const truncated = raw.length > MAX_RUNTIME_ROWS;
      if (truncated) {
        emitNexusPluginLog({
          component: "lens.nexus.fleet",
          event: "fleet.runtimes.truncated",
          level: "warn",
          outcome: "ok",
          summary: `runtimes snapshot truncated from ${raw.length} to ${MAX_RUNTIME_ROWS} rows`,
          data: { total: raw.length, limit: MAX_RUNTIME_ROWS },
        });
      }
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
    } catch (error) {
      emitNexusPluginLog({
        component: "lens.nexus.fleet",
        event: "fleet.runtimes.read_failed",
        level: "warn",
        outcome: "fail",
        summary: `runtimes read failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      return { rows: [], authoritative: false };
    }
  }

  private async read<T>(
    verb: string,
    errors: Record<string, string>,
    args?: object,
  ): Promise<T | null> {
    try {
      // roster reads count against the plugin's read share.
      return await this.ctx.backend.invoke<T>(verb, args, { read: true });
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
  const memberNode = member.node?.trim().toLowerCase() || null;
  if (tombstone.node !== memberNode) {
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

function isMobileTransportFailure(error: unknown): boolean {
  if (error instanceof MobileDisconnect) return true;
  const text = gatewayDiagnostic(error);
  return text === "Lens disconnected." || text.startsWith("Lens disconnected.");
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

const SAFE_AVATAR_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const SAFE_BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

function buildAvatars(
  members: readonly NexusMember[],
): ReadonlyMap<string, NexusAvatar> {
  const avatars = new Map<string, NexusAvatar>();
  for (const member of members) {
    const identity = memberIdentity(member);
    const custom = member.avatar;
    if (custom?.kind === "identicon" && typeof custom.seed === "string" && custom.seed.trim()) {
      const palette = typeof custom.palette === "string" && custom.palette.trim() ? custom.palette.trim() : undefined;
      avatars.set(identity, {
        kind: "identicon",
        identity,
        seed: custom.seed.trim(),
        ...(palette ? { palette } : {}),
      });
    } else if (
      custom?.kind === "image" &&
      SAFE_AVATAR_IMAGE_MIMES.has(custom.mime) &&
      typeof custom.data === "string" &&
      custom.data.length > 0 &&
      SAFE_BASE64_RE.test(custom.data)
    ) {
      avatars.set(identity, {
        kind: "image",
        identity,
        seed: identity,
        mime: custom.mime,
        dataUrl: `data:${custom.mime};base64,${custom.data}`,
      });
    } else {
      avatars.set(identity, {
        kind: "identicon",
        identity,
        seed: identity,
      });
    }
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

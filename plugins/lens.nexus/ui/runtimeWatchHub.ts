import type { PluginContext, Unsubscribe } from "./plugin-api";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import { emitNexusPluginLog } from "./chatStreamLog";
import type { NexusRuntime } from "./model";
import type { RuntimeReportBinding } from "./runtimeReportState";
import type { RuntimeSnapshotRow, RuntimeUnavailableReason } from "./runtimeSnapshot";
import {
  createRuntimeSnapshotState,
  normalizeGatewayUrl,
  reduceRuntimeSnapshotState,
  restartRuntimeSnapshotState,
  type RuntimeSnapshotState,
} from "./runtimeSnapshotState";
import { normalizeFleetModelReport, parseRuntimeModelReport } from "./runtimeTelemetry";
import { normalizeNexusSubagents } from "@/ui/features/subagents";

/**
 * story 2 r2: ONE runtime watch per agent lane, shared by every consumer
 * (the conversation, its lane header, the agent Brief, a details peek) and
 * every tab that shows that agent. Before this each consumer opened its own
 * `runtime_watch` on mount and sent `runtime_unwatch` on unmount, so a chat
 * cost two or three watches and every tab switch or restore churned them
 * through the Python bridge.
 *
 * The backend watch is per (Gateway, agent) for one source epoch; consumers
 * reduce its events into their own state (their own runtime id and viewer).
 * A consumer that joins later catches up without a second watch: the hub
 * folds every event of the current watch through the SAME reducer
 * (reduceRuntimeSnapshotState) for each runtime it has seen, and hands the
 * joiner that state (Sender: no second acceptance model, no
 * replay that a long stream can truncate). Across a closed reader and a new
 * watch the folded states take the same restart as a mounted consumer
 * (restartRuntimeSnapshotState: the report high-water is kept), and the bound
 * on tracked runtimes never evicts a subscribed runtime nor turns lost
 * history into a never-seen seed. The hub keeps the watch for a
 * short linger after the last consumer leaves, so a tab switch or a restore
 * never unwatches and rewatches the same agent.
 */

type HubCtx = Pick<PluginContext, "events" | "backend" | "fail">;

export type LocalRuntimeWatchUpdate =
  | { kind: "snapshot"; runtimes: readonly NexusRuntime[] }
  | { kind: "unavailable"; reason: RuntimeUnavailableReason }
  | { kind: "disconnected" }
  | { kind: "reconnected" };

export type LocalRuntimeWatchSource = {
  /**
   * True when `(gatewayUrl, agentId)` is proven to belong to a local agent on
   * this computer (not a linked/remote computer or an unverified loopback tunnel).
   */
  isLocalTarget(gatewayUrl: string, agentId: string): boolean;
  /** Tri-state decision: `pending` while startup has not settled whether this is
   * a local agent; then no Gateway watch may be started. */
  localTargetState?(gatewayUrl: string, agentId: string): "local" | "remote" | "pending";
  /** Called when the local-target decision may have changed. */
  subscribeLocalTargetState?(listener: () => void): () => void;
  /**
   * Subscribe to live `Agent` SDK snapshots and `live.agent_status` updates for
   * `(gatewayUrl, agentId)` on this computer.
   */
  subscribe(
    gatewayUrl: string,
    agentId: string,
    listener: (update: LocalRuntimeWatchUpdate) => void,
  ): () => void;
};

const localWatchSources = new WeakMap<object, LocalRuntimeWatchSource>();

/**
 * Register the TypeScript `Agent` SDK runtime watch source for `ctx`.
 * Returns an unregister callback (invoked on `NexusUi.dispose`).
 */
export function registerLocalRuntimeWatchSource(
  ctx: object,
  source: LocalRuntimeWatchSource,
): () => void {
  localWatchSources.set(ctx, source);
  return () => {
    if (localWatchSources.get(ctx) === source) {
      localWatchSources.delete(ctx);
    }
  };
}

/** True when `(gatewayUrl, agentId)` is served by the local TypeScript `Agent` SDK watch. */
export function hasLocalRuntimeWatch(
  ctx: object | null | undefined,
  gatewayUrl: string | null | undefined,
  agentId: string | null | undefined,
): boolean {
  if (!ctx || !gatewayUrl || !agentId) return false;
  const source = localWatchSources.get(ctx);
  return Boolean(source?.isLocalTarget(normalizeGatewayUrl(gatewayUrl), agentId));
}

/** The tri-state local-target decision for runtime watch consumers. */
export function localRuntimeTargetState(
  ctx: object | null | undefined,
  gatewayUrl: string | null | undefined,
  agentId: string | null | undefined,
): "local" | "remote" | "pending" {
  if (!ctx || !gatewayUrl || !agentId) return "remote";
  const source = localWatchSources.get(ctx);
  if (!source) return "remote";
  if (typeof source.localTargetState === "function") {
    return source.localTargetState(normalizeGatewayUrl(gatewayUrl), agentId);
  }
  return source.isLocalTarget(normalizeGatewayUrl(gatewayUrl), agentId) ? "local" : "remote";
}

export function subscribeLocalRuntimeTargetState(ctx: object | null | undefined, listener: () => void): () => void {
  const source = ctx ? localWatchSources.get(ctx) : undefined;
  return source?.subscribeLocalTargetState?.(listener) ?? (() => {});
}

const CANONICAL_INCARNATION_ID_RE = /^ri_[0-9a-f]{64}$/;

function toSnapshotPresence(
  presence: string | null | undefined,
  turnActive?: boolean,
): RuntimeSnapshotRow["presence"] {
  const raw = (presence ?? "").trim().toLowerCase();
  if (raw === "busy") return "busy";
  if (raw === "offline") return "offline";
  if (raw === "needs_setup" || raw === "sign_in" || raw === "setup_required" || raw === "needs_login") {
    return "needs_setup";
  }
  if (raw === "not_responding" || raw === "errored" || raw === "error" || raw === "failed") {
    return "not_responding";
  }
  if (turnActive) return "busy";
  return "online";
}

/**
 * Convert a local `Agent` SDK runtime projection into a canonical
 * `RuntimeSnapshotRow` accepted by `parseRuntimeSnapshotFrame`.
 */
export function toRuntimeSnapshotRow(runtime: NexusRuntime): RuntimeSnapshotRow | null {
  const runtimeId = runtime.runtimeId?.trim();
  const agentId = runtime.agentId?.trim();
  const harness = runtime.harness?.trim() || "other";
  if (!runtimeId || !agentId) return null;

  const row: RuntimeSnapshotRow = {
    runtimeId,
    agentId,
    harness,
    active: Boolean(runtime.active),
    presence: toSnapshotPresence(runtime.presence, runtime.turnActive),
    startedAt:
      typeof runtime.startedAt === "number" && Number.isFinite(runtime.startedAt)
        ? runtime.startedAt
        : 0,
  };
  if (typeof runtime.cwd === "string") row.cwd = runtime.cwd;
  if (typeof runtime.transport === "string") row.transport = runtime.transport;
  if (typeof runtime.accountLoginHandle === "string") {
    row.accountLoginHandle = runtime.accountLoginHandle;
  }
  if ("accountLoginName" in runtime && runtime.accountLoginName !== undefined) {
    row.accountLoginName =
      runtime.accountLoginName === null ? null : String(runtime.accountLoginName);
  }
  if (typeof runtime.stoppedAt === "number" && Number.isFinite(runtime.stoppedAt)) {
    row.stoppedAt = runtime.stoppedAt;
  }
  if (typeof runtime.lastHeartbeat === "number" && Number.isFinite(runtime.lastHeartbeat)) {
    row.lastHeartbeat = runtime.lastHeartbeat;
  }
  if (
    runtime.incarnation &&
    typeof runtime.incarnation.id === "string" &&
    CANONICAL_INCARNATION_ID_RE.test(runtime.incarnation.id) &&
    typeof runtime.incarnation.startedAt === "number" &&
    Number.isSafeInteger(runtime.incarnation.startedAt) &&
    runtime.incarnation.startedAt >= 0
  ) {
    row.incarnation = {
      id: runtime.incarnation.id,
      startedAt: runtime.incarnation.startedAt,
    };
  }
  if (
    typeof runtime.incarnationRevision === "number" &&
    Number.isSafeInteger(runtime.incarnationRevision) &&
    runtime.incarnationRevision >= 0
  ) {
    row.incarnationRevision = runtime.incarnationRevision;
  }
  if (runtime.modelReport != null) {
    const normalized = normalizeFleetModelReport(runtime.modelReport);
    if (normalized) {
      try {
        row.modelReport = parseRuntimeModelReport(normalized);
      } catch {
        // Omit malformed report rather than rejecting the runtime row.
      }
    }
  }
  if (runtime.supervisionReport && typeof runtime.supervisionReport === "object") {
    const sup: NonNullable<RuntimeSnapshotRow["supervisionReport"]> = {};
    if (typeof runtime.supervisionReport.state === "string") {
      sup.state = runtime.supervisionReport.state;
    }
    if (typeof runtime.supervisionReport.reason === "string") {
      sup.reason = runtime.supervisionReport.reason;
    }
    if (typeof runtime.supervisionReport.detail === "string") {
      sup.detail = runtime.supervisionReport.detail;
    }
    row.supervisionReport = sup;
  }
  if (runtime.subagents != null) {
    const subagents = normalizeNexusSubagents(runtime.subagents);
    if (subagents) row.subagents = subagents;
  }
  return row;
}

export type RuntimeWatchSubscriber = {
  /** The consumer's own binding (its runtime id selects its state). */
  binding: RuntimeReportBinding;
  /** On join: the state an always-on consumer with this binding holds now. */
  onSeed(state: RuntimeSnapshotState): void;
  /** Every later event of the current watch, in order. */
  onEvent(event: unknown): void;
  /** The watch was replaced after its reader closed: reset to awaiting. */
  onRestart(): void;
  /** Starting the watch failed: the stream is unavailable for now. */
  onFailed(): void;
};

type Entry = {
  key: string;
  ctx: HubCtx;
  gatewayUrl: string;
  agentId: string;
  subscribers: Set<RuntimeWatchSubscriber>;
  /** The always-on reducer state per runtime id seen in this watch. */
  states: Map<string, RuntimeSnapshotState>;
  /** Runtimes evicted from `states` by the bound, still folded by the same
   *  reducer but without their roster: their acceptance history (report
   *  high-water, connection coordinates) is kept, so a late joiner is
   *  refused anything an always-on consumer would refuse. */
  evicted: Map<string, RuntimeSnapshotState>;
  /** An evicted runtime's history itself was dropped: an id the hub does not
   *  know may be one of those, so it is no longer proof of "never seen". */
  historyLost: boolean;
  /** The state of a runtime id no frame has named yet. */
  unseen: RuntimeSnapshotState;
  failed: boolean;
  /** The current watch's start command has been sent. */
  sent: boolean;
  stop: (() => void) | null;
  linger: ReturnType<typeof setTimeout> | undefined;
  restart: ReturnType<typeof setTimeout> | undefined;
  decision?: "local" | "remote" | "pending";
  sourceEpoch?: number;
  pendingStop?: (() => void) | undefined;
};

/** How long a watch outlives its last consumer (a tab switch, a restore). */
export const RUNTIME_WATCH_LINGER_MS = 10_000;
/** Runtime ids whose full state a watch keeps (an agent has a handful).
 *  Subscribed runtimes are never evicted, so this bounds the unsubscribed. */
export const MAX_TRACKED_RUNTIMES = 256;
/** Evicted runtimes whose acceptance history (no roster) a watch keeps. */
export const MAX_EVICTED_RUNTIMES = 1024;
const UNSEEN_RUNTIME = "\u0000unseen";

const hubs = new WeakMap<object, Map<string, Entry>>();
/** runtime_unwatch calls each host still owes the backend (they
 *  stay owed in the plugin invoke seam until sent). A new watch starts only
 *  after them, so released readers never crowd the backend's 64-watch
 *  registry ahead of a new one. */
const owedUnwatches = new WeakMap<object, Set<Promise<unknown>>>();
/** Hosts already seen to carry the runtime stream (no REST fallback needed). */
const streamHosts = new WeakSet<object>();

/** True once a watch has started on this host: a new consumer is a stream
 *  consumer from its first render (no REST stand-in read). */
export function runtimeStreamKnown(ctx: object): boolean {
  return streamHosts.has(ctx);
}

function owedFor(ctx: object): Set<Promise<unknown>> {
  let owed = owedUnwatches.get(ctx);
  if (!owed) {
    owed = new Set();
    owedUnwatches.set(ctx, owed);
  }
  return owed;
}

function entriesFor(ctx: HubCtx): Map<string, Entry> {
  let map = hubs.get(ctx);
  if (!map) {
    map = new Map();
    hubs.set(ctx, map);
  }
  return map;
}

/**
 * Join the shared watch of `agentId` on `gatewayUrl` for source epoch
 * `sourceEpoch`. Returns the release function, or `null` when this host has
 * no runtime stream (older hosts: REST only).
 */
export function acquireRuntimeWatch(
  ctx: HubCtx,
  target: { gatewayUrl: string; agentId: string },
  sourceEpoch: number | undefined,
  subscriber: RuntimeWatchSubscriber,
): (() => void) | null {
  const normalizedTarget = {
    gatewayUrl: normalizeGatewayUrl(target.gatewayUrl),
    agentId: target.agentId,
  };
  const localSource = localWatchSources.get(ctx);
  const stateOf = (
    source: LocalRuntimeWatchSource | undefined,
  ): "local" | "remote" | "pending" => {
    if (!source) return "remote";
    if (typeof source.localTargetState === "function") {
      return source.localTargetState(normalizedTarget.gatewayUrl, normalizedTarget.agentId);
    }
    return source.isLocalTarget(normalizedTarget.gatewayUrl, normalizedTarget.agentId)
      ? "local"
      : "remote";
  };
  const decision = stateOf(localSource);
  const useLocalSource = decision === "local";
  if (decision === "remote" && (!ctx.events || isBridgeOnlyAuthority(normalizedTarget.gatewayUrl))) {
    return null;
  }
  const map = entriesFor(ctx);
  const key = JSON.stringify([
    normalizedTarget.gatewayUrl,
    normalizedTarget.agentId,
    sourceEpoch ?? null,
    decision === "pending" ? "pending" : useLocalSource ? "local-sdk" : "gateway",
  ]);
  let entry = map.get(key);
  if (!entry) {
    entry = {
      key,
      ctx,
      gatewayUrl: normalizedTarget.gatewayUrl,
      agentId: normalizedTarget.agentId,
      subscribers: new Set(),
      states: new Map(),
      evicted: new Map(),
      historyLost: false,
      unseen: unseenState(normalizedTarget),
      failed: false,
      sent: false,
      stop: null,
      linger: undefined,
      restart: undefined,
      decision,
      sourceEpoch,
      pendingStop: undefined,
    };
    if (decision === "pending") {
      let stopped = false;
      const check = () => {
        if (stopped) return;
        const next = stateOf(localSource);
        if (next === "pending") return;
        stopped = true;
        const stopPending = entry!.pendingStop;
        entry!.pendingStop = undefined;
        stopPending?.();
        const nextKey = JSON.stringify([
          entry!.gatewayUrl,
          entry!.agentId,
          entry!.sourceEpoch ?? null,
          next === "local" ? "local-sdk" : "gateway",
        ]);
        const currentMap = entriesFor(entry!.ctx);
        if (currentMap.get(entry!.key) === entry) currentMap.delete(entry!.key);
        entry!.key = nextKey;
        entry!.decision = next;
        const started = next === "local"
          ? Boolean(localSource && startLocalWatch(entry!, localSource))
          : startWatch(entry!);
        if (!started) {
          entry!.failed = true;
          for (const subscriber of [...entry!.subscribers]) subscriber.onFailed();
          return;
        }
        for (const other of [...currentMap.values()]) {
          if (
            other !== entry &&
            other.gatewayUrl === entry!.gatewayUrl &&
            other.agentId === entry!.agentId &&
            other.subscribers.size === 0
          ) {
            teardown(other);
          }
        }
        currentMap.set(nextKey, entry!);
      };
      const stopListening = localSource?.subscribeLocalTargetState?.(check) ?? (() => {});
      entry.pendingStop = () => {
        stopped = true;
        stopListening();
      };
      map.set(key, entry);
      queueMicrotask(() => { if (!stopped) check(); });
    } else {
      const started = useLocalSource
        ? startLocalWatch(entry, localSource!)
        : startWatch(entry);
      if (!started) return null;
      // A newer source epoch retires the same lane's lingering older watch now.
      for (const other of [...map.values()]) {
        if (
          other.key !== key &&
          other.gatewayUrl === entry.gatewayUrl &&
          other.agentId === entry.agentId &&
          other.subscribers.size === 0
        ) {
          teardown(other);
        }
      }
      map.set(key, entry);
    }
  }
  clearTimeout(entry.linger);
  entry.linger = undefined;
  entry.subscribers.add(subscriber);
  subscriber.onSeed(stateFor(entry, subscriber.binding.runtimeId));
  if (entry.failed) subscriber.onFailed();
  const joined = entry;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    joined.subscribers.delete(subscriber);
    if (joined.subscribers.size > 0) return;
    // A failed watch is dropped at once, so the next consumer retries; one
    // whose start was never sent has nothing worth keeping.
    const superseded = [...entriesFor(joined.ctx).values()].some(
      (other) => other !== joined && other.gatewayUrl === joined.gatewayUrl && other.agentId === joined.agentId,
    );
    // ... and one a newer source epoch has replaced is retired now.
    if (joined.failed || !joined.sent || superseded) {
      teardown(joined);
      return;
    }
    clearTimeout(joined.linger);
    joined.linger = setTimeout(() => {
      if (joined.subscribers.size > 0) return;
      teardown(joined);
    }, RUNTIME_WATCH_LINGER_MS);
  };
}

function unseenState(target: { gatewayUrl: string; agentId: string }): RuntimeSnapshotState {
  return createRuntimeSnapshotState({ gatewayUrl: target.gatewayUrl, agentId: target.agentId, runtimeId: UNSEEN_RUNTIME });
}

/** `state` for another runtime id: the same history, bound to `runtimeId`. */
function rebind(state: RuntimeSnapshotState, runtimeId: string): RuntimeSnapshotState {
  return { ...state, report: { ...state.report, binding: { ...state.report.binding, runtimeId } } };
}

/** `state` without its roster: what an evicted runtime keeps. */
function withoutRoster(state: RuntimeSnapshotState): RuntimeSnapshotState {
  const { runtime: _runtime, runtimes: _runtimes, ...rest } = state;
  return rest;
}

/**
 * The always-on state for `runtimeId`, tracked from now on:
 * - a tracked runtime: its folded state;
 * - an evicted runtime: its kept acceptance history, never ready until a
 *   frame the same reducer accepts against that history re-establishes it;
 * - an id no frame has named: the unseen history, bound to it;
 * - an unknown id once evicted history has been lost: refused every
 *   reported revision (an unknown high-water), fail closed.
 */
function stateFor(entry: Entry, runtimeId: string): RuntimeSnapshotState {
  const known = entry.states.get(runtimeId);
  if (known) return known;
  const kept = entry.evicted.get(runtimeId);
  let state: RuntimeSnapshotState;
  if (kept) {
    entry.evicted.delete(runtimeId);
    state = { ...kept, phase: kept.phase === "ready" ? "unavailable" : kept.phase, awaitingRecovery: true };
  } else if (entry.historyLost) {
    const unseen = withoutRoster(rebind(entry.unseen, runtimeId));
    state = {
      ...unseen,
      phase: unseen.phase === "ready" ? "unavailable" : unseen.phase,
      awaitingRecovery: true,
      report: { ...unseen.report, revision: Number.MAX_SAFE_INTEGER, report: undefined, invalid: true },
    };
  } else {
    state = rebind(entry.unseen, runtimeId);
  }
  track(entry, runtimeId, state);
  return state;
}

/** Track `runtimeId`'s full state. Over the bound, the oldest runtime with no
 *  live subscriber is evicted (its roster dropped, its history kept); a
 *  subscribed runtime is never evicted. */
function track(entry: Entry, runtimeId: string, state: RuntimeSnapshotState): void {
  entry.states.set(runtimeId, state);
  if (entry.states.size <= MAX_TRACKED_RUNTIMES) return;
  const subscribed = new Set([...entry.subscribers].map((subscriber) => subscriber.binding.runtimeId));
  for (const [id, held] of entry.states) {
    if (entry.states.size <= MAX_TRACKED_RUNTIMES) break;
    if (subscribed.has(id)) continue;
    entry.states.delete(id);
    entry.evicted.set(id, withoutRoster(held));
  }
  while (entry.evicted.size > MAX_EVICTED_RUNTIMES) {
    const oldest = entry.evicted.keys().next().value;
    if (oldest === undefined) break;
    entry.evicted.delete(oldest);
    entry.historyLost = true;
  }
}

/**
 * fold one event through the existing reducer for every runtime
 * the watch has seen (a runtime first named by this frame starts from the
 * unseen history), so a late joiner gets exactly the always-on state:
 * invalid high-water marks, same-revision conflicts, dropped reports and
 * reconnects all follow runtimeSnapshotState/runtimeReportState's own rules.
 * evicted runtimes are folded too, without their roster.
 */
function foldIntoStates(entry: Entry, event: unknown): void {
  const frame = (event as { frame?: { runtimes?: unknown } }).frame;
  if (frame && Array.isArray(frame.runtimes) && !entry.historyLost) {
    for (const row of frame.runtimes) {
      const runtimeId = (row as { runtimeId?: unknown } | null)?.runtimeId;
      if (typeof runtimeId === "string" && !entry.states.has(runtimeId) && !entry.evicted.has(runtimeId)) {
        track(entry, runtimeId, rebind(entry.unseen, runtimeId));
      }
    }
  }
  entry.unseen = reduceRuntimeSnapshotState(entry.unseen, event);
  for (const [runtimeId, state] of entry.states) {
    entry.states.set(runtimeId, reduceRuntimeSnapshotState(state, event));
  }
  for (const [runtimeId, state] of entry.evicted) {
    entry.evicted.set(runtimeId, withoutRoster(reduceRuntimeSnapshotState(state, event)));
  }
}

/** a closed reader replaced by a new watch restarts every folded
 *  state exactly as a mounted consumer's onRestart does. */
function restartStates(entry: Entry): void {
  for (const [runtimeId, state] of entry.states) entry.states.set(runtimeId, restartRuntimeSnapshotState(state));
  for (const [runtimeId, state] of entry.evicted) entry.evicted.set(runtimeId, restartRuntimeSnapshotState(state));
  entry.unseen = restartRuntimeSnapshotState(entry.unseen);
}

function teardown(entry: Entry): void {
  clearTimeout(entry.linger);
  clearTimeout(entry.restart);
  entry.pendingStop?.();
  entry.pendingStop = undefined;
  entry.stop?.();
  entry.stop = null;
  const map = hubs.get(entry.ctx);
  if (map?.get(entry.key) === entry) map.delete(entry.key);
}

/** Start one local TypeScript `Agent` SDK watch for `entry`. Zero Gateway/Python IPC. */
function startLocalWatch(entry: Entry, source: LocalRuntimeWatchSource): boolean {
  const watchId = `local-${crypto.randomUUID()}`;
  let cancelled = false;
  let generation = 1;
  let sequence = 0;
  let subscriptionId = `${watchId}:g${generation}`;

  const dispatch = (event: Record<string, unknown>) => {
    if (cancelled) return;
    foldIntoStates(entry, event);
    for (const subscriber of [...entry.subscribers]) subscriber.onEvent(event);
  };

  const emitConnecting = () => {
    sequence = 0;
    subscriptionId = `${watchId}:g${generation}`;
    dispatch({
      watchId,
      kind: "connecting",
      gatewayUrl: entry.gatewayUrl,
      agentId: entry.agentId,
      connectionGeneration: generation,
      subscriptionId,
    });
  };

  streamHosts.add(entry.ctx);
  entry.sent = true;
  emitConnecting();

  let unsubscribe: (() => void) | null = null;
  try {
    unsubscribe = source.subscribe(entry.gatewayUrl, entry.agentId, (update) => {
      if (cancelled) return;
      if (update.kind === "reconnected") {
        generation += 1;
        emitConnecting();
        return;
      }
      if (update.kind === "disconnected") {
        dispatch({
          watchId,
          kind: "disconnected",
          gatewayUrl: entry.gatewayUrl,
          agentId: entry.agentId,
          connectionGeneration: generation,
          subscriptionId,
        });
        return;
      }
      if (update.kind === "unavailable") {
        sequence += 1;
        dispatch({
          watchId,
          kind: "frame",
          gatewayUrl: entry.gatewayUrl,
          agentId: entry.agentId,
          connectionGeneration: generation,
          subscriptionId,
          frame: {
            t: "runtime.unavailable",
            subscriptionId,
            agentId: entry.agentId,
            sequence,
            reason: update.reason,
          },
        });
        return;
      }
      const seen = new Set<string>();
      const runtimes: RuntimeSnapshotRow[] = [];
      for (const raw of update.runtimes) {
        if (raw.agentId !== entry.agentId) continue;
        const normalized = toRuntimeSnapshotRow(raw);
        if (!normalized || seen.has(normalized.runtimeId)) continue;
        seen.add(normalized.runtimeId);
        runtimes.push(normalized);
      }
      sequence += 1;
      dispatch({
        watchId,
        kind: "frame",
        gatewayUrl: entry.gatewayUrl,
        agentId: entry.agentId,
        connectionGeneration: generation,
        subscriptionId,
        frame: {
          t: "runtime.snapshot",
          subscriptionId,
          agentId: entry.agentId,
          sequence,
          runtimes,
        },
      });
    });
  } catch {
    return false;
  }

  entry.stop = () => {
    cancelled = true;
    unsubscribe?.();
    unsubscribe = null;
  };
  return true;
}

/** Start one backend watch for `entry`; false when the host has no stream. */
function startWatch(entry: Entry): boolean {
  const { ctx } = entry;
  const watchId = crypto.randomUUID();
  let cancelled = false, started = false, settled = false, failed = false;
  let listener: Unsubscribe;
  // the unwatch is an obligation the invoke seam keeps until it
  // is sent (retried, never refused for waiting), keyed by this watch.
  const unwatch = () => {
    const owed = owedFor(ctx);
    const done = Promise.resolve(
      ctx.backend.invoke("runtime_unwatch", { watchId }, { cleanup: `runtime_unwatch:${watchId}` }),
    ).catch(error => ctx.fail("runtime_unwatch", error)).finally(() => owed.delete(done));
    owed.add(done);
  };
  try {
    listener = ctx.events.on("runtime-snapshot", (event: unknown) => {
      if (cancelled || failed || !event || typeof event !== "object" || (event as Record<string, unknown>).watchId !== watchId) return;
      const value = event as Record<string, unknown>;
      foldIntoStates(entry, event);
      for (const subscriber of [...entry.subscribers]) subscriber.onEvent(event);
      if (
        value.kind === "closed" &&
        typeof value.gatewayUrl === "string" &&
        normalizeGatewayUrl(value.gatewayUrl) === normalizeGatewayUrl(entry.gatewayUrl) &&
        value.agentId === entry.agentId &&
        entry.restart === undefined
      ) {
        // Authentication/source replacement revokes the backend reader.
        // Reacquire current credentials in a fresh command; never revive the
        // old watch.
        entry.restart = setTimeout(() => {
          entry.restart = undefined;
          if (entry.stop === stop) {
            stop();
            restartStates(entry);
            entry.failed = false;
            entry.sent = false;
            if (startWatch(entry)) {
              for (const subscriber of [...entry.subscribers]) subscriber.onRestart();
            }
          }
        }, 1000);
      }
    });
  } catch (error) {
    // Older hosts have no declared runtime stream. Their REST view stays Snapshot-only.
    emitNexusPluginLog({
      component: "lens.nexus.stream",
      event: "stream.runtime_watch.unavailable",
      level: "warn",
      outcome: "fail",
      agent: entry.agentId,
      summary: `runtime watch stream unavailable for ${entry.agentId}; falling back to snapshot polling: ${error instanceof Error ? error.message : String(error)}`,
      data: { gateway: entry.gatewayUrl },
    });
    return false;
  }
  if (!listener.ready) {
    listener();
    return false;
  }
  streamHosts.add(ctx);
  const stop = () => {
    cancelled = true;
    listener();
    // An IPC start can finish after the stop; its finally owns that cleanup.
    if (started && settled) unwatch();
  };
  entry.stop = stop;
  void listener.ready.then(async () => {
    if (cancelled) return;
    const owed = owedFor(ctx);
    if (owed.size > 0) {
      await Promise.allSettled([...owed]);
      if (cancelled) return;
    }
    started = true;
    entry.sent = true;
    try {
      await ctx.backend.invoke("runtime_watch", { watchId, gatewayUrl: entry.gatewayUrl, agentId: entry.agentId }, { read: true });
    } finally {
      settled = true;
      if (cancelled) unwatch();
    }
  }).catch(error => {
    if (!cancelled) {
      failed = true;
      listener();
      if (started) unwatch();
      entry.failed = true;
      for (const subscriber of [...entry.subscribers]) subscriber.onFailed();
      ctx.fail("runtime_watch", error);
    }
  });
  return true;
}

/** Tests only: how many backend watches the hub holds for `ctx`. */
export function runtimeWatchCountForTests(ctx: object): number {
  return hubs.get(ctx)?.size ?? 0;
}

/** Tests only: end the linger now; idle watches stop and unwatch at once. */
export function retireIdleRuntimeWatchesForTests(ctx: object): void {
  for (const entry of [...(hubs.get(ctx)?.values() ?? [])]) {
    if (entry.subscribers.size === 0) teardown(entry);
  }
}

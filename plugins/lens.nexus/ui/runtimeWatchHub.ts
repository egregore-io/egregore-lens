import type { PluginContext, Unsubscribe } from "./plugin-api";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import { emitNexusPluginLog } from "./chatStreamLog";
import type { RuntimeReportBinding } from "./runtimeReportState";
import {
  createRuntimeSnapshotState,
  normalizeGatewayUrl,
  reduceRuntimeSnapshotState,
  restartRuntimeSnapshotState,
  type RuntimeSnapshotState,
} from "./runtimeSnapshotState";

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
  if (!ctx.events || isBridgeOnlyAuthority(target.gatewayUrl)) return null;
  const map = entriesFor(ctx);
  const key = JSON.stringify([target.gatewayUrl, target.agentId, sourceEpoch ?? null]);
  let entry = map.get(key);
  if (!entry) {
    entry = {
      key,
      ctx,
      gatewayUrl: target.gatewayUrl,
      agentId: target.agentId,
      subscribers: new Set(),
      states: new Map(),
      evicted: new Map(),
      historyLost: false,
      unseen: unseenState(target),
      failed: false,
      sent: false,
      stop: null,
      linger: undefined,
      restart: undefined,
    };
    if (!startWatch(entry)) return null;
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
  entry.stop?.();
  entry.stop = null;
  const map = hubs.get(entry.ctx);
  if (map?.get(entry.key) === entry) map.delete(entry.key);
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

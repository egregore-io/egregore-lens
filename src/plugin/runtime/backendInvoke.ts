import type {
  BackendInvokeArgs,
  BackendInvokeOptions,
  PluginBackendInvoke,
  PluginManifest,
} from "@lens/plugin";
import { pluginNamespace } from "@lens/plugin";
import {
  invokeBackend,
  type WireCommandId,
} from "@/runtime/transports/nativeBackend";

export const BACKEND_VERB_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type PluginFailureReporter = (action: string, error: unknown) => void;

export type PluginBackendInvokeInput = {
  manifest: Readonly<PluginManifest>;
  fail: PluginFailureReporter;
};

/**
 * T-910 story 2 r2 / r2.1 / r2.2 / r2.3: how one plugin shares the Electron
 * bridge, which holds 96 pending invokes for ALL of Lens. Two bounded lanes,
 * one mechanism:
 * - READS (marked `read`): at most PLUGIN_BACKEND_MAX_IN_FLIGHT in flight;
 *   more wait their turn, in order. A read that waits
 *   PLUGIN_BACKEND_READ_WAIT_MS for its lane is refused, never sent.
 * - CLEANUP (marked `cleanup`: observer park/stop, unwatch): at most
 *   PLUGIN_BACKEND_MAX_CLEANUP in flight, never behind reads. A cleanup is
 *   an OBLIGATION (r2.3): it is never refused for waiting, and a send that
 *   fails or is refused stays owed and is retried (backoff up to
 *   PLUGIN_BACKEND_CLEANUP_RETRY_MAX_MS) until one send succeeds. Owed
 *   cleanup coalesces to one entry per key: a newer cleanup with the same
 *   key supersedes a waiting or retrying older one, which settles
 *   undefined. Without a string key the verb and its arguments are the key.
 * Everything else (Stop, sends, status, user actions) is admitted at once.
 * Reads plus cleanup can hold at most 40 bridge slots, so Stop always has
 * room under the bridge's 96.
 */
export const PLUGIN_BACKEND_MAX_IN_FLIGHT = 24;
export const PLUGIN_BACKEND_MAX_CLEANUP = 16;
/** The longest a read waits for its lane before it is refused. */
export const PLUGIN_BACKEND_READ_WAIT_MS = 35_000;
/** The first and the longest pause before an owed cleanup is sent again. */
export const PLUGIN_BACKEND_CLEANUP_RETRY_MS = 1_000;
export const PLUGIN_BACKEND_CLEANUP_RETRY_MAX_MS = 30_000;

type Waiter = {
  key?: string;
  admit: () => void;
  supersede: () => void;
  timer?: ReturnType<typeof setTimeout>;
};
type Lane = { name: string; limit: number; inFlight: number; waiting: Waiter[] };
const SUPERSEDED = Symbol("superseded");

/** Wait for one slot of `lane` (FIFO). With `key`, a waiting call of the same
 * key is superseded (false). With `refuseAfterMs`, the wait is refused. */
function acquireSlot(lane: Lane, verb: string, key?: string, refuseAfterMs?: number): Promise<boolean> {
  if (key !== undefined) {
    const at = lane.waiting.findIndex((waiter) => waiter.key === key);
    if (at >= 0) {
      const [older] = lane.waiting.splice(at, 1);
      clearTimeout(older!.timer);
      older!.supersede();
    }
  }
  if (lane.inFlight < lane.limit) {
    lane.inFlight += 1;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve, reject) => {
    const waiter: Waiter = {
      ...(key !== undefined ? { key } : {}),
      admit: () => {
        clearTimeout(waiter.timer);
        resolve(true);
      },
      supersede: () => resolve(false),
    };
    if (refuseAfterMs !== undefined) {
      waiter.timer = setTimeout(() => {
        const at = lane.waiting.indexOf(waiter);
        if (at >= 0) lane.waiting.splice(at, 1);
        reject(new Error(
          `Plugin backend ${lane.name} "${verb}" waited ${refuseAfterMs} ms for the bridge and was not sent.`,
        ));
      }, refuseAfterMs);
    }
    lane.waiting.push(waiter);
  });
}

/** Hand the slot straight to the next waiting call, or free it. */
function releaseSlot(lane: Lane): void {
  const next = lane.waiting.shift();
  if (next) next.admit();
  else lane.inFlight -= 1;
}

/** Run `run` holding one slot of `lane`; SUPERSEDED when a newer call of the
 *  same key took its place while it waited. */
async function withLaneSlot<T>(
  lane: Lane,
  verb: string,
  run: () => Promise<T>,
  key?: string,
  refuseAfterMs?: number,
): Promise<T | typeof SUPERSEDED> {
  if (!(await acquireSlot(lane, verb, key, refuseAfterMs))) return SUPERSEDED;
  try {
    return await run();
  } finally {
    releaseSlot(lane);
  }
}

/**
 * The cleanup lane's obligations: each key owes at most one cleanup (the
 * newest). An owed cleanup is sent through the lane; when the send fails it
 * stays owed and goes back into the lane after a backoff, unless a newer
 * cleanup of its key has taken over by then. Settles with the first
 * successful send's result, or undefined when superseded.
 */
function createCleanupObligations(lane: Lane, report: (verb: string, error: unknown) => void) {
  const latest = new Map<string, number>();
  let nextTicket = 0;
  return async function owe<T>(verb: string, key: string, send: () => Promise<T>): Promise<T | undefined> {
    const ticket = ++nextTicket;
    latest.set(key, ticket);
    const current = () => latest.get(key) === ticket;
    let pause = PLUGIN_BACKEND_CLEANUP_RETRY_MS;
    try {
      for (;;) {
        if (!current()) return undefined;
        try {
          const result = await withLaneSlot(lane, verb, send, key);
          return result === SUPERSEDED ? undefined : result;
        } catch (error) {
          report(verb, error);
        }
        await new Promise((resolve) => setTimeout(resolve, pause));
        pause = Math.min(pause * 2, PLUGIN_BACKEND_CLEANUP_RETRY_MAX_MS);
      }
    } finally {
      if (current()) latest.delete(key);
    }
  };
}

function invalidBackendVerbError(verb: string): Error {
  return new Error(
    `Invalid plugin backend method "${verb}". Use a bare backend method name like "threads".`,
  );
}

function derivePluginBackendWire(
  manifest: Readonly<PluginManifest>,
  verb: string,
): WireCommandId {
  return `${pluginNamespace(manifest.id)}.${verb}`;
}

export function createPluginBackendInvoke({
  manifest,
  fail,
}: PluginBackendInvokeInput): PluginBackendInvoke {
  // One read lane and one cleanup lane per plugin backend (per activated plugin).
  const reads: Lane = { name: "read", limit: PLUGIN_BACKEND_MAX_IN_FLIGHT, inFlight: 0, waiting: [] };
  const cleanup: Lane = { name: "cleanup", limit: PLUGIN_BACKEND_MAX_CLEANUP, inFlight: 0, waiting: [] };
  const owe = createCleanupObligations(cleanup, (verb, error) => fail(`backend.${verb}`, error));
  return {
    async invoke<T = unknown>(
      verb: string,
      args: BackendInvokeArgs = {},
      options: BackendInvokeOptions = {},
    ): Promise<T> {
      if (!BACKEND_VERB_PATTERN.test(verb)) {
        const error = invalidBackendVerbError(verb);
        fail("backend.invoke", error);
        throw error;
      }

      const send = () => invokeBackend<T>(derivePluginBackendWire(manifest, verb), args);
      if (options.cleanup && !options.read) {
        // An obligation: never refused, retried until sent (its failures are
        // reported as they happen).
        const key = typeof options.cleanup === "string" ? options.cleanup : `${verb}\u0000${JSON.stringify(args)}`;
        return (await owe(verb, key, send)) as T;
      }
      try {
        if (options.read) {
          const result = await withLaneSlot(reads, verb, send, undefined, PLUGIN_BACKEND_READ_WAIT_MS);
          return (result === SUPERSEDED ? undefined : result) as T;
        }
        return await send();
      } catch (error) {
        fail(`backend.${verb}`, error);
        throw error;
      }
    },
  };
}

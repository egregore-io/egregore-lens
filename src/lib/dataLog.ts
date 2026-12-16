// ---------------------------------------------------------------------------
// Dev-only data-flow log. Every piece of data that MOVES — sent, received,
// persisted, hydrated, rendered, dropped, or gated — is logged here with a
// high-res timestamp, a direction, a channel, a correlation id (to trace one
// thing end-to-end across send → bridge → persist → event → hydrate → render),
// and the FULL payload.
//
// "Log everything. Kill the logs with fire during distribution." → every call
// short-circuits on the shared dev-logging switch (`loggingEnabled()`), which is
// gated on `import.meta.env.DEV` or the prealpha-only
// `VITE_LENS_PRESERVE_LOGGING`, so a normal production build folds the guard to
// `false` and dead-code-eliminates the whole thing. In dev/prealpha it is
// intentionally LOUD: console + a 2000-entry ring buffer on `window.__lensData`
// you can dump or trace right before/after a bug. Pause the flood at runtime
// with `window.__lensLogging.off()`.
// ---------------------------------------------------------------------------

import { loggingEnabled } from "./devLogging";
import { devLogStreamBuildEnabled, type DevLogEnv } from "./devLogFlags";
import {
  appendRuntimeLogData,
  runtimeLogPersistenceAvailable,
} from "../runtime/logPersistence";

export type DataDirection =
  | "send" // frontend → backend (a request / user action leaving)
  | "recv" // backend → frontend (an event / response arriving)
  | "persist" // written to a durable store (event_store / pact / cache)
  | "hydrate" // read back / rebuilt from a store
  | "render" // committed to what the user sees
  | "drop" // data discarded (the smoking gun for data loss)
  | "gate"; // an action blocked/queued (e.g. send during tool-call)

export interface DataLogEntry {
  /** Wall-clock ms (Date.now) — correlate with backend timestamps. */
  t: number;
  /** Monotonic high-res (performance.now) — true ordering within this window. */
  mono: number;
  /** HH:MM:SS.mmm for eyeballing the console stream. */
  at: string;
  dir: DataDirection;
  /** Logical stream: "agui" | "pact" | "event_store" | "send" | "hydrate" | … */
  channel: string;
  /** Correlation id (session / turn / message id) to trace end-to-end. */
  corr?: string;
  /** Sequence number where the data carries one (event_store seq, row seq). */
  seq?: number;
  /** The actual data. */
  payload: unknown;
}

interface PersistedDataLogEntry extends DataLogEntry {
  session_id?: string;
  agent_id?: string;
  task_id?: string;
  branch_id?: string;
}

const RING_LIMIT = 400;
const PERSIST_BATCH_LIMIT = 50;
const MAX_PERSIST_QUEUE = 200;
const PERSIST_FLUSH_MS = 500;
const MAX_PAYLOAD_STRING_CHARS = 2048;
const MAX_PAYLOAD_ARRAY_ITEMS = 32;
const MAX_PAYLOAD_OBJECT_KEYS = 32;
const MAX_PAYLOAD_DEPTH = 4;
const ring: DataLogEntry[] = [];
let persistQueue: PersistedDataLogEntry[] = [];
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistInFlight = false;
let persistConsecutiveFailures = 0;
let persistDisabledAfterFailures = false;
const MAX_PERSIST_FAILURES = 3;

export function dataLoggingBuildEnabled(
  env: DevLogEnv = import.meta.env,
): boolean {
  return devLogStreamBuildEnabled("data", env);
}

function clockLabel(t: number): string {
  return new Date(t).toISOString().slice(11, 23);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function boundPayload(value: unknown, depth = 0, seen?: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === "boolean" || kind === "number") return value;
  if (kind === "string") {
    const str = value as string;
    if (str.length <= MAX_PAYLOAD_STRING_CHARS) return str;
    return `${str.slice(0, MAX_PAYLOAD_STRING_CHARS)}… [${str.length} chars]`;
  }
  if (kind === "bigint") return String(value);
  if (kind === "function" || kind === "symbol") return `[${kind}]`;
  if (typeof value !== "object") return String(value);

  const obj = value as object;
  if (depth >= MAX_PAYLOAD_DEPTH) {
    return Array.isArray(obj) ? `[Array(${obj.length})]` : "[Object]";
  }
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(obj)) return "[Circular]";
  visited.add(obj);

  if (Array.isArray(obj)) {
    const limit = Math.min(obj.length, MAX_PAYLOAD_ARRAY_ITEMS);
    const out: unknown[] = new Array(limit);
    for (let i = 0; i < limit; i += 1) {
      out[i] = boundPayload(obj[i], depth + 1, visited);
    }
    if (obj.length > MAX_PAYLOAD_ARRAY_ITEMS) {
      out.push(`… (+${obj.length - MAX_PAYLOAD_ARRAY_ITEMS} items)`);
    }
    visited.delete(obj);
    return out;
  }

  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  const limit = Math.min(keys.length, MAX_PAYLOAD_OBJECT_KEYS);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < limit; i += 1) {
    const key = keys[i]!;
    out[key] = boundPayload(record[key], depth + 1, visited);
  }
  if (keys.length > MAX_PAYLOAD_OBJECT_KEYS) {
    out.__truncatedKeys = keys.length - MAX_PAYLOAD_OBJECT_KEYS;
  }
  visited.delete(obj);
  return out;
}

/**
 * Log one datum moving through the system. `payload` may be a thunk so an
 * expensive snapshot is only built in dev (the thunk is never called in prod).
 */
export function logData(
  channel: string,
  dir: DataDirection,
  payload: unknown | (() => unknown),
  opts?: { corr?: string; seq?: number },
): void {
  if (!dataLoggingBuildEnabled() || !loggingEnabled()) return;
  const resolved = typeof payload === "function" ? (payload as () => unknown)() : payload;
  const bounded = boundPayload(resolved);
  const t = Date.now();
  const entry: DataLogEntry = {
    t,
    mono: typeof performance !== "undefined" ? performance.now() : t,
    at: clockLabel(t),
    dir,
    channel,
    ...(opts?.corr !== undefined ? { corr: opts.corr } : {}),
    ...(opts?.seq !== undefined ? { seq: opts.seq } : {}),
    payload: bounded,
  };
  ring.push(entry);
  if (ring.length > RING_LIMIT) ring.shift();
  schedulePersist(entry);
  const tags = `${opts?.seq !== undefined ? ` seq=${opts.seq}` : ""}${opts?.corr !== undefined ? ` corr=${opts.corr}` : ""}`;
  // eslint-disable-next-line no-console
  console.debug(`[lens:data] ${entry.at} ${dir}/${channel}${tags}`, bounded);
}

export function recentData(n = 200): DataLogEntry[] {
  return ring.slice(-n);
}

/** All entries sharing a correlation id, in capture order — trace one thing end-to-end. */
export function traceData(corr: string): DataLogEntry[] {
  return ring.filter((entry) => entry.corr === corr);
}

function schedulePersist(entry: DataLogEntry): void {
  if (
    !dataLoggingBuildEnabled() ||
    !runtimeLogPersistenceAvailable() ||
    persistDisabledAfterFailures
  ) {
    return;
  }
  persistQueue.push(toPersistedEntry(entry));
  if (persistQueue.length > MAX_PERSIST_QUEUE) {
    persistQueue.splice(0, persistQueue.length - MAX_PERSIST_QUEUE);
  }
  if (persistQueue.length >= PERSIST_BATCH_LIMIT) {
    flushPersistQueue();
    return;
  }
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistQueue();
  }, PERSIST_FLUSH_MS);
}

function flushPersistQueue(): void {
  if (persistInFlight || persistQueue.length === 0 || persistDisabledAfterFailures) return;
  const batch = persistQueue.splice(0, PERSIST_BATCH_LIMIT);
  persistInFlight = true;
  void appendRuntimeLogData(batch)
    .then(() => {
      persistConsecutiveFailures = 0;
    })
    .catch((error: unknown) => {
      persistConsecutiveFailures += 1;
      const errMsg = error instanceof Error ? error.message : String(error);
      console.warn(
        `[renderer.log_persist.failed] stream=data attempt=${persistConsecutiveFailures}/${MAX_PERSIST_FAILURES}: ${errMsg}`,
      );
      if (persistConsecutiveFailures >= MAX_PERSIST_FAILURES) {
        persistDisabledAfterFailures = true;
        persistQueue = [];
        console.warn(
          `[renderer.log_persist.disabled] stream=data disabled after ${MAX_PERSIST_FAILURES} consecutive failures`,
        );
      }
    })
    .finally(() => {
      persistInFlight = false;
      if (persistQueue.length > 0 && !persistDisabledAfterFailures) {
        flushPersistQueue();
      }
    });
}

function toPersistedEntry(entry: DataLogEntry): PersistedDataLogEntry {
  const payload = entry.payload;
  return {
    ...entry,
    payload,
    session_id:
      stringFromPayload(payload, "session_id") ??
      stringFromPayload(payload, "sessionId") ??
      entry.corr,
    agent_id: stringFromPayload(payload, "agent_id") ?? stringFromPayload(payload, "agentId"),
    task_id: stringFromPayload(payload, "task_id") ?? stringFromPayload(payload, "taskId"),
    branch_id: stringFromPayload(payload, "branch_id") ?? stringFromPayload(payload, "branchId"),
  };
}

function stringFromPayload(payload: unknown, key: string): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as { __lensData?: unknown }).__lensData = {
    recent: recentData,
    all: () => ring.slice(),
    trace: traceData,
    dump: (n = 300) =>
      recentData(n)
        .map(
          (e) =>
            `${e.at} ${e.dir}/${e.channel}${e.seq !== undefined ? ` seq=${e.seq}` : ""}${e.corr !== undefined ? ` corr=${e.corr}` : ""} ${safeJson(e.payload)}`,
        )
        .join("\n"),
  };
}

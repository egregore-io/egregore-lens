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

const RING_LIMIT = 2000;
const PERSIST_BATCH_LIMIT = 50;
const PERSIST_FLUSH_MS = 500;
const ring: DataLogEntry[] = [];
let persistQueue: PersistedDataLogEntry[] = [];
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistInFlight = false;
let persistDisabledAfterFailures = false;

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
  const t = Date.now();
  const entry: DataLogEntry = {
    t,
    mono: typeof performance !== "undefined" ? performance.now() : t,
    at: clockLabel(t),
    dir,
    channel,
    ...(opts?.corr !== undefined ? { corr: opts.corr } : {}),
    ...(opts?.seq !== undefined ? { seq: opts.seq } : {}),
    payload: resolved,
  };
  ring.push(entry);
  if (ring.length > RING_LIMIT) ring.shift();
  schedulePersist(entry);
  const tags = `${opts?.seq !== undefined ? ` seq=${opts.seq}` : ""}${opts?.corr !== undefined ? ` corr=${opts.corr}` : ""}`;
  // eslint-disable-next-line no-console
  console.debug(`[lens:data] ${entry.at} ${dir}/${channel}${tags}`, resolved);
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
    .catch(() => {
      persistDisabledAfterFailures = true;
    })
    .finally(() => {
      persistInFlight = false;
      if (persistQueue.length > 0 && !persistDisabledAfterFailures) {
        flushPersistQueue();
      }
    });
}

function toPersistedEntry(entry: DataLogEntry): PersistedDataLogEntry {
  const payload = sanitizePayload(entry.payload);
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

function sanitizePayload(payload: unknown): unknown {
  const json = safeJson(payload);
  try {
    return JSON.parse(json);
  } catch {
    return String(payload);
  }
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

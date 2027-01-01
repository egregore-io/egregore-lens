import {
  appendRuntimePerfMarks,
  runtimeLogPersistenceAvailable,
} from "@/runtime/logPersistence";
import type {
  RuntimeLogPerfMarkEntry,
  RuntimePerfMarkKind,
} from "@/runtime/types/logs";

/** launch-bar and responsiveness p95 targets (milliseconds). */
export const LENS_PERF_TARGETS_MS: Readonly<Record<RuntimePerfMarkKind, number>> = {
  cold_open: 1000,
  chat_switch: 150,
  refresh: 300,
  pane_first_paint: 300,
  interaction_paint: 100,
  history_load: 500,
  lifecycle_ready: 3000,
  ui_stall: 50,
};

const RING_LIMIT = 200;
const PERSIST_QUEUE_LIMIT = 200;
const PERSIST_BATCH_LIMIT = 50;
const PERSIST_FLUSH_MS = 500;
const MAX_PERSIST_FAILURES = 3;

const ring: RuntimeLogPerfMarkEntry[] = [];
const browserSampleCounts = new Map<RuntimePerfMarkKind, number>();
let persistQueue: RuntimeLogPerfMarkEntry[] = [];
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistInFlight = false;
let consecutiveFailures = 0;
let persistenceDisabled = false;

declare global {
  interface Window {
    __lensPerfMarks?: readonly RuntimeLogPerfMarkEntry[];
  }
}

function detectRenderer(): string {
  if (typeof window === "undefined") return "node";
  if ("lensElectron" in window) return "electron";
  if ("__TAURI__" in window || "__TAURI_INTERNALS__" in window) return "tauri";
  return "web";
}

function sanitizeDetails(
  details?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(details)) {
    if (count >= 16) break;
    const cleanKey = key.trim().slice(0, 48);
    if (!cleanKey) continue;
    if (
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      out[cleanKey] = value;
      count += 1;
    } else if (typeof value === "string") {
      out[cleanKey] = value.slice(0, 120);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function emitBrowserMark(kind: RuntimePerfMarkKind, durationMs: number): void {
  if (typeof performance === "undefined") return;
  const markName = `lens:${kind}`;
  try {
    // User Timing retains entries independently of our ring and only clears by name.
    let count = browserSampleCounts.get(kind) ?? 0;
    if (count >= RING_LIMIT) {
      performance.clearMarks?.(markName);
      performance.clearMeasures?.(markName);
      count = 0;
    }
    browserSampleCounts.set(kind, count + 1);
    if (typeof performance.mark === "function") {
      performance.mark(markName, { detail: { durationMs } });
    }
    if (typeof performance.measure === "function") {
      const end = performance.now();
      const start = Math.max(0, end - durationMs);
      performance.measure(markName, { start, duration: durationMs });
    }
  } catch {
    // Best-effort browser performance timeline emission only.
  }
}

function syncWindowBuffer(): void {
  if (typeof window !== "undefined") {
    window.__lensPerfMarks = ring;
  }
}

export async function flushLensPerfMarks(): Promise<void> {
  if (persistTimer != null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (
    persistInFlight ||
    persistenceDisabled ||
    persistQueue.length === 0 ||
    !runtimeLogPersistenceAvailable()
  ) {
    return;
  }
  const batch = persistQueue.slice(0, PERSIST_BATCH_LIMIT);
  persistQueue = persistQueue.slice(batch.length);
  persistInFlight = true;
  try {
    await appendRuntimePerfMarks(batch);
    consecutiveFailures = 0;
  } catch {
    consecutiveFailures += 1;
    if (consecutiveFailures >= MAX_PERSIST_FAILURES) {
      persistenceDisabled = true;
      persistQueue = [];
    } else {
      persistQueue = [...batch, ...persistQueue].slice(-PERSIST_QUEUE_LIMIT);
    }
  } finally {
    persistInFlight = false;
    if (!persistenceDisabled && persistQueue.length > 0 && persistTimer == null) {
      persistTimer = setTimeout(() => {
        persistTimer = null;
        void flushLensPerfMarks();
      }, PERSIST_FLUSH_MS);
    }
  }
}

export interface PerfMarkOptions {
  source?: string;
  trace_id?: string;
  agent?: string;
  session_id?: string;
  details?: Record<string, unknown>;
}

/** Record one client perf mark (browser timeline + 0600 JSONL + logs.db). */
export function recordLensPerfMark(
  kind: RuntimePerfMarkKind,
  durationMs: number,
  options?: PerfMarkOptions,
): RuntimeLogPerfMarkEntry | null {
  if (!Number.isFinite(durationMs) || durationMs < 0) return null;
  const roundedMs = Math.round(durationMs * 100) / 100;
  const targetMs = LENS_PERF_TARGETS_MS[kind];
  const entry: RuntimeLogPerfMarkEntry = {
    schemaVersion: 1,
    ts_ms: Date.now(),
    kind,
    duration_ms: roundedMs,
    target_ms: targetMs,
    within_target: roundedMs <= targetMs,
    source: (options?.source || "lens").slice(0, 80),
    renderer: detectRenderer(),
    ...(options?.trace_id ? { trace_id: options.trace_id } : {}),
    ...(options?.agent ? { agent: options.agent } : {}),
    ...(options?.session_id ? { session_id: options.session_id } : {}),
    ...(sanitizeDetails(options?.details)
      ? { details: sanitizeDetails(options?.details) }
      : {}),
  };

  emitBrowserMark(kind, roundedMs);
  ring.push(entry);
  if (ring.length > RING_LIMIT) {
    ring.splice(0, ring.length - RING_LIMIT);
  }
  syncWindowBuffer();

  if (!persistenceDisabled && runtimeLogPersistenceAvailable()) {
    persistQueue.push(entry);
    if (persistQueue.length > PERSIST_QUEUE_LIMIT) {
      persistQueue.splice(0, persistQueue.length - PERSIST_QUEUE_LIMIT);
    }
    if (persistTimer == null) {
      persistTimer = setTimeout(() => {
        persistTimer = null;
        void flushLensPerfMarks();
      }, PERSIST_FLUSH_MS);
    }
  }
  return entry;
}

export interface PendingPerfMark {
  finish(extraDetails?: Record<string, unknown>): RuntimeLogPerfMarkEntry | null;
  cancel(): void;
}

/** Begin a timed perf span for `cold_open`, `chat_switch`, or `refresh`. */
export function startLensPerfMark(
  kind: RuntimePerfMarkKind,
  options?: PerfMarkOptions,
): PendingPerfMark {
  const startedAt =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  let settled = false;
  return {
    finish(extraDetails?: Record<string, unknown>): RuntimeLogPerfMarkEntry | null {
      if (settled) return null;
      settled = true;
      const now =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const mergedDetails =
        options?.details || extraDetails
          ? { ...(options?.details ?? {}), ...(extraDetails ?? {}) }
          : undefined;
      return recordLensPerfMark(kind, Math.max(0, now - startedAt), {
        source: options?.source,
        trace_id: options?.trace_id,
        agent: options?.agent,
        session_id: options?.session_id,
        details: mergedDetails,
      });
    },
    cancel(): void {
      settled = true;
    },
  };
}

export function getLensPerfMarks(): readonly RuntimeLogPerfMarkEntry[] {
  return ring.slice();
}

export function resetLensPerfMarksForTest(): void {
  for (const kind of browserSampleCounts.keys()) {
    performance.clearMarks?.(`lens:${kind}`);
    performance.clearMeasures?.(`lens:${kind}`);
  }
  browserSampleCounts.clear();
  ring.length = 0;
  persistQueue = [];
  if (persistTimer != null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistInFlight = false;
  consecutiveFailures = 0;
  persistenceDisabled = false;
  syncWindowBuffer();
}

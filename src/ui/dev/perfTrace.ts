type PerfBucket = {
  count: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  lastDetails?: Record<string, unknown>;
};

type PerfSnapshot = {
  ts: number;
  href: string;
  renderer: "electron" | "tauri" | "web";
  userAgent: string;
  buckets: Record<string, PerfBucket>;
};

const FLUSH_INTERVAL_MS = 1000;
const buckets = new Map<string, PerfBucket>();
let flushTimer: number | null = null;

export function recordPerfTrace(
  name: string,
  durationMs: number,
  details?: Record<string, unknown>,
): void {
  if (!import.meta.env.DEV || typeof window === "undefined") return;
  if (!Number.isFinite(durationMs)) return;

  const bucket = buckets.get(name) ?? {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    lastMs: 0,
  };
  bucket.count += 1;
  bucket.totalMs += durationMs;
  bucket.maxMs = Math.max(bucket.maxMs, durationMs);
  bucket.lastMs = durationMs;
  bucket.lastDetails = details;
  buckets.set(name, bucket);

  if (flushTimer == null) {
    flushTimer = window.setTimeout(flushPerfTrace, FLUSH_INTERVAL_MS);
  }
}

function flushPerfTrace(): void {
  flushTimer = null;
  if (buckets.size === 0) return;
  // A queued timer can outlive the renderer that scheduled it.
  if (typeof window === "undefined" || window.closed) {
    buckets.clear();
    return;
  }

  const snapshot: PerfSnapshot = {
    ts: Date.now(),
    href: window.location.href,
    renderer: rendererName(),
    userAgent: navigator.userAgent,
    buckets: Object.fromEntries(buckets.entries()),
  };
  buckets.clear();

  void fetch("/__inspect/perf", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(snapshot),
  }).catch(() => {
    // Best-effort dev tracing only.
  });
}

let frameMonitorId: number | null = null;
let frameMonitorName = "frame";
let frameStartedAt = 0;
let frameLastAt = 0;
let frameCount = 0;
let frameTotalDelta = 0;
let frameMaxDelta = 0;
let frameOver16 = 0;
let frameOver33 = 0;

export function setPerfFrameMonitor(active: boolean, name = "frame"): void {
  if (!import.meta.env.DEV || typeof window === "undefined") return;
  if (active) {
    if (frameMonitorId != null) return;
    frameMonitorName = name;
    frameStartedAt = performance.now();
    frameLastAt = frameStartedAt;
    frameCount = 0;
    frameTotalDelta = 0;
    frameMaxDelta = 0;
    frameOver16 = 0;
    frameOver33 = 0;
    frameMonitorId = window.requestAnimationFrame(trackFrame);
    return;
  }

  if (frameMonitorId != null) {
    window.cancelAnimationFrame(frameMonitorId);
    frameMonitorId = null;
  }
  const elapsedMs = performance.now() - frameStartedAt;
  if (elapsedMs > 0) {
    recordPerfTrace(`${frameMonitorName}.summary`, elapsedMs, {
      frames: frameCount,
      averageDeltaMs: frameCount > 0 ? frameTotalDelta / frameCount : 0,
      maxDeltaMs: frameMaxDelta,
      over16ms: frameOver16,
      over33ms: frameOver33,
    });
  }
}

function rendererName(): PerfSnapshot["renderer"] {
  if (isElectronRenderer()) return "electron";
  if (isTauriRenderer()) return "tauri";
  return "web";
}

function isElectronRenderer(): boolean {
  return typeof window !== "undefined" && "lensElectron" in window;
}

function isTauriRenderer(): boolean {
  return typeof window !== "undefined" && (
    "isTauri" in globalThis ||
    "__TAURI_INTERNALS__" in window ||
    "__TAURI__" in window
  );
}

function trackFrame(now: number): void {
  const delta = now - frameLastAt;
  frameLastAt = now;
  frameCount += 1;
  frameTotalDelta += delta;
  frameMaxDelta = Math.max(frameMaxDelta, delta);
  if (delta > 16.7) frameOver16 += 1;
  if (delta > 33.4) frameOver33 += 1;
  frameMonitorId = window.requestAnimationFrame(trackFrame);
}

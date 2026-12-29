/**
 * Feature switch for the dedicated live-stream Web Worker.
 *
 * Defaults strictly to `"legacy"`. Shadow mode is intentionally disallowed
 * because running both pipelines simultaneously doubles renderer load.
 */

export type StreamWorkerMode = "legacy" | "worker";

export const STREAM_WORKER_MODE_STORAGE_KEY = "lens.streamWorkerMode";

export function readStreamWorkerMode(): StreamWorkerMode {
  if (typeof window === "undefined") return "legacy";
  try {
    return window.localStorage?.getItem(STREAM_WORKER_MODE_STORAGE_KEY) === "worker"
      ? "worker"
      : "legacy";
  } catch {
    return "legacy";
  }
}

// ---------------------------------------------------------------------------
// Master switch for ALL dev observability logging (data-flow + interaction).
//
// Two gates, by design:
//
//   1. COMPILE-TIME (`import.meta.env.DEV` or the prealpha-only
//      `VITE_LENS_PRESERVE_LOGGING`). In a production build this folds to
//      `false`, so every `if (loggingEnabled())` block — and the whole logging
//      machinery behind it — is dead-code-eliminated by the bundler. Production
//      ships with NOTHING: no listeners, no ring buffers, no `console.*`, no
//      per-event work. "Kill the logs with fire during distribution." This is
//      the guarantee that logs never slow down prod.
//
//   2. RUNTIME (a dev-only toggle, persisted to localStorage). Even in dev the
//      stream can be a firehose, so you can pause it without a rebuild:
//        window.__lensLogging.off()   // silence
//        window.__lensLogging.on()    // resume
//      The setting survives reloads. This never affects prod (gate #1 already
//      removed everything).
// ---------------------------------------------------------------------------

import { devLogCompileEnabled } from "./devLogFlags";

/** Compile-time gate. `false` in a production build → all logging is DCE'd. */
const COMPILE_ON: boolean = devLogCompileEnabled();

const STORAGE_KEY = "lens:logging";

let runtimeOff = false;
if (COMPILE_ON && typeof localStorage !== "undefined") {
  try {
    runtimeOff = localStorage.getItem(STORAGE_KEY) === "off";
  } catch {
    runtimeOff = false;
  }
}

/**
 * Is dev logging currently active? Call this at the top of every log function.
 * In prod the bundler proves this is always `false` and removes the caller's
 * body. In dev it honors the runtime pause toggle.
 */
export function loggingEnabled(): boolean {
  return COMPILE_ON && !runtimeOff;
}

/** True only in a production build — the dev observability layer is compiled out. */
export const loggingCompiledOut = !COMPILE_ON;

/** Pause/resume the dev log flood at runtime (persisted). No-op in prod. */
export function setLogging(on: boolean): void {
  if (!COMPILE_ON) return;
  runtimeOff = !on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    /* private mode / unavailable — keep the in-memory flag */
  }
}

if (COMPILE_ON && typeof window !== "undefined") {
  (window as unknown as { __lensLogging?: unknown }).__lensLogging = {
    on: () => setLogging(true),
    off: () => setLogging(false),
    enabled: loggingEnabled,
  };
}

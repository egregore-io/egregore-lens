import { useCallback, useEffect, useRef, useState } from "react";
import { useLensRuntimeOptional, type AnalyticsWindow, type LensAnalyticsRuntime } from "@/runtime";

/**
 * Window choices shown on the analytics surfaces. 90d is approved in the
 * design, but the analytics engine's `AnalyticsWindow` stops at 30d
 * (src/runtime/implementations/tauriAnalytics.ts, T-1631). Until the runtime
 * adds "90d", the option is rendered disabled and never sent to the backend.
 * BACKEND GAP (T-1632): extend AnalyticsWindow with "90d" (weekly buckets),
 * then flip `supported` here.
 */
export type WindowChoice = { id: AnalyticsWindow | "90d"; label: string; supported: boolean };

export const WINDOW_CHOICES: readonly WindowChoice[] = [
  { id: "24h", label: "24h", supported: true },
  { id: "7d", label: "7d", supported: true },
  { id: "30d", label: "30d", supported: true },
  { id: "90d", label: "90d", supported: false },
];

export const UNSUPPORTED_WINDOW_NOTE = "Needs a newer analytics engine";

export function isSupportedWindow(id: WindowChoice["id"]): id is AnalyticsWindow {
  return WINDOW_CHOICES.some((choice) => choice.id === id && choice.supported);
}

export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The analytics runtime, or null where the runtime has none (web build, old host). */
export function useAnalyticsApi(override?: LensAnalyticsRuntime | null): LensAnalyticsRuntime | null {
  const runtime = useLensRuntimeOptional();
  if (override !== undefined) return override;
  return runtime?.analytics ?? null;
}

export type AnalyticsQueryState<T> =
  | { status: "unavailable"; data: null; error: null }
  | { status: "loading"; data: T | null; error: null }
  | { status: "ready"; data: T; error: null }
  | { status: "error"; data: T | null; error: string };

/**
 * One analytics read. `key` names the request (window, filters); a new key
 * reloads and keeps the previous data on screen until the new reading lands.
 * A late answer for an older key is dropped.
 */
export function useAnalyticsQuery<T>(
  api: LensAnalyticsRuntime | null,
  key: string,
  read: (api: LensAnalyticsRuntime) => Promise<T>,
): AnalyticsQueryState<T> & { reload: () => void } {
  const [state, setState] = useState<AnalyticsQueryState<T>>(() =>
    api ? { status: "loading", data: null, error: null } : { status: "unavailable", data: null, error: null },
  );
  const [attempt, setAttempt] = useState(0);
  const readRef = useRef(read);
  readRef.current = read;

  useEffect(() => {
    if (!api) {
      setState({ status: "unavailable", data: null, error: null });
      return;
    }
    let live = true;
    setState((prev) => ({ status: "loading", data: prev.data, error: null }));
    readRef.current(api).then(
      (data) => {
        if (live) setState({ status: "ready", data, error: null });
      },
      (error: unknown) => {
        if (!live) return;
        const message = error instanceof Error ? error.message : String(error);
        setState((prev) => ({ status: "error", data: prev.data, error: message }));
      },
    );
    return () => {
      live = false;
    };
  }, [api, key, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, reload };
}

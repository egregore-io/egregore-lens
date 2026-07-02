import { useCallback, useEffect, useMemo, useState } from "react";

import type { LayoutStatePort } from "@/ports";
import type { SessionUiState } from "@/lib/sessionEvents";
import { useLensRuntime } from "@/runtime";
import { useSessionChromePort } from "@/stores/session/sessionChrome";

export function useLayoutStatePort(): LayoutStatePort {
  const runtime = useLensRuntime();
  const { sessionId } = useSessionChromePort();
  const [sessionUiState, setSessionUiState] = useState<SessionUiState | null>(
    null,
  );
  const [sessionLayoutHydrated, setSessionLayoutHydrated] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!sessionId) {
      setSessionUiState(null);
      setSessionLayoutHydrated(false);
      return;
    }

    setSessionUiState(null);
    setSessionLayoutHydrated(false);
    void runtime.sessions
      .getUiHydration(sessionId)
      .then((hydration) => {
        if (!cancelled) {
          setSessionUiState(hydration.state ?? null);
          setSessionLayoutHydrated(true);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          console.warn("[layout-state] failed to hydrate session UI state", error);
          setSessionUiState(null);
          setSessionLayoutHydrated(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [runtime, sessionId]);

  const persistSessionLayout = useCallback(
    async (layout: Record<string, unknown>) => {
      if (!sessionId) return;
      const updated = await runtime.sessions.upsertUiState(sessionId, {
        layout,
      });
      setSessionUiState((prev) =>
        mergeSessionUiState(sessionId, prev, updated, layout),
      );
    },
    [runtime, sessionId],
  );

  return useMemo(
    () => ({
      persistSessionLayout,
      sessionId,
      sessionLayout: sessionUiState?.layout ?? null,
      sessionLayoutHydrated,
    }),
    [persistSessionLayout, sessionId, sessionLayoutHydrated, sessionUiState],
  );
}

function mergeSessionUiState(
  sessionId: string,
  previous: SessionUiState | null,
  updated: Record<string, unknown>,
  layout: Record<string, unknown>,
): SessionUiState {
  return {
    active_surface: valueOrNull(updated.active_surface, previous?.active_surface),
    counters: {
      ...(previous?.counters ?? {}),
      ...recordOrEmpty(updated.counters),
    },
    layout: {
      ...(previous?.layout ?? {}),
      ...layout,
      ...recordOrEmpty(updated.layout),
    },
    maximized_surface: valueOrNull(
      updated.maximized_surface,
      previous?.maximized_surface,
    ),
    payload: {
      ...(previous?.payload ?? {}),
      ...recordOrEmpty(updated.payload),
    },
    selection: {
      ...(previous?.selection ?? {}),
      ...recordOrEmpty(updated.selection),
    },
    session_id: typeof updated.session_id === "string" ? updated.session_id : sessionId,
    updated_at_ms:
      typeof updated.updated_at_ms === "number"
        ? updated.updated_at_ms
        : Date.now(),
    version:
      typeof updated.version === "number" ? updated.version : previous?.version ?? 1,
  };
}

function recordOrEmpty(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function valueOrNull(
  value: unknown,
  fallback?: string | null,
): string | null {
  if (typeof value === "string") return value;
  if (value === null) return null;
  return fallback ?? null;
}

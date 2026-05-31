import { useCallback, useEffect, useMemo, useState } from "react";

import {
  getSessionUiHydration,
  upsertSessionUiState,
} from "@/transport/bridge/sessionBridge";
import type { LayoutStatePort } from "@/ports/LayoutStatePort";
import type { SessionUiState } from "@/lib/sessionEvents";
import { useSessionChromePort } from "@/stores/sessionChrome";

export function useLayoutStatePort(): LayoutStatePort {
  const { sessionId } = useSessionChromePort();
  const [sessionUiState, setSessionUiState] = useState<SessionUiState | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    if (!sessionId) {
      setSessionUiState(null);
      return;
    }

    setSessionUiState(null);
    void getSessionUiHydration(sessionId)
      .then((hydration) => {
        if (!cancelled) {
          setSessionUiState(hydration.state ?? null);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          console.warn("[layout-state] failed to hydrate session UI state", error);
          setSessionUiState(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const persistSessionLayout = useCallback(
    async (layout: Record<string, unknown>) => {
      if (!sessionId) return;
      const updated = await upsertSessionUiState(sessionId, { layout });
      setSessionUiState((prev) =>
        mergeSessionUiState(sessionId, prev, updated, layout),
      );
    },
    [sessionId],
  );

  return useMemo(
    () => ({
      persistSessionLayout,
      sessionId,
      sessionLayout: sessionUiState?.layout ?? null,
    }),
    [persistSessionLayout, sessionId, sessionUiState],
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

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { LayoutStatePort } from "@/ports";
import type { SessionUiState } from "@/lib/sessionEvents";
import { useLensRuntimeOptional } from "@/runtime";
import { useActiveChatSessionId } from "@/stores/session/sessions";

export function useLayoutStatePort(options?: {
  enabled?: boolean;
}): LayoutStatePort {
  const enabled = options?.enabled ?? true;
  const runtime = useLensRuntimeOptional();
  const sessionId = useActiveChatSessionId();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const sessionEpochRef = useRef(0);
  const targetKey = enabled && sessionId ? sessionId : null;
  const activeTargetRef = useRef<{ key: string | null; epoch: number }>({
    key: targetKey,
    epoch: 0,
  });
  if (activeTargetRef.current.key !== targetKey) {
    sessionEpochRef.current += 1;
    activeTargetRef.current = {
      key: targetKey,
      epoch: sessionEpochRef.current,
    };
  }
  const [hydration, setHydration] = useState<{
    sessionId: string | null;
    state: SessionUiState | null;
    hydrated: boolean;
  }>({
    sessionId: null,
    state: null,
    hydrated: false,
  });

  useEffect(() => {
    let cancelled = false;
    if (!enabled || !sessionId) {
      setHydration({ sessionId: null, state: null, hydrated: false });
      return;
    }

    const sessionsApi = runtime?.sessions;
    if (typeof sessionsApi?.getUiHydration !== "function") {
      setHydration({ sessionId, state: null, hydrated: true });
      return;
    }

    setHydration({ sessionId, state: null, hydrated: false });
    void sessionsApi
      .getUiHydration(sessionId)
      .then((result) => {
        if (!cancelled) {
          setHydration({
            sessionId,
            state: result?.state ?? null,
            hydrated: true,
          });
        }
      })
      .catch((error) => {
        if (!cancelled) {
          console.warn("[layout-state] failed to hydrate session UI state", error);
          setHydration({ sessionId, state: null, hydrated: true });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [enabled, runtime, sessionId]);

  const persistSessionLayout = useCallback(
    async (layout: Record<string, unknown>) => {
      if (!enabled || !sessionId) return;
      const sessionsApi = runtime?.sessions;
      if (typeof sessionsApi?.upsertUiState !== "function") return;
      const requestEpoch = activeTargetRef.current.epoch;
      const updated = await sessionsApi.upsertUiState(sessionId, {
        layout,
      });
      if (
        !mountedRef.current ||
        activeTargetRef.current.key !== sessionId ||
        activeTargetRef.current.epoch !== requestEpoch
      ) {
        return;
      }
      setHydration((prev) => {
        if (
          activeTargetRef.current.key !== sessionId ||
          activeTargetRef.current.epoch !== requestEpoch ||
          prev.sessionId !== sessionId
        ) {
          return prev;
        }
        return {
          sessionId,
          state: mergeSessionUiState(sessionId, prev.state, updated, layout),
          hydrated: true,
        };
      });
    },
    [enabled, runtime, sessionId],
  );

  const isCurrentSession = Boolean(
    enabled && sessionId && hydration.sessionId === sessionId,
  );
  const sessionUiState = isCurrentSession ? hydration.state : null;
  const sessionLayoutHydrated = Boolean(isCurrentSession && hydration.hydrated);

  return useMemo(
    () => ({
      persistSessionLayout,
      sessionId: enabled ? sessionId : null,
      sessionLayout: sessionUiState?.layout ?? null,
      sessionLayoutHydrated,
    }),
    [
      enabled,
      persistSessionLayout,
      sessionId,
      sessionLayoutHydrated,
      sessionUiState,
    ],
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

// Broker-backed window hook for the chat surface.
//
// Phase 3 scaffolding: this is a self-contained row source separate from the
// live overlay. It is NOT yet wired into the main render path — adopt it
// behind `displayShapeBrokerEnabled()` (debug "Broker + Live" mode).
//
// Guarantees relevant to the plan's validation:
//   * Stale responses are dropped (request seq guard).
//   * Switching sessions never shows another session's broker rows.
//   * A background `display_shape_updated` event refreshes the window.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLensRuntime } from "@/runtime";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import {
  loadCommittedShape,
  mergeDisplayShapeWithContents,
  recordWindowMeasurements,
} from "./broker";
import type {
  CommittedDisplayShape,
  DisplayWindowAnchor,
  DisplayWindowDirection,
  MergedDisplayRow,
  RecordLayoutMeasurementInput,
} from "./types";

export interface UseDisplayWindowOptions {
  enabled?: boolean;
  anchor?: DisplayWindowAnchor | null;
  direction?: DisplayWindowDirection;
  visibleLimit?: number;
  overscanBefore?: number;
  overscanAfter?: number;
  layoutContextKey?: string;
  hydrate?: boolean;
}

export interface UseDisplayWindowResult {
  rows: MergedDisplayRow[];
  shape: CommittedDisplayShape | null;
  shapeRevision: string | null;
  pactHeadId: string | null;
  totalRows: number;
  hasBefore: boolean;
  hasAfter: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => void;
  recordMeasurements: (measurements: RecordLayoutMeasurementInput[]) => Promise<void>;
}

export function useDisplayWindow(
  sessionId: string | null | undefined,
  options: UseDisplayWindowOptions = {},
): UseDisplayWindowResult {
  const runtime = useLensRuntime();
  const {
    enabled = true,
    anchor = null,
    direction = "around",
    visibleLimit = 60,
    overscanBefore = 40,
    overscanAfter = 40,
    layoutContextKey = "default",
    hydrate = true,
  } = options;

  const [shape, setShape] = useState<CommittedDisplayShape | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  // Monotonic request id: only the newest in-flight load may commit state.
  const requestSeqRef = useRef(0);

  // Serialize the anchor so object identity changes don't thrash the effect.
  const anchorKey = useMemo(() => JSON.stringify(anchor ?? null), [anchor]);

  const refresh = useCallback(() => {
    setRefreshKey((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!enabled || !sessionId) {
      // Clear any prior session's rows when disabled / no session.
      setShape((prev) => (prev === null ? prev : null));
      setLoading(false);
      setError(null);
      return;
    }

    // Drop another session's rows immediately so they never flash through.
    setShape((prev) => (prev && prev.sessionId !== sessionId ? null : prev));

    const requestId = requestSeqRef.current + 1;
    requestSeqRef.current = requestId;
    const targetSession = sessionId;
    let cancelled = false;

    setLoading(true);
    setError(null);

    loadCommittedShape(targetSession, runtime, {
      anchor,
      direction,
      visibleLimit,
      overscanBefore,
      overscanAfter,
      layoutContextKey,
      hydrate,
    })
      .then((next) => {
        // Ignore stale or superseded responses, and any response that arrived
        // after the caller switched sessions.
        if (cancelled) return;
        if (requestSeqRef.current !== requestId) return;
        if (next.sessionId !== targetSession) return;
        setShape(next);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (requestSeqRef.current !== requestId) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    enabled,
    sessionId,
    anchorKey,
    direction,
    visibleLimit,
    overscanBefore,
    overscanAfter,
    layoutContextKey,
    hydrate,
    refreshKey,
    runtime,
    // anchor is captured via anchorKey; intentionally not in deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ]);

  // Refresh when the broker re-indexes this session in the background.
  useEffect(() => {
    if (!enabled || !sessionId) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    runtime.events.onDisplayShapeUpdated((payload) => {
      if ("resync" in payload || "catchUp" in payload) {
        if (missedEvents(payload)) refresh();
      } else if (payload.session_id === sessionId) refresh();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enabled, sessionId, refresh, runtime]);

  const recordMeasurements = useCallback(
    async (measurements: RecordLayoutMeasurementInput[]) => {
      if (!sessionId) return;
      await recordWindowMeasurements(
        sessionId,
        runtime,
        layoutContextKey,
        measurements,
      );
    },
    [sessionId, layoutContextKey, runtime],
  );

  const rows = useMemo(
    () => (shape ? mergeDisplayShapeWithContents(shape) : []),
    [shape],
  );

  return {
    rows,
    shape,
    shapeRevision: shape?.shapeRevision ?? null,
    pactHeadId: shape?.pactHeadId ?? null,
    totalRows: shape?.totalRows ?? 0,
    hasBefore: shape?.hasBefore ?? false,
    hasAfter: shape?.hasAfter ?? false,
    loading,
    error,
    refresh,
    recordMeasurements,
  };
}

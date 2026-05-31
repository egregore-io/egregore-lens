import { useEffect, useMemo, useState } from "react";
import type {
  OverseerEvent,
  RewindSnapshotMeta,
  SessionMeta,
} from "@/ports";
import { useContextExplorerPort } from "@/ports";
import type { ContextSnapshot } from "@/lib/types";
import { useWindowPort } from "@/stores/workbench/windows";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { appendOverseerEvent } from "../overseerViews";
import {
  stringValue,
  type ContextExplorerRuntime,
} from "../ContextExplorerSurface.helpers";

export type ContextExplorerState = ReturnType<typeof useContextExplorerState>;

export function useContextExplorerState({
  pane,
  runtime,
  windowMode,
}: {
  pane: PaneContributionRenderProps["pane"];
  runtime: ContextExplorerRuntime;
  windowMode: boolean;
}) {
  const contextExplorer = useContextExplorerPort();
  const windows = useWindowPort();
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [historySnapshots, setHistorySnapshots] = useState<
    RewindSnapshotMeta[]
  >([]);
  const [inspectedIndex, setInspectedIndex] = useState<number | null>(null);
  const [inspectedSnapshot, setInspectedSnapshot] =
    useState<ContextSnapshot | null>(null);
  const [sessionOptions, setSessionOptions] = useState<SessionMeta[]>([]);
  const [explicitSessionId, setExplicitSessionId] = useState<string | null>(
    null,
  );
  const [overseerEvents, setOverseerEvents] = useState<OverseerEvent[]>([]);
  const effectiveSessionId = explicitSessionId ?? runtime.sessionId;
  const followsCurrentSession = explicitSessionId == null;
  const liveDisplayedSnapshot =
    inspectedSnapshot ?? (followsCurrentSession ? runtime.snapshot : null);
  const [stableSnapshot, setStableSnapshot] = useState<ContextSnapshot | null>(
    null,
  );

  useEffect(() => {
    if (liveDisplayedSnapshot) {
      setStableSnapshot(liveDisplayedSnapshot);
    }
  }, [liveDisplayedSnapshot]);

  const displayedSnapshot = liveDisplayedSnapshot ?? stableSnapshot;
  const visibleOverseerEvents = useMemo(
    () =>
      overseerEvents.filter((event) => {
        const eventSessionId = stringValue(event.session_id);
        if (!effectiveSessionId || !eventSessionId)
          return followsCurrentSession;
        return eventSessionId === effectiveSessionId;
      }),
    [effectiveSessionId, followsCurrentSession, overseerEvents],
  );
  const floatingMode = windowMode || pane.chrome === "floating";
  const latestHistoryIndex =
    historySnapshots.length > 0
      ? historySnapshots[historySnapshots.length - 1].index
      : null;
  const navigationIndex = inspectedIndex ?? latestHistoryIndex;
  const snapshotLabel =
    inspectedIndex == null
      ? "live"
      : `${inspectedIndex + 1}/${historySnapshots.length}`;

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    contextExplorer
      .onOverseerEvent((event) => {
        setOverseerEvents((previous) => appendOverseerEvent(previous, event));
      })
      .then((unlisten) => {
        cleanup = unlisten;
      });
    return () => cleanup?.();
  }, [contextExplorer]);

  useEffect(() => {
    let cancelled = false;
    setHistorySnapshots([]);
    setInspectedIndex(null);
    setInspectedSnapshot(null);
    const sessionId = effectiveSessionId;
    if (!sessionId) return;
    void contextExplorer
      .listRewindSnapshots(sessionId)
      .then((snapshots) => {
        if (!cancelled) setHistorySnapshots(snapshots);
      })
      .catch((e) => {
        console.warn("[context-explorer] snapshot history unavailable", e);
      });
    return () => {
      cancelled = true;
    };
  }, [contextExplorer, effectiveSessionId]);

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    const refreshSessions = () => {
      void contextExplorer
        .listSessions()
        .then((result) => {
          if (cancelled) return;
          setSessionOptions(result.sessions);
        })
        .catch((e) => {
          console.warn("[context-explorer] session list unavailable", e);
        });
    };
    refreshSessions();
    contextExplorer
      .subscribe("sessions_changed", refreshSessions)
      .then((unlisten) => {
        cleanup = unlisten;
      });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [contextExplorer]);

  useEffect(() => {
    let cancelled = false;
    if (!effectiveSessionId || inspectedIndex != null) return;
    void contextExplorer
      .getSnapshot("current", effectiveSessionId)
      .then((snapshot) => {
        if (!cancelled) setInspectedSnapshot(snapshot);
      })
      .catch((e) => {
        console.warn("[context-explorer] live snapshot unavailable", e);
        void runtime
          .refreshContext()
          .then((snapshot) => {
            if (!cancelled && snapshot) {
              setInspectedSnapshot(snapshot);
            }
          })
          .catch((refreshError) => {
            console.warn(
              "[context-explorer] live fallback unavailable",
              refreshError,
            );
          });
      });
    return () => {
      cancelled = true;
    };
  }, [
    contextExplorer,
    effectiveSessionId,
    runtime.snapshot,
    inspectedIndex,
    runtime.refreshContext,
  ]);

  useEffect(() => {
    if (inspectedIndex == null) {
      setInspectedSnapshot(null);
    }
  }, [effectiveSessionId, runtime.snapshot, inspectedIndex]);

  const copyText = (label: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(label);
      window.setTimeout(() => setCopied(null), 1200);
    });
  };

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      if (inspectedIndex != null) {
        const snapshot = await contextExplorer.getSnapshot(
          inspectedIndex,
          effectiveSessionId,
        );
        setInspectedSnapshot(snapshot);
      } else {
        const fallbackSnapshot = followsCurrentSession
          ? await runtime.refreshContext()
          : null;
        try {
          const snapshot = await contextExplorer.getSnapshot(
            "current",
            effectiveSessionId,
          );
          setInspectedSnapshot(snapshot);
        } catch (liveSnapshotError) {
          if (fallbackSnapshot) {
            setInspectedSnapshot(fallbackSnapshot);
            return;
          }
          throw liveSnapshotError;
        }
      }
      if (effectiveSessionId) {
        try {
          const snapshots =
            await contextExplorer.listRewindSnapshots(effectiveSessionId);
          setHistorySnapshots(snapshots);
        } catch (e) {
          console.warn("[context-explorer] snapshot history refresh failed", e);
        }
      }
    } catch (e) {
      setRefreshError(String(e));
    } finally {
      setRefreshing(false);
    }
  };

  const inspectSnapshotIndex = async (index: number) => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const snapshot = await contextExplorer.getSnapshot(
        index,
        effectiveSessionId,
      );
      setInspectedIndex(index);
      setInspectedSnapshot(snapshot);
    } catch (e) {
      setRefreshError(String(e));
    } finally {
      setRefreshing(false);
    }
  };

  const inspectLiveSnapshot = () => {
    setInspectedIndex(null);
    setInspectedSnapshot(null);
  };

  const selectSession = (value: string) => {
    setExplicitSessionId(value === "__current__" ? null : value);
    setInspectedIndex(null);
    setInspectedSnapshot(null);
    setRefreshError(null);
  };

  const detachToWindow = async () => {
    windows.floatPane(pane.id, { height: 640, width: 980, x: 136, y: 64 });
  };

  const attachToPanel = async () => {
    const floatingWindow = windows.floatingWindows.find(
      (item) => item.paneId === pane.id,
    );
    if (!floatingWindow) return;
    windows.dockFloatingWindow(floatingWindow.id, pane.slot);
  };

  return {
    attachToPanel,
    canDetach: !floatingMode,
    copied,
    copyText,
    detachToWindow,
    displayedSnapshot,
    effectiveSessionId,
    explicitSessionId,
    floatingMode,
    followsCurrentSession,
    inspectLiveSnapshot,
    inspectSnapshotIndex,
    inspectedIndex,
    latestHistoryIndex,
    navigationIndex,
    refresh,
    refreshError,
    refreshing,
    selectSession,
    sessionOptions,
    snapshotLabel,
    visibleOverseerEvents,
  };
}

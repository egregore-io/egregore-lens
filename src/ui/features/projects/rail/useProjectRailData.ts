import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useSubscribe } from "@/lib/useSubscribe";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import type { InventoryWitness } from "@/ui/extensions/projects-dashboard/projectWaitingRequests";
import {
  isPlaceholderSessionTitle,
  traceProjectsRail,
} from "../projectRailUtils";

export function useProjectRailData(ready: boolean) {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const archivePort = useSessionArchivePort();
  const archivePortRef = useRef(archivePort);
  archivePortRef.current = archivePort;
  const refreshEpochRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const timeoutAttemptsRef = useRef(0);
  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);
  const [projectsInventoryState, setProjectsInventoryState] = useState<{
    epoch: number;
    port: typeof archivePort | null;
    current: boolean;
  }>({
    epoch: 0,
    port: null,
    current: false,
  });
  const projectsInventoryLatest = useRef(projectsInventoryState);
  projectsInventoryLatest.current = projectsInventoryState;
  const projectsInventoryWitness = useMemo<InventoryWitness>(() => {
    const capturedEpoch = projectsInventoryState.epoch;
    const capturedPort = projectsInventoryState.port;
    const witnessCurrentAtRender =
      projectsInventoryState.current && capturedPort === archivePort;
    return {
      current: witnessCurrentAtRender,
      isCurrent: () =>
        witnessCurrentAtRender &&
        projectsInventoryLatest.current.current &&
        projectsInventoryLatest.current.epoch === capturedEpoch &&
        projectsInventoryLatest.current.port === capturedPort &&
        refreshEpochRef.current === capturedEpoch &&
        archivePortRef.current === capturedPort,
    };
  }, [archivePort, projectsInventoryState.current, projectsInventoryState.epoch, projectsInventoryState.port]);
  const virtualArchivedRef = useRef(new Map<string, number>());

  const applyVirtualArchives = useCallback((incoming: SessionMeta[]) => {
    if (virtualArchivedRef.current.size === 0) return incoming;
    return incoming.map((session) => {
      const archivedAt = virtualArchivedRef.current.get(session.id);
      return archivedAt == null ? session : { ...session, archived_at: archivedAt };
    });
  }, []);

  const mergeRefreshedSessions = useCallback(
    (incoming: SessionMeta[]) =>
      setSessions((prev) => {
        const previousById = new Map(
          prev.map((session) => [session.id, session]),
        );
        return applyVirtualArchives(incoming).map((session) => {
          const previous = previousById.get(session.id);
          if (
            previous &&
            isPlaceholderSessionTitle(session.title) &&
            !isPlaceholderSessionTitle(previous.title)
          ) {
            return { ...session, title: previous.title };
          }
          return session;
        });
      }),
    [applyVirtualArchives],
  );

  const setSessionArchivedVirtual = useCallback(
    (sessionId: string, archived: boolean) => {
      const archivedAt = archived ? Date.now() : null;
      if (archivedAt == null) virtualArchivedRef.current.delete(sessionId);
      else virtualArchivedRef.current.set(sessionId, archivedAt);
      setSessions((prev) =>
        prev.map((session) =>
          session.id === sessionId
            ? { ...session, archived_at: archivedAt }
            : session,
        ),
      );
    },
    [],
  );

  const refresh = useCallback(async () => {
    clearRetryTimer();
    const epoch = refreshEpochRef.current + 1;
    refreshEpochRef.current = epoch;
    setProjectsInventoryState((prev) =>
      prev.current || prev.epoch !== epoch || prev.port !== archivePort
        ? { epoch, port: archivePort, current: false }
        : prev,
    );
    traceProjectsRail("sessions:refresh:start", {});
    setSessionsLoading(true);
    setProjectsLoading(true);
    setSessionsError(null);
    setProjectsError(null);

    const [sessionResult, projectResult] = await Promise.allSettled([
      archivePort.listSessions(),
      archivePort.listProjects(),
    ]);
    if (refreshEpochRef.current !== epoch) return;

    let timedOut = false;

    if (sessionResult.status === "fulfilled") {
      traceProjectsRail("sessions:refresh:done", {
        branches: sessionResult.value.filter((session) =>
          Boolean(session.parent_id),
        ).length,
        count: sessionResult.value.length,
      });
      mergeRefreshedSessions(sessionResult.value);
      setSessionsLoading(false);
    } else if (isBackendTimeoutError(sessionResult.reason)) {
      timedOut = true;
      traceProjectsRail("sessions:refresh:timeout", {
        error: String(sessionResult.reason),
      });
    } else {
      traceProjectsRail("sessions:refresh:error", {
        error: String(sessionResult.reason),
      });
      setSessionsError(String(sessionResult.reason));
      setSessionsLoading(false);
    }

    if (projectResult.status === "fulfilled") {
      setProjects(projectResult.value);
      setProjectsInventoryState({ epoch, port: archivePort, current: true });
      setProjectsLoading(false);
    } else if (isBackendTimeoutError(projectResult.reason)) {
      timedOut = true;
      traceProjectsRail("projects:refresh:timeout", {
        error: String(projectResult.reason),
      });
      setProjectsInventoryState({ epoch, port: archivePort, current: false });
    } else {
      traceProjectsRail("projects:refresh:error", {
        error: String(projectResult.reason),
      });
      setProjectsError(String(projectResult.reason));
      setProjectsInventoryState({ epoch, port: archivePort, current: false });
      setProjectsLoading(false);
    }

    if (timedOut) {
      const delayMs = Math.min(1000 * (timeoutAttemptsRef.current + 1), 3000);
      timeoutAttemptsRef.current += 1;
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        if (refreshEpochRef.current === epoch) {
          void refresh();
        }
      }, delayMs);
    } else {
      timeoutAttemptsRef.current = 0;
    }
  }, [archivePort, clearRetryTimer, mergeRefreshedSessions]);

  useEffect(() => {
    void refresh();
  }, [refresh, ready]);

  useEffect(() => {
    window.addEventListener("lens:sessions-refresh", refresh);
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    return () => {
      window.removeEventListener("lens:sessions-refresh", refresh);
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    };
  }, [refresh]);

  useEffect(() => {
    const onOptimisticSession = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const incoming = event.detail as Partial<SessionMeta> | null | undefined;
      if (!incoming?.id || !incoming.parent_id) return;
      const optimisticId = incoming.id;
      const parentId = incoming.parent_id;
      traceProjectsRail("branch:optimistic-upsert", {
        id: optimisticId,
        parentId,
        title: incoming.title,
      });
      setSessions((prev) => {
        const parent = prev.find((session) => session.id === parentId);
        const optimistic: SessionMeta = {
          active_task_id: incoming.active_task_id ?? null,
          auxiliary_kind: incoming.auxiliary_kind ?? null,
          branch_kind: incoming.branch_kind ?? "worker",
          created_at: incoming.created_at || Date.now(),
          fork_ref: incoming.fork_ref ?? null,
          hydration_state: incoming.hydration_state ?? "branching",
          id: optimisticId,
          is_current: Boolean(incoming.is_current),
          is_running: Boolean(incoming.is_running),
          parent_id: parentId,
          project_id: incoming.project_id ?? parent?.project_id ?? null,
          provider: incoming.provider || parent?.provider || "",
          scaffolds: incoming.scaffolds || parent?.scaffolds || [],
          target_branch_id: incoming.target_branch_id ?? null,
          title: incoming.title || "Branch",
          updated_at: incoming.updated_at || Date.now(),
        };
        const archivedAt = virtualArchivedRef.current.get(optimistic.id);
        const projected =
          archivedAt == null
            ? optimistic
            : { ...optimistic, archived_at: archivedAt };
        const withoutExisting = prev
          .filter((session) => session.id !== projected.id)
          .map((session) => ({
            ...session,
            is_current: projected.is_current ? false : session.is_current,
          }));
        return [projected, ...withoutExisting];
      });
    };
    window.addEventListener(
      "lens:optimistic-session-upsert",
      onOptimisticSession,
    );
    return () =>
      window.removeEventListener(
        "lens:optimistic-session-upsert",
        onOptimisticSession,
      );
  }, []);

  useSubscribe("sessions_changed", refresh);

  useEffect(
    () => () => {
      refreshEpochRef.current += 1;
      clearRetryTimer();
    },
    [clearRetryTimer],
  );

  return {
    archivePort,
    projects,
    projectsError,
    projectsLoading,
    projectsInventoryWitness,
    refresh,
    sessions,
    sessionsError,
    sessionsLoading,
    setProjects,
    setProjectsError,
    setSessions,
    setSessionArchivedVirtual,
    setSessionsError,
  };
}

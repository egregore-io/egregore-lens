import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useSubscribe } from "@/lib/useSubscribe";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { humanErrorMessage } from "@/lib/humanErrors";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { useLensRuntimeOptional } from "@/runtime";
import type { InventoryWitness } from "@/ui/extensions/projects-dashboard/projectWaitingRequests";
import {
  seedProjectAppearances,
  syncRuntimeAppearancePersistence,
} from "@/ui/extensions/projects-dashboard/ProjectThemeScope";
import {
  isPlaceholderSessionTitle,
  traceProjectsRail,
} from "../projectRailUtils";

// Collapse bursts of invalidations into one trailing read. Each caller keeps
// its own epoch, so a refresh still retires an inventory witness synchronously.
function serializedRead<T>(read: () => Promise<T>) {
  let active: Promise<T> | undefined;
  let trailing: Promise<T> | undefined;
  function start(): Promise<T> {
    const request = read().finally(() => { if (active === request) active = undefined; });
    active = request;
    return request;
  }
  return () => {
    if (trailing) return trailing;
    if (!active) return start();
    const next = () => { trailing = undefined; return start(); };
    trailing = active.then(next, next);
    return trailing;
  };
}

export function useProjectRailData(_ready: boolean) {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const archivePort = useSessionArchivePort();
  const runtime = useLensRuntimeOptional();
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const reads = useMemo(() => ({
    projects: serializedRead(() => archivePort.listProjects()),
    sessions: serializedRead(() => archivePort.listSessions()),
  }), [archivePort]);
  const archivePortRef = useRef(archivePort);
  archivePortRef.current = archivePort;
  const sessionsEpochRef = useRef(0);
  const projectsEpochRef = useRef(0);
  const sessionsRetryTimerRef = useRef<number | null>(null);
  const projectsRetryTimerRef = useRef<number | null>(null);
  const sessionsTimeoutAttemptsRef = useRef(0);
  const projectsTimeoutAttemptsRef = useRef(0);
  const clearSessionsRetryTimer = useCallback(() => {
    if (sessionsRetryTimerRef.current !== null) {
      window.clearTimeout(sessionsRetryTimerRef.current);
      sessionsRetryTimerRef.current = null;
    }
  }, []);
  const clearProjectsRetryTimer = useCallback(() => {
    if (projectsRetryTimerRef.current !== null) {
      window.clearTimeout(projectsRetryTimerRef.current);
      projectsRetryTimerRef.current = null;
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
        projectsEpochRef.current === capturedEpoch &&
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

  const refreshSessions = useCallback(async () => {
    clearSessionsRetryTimer();
    const epoch = sessionsEpochRef.current + 1;
    sessionsEpochRef.current = epoch;
    traceProjectsRail("sessions:refresh:start", {});
    setSessionsLoading(true);
    setSessionsError(null);

    try {
      const nextSessions = await reads.sessions();
      if (sessionsEpochRef.current !== epoch) return;
      sessionsTimeoutAttemptsRef.current = 0;
      traceProjectsRail("sessions:refresh:done", {
        branches: nextSessions.filter((session) => Boolean(session.parent_id))
          .length,
        count: nextSessions.length,
      });
      mergeRefreshedSessions(nextSessions);
      setSessionsLoading(false);
    } catch (error) {
      if (sessionsEpochRef.current !== epoch) return;
      if (isBackendTimeoutError(error)) {
        traceProjectsRail("sessions:refresh:timeout", {
          error: String(error),
        });
        const delayMs = Math.min(
          1000 * (sessionsTimeoutAttemptsRef.current + 1),
          3000,
        );
        sessionsTimeoutAttemptsRef.current += 1;
        sessionsRetryTimerRef.current = window.setTimeout(() => {
          sessionsRetryTimerRef.current = null;
          if (sessionsEpochRef.current === epoch) {
            void refreshSessions();
          }
        }, delayMs);
        return;
      }
      sessionsTimeoutAttemptsRef.current = 0;
      traceProjectsRail("sessions:refresh:error", {
        error: String(error),
      });
      setSessionsError(String(error));
      setSessionsLoading(false);
    }
  }, [reads, clearSessionsRetryTimer, mergeRefreshedSessions]);

  const refreshProjects = useCallback(async () => {
    clearProjectsRetryTimer();
    const epoch = projectsEpochRef.current + 1;
    projectsEpochRef.current = epoch;
    setProjectsInventoryState((prev) =>
      prev.current || prev.epoch !== epoch || prev.port !== archivePort
        ? { epoch, port: archivePort, current: false }
        : prev,
    );
    setProjectsLoading(true);
    setProjectsError(null);

    try {
      const nextProjects = await reads.projects();
      if (projectsEpochRef.current !== epoch) return;
      projectsTimeoutAttemptsRef.current = 0;
      syncRuntimeAppearancePersistence(runtimeRef.current);
      seedProjectAppearances(runtimeRef.current?.projects, nextProjects);
      setProjects(nextProjects);
      setProjectsInventoryState({ epoch, port: archivePort, current: true });
      setProjectsLoading(false);
    } catch (error) {
      if (projectsEpochRef.current !== epoch) return;
      setProjectsInventoryState({ epoch, port: archivePort, current: false });
      if (isBackendTimeoutError(error)) {
        traceProjectsRail("projects:refresh:timeout", {
          error: String(error),
        });
        const delayMs = Math.min(
          1000 * (projectsTimeoutAttemptsRef.current + 1),
          3000,
        );
        projectsTimeoutAttemptsRef.current += 1;
        projectsRetryTimerRef.current = window.setTimeout(() => {
          projectsRetryTimerRef.current = null;
          if (projectsEpochRef.current === epoch) {
            void refreshProjects();
          }
        }, delayMs);
        return;
      }
      projectsTimeoutAttemptsRef.current = 0;
      traceProjectsRail("projects:refresh:error", {
        error: String(error),
      });
      setProjectsError(humanErrorMessage(error, "Could not load projects."));
      setProjectsLoading(false);
    }
  }, [archivePort, reads, clearProjectsRetryTimer]);

  const refresh = useCallback(async () => {
    await Promise.all([refreshSessions(), refreshProjects()]);
  }, [refreshProjects, refreshSessions]);

  useEffect(() => {
    // The rail also works without chat. A chat ready toggle alone is not an
    // inventory change, and the independent timeout retry already owns startup.
    void refreshProjects();
    void refreshSessions();
  }, [refreshProjects, refreshSessions]);

  useEffect(() => {
    window.addEventListener("lens:sessions-refresh", refreshSessions);
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refreshProjects);
    return () => {
      window.removeEventListener("lens:sessions-refresh", refreshSessions);
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refreshProjects);
    };
  }, [refreshProjects, refreshSessions]);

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

  useSubscribe("sessions_changed", refreshSessions);

  useEffect(
    () => () => {
      sessionsEpochRef.current += 1;
      projectsEpochRef.current += 1;
      clearSessionsRetryTimer();
      clearProjectsRetryTimer();
    },
    [clearProjectsRetryTimer, clearSessionsRetryTimer],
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

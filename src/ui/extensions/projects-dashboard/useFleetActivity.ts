import { useEffect, useMemo, useState } from "react";
import { useLensRuntime } from "@/runtime";
import type { SessionEvent } from "@/lib/sessionEvents";
import type { ProjectDetail, ProjectMeta } from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import type { ProjectDashboardScope } from "@/ui/extensions/host";
import { activityEventMatchesScope } from "./projectActivity";
import {
  buildFleetActivityBuckets,
  type FleetActivityBucket,
} from "./projectFleetActivity";

const BACKFILL_SESSION_LIMIT = 12;
const BACKFILL_EVENT_LIMIT = 120;
const LIVE_EVENT_LIMIT = 400;

export type FleetActivityState = {
  buckets: FleetActivityBucket[];
  loading: boolean;
};

export function useFleetActivity({
  detail,
  projects,
  scope,
}: {
  detail: ProjectDetail | null;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
}): FleetActivityState {
  const runtime = useLensRuntime();
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const projectId = scope.kind === "project" ? scope.projectId : null;
  const scopeKey = projectId ? `project:${projectId}` : "home";
  const sessionIds = useMemo(
    () => new Set((detail?.sessions ?? []).map((session) => session.id)),
    [detail?.sessions],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    loadFleetActivityBackfill({ detail, runtime, scope })
      .then((result) => {
        if (cancelled) return;
        setSessions(result.sessions);
        setEvents(result.events);
      })
      .catch(() => {
        if (cancelled) return;
        setSessions([]);
        setEvents([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detail, runtime, scope, scopeKey]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    runtime.events
      .onSessionEvent((event) => {
        if (cancelled) return;
        if (!activityEventMatchesScope({ event, projectId, sessionIds })) return;
        setEvents((current) => [event, ...current].slice(0, LIVE_EVENT_LIMIT));
      })
      .then((dispose) => {
        if (cancelled) dispose();
        else unsubscribe = dispose;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [projectId, runtime, sessionIds]);

  const buckets = useMemo(
    () =>
      buildFleetActivityBuckets({
        detail,
        events,
        projects,
        scope,
        sessions,
      }),
    [detail, events, projects, scope, sessions],
  );

  return { buckets, loading };
}

async function loadFleetActivityBackfill({
  detail,
  runtime,
  scope,
}: {
  detail: ProjectDetail | null;
  runtime: ReturnType<typeof useLensRuntime>;
  scope: ProjectDashboardScope;
}): Promise<{ events: SessionEvent[]; sessions: SessionMeta[] }> {
  const sessions =
    scope.kind === "project"
      ? detail?.sessions ?? []
      : (await runtime.sessions.list({ fallback: false })).sessions ?? [];
  const activeSessions = sessions
    .filter((session) => !session.archived_at)
    .sort((left, right) => right.updated_at - left.updated_at)
    .slice(0, BACKFILL_SESSION_LIMIT);
  const pages = await Promise.all(
    activeSessions.map(async (session) => {
      try {
        const page = await runtime.sessions.listEvents(session.id, {
          after_seq: 0,
          limit: BACKFILL_EVENT_LIMIT,
        });
        return page.events ?? [];
      } catch {
        return [];
      }
    }),
  );
  return { events: pages.flat(), sessions };
}

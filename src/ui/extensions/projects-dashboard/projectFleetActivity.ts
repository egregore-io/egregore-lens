import { humanDisplayName } from "@/lib/humanLabels";
import type { SessionEvent } from "@/lib/sessionEvents";
import type {
  ProjectDetail,
  ProjectMeta,
  ProjectResource,
} from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import type { ProjectDashboardScope } from "@/ui/extensions/host";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BUCKETS = 5;

export type FleetActivityBucket = {
  id: string;
  label: string;
  count: number;
  width: number;
};

export function buildFleetActivityBuckets({
  detail,
  events,
  now = Date.now(),
  projects,
  scope,
  sessions,
}: {
  detail: ProjectDetail | null;
  events: SessionEvent[];
  now?: number;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
  sessions: SessionMeta[];
}): FleetActivityBucket[] {
  const recentEvents = events.filter(
    (event) => now - (event.timestamp_ms || 0) <= DAY_MS,
  );
  const buckets =
    scope.kind === "project"
      ? projectRepoBuckets(detail, recentEvents)
      : homeProjectBuckets(projects, sessions, recentEvents);
  const maxCount = Math.max(1, ...buckets.map((bucket) => bucket.count));
  return buckets
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label))
    .slice(0, MAX_BUCKETS)
    .map((bucket) => ({
      ...bucket,
      width: Math.max(12, Math.round((bucket.count / maxCount) * 180)),
    }));
}

function homeProjectBuckets(
  projects: ProjectMeta[],
  sessions: SessionMeta[],
  events: SessionEvent[],
): FleetActivityBucket[] {
  const projectLabels = new Map(projects.map((project) => [project.id, project.name]));
  const sessionProjects = new Map(
    sessions.map((session) => [session.id, session.project_id ?? ""]),
  );
  const counts = new Map<string, number>();
  for (const event of events) {
    const payload = recordValue(event.payload);
    const projectId =
      stringValue(payload?.project_id) ?? sessionProjects.get(event.session_id) ?? "";
    const bucketId = projectId || "unassigned";
    counts.set(bucketId, (counts.get(bucketId) ?? 0) + 1);
  }
  const buckets = projects
    .filter((project) => counts.has(project.id))
    .map((project) => ({
      id: project.id,
      label: projectLabels.get(project.id) ?? project.name,
      count: counts.get(project.id) ?? 0,
      width: 12,
    }));
  const unassigned = counts.get("unassigned") ?? 0;
  if (unassigned) {
    buckets.push({
      id: "unassigned",
      label: "Unassigned sessions",
      count: unassigned,
      width: 12,
    });
  }
  return buckets;
}

function projectRepoBuckets(
  detail: ProjectDetail | null,
  events: SessionEvent[],
): FleetActivityBucket[] {
  const repos = (detail?.resources ?? []).filter((resource) => resource.kind === "repo");
  const counts = new Map<string, number>();
  for (const event of events) {
    const repo = repoForEvent(event, repos);
    const bucketId = repo?.id ?? (repos.length ? "unscoped" : "project");
    counts.set(bucketId, (counts.get(bucketId) ?? 0) + 1);
  }
  const buckets = repos
    .filter((repo) => counts.has(repo.id))
    .map((repo) => ({
      id: repo.id,
      label: repoLabel(repo),
      count: counts.get(repo.id) ?? 0,
      width: 12,
    }));
  const fallbackId = repos.length ? "unscoped" : "project";
  const fallbackCount = counts.get(fallbackId) ?? 0;
  if (fallbackCount) {
    buckets.push({
      id: fallbackId,
      label: repos.length ? "Unscoped repo events" : "Project events",
      count: fallbackCount,
      width: 12,
    });
  }
  return buckets;
}

function repoForEvent(
  event: SessionEvent,
  repos: ProjectResource[],
): ProjectResource | null {
  const payload = recordValue(event.payload);
  const explicitId =
    stringValue(payload?.resource_id) ??
    stringValue(payload?.project_resource_id) ??
    stringValue(payload?.repo_id);
  if (explicitId) {
    const exact = repos.find((repo) => repo.id === explicitId);
    if (exact) return exact;
  }
  const hint =
    stringValue(payload?.repo) ??
    stringValue(payload?.repo_path) ??
    stringValue(payload?.cwd) ??
    stringValue(payload?.path);
  if (!hint) return null;
  const normalizedHint = normalizePathish(hint);
  return (
    repos.find((repo) => {
      const candidates = [repo.path, repo.uri, repo.label].filter(Boolean) as string[];
      return candidates.some((candidate) => {
        const normalized = normalizePathish(candidate);
        return normalizedHint === normalized || normalizedHint.startsWith(`${normalized}/`);
      });
    }) ?? null
  );
}

function repoLabel(repo: ProjectResource): string {
  return humanDisplayName(repo.label || repo.path || repo.uri, "Repository", repo.id);
}

function normalizePathish(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function recordValue(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

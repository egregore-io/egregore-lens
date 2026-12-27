import type { LensRuntimeContract } from "@/runtime";
import type {
  ProjectActivityListInput,
  ProjectActivityListResult,
  ProjectDetail,
  ProjectListResult,
  ProjectManagerState,
  ProjectMeta,
  ProjectStatusDigestResult,
} from "@/runtime/types/projects";

type ProjectsSource = LensRuntimeContract["projects"];

type MockupDiscoveryEntry = {
  files: readonly string[];
  rootPaths: readonly string[];
};

type SourceCache = {
  projectsList: ProjectMeta[] | null;
  projectsListInFlight: Promise<ProjectListResult> | null;
  details: Map<string, ProjectDetail>;
  detailsInFlight: Map<string, Promise<ProjectDetail>>;
  /** How many views hear of each project's changes. While one does, what was read stays true until then. */
  followers: Map<string, number>;
  followed: Set<string>;
  digests: Map<string, ProjectStatusDigestResult>;
  digestsInFlight: Map<string, Promise<ProjectStatusDigestResult>>;
  managers: Map<string, ProjectManagerState>;
  managersInFlight: Map<string, Promise<ProjectManagerState>>;
  activities: Map<string, ProjectActivityListResult>;
  activitiesInFlight: Map<string, Promise<ProjectActivityListResult>>;
  mockups: Map<string, MockupDiscoveryEntry>;
  evictedEvents: WeakMap<Event, Set<string>>;
};

const MAX_DETAIL_ENTRIES = 32;
const MAX_DIGEST_ENTRIES = 16;
const MAX_MANAGER_ENTRIES = 64;
const MAX_ACTIVITY_ENTRIES = 64;
const MAX_MOCKUP_ENTRIES = 16;

let cacheBySource = new WeakMap<object, SourceCache>();

export function resetProjectReadCacheForTests(): void {
  cacheBySource = new WeakMap<object, SourceCache>();
}

function bucketFor(source: ProjectsSource | null | undefined): SourceCache | null {
  if (!source || typeof source !== "object") return null;
  let bucket = cacheBySource.get(source);
  if (!bucket) {
    bucket = {
      projectsList: null,
      projectsListInFlight: null,
      details: new Map(),
      detailsInFlight: new Map(),
      followers: new Map(),
      followed: new Set(),
      digests: new Map(),
      digestsInFlight: new Map(),
      managers: new Map(),
      managersInFlight: new Map(),
      activities: new Map(),
      activitiesInFlight: new Map(),
      mockups: new Map(),
      evictedEvents: new WeakMap(),
    };
    cacheBySource.set(source, bucket);
  }
  return bucket;
}

/**
 * Ensures multiple listeners reacting to the same mutation Event (e.g.
 * LENS_PROJECTS_REFRESH_EVENT) evict stale pre-event cache/in-flight promises
 * ONCE per (source, scopeKey, event), so all listeners still coalesce their
 * fresh post-event fetch N -> 1 instead of racing and evicting each other.
 */
function shouldEvictForEvent(bucket: SourceCache, scopeKey: string, event?: Event | null): boolean {
  if (!event) return true;
  let seen = bucket.evictedEvents.get(event);
  if (!seen) {
    seen = new Set<string>();
    bucket.evictedEvents.set(event, seen);
  }
  if (seen.has(scopeKey)) return false;
  seen.add(scopeKey);
  return true;
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getCachedProjectsList(source: ProjectsSource | null | undefined): ProjectMeta[] | null {
  return bucketFor(source)?.projectsList ?? null;
}

export function seedProjectsListCache(source: ProjectsSource | null | undefined, projects: readonly ProjectMeta[]): void {
  const bucket = bucketFor(source);
  if (!bucket) return;
  bucket.projectsList = [...projects];
}

export function evictProjectsListCache(
  source: ProjectsSource | null | undefined,
  event?: Event | null,
): void {
  const bucket = bucketFor(source);
  if (!bucket || !shouldEvictForEvent(bucket, "list", event)) return;
  bucket.projectsList = null;
  bucket.projectsListInFlight = null;
}

export function readProjectsListCached(source: ProjectsSource): Promise<ProjectListResult> {
  const bucket = bucketFor(source);
  if (!bucket) return source.list();
  if (bucket.projectsListInFlight) return bucket.projectsListInFlight;
  const req = source.list().then((result) => {
    bucket.projectsList = [...result.projects];
    return result;
  }).finally(() => {
    if (bucket.projectsListInFlight === req) {
      bucket.projectsListInFlight = null;
    }
  });
  bucket.projectsListInFlight = req;
  return req;
}

export function getCachedProjectDetail(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
): ProjectDetail | null {
  if (!projectId) return null;
  const bucket = bucketFor(source);
  const hit = bucket?.details.get(projectId) ?? null;
  if (hit && bucket) {
    lruSet(bucket.details, projectId, hit, MAX_DETAIL_ENTRIES);
  }
  return hit;
}

export function seedProjectDetailCache(
  source: ProjectsSource | null | undefined,
  detail: ProjectDetail | null | undefined,
): void {
  const bucket = bucketFor(source);
  if (!bucket || !detail?.project?.id) return;
  lruSet(bucket.details, detail.project.id, detail, MAX_DETAIL_ENTRIES);
}

export function evictProjectDetailCache(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
  event?: Event | null,
): void {
  if (!projectId) return;
  const bucket = bucketFor(source);
  if (!bucket || !shouldEvictForEvent(bucket, `detail:${projectId}`, event)) return;
  bucket.details.delete(projectId);
  bucket.followed.delete(projectId);
  bucket.detailsInFlight.delete(projectId);
}

/** For a view that evicts the project on each of its changes. Give back what this returns when it closes. */
export function followProjectDetail(source: ProjectsSource | null | undefined, projectId: string): () => void {
  const bucket = bucketFor(source);
  if (!bucket) return () => undefined;
  bucket.followers.set(projectId, (bucket.followers.get(projectId) ?? 0) + 1);
  return () => {
    const left = (bucket.followers.get(projectId) ?? 1) - 1;
    if (left > 0) { bucket.followers.set(projectId, left); return; }
    bucket.followers.delete(projectId);
    bucket.followed.delete(projectId);
  };
}

/** The project as its followers know it: read once for all of them, and again after a change. */
export function followedProjectDetail(source: ProjectsSource, projectId: string): Promise<ProjectDetail> {
  const bucket = bucketFor(source);
  const known = bucket?.followed.has(projectId) ? bucket.details.get(projectId) : undefined;
  return known ? Promise.resolve(known) : readProjectDetailCached(source, projectId);
}

export function readProjectDetailCached(source: ProjectsSource, projectId: string): Promise<ProjectDetail> {
  const bucket = bucketFor(source);
  if (!bucket) return source.get(projectId);
  const existing = bucket.detailsInFlight.get(projectId);
  if (existing) return existing;
  // Only a read that began under a follower's eyes can miss no change.
  const seen = bucket.followers.has(projectId);
  const req = source.get(projectId).then((detail) => {
    if (bucket.detailsInFlight.get(projectId) === req && detail?.project?.id === projectId) {
      lruSet(bucket.details, projectId, detail, MAX_DETAIL_ENTRIES);
      if (seen && bucket.followers.has(projectId)) bucket.followed.add(projectId);
    }
    return detail;
  }).finally(() => {
    if (bucket.detailsInFlight.get(projectId) === req) {
      bucket.detailsInFlight.delete(projectId);
    }
  });
  bucket.detailsInFlight.set(projectId, req);
  return req;
}

export function getCachedProjectStatusDigest(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
): ProjectStatusDigestResult | null {
  if (!projectId) return null;
  return bucketFor(source)?.digests.get(projectId) ?? null;
}

export function seedProjectStatusDigestCache(
  source: ProjectsSource | null | undefined,
  digest: ProjectStatusDigestResult | null | undefined,
): void {
  const bucket = bucketFor(source);
  if (!bucket || !digest?.project_id) return;
  lruSet(bucket.digests, digest.project_id, digest, MAX_DIGEST_ENTRIES);
}

export function evictProjectStatusDigestCache(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
  event?: Event | null,
): void {
  if (!projectId) return;
  const bucket = bucketFor(source);
  if (!bucket || !shouldEvictForEvent(bucket, `digest:${projectId}`, event)) return;
  bucket.digests.delete(projectId);
  bucket.digestsInFlight.delete(projectId);
}

function invokeAsyncSafe<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

export function readProjectStatusDigestCached(
  source: ProjectsSource | null | undefined,
  projectId: string,
  reader?: (projectId: string) => Promise<ProjectStatusDigestResult>,
): Promise<ProjectStatusDigestResult> {
  const invoke = reader ?? ((id: string) => source!.statusDigest(id));
  const bucket = bucketFor(source);
  if (!bucket) return invokeAsyncSafe(() => invoke(projectId));
  const existing = bucket.digestsInFlight.get(projectId);
  if (existing) return existing;
  const req = invokeAsyncSafe(() => invoke(projectId))
    .then((digest) => {
      if (bucket.digestsInFlight.get(projectId) === req) {
        if (digest?.project_id === projectId) {
          lruSet(bucket.digests, projectId, digest, MAX_DIGEST_ENTRIES);
        } else {
          bucket.digests.delete(projectId);
        }
      }
      return digest;
    })
    .finally(() => {
      if (bucket.digestsInFlight.get(projectId) === req) {
        bucket.digestsInFlight.delete(projectId);
      }
    });
  bucket.digestsInFlight.set(projectId, req);
  return req;
}

export function getCachedProjectManager(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
): ProjectManagerState | null {
  if (!projectId) return null;
  const bucket = bucketFor(source);
  const hit = bucket?.managers.get(projectId) ?? null;
  if (hit && bucket) {
    lruSet(bucket.managers, projectId, hit, MAX_MANAGER_ENTRIES);
  }
  return hit;
}

export function seedProjectManagerCache(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
  state: ProjectManagerState | null | undefined,
): void {
  const bucket = bucketFor(source);
  if (!bucket || !projectId || !state || state.project_id !== projectId) return;
  lruSet(bucket.managers, projectId, state, MAX_MANAGER_ENTRIES);
}

export function evictProjectManagerCache(
  source: ProjectsSource | null | undefined,
  projectId?: string | null,
  event?: Event | null,
): void {
  const bucket = bucketFor(source);
  if (!bucket) return;
  if (!projectId) {
    if (!shouldEvictForEvent(bucket, "manager:*", event)) return;
    bucket.managers.clear();
    bucket.managersInFlight.clear();
    return;
  }
  if (!shouldEvictForEvent(bucket, `manager:${projectId}`, event)) return;
  bucket.managers.delete(projectId);
  bucket.managersInFlight.delete(projectId);
}

export function readProjectManagerCached(
  source: ProjectsSource,
  projectId: string,
): Promise<ProjectManagerState> {
  const bucket = bucketFor(source);
  if (!bucket) return invokeAsyncSafe(() => source.getManager(projectId));
  const existing = bucket.managersInFlight.get(projectId);
  if (existing) return existing;
  const req = invokeAsyncSafe(() => source.getManager(projectId))
    .then((state) => {
      if (bucket.managersInFlight.get(projectId) === req && state?.project_id === projectId) {
        lruSet(bucket.managers, projectId, state, MAX_MANAGER_ENTRIES);
      }
      return state;
    })
    .finally(() => {
      if (bucket.managersInFlight.get(projectId) === req) {
        bucket.managersInFlight.delete(projectId);
      }
    });
  bucket.managersInFlight.set(projectId, req);
  return req;
}

function projectActivityCacheKey(input: ProjectActivityListInput): string | null {
  if (!input.project_id || input.before_cursor) return null;
  return JSON.stringify([
    input.project_id,
    input.limit ?? 50,
    input.actor?.trim().toLowerCase() ?? "",
    input.kind?.trim() ?? "",
    input.overview ?? "",
    input.batch_id ?? "",
    input.include_facets === false ? 0 : 1,
  ]);
}

export function getCachedProjectActivity(
  source: ProjectsSource | null | undefined,
  input: ProjectActivityListInput | null | undefined,
): ProjectActivityListResult | null {
  if (!input) return null;
  const key = projectActivityCacheKey(input);
  if (!key) return null;
  const bucket = bucketFor(source);
  const hit = bucket?.activities.get(key) ?? null;
  if (hit && bucket) {
    lruSet(bucket.activities, key, hit, MAX_ACTIVITY_ENTRIES);
  }
  return hit;
}

export function seedProjectActivityCache(
  source: ProjectsSource | null | undefined,
  input: ProjectActivityListInput,
  result: ProjectActivityListResult | null | undefined,
): void {
  const key = projectActivityCacheKey(input);
  const bucket = bucketFor(source);
  if (!bucket || !key || !result) return;
  lruSet(bucket.activities, key, result, MAX_ACTIVITY_ENTRIES);
}

export function evictProjectActivityCache(
  source: ProjectsSource | null | undefined,
  projectId?: string | null,
  event?: Event | null,
): void {
  const bucket = bucketFor(source);
  if (!bucket) return;
  if (!projectId) {
    if (!shouldEvictForEvent(bucket, "activity:*", event)) return;
    bucket.activities.clear();
    bucket.activitiesInFlight.clear();
    return;
  }
  if (!shouldEvictForEvent(bucket, `activity:${projectId}`, event)) return;
  const prefix = JSON.stringify([projectId]).slice(0, -1) + ",";
  for (const key of [...bucket.activities.keys()]) {
    if (key.startsWith(prefix)) bucket.activities.delete(key);
  }
  for (const key of [...bucket.activitiesInFlight.keys()]) {
    if (key.startsWith(prefix)) bucket.activitiesInFlight.delete(key);
  }
}

export function readProjectActivityCached(
  source: ProjectsSource | null | undefined,
  input: ProjectActivityListInput,
  reader: (input: ProjectActivityListInput) => Promise<ProjectActivityListResult>,
): Promise<ProjectActivityListResult> {
  const key = projectActivityCacheKey(input);
  const bucket = bucketFor(source);
  if (!bucket || !key) return invokeAsyncSafe(() => reader(input));
  const existing = bucket.activitiesInFlight.get(key);
  if (existing) return existing;
  const req = invokeAsyncSafe(() => reader(input))
    .then((result) => {
      if (bucket.activitiesInFlight.get(key) === req && result) {
        lruSet(bucket.activities, key, result, MAX_ACTIVITY_ENTRIES);
      }
      return result;
    })
    .finally(() => {
      if (bucket.activitiesInFlight.get(key) === req) {
        bucket.activitiesInFlight.delete(key);
      }
    });
  bucket.activitiesInFlight.set(key, req);
  return req;
}

export function getCachedMockupDiscovery(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
): MockupDiscoveryEntry | null {
  if (!projectId) return null;
  return bucketFor(source)?.mockups.get(projectId) ?? null;
}

export function seedMockupDiscoveryCache(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
  entry: MockupDiscoveryEntry,
): void {
  const bucket = bucketFor(source);
  if (!bucket || !projectId) return;
  lruSet(bucket.mockups, projectId, entry, MAX_MOCKUP_ENTRIES);
}

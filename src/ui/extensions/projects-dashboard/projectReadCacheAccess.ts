import * as extensionHost from "@/ui/extensions/host";
import type { LensRuntimeContract } from "@/runtime";
import type {
  ProjectActivityListInput,
  ProjectActivityListResult,
  ProjectDetail,
  ProjectManagerState,
  ProjectStatusDigestResult,
} from "@/runtime/types/projects";

type ProjectsSource = LensRuntimeContract["projects"];

function optionalHostFn<T>(name: string): T | undefined {
  if (!Object.prototype.hasOwnProperty.call(extensionHost, name)) return undefined;
  try {
    const candidate = (extensionHost as Record<string, unknown>)[name];
    return typeof candidate === "function" ? (candidate as T) : undefined;
  } catch {
    return undefined;
  }
}

export function getCachedProjectDetailSafe(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
): ProjectDetail | null {
  const fn = optionalHostFn<typeof extensionHost.getCachedProjectDetail>("getCachedProjectDetail");
  return fn ? fn(source, projectId) : null;
}

export function evictProjectDetailCacheSafe(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
  event?: Event | null,
): void {
  optionalHostFn<typeof extensionHost.evictProjectDetailCache>("evictProjectDetailCache")?.(
    source,
    projectId,
    event,
  );
}

export function readProjectDetailCachedSafe(
  source: ProjectsSource,
  projectId: string,
): Promise<ProjectDetail> {
  const fn = optionalHostFn<typeof extensionHost.readProjectDetailCached>("readProjectDetailCached");
  return fn ? fn(source, projectId) : source.get(projectId);
}

/** For a view that evicts the project on each change: what it returns ends that. */
export function followProjectDetailSafe(source: ProjectsSource, projectId: string): () => void {
  return optionalHostFn<typeof extensionHost.followProjectDetail>("followProjectDetail")?.(source, projectId) ?? (() => undefined);
}

export function followedProjectDetailSafe(source: ProjectsSource, projectId: string): Promise<ProjectDetail> {
  const fn = optionalHostFn<typeof extensionHost.followedProjectDetail>("followedProjectDetail");
  return fn ? fn(source, projectId) : source.get(projectId);
}

export function getCachedProjectManagerSafe(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
): ProjectManagerState | null {
  const fn = optionalHostFn<typeof extensionHost.getCachedProjectManager>("getCachedProjectManager");
  return fn ? fn(source, projectId) : null;
}

export function seedProjectManagerCacheSafe(
  source: ProjectsSource | null | undefined,
  projectId: string | null | undefined,
  state: ProjectManagerState | null | undefined,
): void {
  optionalHostFn<typeof extensionHost.seedProjectManagerCache>("seedProjectManagerCache")?.(
    source,
    projectId,
    state,
  );
}

export function evictProjectManagerCacheSafe(
  source: ProjectsSource | null | undefined,
  projectId?: string | null,
  event?: Event | null,
): void {
  optionalHostFn<typeof extensionHost.evictProjectManagerCache>("evictProjectManagerCache")?.(
    source,
    projectId,
    event,
  );
}

export function readProjectManagerCachedSafe(
  source: ProjectsSource,
  projectId: string,
): Promise<ProjectManagerState> {
  const fn = optionalHostFn<typeof extensionHost.readProjectManagerCached>("readProjectManagerCached");
  return fn ? fn(source, projectId) : Promise.resolve().then(() => source.getManager(projectId));
}

export function readProjectStatusDigestCachedSafe(
  source: ProjectsSource | null | undefined,
  projectId: string,
  reader: (projectId: string) => Promise<ProjectStatusDigestResult>,
): Promise<ProjectStatusDigestResult> {
  const fn = optionalHostFn<typeof extensionHost.readProjectStatusDigestCached>("readProjectStatusDigestCached");
  return fn ? fn(source, projectId, reader) : reader(projectId);
}

export function getCachedProjectActivitySafe(
  source: ProjectsSource | null | undefined,
  input: ProjectActivityListInput | null | undefined,
): ProjectActivityListResult | null {
  const fn = optionalHostFn<typeof extensionHost.getCachedProjectActivity>("getCachedProjectActivity");
  return fn ? fn(source, input) : null;
}

export function evictProjectActivityCacheSafe(
  source: ProjectsSource | null | undefined,
  projectId?: string | null,
  event?: Event | null,
): void {
  optionalHostFn<typeof extensionHost.evictProjectActivityCache>("evictProjectActivityCache")?.(
    source,
    projectId,
    event,
  );
}

export function readProjectActivityCachedSafe(
  source: ProjectsSource | null | undefined,
  input: ProjectActivityListInput,
  reader: (input: ProjectActivityListInput) => Promise<ProjectActivityListResult>,
): Promise<ProjectActivityListResult> {
  const fn = optionalHostFn<typeof extensionHost.readProjectActivityCached>("readProjectActivityCached");
  return fn ? fn(source, input, reader) : reader(input);
}

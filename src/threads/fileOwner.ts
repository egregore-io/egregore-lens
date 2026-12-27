import type { ProjectMeta, ProjectResource } from "../runtime/types/projects";
import { absolutePath, locationKey, resolveFileLocation, windowsPath } from "../files/location";
import { projectId as validateProjectId } from "./subjects";
import { LensStoreError } from "./storage/transport";

type Resource = Pick<ProjectResource, "project_id" | "kind" | "path" | "role" | "metadata">;
type Project = Pick<ProjectMeta, "id">;

/** Projects and the canonicalizer must come from the same trusted host. */
export type FileOwnerSource = {
  projects: {
    list(): Promise<{ projects: Project[] }>;
    get(id: string): Promise<{ project: Project; resources: Resource[] }>;
  };
  dataHome: string;
  generation(): number | null;
  realpath(path: string): Promise<string>;
};

function requireCurrent(valid: unknown): asserts valid {
  if (!valid) throw new LensStoreError("conflict", "File project or source changed");
}

async function resolve(source: FileOwnerSource, location: string, fallback: string | null, check: () => void, adoption: boolean) {
  check();
  const { projects } = await source.projects.list();
  check();
  const ids = new Set(projects.map(project => project.id));
  requireCurrent(ids.size === projects.length);
  const root = locationKey(source.dataHome).replace(/\/$/, "") + "/projects/";
  function nerveCenter(path: string) {
    if (!path.startsWith(root)) return null;
    const rest = path.slice(root.length);
    const separator = rest.indexOf("/");
    const id = rest.slice(0, separator);
    if (separator <= 0) return null;
    if (!windowsPath(root)) return ids.has(id) ? id : null;
    const matches = projects.filter(project => project.id.toLowerCase() === id);
    requireCurrent(matches.length <= 1);
    return matches[0]?.id ?? null;
  }
  const canonicalPath = await resolveFileLocation(location, path => source.realpath(path));
  const path = locationKey(canonicalPath);
  check();
  const resolved = nerveCenter(path);
  if (resolved) return { physicalProjectId: resolved, projectId: resolved, path, canonicalPath };

  // Limit concurrent project reads and preserve their order on equal-depth matches.
  let depth = 0;
  let physicalProjectId: string | null = null;
  for (let offset = 0; offset < projects.length; offset += 8) {
    const page = projects.slice(offset, offset + 8);
    const details = await Promise.all(page.map(({ id }) => source.projects.get(id)));
    check();
    for (const [index, { project, resources }] of details.entries()) {
      requireCurrent(project.id === page[index].id);
      for (const resource of resources) {
        requireCurrent(resource.project_id === project.id);
        if ((resource.kind !== "repo" && resource.kind !== "folder")
            || resource.role === "internal" || resource.role === "session_internal"
            || resource.metadata?.lens_internal === true || !resource.path
            || (!resource.path.startsWith("/") && !windowsPath(resource.path))) continue;
        const raw = resource.path;
        const rootPath = raw === "/" || /^[A-Za-z]:[\\/]$/.test(raw)
          ? raw : raw.replace(windowsPath(raw) ? /[\\/]+$/ : /\/+$/, "");
        const folder = locationKey(await resolveFileLocation(rootPath, path => source.realpath(path)));
        check();
        const prefix = folder.endsWith("/") ? folder : folder + "/";
        if (folder.length > depth && windowsPath(folder) === windowsPath(path)
            && (path === folder || path.startsWith(prefix))) {
          physicalProjectId = project.id;
          depth = folder.length;
        }
      }
    }
  }
  if (physicalProjectId === null && fallback !== null && !ids.has(fallback)) {
    if (adoption) return { physicalProjectId, projectId: null, path, canonicalPath };
    throw new LensStoreError("not_found", "Project not found: " + fallback);
  }
  return { physicalProjectId, projectId: physicalProjectId ?? fallback, path, canonicalPath };
}

/** C39. Path classification grants no content access and never changes the subject key. */
export async function fileThreadOwner(source: FileOwnerSource, path: string, requestedProjectId?: string | null) {
  return captureOwner(source, path, requestedProjectId, false);
}

async function captureOwner(source: FileOwnerSource, path: string, requestedProjectId: string | null | undefined, adoption: boolean) {
  const location = absolutePath(path);
  const fallback = requestedProjectId == null ? null : validateProjectId(requestedProjectId);
  const visit = source.generation();
  const check = () => requireCurrent(visit !== null && source.generation() === visit);
  const first = await resolve(source, location, fallback, check, adoption);
  check();
  return {
    path: first.canonicalPath, kind: "file" as const, projectId: first.projectId, physicalProjectId: first.physicalProjectId,
    subjectRef: null, closedReason: null,
    async assertCurrent() {
      const latest = await resolve(source, location, fallback, check, adoption);
      check();
      requireCurrent(first.path === latest.path && first.physicalProjectId === latest.physicalProjectId
        && first.projectId === latest.projectId);
    },
  };
}

/** For a previously unscoped file only. The writer must guard project_id IS NULL
 * in the same batch as the first recipient insert. */
export async function fileRecipientProject(source: FileOwnerSource, path: string, recipientProjectId: string) {
  const recipient = validateProjectId(recipientProjectId);
  const owner = await captureOwner(source, path, recipient, true);
  if (owner.projectId !== null && owner.projectId !== recipient) throw new LensStoreError("forbidden", "File belongs to another project");
  return owner;
}

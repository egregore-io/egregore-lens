import type { ProjectResource } from "@/runtime/types/projects";
import { isWorkspaceResource } from "@/ui/extensions/projects-dashboard/projectWorkspaces";
import { isAbsoluteLocalPath } from "@/files/paths";

export type LinkedFolder = ProjectResource & { path: string };

/** A folder on this computer that the project links. */
export function isLinkedWorkspace(resource: ProjectResource, projectId: string): resource is LinkedFolder {
  return resource.project_id === projectId && isWorkspaceResource(resource)
    && typeof resource.path === "string" && isAbsoluteLocalPath(resource.path);
}

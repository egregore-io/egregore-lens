// Opening a Control Center document adds a tab: one `project-document`
// surface per document, beside whatever is open (the Documents index, the
// Control Center, a chat). Opening the same document again focuses its tab.
import type { SurfaceOpenInput } from "@/ui/workbench/protocol";
import type { ProjectWikiKind } from "./projectWikiModel";

export const PROJECTS_EXTENSION_ID = "lens.projects";
export const PROJECT_DOCUMENT_SURFACE_ID = "project-document";
export const PROJECT_DOCUMENTS_SURFACE_ID = "project-wiki";

/** The params that name one document; also its tab's identity. */
export const PROJECT_DOCUMENT_PARAMS = ["projectId", "kind", "slug"] as const;

export type ProjectDocumentRef = {
  projectId: string;
  kind: ProjectWikiKind;
  slug: string;
};

export function projectDocumentOpenInput(
  ref: ProjectDocumentRef & { title?: string; regionAffinity?: "right" | "bottom" },
): SurfaceOpenInput {
  return {
    kind: "extension",
    extensionId: PROJECTS_EXTENSION_ID,
    extensionSurfaceId: PROJECT_DOCUMENT_SURFACE_ID,
    params: { projectId: ref.projectId, kind: ref.kind, slug: ref.slug },
    dedupeParams: PROJECT_DOCUMENT_PARAMS,
    placement: "tab",
    regionAffinity: ref.regionAffinity ?? "right",
    title: ref.title || ref.slug,
  };
}

/** A document's address from a surface's params, or null when incomplete. */
export function projectDocumentRef(params: Record<string, unknown> | undefined): ProjectDocumentRef | null {
  const projectId = typeof params?.projectId === "string" ? params.projectId : "";
  const kind = params?.kind;
  const slug = typeof params?.slug === "string" ? params.slug : "";
  if (!projectId || !slug || (kind !== "plans" && kind !== "docs" && kind !== "reports")) return null;
  return { projectId, kind, slug };
}

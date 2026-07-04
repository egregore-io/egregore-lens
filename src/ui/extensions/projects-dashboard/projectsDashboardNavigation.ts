import type { ViewRef } from "@/ui/extensions/host";

export function projectsDashboardViewRef(
  projectId: string | null | undefined,
): ViewRef {
  const id = typeof projectId === "string" ? projectId.trim() : "";
  return {
    kind: "extension-surface",
    extensionId: "lens.projects",
    extensionSurfaceId: "projects-dashboard",
    params: id ? { projectId: id } : {},
  };
}

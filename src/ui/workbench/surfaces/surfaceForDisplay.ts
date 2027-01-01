import { egregoreChatEnabled } from "@/lib/buildFeatures";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

export const WORKSPACE_TITLE = "Workspace";

const LEGACY_PAGE_CONTRIBUTION_IDS: ReadonlySet<string> = new Set([
  "agents",
  "profiles",
  "scaffolds",
]);

// The layout still owns the saved lane. Only its rendered identity changes,
// never the session, stored bindings, selection or placement. Extension-owned
// conversations are not native chat even if their presentation is "chat".
export function surfaceForDisplay(surface: SurfaceInstance): SurfaceInstance;
export function surfaceForDisplay(surface: SurfaceInstance | undefined): SurfaceInstance | undefined;
export function surfaceForDisplay(surface: SurfaceInstance | undefined): SurfaceInstance | undefined {
  if (egregoreChatEnabled || !surface) return surface;
  // A legacy page with no contribution falls back to chat in surfacePaneBridge.
  if (surface.kind === "page") {
    const id = surface.params?.contributionId;
    if (
      typeof id === "string" &&
      id !== "chat" &&
      id !== "aux_lane" &&
      id !== "session_brief" &&
      !LEGACY_PAGE_CONTRIBUTION_IDS.has(id)
    ) {
      return surface;
    }
  } else if (surface.kind !== "chat" && surface.kind !== "auxiliary") {
    return surface;
  }
  return {
    id: surface.id,
    kind: "page",
    title: WORKSPACE_TITLE,
    params: { contributionId: "workspace" },
    regionAffinity: surface.regionAffinity,
    closePolicy: surface.closePolicy,
    regionClaim: surface.regionClaim,
  };
}

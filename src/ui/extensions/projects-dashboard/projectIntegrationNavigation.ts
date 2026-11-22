import type { ProjectIntegrationOpenTarget } from "@/ports";
import { projectIntegrationTitle } from "@/ports/extensions/projectIntegrationTitle";

// The rule lives in the neutral port module (shared with the plugin host);
// re-exported here for existing importers.
export {
  PROJECT_INTEGRATION_TITLE_MAX,
  projectIntegrationTitle,
} from "@/ports/extensions/projectIntegrationTitle";

/**
 * The canonical navigation request for a project integration's `open`
 * result. Both open consumers (the dashboard panel and the Fleet) use it.
 * The title is display only: canonical navigation keeps it out of the view
 * identity (viewRefKey), so it never affects dedupe or the opened target.
 */
export function projectIntegrationViewRef(target: ProjectIntegrationOpenTarget) {
  const title = projectIntegrationTitle(target.title);
  return {
    kind: "extension-surface" as const,
    extensionId: target.extensionId,
    extensionSurfaceId: target.surfaceId,
    params: target.params,
    ...(title ? { title } : {}),
  };
}

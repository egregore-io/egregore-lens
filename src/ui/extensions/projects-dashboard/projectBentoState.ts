import type { ProjectIntegrationId } from "@/ports";

export type ExpandedProjectBento = ProjectIntegrationId | null;

export function toggleProjectBento(
  current: ExpandedProjectBento,
  requested: ProjectIntegrationId,
): ExpandedProjectBento {
  return current === requested ? null : requested;
}

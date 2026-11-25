import type { OwnedProjectIntegration } from "./projectDependencyState";

/**
 * The project page's built-in tabs, in strip order. Selection is view state:
 * it is not persisted or restored (the surface restores only projectId), so
 * every project switch or remount starts at Overview.
 */
export const PROJECT_DASHBOARD_TABS = Object.freeze(["overview", "metrics", "decisions", "action-board", "threads"] as const);

export type ProjectDashboardTab = (typeof PROJECT_DASHBOARD_TABS)[number];

/** Generic key for a manifest-declared integration tab (C35 "Project tab"). */
export type ProjectIntegrationTabId = `integration:${string}:${string}`;

export type ActiveProjectDashboardTab = ProjectDashboardTab | ProjectIntegrationTabId;

export type ProjectIntegrationTabEntry = Readonly<{
  id: ProjectIntegrationTabId;
  label: string;
  owned: OwnedProjectIntegration;
}>;

const LABELS: Record<ProjectDashboardTab, string> = {
  overview: "Overview",
  metrics: "Metrics",
  decisions: "Decisions",
  "action-board": "Action Board",
  threads: "Threads",
};

export function projectDashboardTabLabel(tab: ProjectDashboardTab): string {
  return LABELS[tab];
}

export function projectDashboardTabForScopeChange(): ProjectDashboardTab {
  return "overview";
}

export function projectIntegrationTabId(
  extensionId: string,
  integrationId: string,
): ProjectIntegrationTabId {
  return `integration:${extensionId}:${integrationId}`;
}

export function projectIntegrationTabs(
  integrations: readonly OwnedProjectIntegration[],
): ProjectIntegrationTabEntry[] {
  return integrations
    .filter((owned) => Boolean(owned.integration.projectTab))
    .map((owned) => ({
      id: projectIntegrationTabId(owned.extension.id, owned.integration.id),
      label: owned.integration.projectTab!.label,
      owned,
    }));
}

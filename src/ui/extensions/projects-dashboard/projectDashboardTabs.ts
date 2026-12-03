import type { OwnedProjectIntegration } from "./projectDependencyState";

/**
 * The project page's built-in tabs, in strip order (v23/v27: Overview, Action
 * Board, Nerve Center, then integration tabs such as Nexus, then Decisions and
 * Threads). Metrics is a section of Overview, not a tab (ruling 8). Selection
 * is view state: it is not persisted or restored (the surface restores only
 * projectId), so every project switch or remount starts at Overview.
 */
export const PROJECT_DASHBOARD_TABS = Object.freeze(["overview", "action-board", "nerve-center", "decisions", "threads", "roles"] as const);

/** Integration tabs (Nexus and the like) sit after this built-in tab. */
const INTEGRATION_TABS_AFTER: ProjectDashboardTab = "nerve-center";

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
  "action-board": "Action Board",
  "nerve-center": "Nerve Center",
  decisions: "Decisions",
  threads: "Threads",
  roles: "Roles",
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

export type ProjectDashboardStripItem =
  | Readonly<{ kind: "builtin"; id: ProjectDashboardTab; label: string }>
  | Readonly<{ kind: "integration"; id: ProjectIntegrationTabId; label: string; entry: ProjectIntegrationTabEntry }>;

/** The whole strip in order: built-in tabs with the integration tabs seated
 *  after Nerve Center. */
export function projectDashboardStrip(
  integrationTabs: readonly ProjectIntegrationTabEntry[],
): ProjectDashboardStripItem[] {
  const items: ProjectDashboardStripItem[] = [];
  for (const tab of PROJECT_DASHBOARD_TABS) {
    items.push({ kind: "builtin", id: tab, label: projectDashboardTabLabel(tab) });
    if (tab === INTEGRATION_TABS_AFTER) {
      for (const entry of integrationTabs) items.push({ kind: "integration", id: entry.id, label: entry.label, entry });
    }
  }
  return items;
}

import { officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";

/**
 * Keep the action-board and roles route IDs for saved links and Back/Forward.
 * Metrics is a section of Overview, not a tab. Selection
 * is view state: it is not persisted or restored (the surface restores only
 * projectId), so every project switch or remount starts at Overview.
 */
export const PROJECT_DASHBOARD_TABS = Object.freeze([
  "overview", "action-board", "jobs", "decisions", "needs-you", "nerve-center", "coding-files", "roles", "threads",
] as const);

/** Integration tabs (Nexus and the like) sit after this built-in tab. */
const INTEGRATION_TABS_AFTER: ProjectDashboardTab = "threads";

export type ProjectDashboardTab = (typeof PROJECT_DASHBOARD_TABS)[number] | "reports" | "statistics";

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
  statistics: "Project statistics",
  reports: "Recent reports",
  "action-board": "Action Board",
  jobs: "Jobs",
  "needs-you": "Needs you",
  "coding-files": "Coding/Files",
  "nerve-center": "Nerve Center",
  decisions: "Decisions",
  threads: "Threads",
  roles: "Settings",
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

/** The pages plugins bring into a project. Its agents and jobs have places of their own. */
export function projectPluginPages(integrations: readonly OwnedProjectIntegration[]): ProjectIntegrationTabEntry[] {
  const jobs = officialProjectIntegration(integrations, "nexus");
  return projectIntegrationTabs(integrations).filter(({ owned }) => owned !== jobs && !owned.integration.projectManagerDeclaration);
}

export type ProjectDashboardStripItem =
  | Readonly<{ kind: "builtin"; id: ProjectDashboardTab; label: string }>
  | Readonly<{ kind: "integration"; id: ProjectIntegrationTabId; label: string; entry: ProjectIntegrationTabEntry }>;

/** The whole strip in order: built-in tabs with the integration tabs seated
 *  after Threads. */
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

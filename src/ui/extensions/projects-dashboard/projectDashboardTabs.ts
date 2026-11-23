/**
 * The project page's tabs, in strip order. Selection is view state: it is
 * not persisted or restored (the surface restores only projectId), so every
 * project switch or remount starts at Overview.
 */
export const PROJECT_DASHBOARD_TABS = Object.freeze(["overview", "metrics", "decisions", "action-board", "threads"] as const);

export type ProjectDashboardTab = (typeof PROJECT_DASHBOARD_TABS)[number];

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

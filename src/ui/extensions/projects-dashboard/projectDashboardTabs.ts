export type ProjectDashboardTab = "overview" | "metrics";

export function projectDashboardTabForScopeChange(): ProjectDashboardTab {
  return "overview";
}

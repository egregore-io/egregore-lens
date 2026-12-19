/** T-1768: Settings page ids, section keys and row ids (C15 deep links).
 * Pure constants file with zero host imports so boot-time extension registration
 * stays out of the extension host barrel (T-1875).
 */
export const ACTION_BOARD_SETTINGS_PAGE = "plugin:lens.action-board:settings";
export const JIRA_ROUTING_PAGE = "plugin:lens.action-board:jira-routing";

export const BOARD_SECTIONS = { views: "views", jira: "jira", sync: "sync" } as const;
export const ROUTING_SECTION = "routing";

export const BOARD_ROWS = {
  defaultView: "default-view",
  groupBy: "group-by",
  showArchived: "show-archived",
  jiraConnections: "jira-connections",
  boardSync: "board-sync",
} as const;

export const ROUTING_ROWS = {
  connection: "jira-connection",
  project: "jira-project",
  statusMapping: "status-mapping",
} as const;

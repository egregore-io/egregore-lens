import { openSettingsLink } from "@/ui/extensions/host";

/** T-1768: Settings page ids, section keys and row ids (C15 deep links). */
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

/** A project's Jira routing: Settings, the routing page, that project. */
export function openJiraRouting(projectId: string, row: string = ROUTING_ROWS.connection): boolean {
  return openSettingsLink({ pageId: JIRA_ROUTING_PAGE, section: ROUTING_SECTION, row, projectId });
}

/** Action Board > Jira, optionally straight to one connection. */
let pendingConnection: string | null = null;
export function openJiraConnections(connectionId?: string): boolean {
  pendingConnection = connectionId ?? null;
  return openSettingsLink({ pageId: ACTION_BOARD_SETTINGS_PAGE, section: BOARD_SECTIONS.jira, row: BOARD_ROWS.jiraConnections });
}
/** The connection a link asked for, once. */
export function takePendingJiraConnection(): string | null {
  const id = pendingConnection;
  pendingConnection = null;
  return id;
}

import { openSettingsLink } from "@/ui/extensions/host";
import {
  ACTION_BOARD_SETTINGS_PAGE,
  BOARD_ROWS,
  BOARD_SECTIONS,
  JIRA_ROUTING_PAGE,
  ROUTING_ROWS,
  ROUTING_SECTION,
} from "./actionBoardSettingsConstants";
export {
  ACTION_BOARD_SETTINGS_PAGE,
  BOARD_ROWS,
  BOARD_SECTIONS,
  JIRA_ROUTING_PAGE,
  ROUTING_ROWS,
  ROUTING_SECTION,
} from "./actionBoardSettingsConstants";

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

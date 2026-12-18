import { createElement, Fragment, lazy, Suspense, type ComponentProps, type ComponentType, type FC } from "react";
import { ClipboardList, ListTodo } from "lucide-react";
import type { ExtensionHost, ExtensionMeta, ProjectIntegrationContribution } from "@/ports";
import {
  registerSettingsContribution,
  registerWorkspaceTicketsView,
} from "@/ui/extensions/host";
import { registerTicketPopupOverlay } from "./ActionBoardTicketPopup";
import { ActionBoardRail } from "./ActionBoardRail";
import {
  gestureVisit,
  readActionBoardItemReadWitness,
  readActionBoardItems,
  readActionBoardReadStatus,
  readDashboardDecisions,
  refreshActionBoardItems,
  refreshDashboardDecisions,
  subscribeActionBoardItemReadWitness,
  subscribeActionBoardItems,
  subscribeDashboardDecisions,
  updateActionBoardItem,
  useActionBoardTracks,
} from "./actionBoardStore";
import {
  ACTION_BOARD_SETTINGS_PAGE, BOARD_ROWS, BOARD_SECTIONS, JIRA_ROUTING_PAGE, ROUTING_ROWS, ROUTING_SECTION,
} from "./settings/actionBoardSettingsIds";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyComponent<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>,
): FC<ComponentProps<C>> {
  const Lazy = lazy(loader);
  return function LazyRegisteredComponent(props: ComponentProps<C>) {
    return createElement(
      Suspense,
      { fallback: null },
      createElement(Lazy as ComponentType<ComponentProps<C>>, props),
    );
  };
}

const ActionBoardSurface = lazyComponent(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardSurface })),
);
const ActionBoardDetailSurface = lazyComponent(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardDetailSurface })),
);
const ActionBoardTaskSurface = lazyComponent(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardTaskSurface })),
);
const ActionBoardHeaderControls = lazyComponent(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardHeaderControls })),
);
const ActionBoardDecisionSurface = lazyComponent(() =>
  import("./ActionBoardDecisionSurface").then((m) => ({ default: m.ActionBoardDecisionSurface })),
);
const ActionBoardNewSurface = lazyComponent(() =>
  import("./ActionBoardCreation").then((m) => ({ default: m.ActionBoardNewSurface })),
);
const WorkspaceTickets = lazyComponent(() =>
  import("./WorkspaceTickets").then((m) => ({ default: m.WorkspaceTickets })),
);
const ActionBoardSettingsSurface = lazyComponent(() =>
  import("./settings/ActionBoardSettings").then((m) => ({ default: m.ActionBoardSettingsSurface })),
);
const JiraRoutingSurface = lazyComponent(() =>
  import("./settings/ActionBoardSettings").then((m) => ({ default: m.JiraRoutingSurface })),
);
const ActionsWidget = lazyComponent(() =>
  import("./ActionBoardDashboardWidget").then((m) => ({ default: m.ActionsWidget })),
);
const ActionsWidgetDisabled = lazyComponent(() =>
  import("./ActionBoardDashboardWidget").then((m) => ({ default: m.ActionsWidgetDisabled })),
);
const ActionBoardProjectView = lazyComponent(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardProjectView })),
);
const ActionBoardPanelHeaderControls = lazyComponent(() =>
  import("./ActionBoardProjectIntegration").then((m) => ({ default: m.ActionBoardPanelHeaderControls })),
);
const ActionBoardProjectIntegration = lazyComponent(() =>
  import("./ActionBoardProjectIntegration").then((m) => ({ default: m.ActionBoardProjectIntegration })),
);
const TaskDescription = lazyComponent(() =>
  import("./ActionBoardTaskOpen").then((m) => ({ default: m.TaskDescription })),
);

function createLazyActionBoardProjectIntegration(): ProjectIntegrationContribution {
  return {
    id: "action-board",
    contract: "lens.project-action-board",
    version: 1,
    title: "Action Board",
    goToLabel: "Go to Action Board",
    goToShortLabel: "Open board",
    taskDiscussionSurfaceId: "action-board-task",
    TrackData: function ProjectTrackData({ children }) {
      const { tracks, status } = useActionBoardTracks();
      return createElement(Fragment, null, children({ tracks, status }));
    },
    actionItems: {
      getSnapshot: readActionBoardItems,
      subscribe: subscribeActionBoardItems,
      refresh: refreshActionBoardItems,
      readStatus: readActionBoardReadStatus,
    },
    ticketReview: {
      Description: TaskDescription,
      authoritativeItems: {
        getSnapshot: readActionBoardItemReadWitness,
        subscribe: subscribeActionBoardItemReadWitness,
      },
      save: (id, patch, options, visit) =>
        updateActionBoardItem(id, patch, gestureVisit({ visit }), options),
    },
    decisions: {
      subscribe: subscribeDashboardDecisions,
      getSnapshot: readDashboardDecisions,
      refresh: refreshDashboardDecisions,
    },
    ProjectView: ActionBoardProjectView,
    HeaderControls: ActionBoardPanelHeaderControls,
    Render: ActionBoardProjectIntegration,
    open: ({ projectId, selectedId }) => ({
      extensionId: "lens.action-board",
      surfaceId: "action-board",
      params: {
        projectId,
        ...(selectedId ? { detail: selectedId } : {}),
      },
    }),
  };
}

export const ACTION_BOARD_EXTENSION_META: ExtensionMeta = {
  id: "lens.action-board",
  name: "Action Board",
  description:
    "A local persisted board for human, agent, workflow, and Linear-linked action items.",
  status: "installed",
  Icon: ClipboardList,
  sources: [
    { id: "linear", label: "Linear", status: "manual-link" },
    { id: "ticktick", label: "TickTick", status: "planned-sync" },
  ],
};

export function registerActionBoardExtension(host: ExtensionHost): void {
  registerTicketPopupOverlay();
  registerWorkspaceTicketsView(WorkspaceTickets);
  host.dashboardWidgets.register({
    id: "actions",
    title: "Actions",
    defaultSpan: "half",
    Icon: ListTodo,
    Render: ActionsWidget,
    DisabledRender: ActionsWidgetDisabled,
  });
  host.projectIntegrations.register(createLazyActionBoardProjectIntegration());
  host.rail.register({
    id: "action-board-rail",
    label: "Action Board",
    surfaceId: "action-board",
    Render: ActionBoardRail,
  });
  host.surfaces.register({
    id: "action-board",
    railBehavior: "available",
    label: "Action Board",
    description:
      "List, Kanban, Calendar, and Projects views over persisted action items.",
    HeaderControls: ActionBoardHeaderControls,
    preferredChrome: "main",
    preferredSlot: "main",
    headerInset: "offset",
    // Route params read by getActionBoardRouteState: filter, project,
    // projectId, q, track, view. These identify the user's current board view
    // so Back/Forward restores the same filter/search/project/track state.
    // A discussion deep link identifies its task by the persisted taskRef.
    // "detail" is a transient command param (consumed to open the detail
    // panel) and must NOT be restorable.
    restorableParams: ["filter", "project", "projectId", "q", "track", "view", "taskRef"],
    Render: ActionBoardSurface,
  });
  host.surfaces.register({
    id: "action-board-new",
    label: "New ticket",
    description: "Create a ticket on the current project board.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "shared",
    restorableParams: ["projectId", "project", "trackId"],
    Render: ActionBoardNewSurface,
  });
  host.surfaces.register({
    id: "action-board-task",
    label: "Action Board task",
    description: "A task and its linked comment thread.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "shared",
    restorableParams: ["taskRef", "threadRef"],
    Render: ActionBoardTaskSurface,
  });
  // A decision's comment tile opens here: the decision by its D-<n>, at a thread.
  host.surfaces.register({
    id: "action-board-decision",
    label: "Action Board decision",
    description: "A decision and its comment threads.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "shared",
    restorableParams: ["decisionRef", "threadRef"],
    Render: ActionBoardDecisionSurface,
  });
  host.surfaces.register({
    id: "action-board-detail",
    label: "Action",
    description: "Detail editor for the selected action item.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "exclusive",
    companionOf: "action-board",
    Render: ActionBoardDetailSurface,
  });
  registerActionBoardSettings(host);
}

/**
 * T-1768 (v9): Settings > Action Board (Ticket views, Jira connections, Board
 * sync) and each project's "Jira routing", a project-scoped page kept out of
 * the rail: Used by, search, deep links and the project's own settings open it.
 */
function registerActionBoardSettings(host: ExtensionHost): void {
  host.surfaces.register({
    id: "action-board-settings",
    label: "Action Board settings",
    description: "Ticket views, Jira connections and Board sync.",
    listed: false,
    preferredChrome: "main",
    preferredSlot: "main",
    headerInset: "offset",
    Render: ActionBoardSettingsSurface,
  });
  host.surfaces.register({
    id: "jira-routing",
    label: "Jira routing",
    description: "A project's Jira connection, Jira project and status mapping.",
    listed: false,
    preferredChrome: "main",
    preferredSlot: "main",
    headerInset: "offset",
    Render: JiraRoutingSurface,
  });
  registerSettingsContribution({
    id: ACTION_BOARD_SETTINGS_PAGE,
    owner: "plugin:lens.action-board",
    title: "Action Board",
    description: "Manage ticket views and connected services.",
    category: "Plugins",
    keywords: ["Jira", "Tickets", "Board sync"],
    route: { pageId: ACTION_BOARD_SETTINGS_PAGE },
    rail: { label: "Action Board", icon: "ClipboardList", group: "Plugins", order: 210 },
    dataBoundary: { kind: "plugin" },
    render: { surfaceId: "extension:lens.action-board:action-board-settings" },
    scope: "workspace",
    sectionTabs: true,
    sections: [
      { key: BOARD_SECTIONS.views, title: "Ticket views" },
      { key: BOARD_SECTIONS.jira, title: "Jira", keywords: ["Atlassian", "Integrations"] },
      { key: BOARD_SECTIONS.sync, title: "Sync" },
    ],
    rows: [
      { id: BOARD_ROWS.defaultView, section: BOARD_SECTIONS.views, label: "Default view", keywords: ["List", "Board", "Calendar"] },
      { id: BOARD_ROWS.groupBy, section: BOARD_SECTIONS.views, label: "Group by", keywords: ["Status", "Stories", "Owner", "Priority", "Type"] },
      { id: BOARD_ROWS.showArchived, section: BOARD_SECTIONS.views, label: "Show archived tickets", keywords: ["Archived"] },
      { id: BOARD_ROWS.jiraConnections, section: BOARD_SECTIONS.jira, label: "Jira connections",
        keywords: ["Jira", "Atlassian", "API token", "Reconnect", "Site"] },
      { id: BOARD_ROWS.boardSync, section: BOARD_SECTIONS.sync, label: "Board sync", keywords: ["Sync", "Replica"] },
    ],
  });
  registerSettingsContribution({
    id: JIRA_ROUTING_PAGE,
    owner: "plugin:lens.action-board",
    title: "Jira routing",
    description: "Choose where this project's tickets go in Jira.",
    category: "Plugins",
    keywords: ["Jira", "Integrations"],
    route: { pageId: JIRA_ROUTING_PAGE },
    rail: { label: "Jira routing", icon: "ClipboardList", group: "Plugins", order: 211, hidden: true },
    dataBoundary: { kind: "plugin" },
    render: { surfaceId: "extension:lens.action-board:jira-routing" },
    scope: "project",
    sections: [{ key: ROUTING_SECTION, title: "Routing" }],
    rows: [
      { id: ROUTING_ROWS.connection, section: ROUTING_SECTION, label: "Jira connection", keywords: ["Jira routing", "Integrations"] },
      { id: ROUTING_ROWS.project, section: ROUTING_SECTION, label: "Jira project", keywords: ["Jira"] },
      { id: ROUTING_ROWS.statusMapping, section: ROUTING_SECTION, label: "Status mapping", keywords: ["Jira status", "Jira"] },
    ],
  });
}

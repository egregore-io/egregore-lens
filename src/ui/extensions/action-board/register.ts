import { createElement, Fragment, lazy, Suspense, type ComponentProps, type ComponentType, type FC } from "react";
import { ClipboardList, ListTodo } from "lucide-react";
import type { ExtensionHost, ExtensionMeta, ProjectIntegrationContribution, RailPageFacts, RailPageSource } from "@/ports";
import { pageReadyAhead } from "@/ui/workbench/layout/pageReadyAhead";
import { panePickerSourceFrom } from "@/ui/workbench/protocol/panePickerSource";
import { getOverlay, registerOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { registerTicketReader } from "@/ui/workbench/protocol/ticketReader";
import {
  ACTION_BOARD_SETTINGS_PAGE, BOARD_ROWS, BOARD_SECTIONS, JIRA_ROUTING_PAGE, ROUTING_ROWS, ROUTING_SECTION,
} from "./settings/actionBoardSettingsConstants";
// Keep visible rail/list CSS eager at boot so the Action Board
// rail never flashes unstyled while its JS chunk finishes loading.
import "./action-board-rail.css";
import "./action-board-list.css";

type ActionBoardStoreModule = typeof import("./actionBoardStore");
const EMPTY_ACTION_ITEMS: readonly never[] = [];
let loadedActionBoardStore: ActionBoardStoreModule | null = null;
let actionBoardStorePromise: Promise<ActionBoardStoreModule> | null = null;

function loadActionBoardStore(): Promise<ActionBoardStoreModule> {
  if (loadedActionBoardStore) return Promise.resolve(loadedActionBoardStore);
  if (!actionBoardStorePromise) {
    actionBoardStorePromise = import("./actionBoardStore").then((mod) => {
      loadedActionBoardStore = mod;
      return mod;
    });
  }
  return actionBoardStorePromise;
}

const NO_FACTS: RailPageFacts = { count: null, waiting: false };
let loadedFacts: RailPageSource | null = null;
/** Counting comes with the board's own code, and only once the rail asks. */
const boardFacts: RailPageSource = {
  read: () => loadedFacts?.read() ?? NO_FACTS,
  subscribe(listener) {
    let stop: (() => void) | null = null;
    let over = false;
    void import("./boardPageFacts").then(({ boardPageFacts }) => {
      if (over) return;
      loadedFacts = boardPageFacts;
      stop = boardPageFacts.subscribe(listener);
      listener();
    });
    return () => { over = true; stop?.(); };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyComponent<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>,
  fallback?: () => ReturnType<typeof createElement>,
): FC<ComponentProps<C>> {
  const Lazy = lazy(loader);
  return function LazyRegisteredComponent(props: ComponentProps<C>) {
    return createElement(
      Suspense,
      { fallback: fallback ? fallback() : null },
      createElement(Lazy as ComponentType<ComponentProps<C>>, props),
    );
  };
}

function ActionBoardRailSkeleton() {
  return createElement(
    "div",
    { className: "lens-board-rail-wrap lens-board-rail-loading", role: "status", "aria-busy": "true" },
    createElement("div", { className: "lens-board-rail-heading" }, "Action Board"),
    createElement(
      "div",
      { className: "lens-board-rail-skeleton-list", "aria-hidden": "true" },
      createElement("div", { className: "lens-board-rail-skeleton-row" }),
      createElement("div", { className: "lens-board-rail-skeleton-row" }),
      createElement("div", { className: "lens-board-rail-skeleton-row" }),
    ),
  );
}

const ActionBoardRail = pageReadyAhead(
  () => import("./ActionBoardRail").then((m) => ({ default: m.ActionBoardRail })),
  ActionBoardRailSkeleton,
);
const ActionBoardTicketModal = lazyComponent(() =>
  import("./ActionBoardTicketPopup").then((m) => ({ default: m.ActionBoardTicketModal })),
);
type ProjectTrackDataProps = ComponentProps<
  NonNullable<ProjectIntegrationContribution["TrackData"]>
>;
const LazyActionBoardTrackData = lazy(() =>
  loadActionBoardStore().then((m) => ({
    default: function ActionBoardTrackDataInner({ children }: ProjectTrackDataProps) {
      const { tracks, status } = m.useActionBoardTracks();
      return createElement(Fragment, null, children({ tracks, status }));
    },
  })),
);
const UNAVAILABLE_TRACK_STATUS = { state: "unavailable" } as const;
function ActionBoardTrackData({ children }: ProjectTrackDataProps) {
  return createElement(
    Suspense,
    {
      fallback: createElement(
        Fragment,
        null,
        children({ tracks: EMPTY_ACTION_ITEMS, status: UNAVAILABLE_TRACK_STATUS }),
      ),
    },
    createElement(LazyActionBoardTrackData, { children }),
  );
}
const ActionBoardSurface = pageReadyAhead(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardSurface })),
);
const ActionBoardDetailSurface = lazyComponent(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardDetailSurface })),
);
const ActionBoardTaskSurface = pageReadyAhead(() =>
  import("./ActionBoardSurface").then((m) => ({ default: m.ActionBoardTaskSurface })),
);
const TicketTabSign = lazyComponent(() => import("./TicketTabSign"));
const ActionBoardHeaderControls = pageReadyAhead(() =>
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
      return createElement(ActionBoardTrackData, { children });
    },
    actionItems: {
      getSnapshot: () =>
        loadedActionBoardStore ? loadedActionBoardStore.readActionBoardItems() : EMPTY_ACTION_ITEMS,
      subscribe: (listener) => {
        if (loadedActionBoardStore) {
          return loadedActionBoardStore.subscribeActionBoardItems(listener);
        }
        let active = true;
        let innerUnsub: (() => void) | null = null;
        void loadActionBoardStore().then((mod) => {
          if (!active) return;
          innerUnsub = mod.subscribeActionBoardItems(listener);
          listener();
        });
        return () => {
          active = false;
          innerUnsub?.();
        };
      },
      refresh: () => loadActionBoardStore().then((mod) => mod.refreshActionBoardItems()),
      readStatus: () =>
        loadedActionBoardStore ? loadedActionBoardStore.readActionBoardReadStatus() : undefined,
      pushedNeedsBadge: true,
    },
    ticketReview: {
      Description: TaskDescription,
      authoritativeItems: {
        getSnapshot: () =>
          loadedActionBoardStore ? loadedActionBoardStore.readActionBoardItemReadWitness() : null,
        subscribe: (listener) => {
          if (loadedActionBoardStore) {
            return loadedActionBoardStore.subscribeActionBoardItemReadWitness(listener);
          }
          let active = true;
          let innerUnsub: (() => void) | null = null;
          void loadActionBoardStore().then((mod) => {
            if (!active) return;
            innerUnsub = mod.subscribeActionBoardItemReadWitness(listener);
            listener();
          });
          return () => {
            active = false;
            innerUnsub?.();
          };
        },
      },
      save: (id, patch, options, visit) =>
        loadActionBoardStore().then((mod) =>
          mod.updateActionBoardItem(id, patch, mod.gestureVisit({ visit }), options),
        ),
    },
    decisions: {
      subscribe: (owner, listener) => {
        if (loadedActionBoardStore) {
          return loadedActionBoardStore.subscribeDashboardDecisions(owner, listener);
        }
        let active = true;
        let innerUnsub: (() => void) | null = null;
        void loadActionBoardStore().then((mod) => {
          if (!active) return;
          innerUnsub = mod.subscribeDashboardDecisions(owner, listener);
          listener();
        });
        return () => {
          active = false;
          innerUnsub?.();
        };
      },
      getSnapshot: (owner) =>
        loadedActionBoardStore ? loadedActionBoardStore.readDashboardDecisions(owner) : null,
      refresh: (owner) => {
        if (loadedActionBoardStore) {
          loadedActionBoardStore.refreshDashboardDecisions(owner);
          return;
        }
        void loadActionBoardStore().then((mod) => mod.refreshDashboardDecisions(owner));
      },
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
    "A local persisted board for human, agent, workflow, and Linear-linked tasks.",
  status: "installed",
  Icon: ClipboardList,
  sources: [
    { id: "linear", label: "Linear", status: "manual-link" },
    { id: "ticktick", label: "TickTick", status: "planned-sync" },
  ],
};

export function registerActionBoardExtension(host: ExtensionHost): void {
  if (getOverlay("ticket-popup") === null) {
    registerOverlay(
      "ticket-popup",
      ActionBoardTicketModal,
      { escape: true, backdrop: true },
      { bandClassName: "lens-ticket-popup-layer", takenApartLater: true },
    );
  }
  registerTicketReader((refs, runtime) => {
    let over = false;
    let stop: (() => void) | undefined;
    void import("./ticketReadAhead").then(({ readTicketsAhead }) => { if (!over) stop = readTicketsAhead(refs, runtime); });
    return () => { over = true; stop?.(); };
  });
  host.registerWorkspaceTicketsView?.(WorkspaceTickets);
  host.registerRailPageFacts?.("action-board", boardFacts);
  host.registerPanePicker?.({
    id: "board",
    title: "Action Board",
    description: "See and move the tasks",
    order: 60,
    hue: "amber",
    drawing: "ribbons",
    open: { surfaceId: "action-board", defaultRegion: "right", defaultPlacement: "tab" },
  }, panePickerSourceFrom(() => import("./boardPaneRows").then((m) => m.boardPaneRows)));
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
      "List, Kanban, Calendar, and Projects views over persisted tasks.",
    HeaderControls: ActionBoardHeaderControls,
    headerInPage: true,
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
    TabSign: TicketTabSign,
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
    description: "Detail editor for the selected task.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    regionClaim: "shared",
    companionOf: "action-board",
    Render: ActionBoardDetailSurface,
  });
  registerActionBoardSettings(host);
}

/**
 * Settings > Action Board (Ticket views, Jira connections, Board
 * sync) and each project's "Jira routing", a project-scoped page kept out of
 * the rail: Used by, search, deep links and the project's own settings open it.
 */
function registerActionBoardSettings(host: ExtensionHost): void {
  host.surfaces.register({
    id: "action-board-settings",
    label: "Action Board settings",
    description: "Task views, Jira connections and Board sync.",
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
  host.registerSettings({
    id: ACTION_BOARD_SETTINGS_PAGE,
    owner: "plugin:lens.action-board",
    title: "Action Board",
    description: "Manage task views and connected services.",
    category: "Plugins",
    keywords: ["Jira", "Tasks", "Tickets", "Board sync"],
    route: { pageId: ACTION_BOARD_SETTINGS_PAGE },
    rail: { label: "Action Board", icon: "ClipboardList", group: "Plugins", order: 210 },
    dataBoundary: { kind: "plugin" },
    render: { surfaceId: "extension:lens.action-board:action-board-settings" },
    scope: "workspace",
    sectionTabs: true,
    sections: [
      { key: BOARD_SECTIONS.views, title: "Task views" },
      { key: BOARD_SECTIONS.jira, title: "Jira", keywords: ["Atlassian", "Integrations"] },
      { key: BOARD_SECTIONS.sync, title: "Sync" },
    ],
    rows: [
      { id: BOARD_ROWS.defaultView, section: BOARD_SECTIONS.views, label: "Default view", keywords: ["List", "Board", "Calendar"] },
      { id: BOARD_ROWS.groupBy, section: BOARD_SECTIONS.views, label: "Group by", keywords: ["Status", "Stories", "Owner", "Priority", "Type"] },
      { id: BOARD_ROWS.showArchived, section: BOARD_SECTIONS.views, label: "Show archived tasks", keywords: ["Archived"] },
      { id: BOARD_ROWS.jiraConnections, section: BOARD_SECTIONS.jira, label: "Jira connections",
        keywords: ["Jira", "Atlassian", "API token", "Reconnect", "Site"] },
      { id: BOARD_ROWS.boardSync, section: BOARD_SECTIONS.sync, label: "Board sync", keywords: ["Sync", "Replica"] },
    ],
  });
  host.registerSettings({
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

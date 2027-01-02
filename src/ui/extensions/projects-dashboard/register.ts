import { createElement, lazy, Suspense, type ComponentProps, type ComponentType } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import {
  getOverlay,
  registerOverlay,
} from "@/ui/workbench/overlays/overlayRegistry";
import { pageReadyAhead } from "@/ui/workbench/layout/pageReadyAhead";
import { panePickerSourceFrom } from "@/ui/workbench/protocol/panePickerSource";
import { PROJECTS_CENTER_TITLE } from "./projectsDashboardNavigation";
import {
  Activity,
  BarChart3,
  FolderKanban,
  MessageSquarePlus,
  Users,
} from "lucide-react";
import type { ExtensionHost, ExtensionMeta } from "@/ports";

import { registerPageComments } from "../project-wiki/pageComments/mount";
import { registerPageHistoryDoor } from "../project-wiki/pageSlots";
import { registerPageComponents } from "../project-wiki/components/builtinComponents";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyComponent<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>,
): ComponentType<ComponentProps<C>> {
  const Lazy = lazy(loader);
  return function LazyRegisteredComponent(props: ComponentProps<C>) {
    return createElement(
      Suspense,
      { fallback: null },
      createElement(Lazy as ComponentType<ComponentProps<C>>, props),
    );
  };
}

const ProjectsPreferencesSurface = lazyComponent(() =>
  import("./ProjectsPreferences").then((m) => ({ default: m.ProjectsPreferencesSurface })),
);

const ProjectDocumentSurface = pageReadyAhead(() =>
  import("../project-wiki/ProjectDocumentSurface").then((m) => ({ default: m.ProjectDocumentSurface })),
);
const ProjectWikiSurface = lazyComponent(() =>
  import("../project-wiki/ProjectWikiSurface").then((m) => ({ default: m.ProjectWikiSurface })),
);
const ProjectCodingFilesSurface = lazyComponent(() =>
  import("./ProjectCodingFilesSurface").then((m) => ({ default: m.ProjectCodingFilesSurface })),
);
const ProjectCodingPanelsSurface = lazyComponent(() =>
  import("./ProjectCodingPanelsSurface").then((m) => ({ default: m.ProjectCodingPanelsSurface })),
);
const ProjectCodingSurface = lazyComponent(() =>
  import("./ProjectCodingSurface").then((m) => ({ default: m.ProjectCodingSurface })),
);
const ProjectCodingHeaderControls = lazyComponent(() =>
  import("./ProjectCodingSurface").then((m) => ({ default: m.ProjectCodingHeaderControls })),
);
const ProjectsHomeItemSurface = lazyComponent(() =>
  import("./ProjectsHomeItem").then((m) => ({ default: m.ProjectsHomeItemSurface })),
);
const ProjectsDashboardSurface = pageReadyAhead(() =>
  import("./ProjectsDashboardSurface").then((m) => ({ default: m.ProjectsDashboardSurface })),
);
const PageHistoryDoor = lazyComponent(() =>
  import("../project-wiki/PageHistory").then((m) => ({ default: m.PageHistoryDoor })),
);
const OverviewDecisionModal = lazyComponent(() =>
  import("./OverviewActionables").then((m) => ({ default: m.OverviewDecisionModal })),
);
const ProjectsWidget = lazyComponent(() =>
  import("./ProjectDashboardWidgets").then((m) => ({ default: m.ProjectsWidget })),
);
const SessionsWidget = lazyComponent(() =>
  import("./ProjectDashboardWidgets").then((m) => ({ default: m.SessionsWidget })),
);
const FleetWidget = lazyComponent(() =>
  import("./ProjectDashboardWidgets").then((m) => ({ default: m.FleetWidget })),
);
const FleetActivityWidget = lazyComponent(() =>
  import("./ProjectDashboardWidgets").then((m) => ({ default: m.FleetActivityWidget })),
);
const ActivityWidget = lazyComponent(() =>
  import("./ProjectDashboardWidgets").then((m) => ({ default: m.ActivityWidget })),
);

export const PROJECTS_EXTENSION_META: ExtensionMeta = {
  id: "lens.projects",
  name: "Projects",
  description:
    "The Projects list and each project's Control Center: its nerve center, active work, sessions and folders.",
  status: "installed",
  Icon: FolderKanban,
};

export function registerProjectsExtension(host: ExtensionHost): void {
  if (getOverlay("overview-decision") === null) {
    registerOverlay(
      "overview-decision",
      OverviewDecisionModal,
      { escape: true, backdrop: true },
      { bandClassName: "lens-dialog-frame-overlay", bandPlacement: "center" },
    );
  }
  registerPageComments();
  registerPageHistoryDoor(PageHistoryDoor);
  registerPageComponents();
  host.dashboardWidgets.register({
    id: "projects",
    title: "Projects",
    defaultSpan: "half",
    Icon: FolderKanban,
    Render: ProjectsWidget,
  });
  if (egregoreChatEnabled) {
    host.dashboardWidgets.register({
      id: "sessions",
      title: "Sessions",
      defaultSpan: "half",
      Icon: MessageSquarePlus,
      Render: SessionsWidget,
    });
  }
  host.dashboardWidgets.register({
    id: "fleet",
    title: "Fleet",
    defaultSpan: "half",
    Icon: Users,
    Render: FleetWidget,
  });
  host.dashboardWidgets.register({
    id: "fleetActivity",
    title: "Fleet Activity",
    defaultSpan: "half",
    Icon: BarChart3,
    Render: FleetActivityWidget,
  });
  host.dashboardWidgets.register({
    id: "activity",
    title: "Activity",
    defaultSpan: "full",
    Icon: Activity,
    Render: ActivityWidget,
  });
  host.registerPanePicker?.({
    id: "projects",
    title: "Projects",
    description: "Open a project or see them all",
    order: 70,
    hue: "indigo",
    drawing: "layers",
    // Named, so that a pane that shows one project goes back to all of them.
    open: { surfaceId: "projects-dashboard", defaultRegion: "right", defaultPlacement: "tab", params: { projectId: "" } },
  }, panePickerSourceFrom(() => import("./projectsPaneRows").then((m) => m.projectsPaneRows)));
  host.surfaces.register({
    id: "projects-dashboard",
    railBehavior: "available",
    label: PROJECTS_CENTER_TITLE,
    description:
      "The Projects list and each project's Control Center over Lens project metadata and runtime links.",
    preferredChrome: "main",
    preferredSlot: "main",
    headerInset: "offset",
    // projectId is the only param that identifies which project page is open.
    // "edit" is a transient command param (consumed immediately to open the
    // editor) and must NOT be restorable.
    restorableParams: ["projectId"],
    Render: ProjectsDashboardSurface,
  });
  host.surfaces.register({
    id: "projects-home-item",
    label: "Needs you",
    description: "The selected Projects Center item and its actions.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    restorableParams: ["homePaneId", "itemKey"],
    Render: ProjectsHomeItemSurface,
  });
  host.surfaces.register({
    id: "project-wiki",
    label: "Documents",
    description:
      "The Control Center's documents: plans, docs and reports in the project nerve center.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    Render: ProjectWikiSurface,
  });
  host.surfaces.register({
    id: "project-document",
    railBehavior: "follow",
    label: "Document",
    description:
      "One Control Center document (a plan, doc or report) in its own tab.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    restorableParams: ["projectId", "kind", "slug"],
    Render: ProjectDocumentSurface,
  });
  host.surfaces.register({
    id: "project-coding-files",
    label: "Files",
    description:
      "Coding Mode left rail: selected folder picker and file filter tree.",
    listed: false,
    preferredChrome: "rail",
    preferredSlot: "left",
    companionOf: "project-coding",
    Render: ProjectCodingFilesSurface,
  });
  host.surfaces.register({
    id: "project-coding",
    railBehavior: "dedicated",
    label: "Project Coding",
    description:
      "Per-session coding workspace: file tree, editable tabs, and status bar.",
    listed: false,
    preferredChrome: "main",
    preferredSlot: "main",
    headerInset: "offset",
    HeaderControls: ProjectCodingHeaderControls,
    Render: ProjectCodingSurface,
  });
  host.surfaces.register({
    id: "project-coding-panels",
    label: "Changes & Tasks",
    description:
      "Coding Mode right column: per-session git changes with diff comments, and the session's task queue.",
    listed: false,
    preferredChrome: "inspector",
    preferredSlot: "right",
    companionOf: "project-coding",
    Render: ProjectCodingPanelsSurface,
  });
  host.surfaces.register({
    id: "projects-preferences",
    headerInset: "offset",
    label: "Projects preferences",
    description: "Workspace preferences for Projects.",
    listed: false,
    preferredChrome: "main",
    preferredSlot: "main",
    Render: ProjectsPreferencesSurface,
  });
  const preferences = {
    scope: "workspace",
    sectionTabs: true,
    sections: [
      { key: "general", title: "General" },
      { key: "appearance", title: "Appearance" },
      { key: "sync", title: "Sync" },
    ],
    rows: [
      { id: "pinned-projects", section: "general", label: "Pinned projects" },
      { id: "project-links", section: "general", label: "Open Project Center" },
      { id: "overview-width", section: "appearance", label: "Overview column width" },
      { id: "projects-sync", section: "sync", label: "Projects sync" },
    ],
    id: "plugin:lens.projects:preferences",
    owner: "plugin:lens.projects",
    title: "Projects",
    description: "Workspace preferences for Projects.",
    category: "Plugins",
    keywords: ["Pinned projects", "Overview column width", "Projects sync", "Open Project Center"],
    route: { pageId: "plugin:lens.projects:preferences" },
    rail: { label: "Projects", icon: "Layers", group: "Plugins", order: 220 },
    dataBoundary: { kind: "plugin" },
    render: { surfaceId: "extension:lens.projects:projects-preferences" },
  } as const;
  host.registerSettings(preferences);
}

// Pane contribution registry — native Lens panes and scaffold UI counterparts
// (one per egregore scaffold name). Importing this module has the side effect
// of registering everything; App imports it once at boot.

import {
  FileDiff,
  FileJson2,
  FolderTree,
  Bot,
  ListTodo,
  Network,
  Puzzle,
  Settings,
  MessagesSquare,
  NotebookText,
  ScrollText,
  SquareTerminal,
  Wrench,
  Plus,
} from "lucide-react";
import { pageReadyAhead } from "@/ui/workbench/layout/pageReadyAhead";
import { registerPaneContribution, type PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { WorkspaceLanding } from "@/ui/workbench/surfaces/WorkspaceLanding";
import { WORKSPACE_TITLE } from "@/ui/workbench/surfaces/surfaceForDisplay";
import { registerNativePanePickerContributions } from "@/ui/workbench/surfaces/nativePanePickerContributions";
import { createElement, lazy, Suspense, type ComponentType } from "react";
import { FILES_SURFACE_ID, FILES_SURFACE_TITLE } from "@/ui/features/files/filesSurface";
import { filesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import { registerNativeSettingsContributions } from "@/ui/features/app-pages/settings/nativeSettingsContributions";
import { Info } from "lucide-react";
import { ProjectsRail } from "@/ui/features/projects";
import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import { registerTerminalPane } from "@/ui/terminal/register";
import { registerBrowserPane } from "@/ui/features/browser/register";
import { registerMockupsPane } from "@/ui/features/mockups/register";

function lazyPane(
  loader: () => Promise<{ default: ComponentType<PaneContributionRenderProps> }>,
  loadingLabel?: string,
): ComponentType<PaneContributionRenderProps> {
  const LazyComponent = lazy(loader);
  return function LazyPaneSurface(props: PaneContributionRenderProps) {
    const fallback = loadingLabel ? createElement(SurfacePending, { label: loadingLabel }) : null;
    return createElement(Suspense, { fallback }, createElement(LazyComponent, props));
  };
}

const NewPanePicker = lazyPane(
  () => import("@/ui/workbench/surfaces/NewPanePicker").then((m) => ({ default: m.NewPanePicker })),
  "Opening pane picker…",
);
const ChatSurface = lazyPane(
  () => import("@/ui/features/chat/ChatSurface").then((m) => ({ default: m.ChatSurface })),
  "Opening chat…",
);
const AgentChatSurface = lazyPane(
  () => import("@/ui/features/chat/AgentChatSurface").then((m) => ({ default: m.AgentChatSurface })),
  "Opening agent chat…",
);
const ChatHeaderRightControls = lazyPane(() =>
  import("@/ui/workbench/chrome/header/HeaderModelControls").then((m) => ({ default: m.ChatHeaderRightControls })),
);
const EgregoreBriefSurface = lazyPane(
  () => import("@/ui/features/sessionBrief").then((m) => ({ default: m.EgregoreBriefSurface })),
  "Opening brief…",
);
const ContextExplorerSurface = lazyPane(
  () => import("@/ui/features/context-explorer").then((m) => ({ default: m.ContextExplorerSurface })),
  "Opening Context…",
);
const LogsDockSurface = lazyPane(
  () => import("@/ui/features/logs/LogsDockSurface").then((m) => ({ default: m.LogsDockSurface })),
  "Opening Logs…",
);
const AgentsPane = lazyPane(
  () => import("@/ui/features/app-pages").then((m) => ({ default: m.AgentsPane })),
  "Opening Agents…",
);
const ExtensionsPane = lazyPane(
  () => import("@/ui/features/app-pages").then((m) => ({ default: m.ExtensionsPane })),
  "Opening Plugins…",
);
const ProfilesPane = lazyPane(
  () => import("@/ui/features/app-pages").then((m) => ({ default: m.ProfilesPane })),
  "Opening Profiles…",
);
const ScaffoldsPane = lazyPane(
  () => import("@/ui/features/app-pages").then((m) => ({ default: m.ScaffoldsPane })),
  "Opening Scaffolds…",
);
const SettingsNavPane = pageReadyAhead(
  () => import("@/ui/features/app-pages").then((m) => ({ default: m.SettingsNavPane })),
  () => createElement(SurfacePending, { label: "Opening Settings…" }),
);
const SettingsPane = pageReadyAhead(
  () => import("@/ui/features/app-pages").then((m) => ({ default: m.SettingsPane })),
  () => createElement(SurfacePending, { label: "Opening Settings…" }),
);
const InternalNotesSurface = lazyPane(
  () => import("./internal_notes/InternalNotesSurface").then((m) => ({ default: m.InternalNotesSurface })),
  "Opening Notes…",
);
const ShellSurface = lazyPane(
  () => import("./shell/ShellSurface").then((m) => ({ default: m.ShellSurface })),
  "Opening Shell…",
);
const TaskListSurface = lazyPane(
  () => import("./task_list/TaskListSurface").then((m) => ({ default: m.TaskListSurface })),
  "Opening Tasks…",
);

registerNativePanePickerContributions();
registerNativeSettingsContributions();
registerTerminalPane();
registerBrowserPane();
registerMockupsPane();

// Native panes.
if (!egregoreChatEnabled) {
  registerPaneContribution({
    id: "workspace",
    kind: "native",
    title: WORKSPACE_TITLE,
    Icon: FolderTree,
    headerInset: "offset",
    Render: WorkspaceLanding,
  });
}
registerPaneContribution({
  id: "chat",
  kind: "native",
  title: egregoreChatEnabled ? "Chat" : WORKSPACE_TITLE,
  Icon: egregoreChatEnabled ? MessagesSquare : FolderTree,
  defaultPane: {
    active: true,
    kind: "chat",
    open: true,
    pinned: true,
    slot: "main",
  },
  headerInset: "under",
  detachable: true,
  HeaderRightControls: egregoreChatEnabled ? ChatHeaderRightControls : undefined,
  Render: egregoreChatEnabled ? ChatSurface : WorkspaceLanding,
});

registerPaneContribution({
  id: "aux_lane",
  kind: "native",
  title: egregoreChatEnabled ? "Auxiliary" : WORKSPACE_TITLE,
  Icon: egregoreChatEnabled ? Bot : FolderTree,
  defaultPane: {
    active: true,
    kind: "auxiliary",
    open: true,
    pinned: false,
    slot: "right",
  },
  headerInset: "offset",
  detachable: true,
  Render: egregoreChatEnabled ? AgentChatSurface : WorkspaceLanding,
});

registerPaneContribution({
  id: "projects",
  kind: "native",
  title: "Projects",
  Icon: FolderTree,
  defaultPane: {
    active: true,
    kind: "projects",
    open: true,
    pinned: true,
    slot: "left",
  },
  Render: ProjectsRail,
});

const FilesSurface = pageReadyAhead(() => import("@/ui/features/explorer/ExplorerSurface")
  .then(module => ({ default: module.FilesSurface })), () => createElement(SurfacePending, { label: "Opening Files…" }));
registerPaneContribution({
  id: FILES_SURFACE_ID,
  kind: "native",
  title: FILES_SURFACE_TITLE,
  Icon: FileDiff,
  defaultPane: {
    active: true,
    kind: "files",
    open: true,
    order: 0,
    pinned: true,
    slot: "right",
  },
  cardinality: 1,
  headerInset: "offset",
  detachable: true,
  instanceState: filesSurfaceState,
  Render: FilesSurface,
});

registerPaneContribution({
  id: "new_pane",
  kind: "native",
  title: "New pane",
  Icon: Plus,
  defaultPane: {
    kind: "picker",
    open: true,
    slot: "right",
  },
  headerInset: "offset",
  detachable: true,
  Render: NewPanePicker,
});

registerPaneContribution({
  id: "logs",
  kind: "native",
  title: "Logs",
  Icon: ScrollText,
  defaultPane: {
    active: false,
    kind: "logs",
    open: true,
    order: 1,
    pinned: true,
    slot: "bottom",
  },
  headerInset: "offset",
  detachable: true,
  Render: LogsDockSurface,
});

registerPaneContribution({
  id: "context_explorer",
  kind: "native",
  title: "Context",
  Icon: FileJson2,
  defaultPane: {
    id: "pane-context",
    kind: "context",
    open: true,
    order: 1,
    slot: "right",
  },
  headerInset: "offset",
  detachable: true,
  Render: ContextExplorerSurface,
});

// Kernel session brief — THE ⓘ pane. AppHeader opens it into the right rail
// (presentation "inspector") whenever the inspect gesture goes unclaimed by
// an extension lane; there is no modal and no other destination.
registerPaneContribution({
  id: "session_brief",
  kind: "native",
  title: "Brief",
  Icon: Info,
  headerInset: "offset",
  // Rail-anchored: never detachable, never floating (Operator). openSurface
  // passes detachable:false — the conformance gate requires them to match.
  detachable: false,
  Render: egregoreChatEnabled ? EgregoreBriefSurface : WorkspaceLanding,
});

registerPaneContribution({
  id: "extensions",
  kind: "native",
  title: "Plugins",
  Icon: Puzzle,
  defaultPane: {
    kind: "extensions",
    slot: "main",
  },
  headerInset: "offset",
  Render: ExtensionsPane,
});

// The old Egregore agent library (Agents, Profiles, Scaffolds) is hidden in
// installed releases behind the same one build switch as the native chat.
if (egregoreChatEnabled) {
  registerPaneContribution({
    id: "agents",
    kind: "native",
    title: "Agents",
    Icon: Bot,
    defaultPane: {
      kind: "agents",
      slot: "main",
    },
    headerInset: "offset",
    Render: AgentsPane,
  });

  registerPaneContribution({
    id: "profiles",
    kind: "native",
    title: "Profiles",
    Icon: Network,
    defaultPane: {
      kind: "profiles",
      slot: "main",
    },
    headerInset: "offset",
    Render: ProfilesPane,
  });

  registerPaneContribution({
    id: "scaffolds",
    kind: "native",
    title: "Scaffolds",
    Icon: Wrench,
    defaultPane: {
      kind: "scaffolds",
      slot: "main",
    },
    headerInset: "offset",
    Render: ScaffoldsPane,
  });
}

registerPaneContribution({
  id: "settings",
  kind: "native",
  title: "Settings",
  Icon: Settings,
  defaultPane: {
    kind: "settings",
    slot: "main",
  },
  headerInset: "offset",
  detachable: true,
  Render: SettingsPane,
});

registerPaneContribution({
  id: "settings_nav",
  kind: "native",
  title: "Settings",
  Icon: Settings,
  defaultPane: {
    kind: "settings",
    slot: "left",
  },
  Render: SettingsNavPane,
});

registerPaneContribution({
  id: "internal_notes",
  kind: "native",
  title: "Notes",
  Icon: NotebookText,
  defaultPane: {
    id: "pane-internal-notes",
    kind: "scaffolds",
    open: true,
    order: 2,
    slot: "right",
  },
  headerInset: "offset",
  detachable: true,
  Render: InternalNotesSurface,
});

registerPaneContribution({
  id: "shell",
  kind: "native",
  title: "Shell",
  Icon: SquareTerminal,
  defaultPane: {
    active: true,
    kind: "shell",
    open: true,
    pinned: true,
    slot: "bottom",
  },
  headerInset: "offset",
  detachable: true,
  Render: ShellSurface,
});

registerPaneContribution({
  id: "task_list",
  kind: "native",
  title: "Tasks",
  Icon: ListTodo,
  headerInset: "offset",
  Render: TaskListSurface,
});

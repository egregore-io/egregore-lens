// Pane contribution registry — native Lens panes and scaffold UI counterparts
// (one per egregore scaffold name). Importing this module has the side effect
// of registering everything; App imports it once at boot.

import {
  FileDiff,
  FileJson2,
  FolderTree,
  Folder,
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
import { registerPaneContribution } from "@/ui/workbench/protocol";
import { ChatSurface } from "@/ui/features/chat/ChatSurface";
import { AuxLaneSurface } from "@/ui/features/chat/AuxLaneSurface";
import { ChatHeaderRightControls } from "@/ui/workbench/chrome/header/HeaderModelControls";
import { NewPanePicker } from "@/ui/workbench/surfaces/NewPanePicker";
import { registerNativePanePickerContributions } from "@/ui/workbench/surfaces/nativePanePickerContributions";
import { ProjectsRail } from "@/ui/features/projects";
import { ExplorerSurface } from "@/ui/features/explorer/ExplorerSurface";
import { ContextExplorerSurface } from "@/ui/features/context-explorer";
import { LogsDockSurface } from "@/ui/features/logs/LogsDockSurface";
import {
  AgentsPane,
  ExtensionsPane,
  ProfilesPane,
  ScaffoldsPane,
  SettingsNavPane,
  SettingsPane,
} from "@/ui/features/app-pages";
import { registerNativeSettingsContributions } from "@/ui/features/app-pages/settings/nativeSettingsContributions";
import { EgregoreBriefSurface } from "@/ui/features/sessionBrief";
import { Info } from "lucide-react";
import { FileManagerSurface } from "./file_manager/FileManagerSurface";
import { InternalNotesSurface } from "./internal_notes/InternalNotesSurface";
import { ShellSurface } from "./shell/ShellSurface";
import { TaskListSurface } from "./task_list/TaskListSurface";
import { registerTerminalPane } from "@/ui/terminal/register";
import { registerBrowserPane } from "@/ui/features/browser/register";

registerNativePanePickerContributions();
registerNativeSettingsContributions();
registerTerminalPane();
registerBrowserPane();

// Native panes.
registerPaneContribution({
  id: "chat",
  kind: "native",
  title: "Chat",
  Icon: MessagesSquare,
  defaultPane: {
    active: true,
    kind: "chat",
    open: true,
    pinned: true,
    slot: "main",
  },
  headerInset: "under",
  detachable: true,
  HeaderRightControls: ChatHeaderRightControls,
  Render: ChatSurface,
});

registerPaneContribution({
  id: "aux_lane",
  kind: "native",
  title: "Auxiliary",
  Icon: Bot,
  defaultPane: {
    active: true,
    kind: "auxiliary",
    open: true,
    pinned: false,
    slot: "right",
  },
  detachable: true,
  Render: AuxLaneSurface,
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

registerPaneContribution({
  id: "explorer",
  kind: "native",
  title: "Explorer",
  Icon: FileDiff,
  defaultPane: {
    active: true,
    kind: "explorer",
    open: true,
    order: 0,
    pinned: true,
    slot: "right",
  },
  detachable: true,
  Render: ExplorerSurface,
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
  // Rail-anchored: never detachable, never floating (Earl). openSurface
  // passes detachable:false — the conformance gate requires them to match.
  detachable: false,
  Render: EgregoreBriefSurface,
});

registerPaneContribution({
  id: "extensions",
  kind: "native",
  title: "Extensions",
  Icon: Puzzle,
  defaultPane: {
    kind: "extensions",
    slot: "main",
  },
  headerInset: "offset",
  Render: ExtensionsPane,
});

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

// Native panes that READ egregore scaffold data (pane contribution id matches
// the scaffold name). A scaffold is pure data these surfaces subscribe to via
// useScaffoldState / useScaffoldPort — never a prerequisite for the pane to
// mount. With no session bound yet, each renders its own empty state.
registerPaneContribution({
  id: "file_manager",
  kind: "native",
  title: "Files",
  Icon: Folder,
  detachable: true,
  Render: FileManagerSurface,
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
  detachable: true,
  Render: ShellSurface,
});

registerPaneContribution({
  id: "task_list",
  kind: "native",
  title: "Tasks",
  Icon: ListTodo,
  Render: TaskListSurface,
});

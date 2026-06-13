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
  SquareTerminal,
  Wrench,
  Plus,
} from "lucide-react";
import {
  registerPaneContribution,
  type SurfaceAssociation,
} from "@/ui/workbench/protocol";
import { ChatSurface } from "@/ui/features/chat/ChatSurface";
import { AuxLaneSurface } from "@/ui/features/chat/AuxLaneSurface";
import { ChatHeaderRightControls } from "@/ui/workbench/chrome/header/HeaderModelControls";
import { NewPanePicker } from "@/ui/workbench/surfaces/NewPanePicker";
import { ProjectsRail } from "@/ui/features/projects";
import { ExplorerSurface } from "@/ui/features/explorer/ExplorerSurface";
import { ContextExplorerSurface } from "@/ui/features/context-explorer";
import {
  AgentsPane,
  ExtensionsPane,
  ProfilesPane,
  ScaffoldsPane,
  SettingsNavPane,
  SettingsPane,
} from "@/ui/features/app-pages";
import { FileManagerSurface } from "./file_manager/FileManagerSurface";
import { InternalNotesSurface } from "./internal_notes/InternalNotesSurface";
import { ShellSurface } from "./shell/ShellSurface";
import { TaskListSurface } from "./task_list/TaskListSurface";

function scaffoldAssociation(
  scaffoldKey: string,
  direction: Extract<SurfaceAssociation, { type: "scaffold" }>["direction"] =
    "bidirectional",
): SurfaceAssociation {
  return {
    type: "scaffold",
    scaffoldKey,
    role: direction === "state"
      ? "projector"
      : direction === "control"
        ? "controller"
        : "context",
    direction,
  };
}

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
  associations: [scaffoldAssociation("file_manager")],
  defaultPane: {
    active: true,
    kind: "explorer",
    open: true,
    order: 0,
    pinned: true,
    slot: "right",
  },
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
  Render: NewPanePicker,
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
  Render: ContextExplorerSurface,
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

// Scaffold UI counterparts. Pane contribution id matches egregore scaffold name.
registerPaneContribution({
  id: "file_manager",
  kind: "scaffold",
  title: "Files",
  Icon: Folder,
  dualUse: true,
  associations: [scaffoldAssociation("file_manager")],
  Render: FileManagerSurface,
});

registerPaneContribution({
  id: "internal_notes",
  kind: "scaffold",
  title: "Notes",
  Icon: NotebookText,
  associations: [scaffoldAssociation("internal_notes")],
  defaultPane: {
    id: "pane-internal-notes",
    open: true,
    order: 2,
    slot: "right",
  },
  Render: InternalNotesSurface,
});

registerPaneContribution({
  id: "shell",
  kind: "scaffold",
  title: "Shell",
  Icon: SquareTerminal,
  dualUse: true,
  associations: [scaffoldAssociation("shell")],
  defaultPane: {
    active: true,
    kind: "shell",
    open: true,
    pinned: true,
    slot: "bottom",
  },
  Render: ShellSurface,
});

registerPaneContribution({
  id: "task_list",
  kind: "scaffold",
  title: "Tasks",
  Icon: ListTodo,
  associations: [scaffoldAssociation("task_list")],
  Render: TaskListSurface,
});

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
  SquareCheckBig,
  MessagesSquare,
  NotebookText,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import { registerPaneContribution } from "@/workbench/protocol";
import { ChatSurface } from "@/features/chat/ChatSurface";
import { ProjectsRail } from "@/features/projects";
import { ExplorerSurface } from "@/features/explorer/ExplorerSurface";
import { ContextExplorerSurface } from "@/features/context-explorer";
import {
  AgentsPane,
  ExtensionsPane,
  ProfilesPane,
  ScaffoldsPane,
  SettingsPane,
} from "@/features/app-pages";
import { FileManagerSurface } from "./file_manager/FileManagerSurface";
import { InternalNotesSurface } from "./internal_notes/InternalNotesSurface";
import { ShellSurface } from "./shell/ShellSurface";
import { TaskListSurface } from "./task_list/TaskListSurface";
import { ActionBoardDetailSurface } from "@/extensions/action-board/ActionBoardSurface";

// Native panes.
registerPaneContribution({
  id: "chat",
  kind: "native",
  title: "Chat",
  Icon: MessagesSquare,
  Render: ChatSurface,
});

registerPaneContribution({
  id: "projects",
  kind: "native",
  title: "Projects",
  Icon: FolderTree,
  Render: ProjectsRail,
});

registerPaneContribution({
  id: "explorer",
  kind: "native",
  title: "Explorer",
  Icon: FileDiff,
  Render: ExplorerSurface,
});

registerPaneContribution({
  id: "context_explorer",
  kind: "native",
  title: "Context",
  Icon: FileJson2,
  Render: ContextExplorerSurface,
});

registerPaneContribution({
  id: "action_board_detail",
  kind: "native",
  title: "Action",
  Icon: SquareCheckBig,
  Render: ActionBoardDetailSurface,
});

registerPaneContribution({
  id: "extensions",
  kind: "native",
  title: "Extensions",
  Icon: Puzzle,
  Render: ExtensionsPane,
});

registerPaneContribution({
  id: "agents",
  kind: "native",
  title: "Agents",
  Icon: Bot,
  Render: AgentsPane,
});

registerPaneContribution({
  id: "profiles",
  kind: "native",
  title: "Profiles",
  Icon: Network,
  Render: ProfilesPane,
});

registerPaneContribution({
  id: "scaffolds",
  kind: "native",
  title: "Scaffolds",
  Icon: Wrench,
  Render: ScaffoldsPane,
});

registerPaneContribution({
  id: "settings",
  kind: "native",
  title: "Settings",
  Icon: Settings,
  Render: SettingsPane,
});

// Scaffold UI counterparts. Pane contribution id matches egregore scaffold name.
registerPaneContribution({
  id: "file_manager",
  kind: "scaffold",
  title: "Files",
  Icon: Folder,
  dualUse: true,
  Render: FileManagerSurface,
});

registerPaneContribution({
  id: "internal_notes",
  kind: "scaffold",
  title: "Notes",
  Icon: NotebookText,
  Render: InternalNotesSurface,
});

registerPaneContribution({
  id: "shell",
  kind: "scaffold",
  title: "Shell",
  Icon: SquareTerminal,
  dualUse: true,
  Render: ShellSurface,
});

registerPaneContribution({
  id: "task_list",
  kind: "scaffold",
  title: "Tasks",
  Icon: ListTodo,
  Render: TaskListSurface,
});

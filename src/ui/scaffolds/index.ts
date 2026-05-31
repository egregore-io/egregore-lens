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
} from "lucide-react";
import { registerPaneContribution } from "@/ui/workbench/protocol";
import { ChatSurface } from "@/ui/features/chat/ChatSurface";
import { ProjectsRail } from "@/ui/features/projects";
import { ExplorerSurface } from "@/ui/features/explorer/ExplorerSurface";
import { ContextExplorerSurface } from "@/ui/features/context-explorer";
import {
  AgentsPane,
  ExtensionsPane,
  ProfilesPane,
  ScaffoldsPane,
  SettingsPane,
} from "@/ui/features/app-pages";
import { FileManagerSurface } from "./file_manager/FileManagerSurface";
import { InternalNotesSurface } from "./internal_notes/InternalNotesSurface";
import { ShellSurface } from "./shell/ShellSurface";
import { TaskListSurface } from "./task_list/TaskListSurface";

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

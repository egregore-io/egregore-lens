// Surface registry — primary surfaces (Lens-shell concerns) and scaffold
// UI counterparts (one per egregore scaffold name). Importing this module
// has the side effect of registering everything; App imports it once at
// boot.

import {
  FileDiff,
  FileJson2,
  FolderTree,
  Folder,
  ListTodo,
  SquareCheckBig,
  MessagesSquare,
  NotebookText,
  SquareTerminal,
} from "lucide-react";
import { registerSurface } from "@/workbench/protocol";
import { ChatSurface } from "@/features/chat/ChatSurface";
import { ProjectsRail } from "@/surfaces/projects/ProjectsRail";
import { ExplorerSurface } from "@/features/explorer/ExplorerSurface";
import { ContextExplorerSurface } from "@/surfaces/context/ContextExplorerSurface";
import { FileManagerSurface } from "./file_manager/FileManagerSurface";
import { InternalNotesSurface } from "./internal_notes/InternalNotesSurface";
import { ShellSurface } from "./shell/ShellSurface";
import { TaskListSurface } from "./task_list/TaskListSurface";
import { ActionBoardDetailSurface } from "@/extensions/action-board/ActionBoardSurface";

// Primary surfaces.
registerSurface({
  id: "chat",
  kind: "primary",
  title: "Chat",
  Icon: MessagesSquare,
  Render: ChatSurface,
});

registerSurface({
  id: "projects",
  kind: "primary",
  title: "Projects",
  Icon: FolderTree,
  Render: ProjectsRail,
});

registerSurface({
  id: "explorer",
  kind: "primary",
  title: "Explorer",
  Icon: FileDiff,
  Render: ExplorerSurface,
});

registerSurface({
  id: "context_explorer",
  kind: "primary",
  title: "Context",
  Icon: FileJson2,
  Render: ContextExplorerSurface,
});

registerSurface({
  id: "action_board_detail",
  kind: "primary",
  title: "Action",
  Icon: SquareCheckBig,
  Render: ActionBoardDetailSurface,
});

// Scaffold UI counterparts. Surface id matches egregore scaffold name.
registerSurface({
  id: "file_manager",
  kind: "scaffold",
  title: "Files",
  Icon: Folder,
  dualUse: true,
  Render: FileManagerSurface,
});

registerSurface({
  id: "internal_notes",
  kind: "scaffold",
  title: "Notes",
  Icon: NotebookText,
  Render: InternalNotesSurface,
});

registerSurface({
  id: "shell",
  kind: "scaffold",
  title: "Shell",
  Icon: SquareTerminal,
  dualUse: true,
  Render: ShellSurface,
});

registerSurface({
  id: "task_list",
  kind: "scaffold",
  title: "Tasks",
  Icon: ListTodo,
  Render: TaskListSurface,
});

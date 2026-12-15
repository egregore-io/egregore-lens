import { PROJECTS_CENTER_TITLE } from "./projectsDashboardNavigation";
import { FolderKanban } from "lucide-react";
import type { ExtensionHost, ExtensionMeta } from "@/ports";
import { ProjectDocumentSurface } from "../project-wiki/ProjectDocumentSurface";
import { ProjectWikiSurface } from "../project-wiki/ProjectWikiSurface";
import { ProjectCodingFilesSurface } from "./ProjectCodingFilesSurface";
import { ProjectCodingPanelsSurface } from "./ProjectCodingPanelsSurface";
import { ProjectCodingHeaderControls, ProjectCodingSurface } from "./ProjectCodingSurface";
import { registerProjectDashboardWidgets } from "./ProjectDashboardWidgets";
import { ProjectsHomeItemSurface } from "./ProjectsHomeItem";
import { ProjectsDashboardSurface } from "./ProjectsDashboardSurface";
import { registerOverviewDecisionOverlay } from "./OverviewActionables";

import { registerPageComments } from "../project-wiki/pageComments";
import { registerPageHistoryDoor } from "../project-wiki/pageSlots";
import { PageHistoryDoor } from "../project-wiki/PageHistory";
import { registerPageComponents } from "../project-wiki/components/builtinComponents";

export const PROJECTS_EXTENSION_META: ExtensionMeta = {
  id: "lens.projects",
  name: "Projects",
  description:
    "The Projects list and each project's Control Center: its nerve center, active work, sessions and folders.",
  status: "installed",
  Icon: FolderKanban,
};

export function registerProjectsExtension(host: ExtensionHost): void {
  registerOverviewDecisionOverlay();
  registerPageComments();
  registerPageHistoryDoor(PageHistoryDoor);
  registerPageComponents();
  registerProjectDashboardWidgets(host);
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
}

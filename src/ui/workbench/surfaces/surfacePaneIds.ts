import type { PaneKind, SurfaceKind } from "@/ui/workbench/protocol";

export const SURFACE_TO_PANE_KIND: Record<SurfaceKind, PaneKind> = {
  chat: "chat",
  explorer: "explorer",
  context: "context",
  shell: "shell",
  events: "events",
  "token-timeline": "events",
  "tool-detail": "tool-detail",
  settings: "settings",
  extension: "extension",
  picker: "picker",
};

export const SURFACE_TO_PANE_CONTRIBUTION: Record<SurfaceKind, string> = {
  chat: "chat",
  explorer: "explorer",
  context: "context_explorer",
  shell: "shell",
  events: "internal_notes",
  "token-timeline": "internal_notes",
  "tool-detail": "file_manager",
  settings: "settings",
  extension: "extension",
  picker: "new_pane",
};

export function paneContributionIdForSurfaceKind(kind: SurfaceKind): string {
  return SURFACE_TO_PANE_CONTRIBUTION[kind];
}

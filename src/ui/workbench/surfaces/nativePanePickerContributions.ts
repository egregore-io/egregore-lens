import {
  listPanePickerContributions,
  registerPanePickerContribution,
  unregisterPanePickerContributionsByOwner,
} from "@/ui/workbench/protocol/panePickerContribution";
import { PAGES_SURFACE_ID, PAGES_SURFACE_TITLE } from "@/ui/features/pages/pagesSurface";

export function registerNativePanePickerContributions(): void {
  if (nativePanePickerContributionsRegistered()) return;

  registerPanePickerContribution({
    id: "core.pages",
    owner: "core",
    title: PAGES_SURFACE_TITLE,
    description: "Open paths and URLs",
    icon: "FileDiff",
    category: "core",
    open: {
      surfaceId: PAGES_SURFACE_ID,
      contextScopeBinding: { source: "active" },
      defaultRegion: "right",
      defaultPlacement: "tab",
    },
  });

  registerPanePickerContribution({
    id: "core.terminal",
    owner: "core",
    title: "Terminal",
    description: "Start an interactive shell",
    icon: "SquareTerminal",
    category: "core",
    open: {
      surfaceId: "shell",
      contextScopeBinding: { source: "active" },
    },
  });

  registerPanePickerContribution({
    id: "core.side-chat",
    owner: "core",
    title: "Side chat",
    description: "Start a side conversation",
    icon: "MessageSquarePlus",
    category: "core",
    open: { surfaceId: "chat" },
  });

  registerPanePickerContribution({
    id: "core.notes",
    owner: "core",
    title: "Notes",
    description: "Open the session notes",
    icon: "NotebookPen",
    category: "core",
    open: {
      surfaceId: "events",
      contextScopeBinding: { source: "active" },
    },
  });

  registerPanePickerContribution({
    id: "core.logs",
    owner: "core",
    title: "Logs",
    description: "Inspect Lens logs",
    icon: "ScrollText",
    category: "core",
    open: { surfaceId: "logs" },
  });
}

export function resetNativePanePickerContributionsForTest(): void {
  unregisterPanePickerContributionsByOwner("core");
}

export function nativePanePickerContributionsRegistered(): boolean {
  return listPanePickerContributions().some((entry) =>
    entry.id.startsWith("core."),
  );
}

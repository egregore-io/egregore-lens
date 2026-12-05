import {
  listPanePickerContributions,
  registerPanePickerContribution,
  unregisterPanePickerContributionsByOwner,
} from "@/ui/workbench/protocol/panePickerContribution";
import { EDITOR_SURFACE_TITLE, FILES_SURFACE_ID, FILES_SURFACE_TITLE } from "@/ui/features/files/filesSurface";
import { BROWSER_SURFACE_ID, BROWSER_SURFACE_TITLE } from "@/ui/features/browser/browserSurface";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "@/ui/terminal/provider/electronTerminalProvider";

export function registerNativePanePickerContributions(): void {
  if (nativePanePickerContributionsRegistered()) return;

  registerPanePickerContribution({
    id: "core.files",
    owner: "core",
    title: FILES_SURFACE_TITLE,
    description: "Browse files and linked project folders",
    icon: "FileDiff",
    category: "core",
    open: {
      surfaceId: FILES_SURFACE_ID,
      contextScopeBinding: { source: "active" },
      defaultRegion: "right",
      defaultPlacement: "tab",
    },
  });

  registerPanePickerContribution({
    id: "core.editor",
    owner: "core",
    title: EDITOR_SURFACE_TITLE,
    description: "Edit files in this rail",
    icon: "FilePenLine",
    category: "core",
    open: {
      surfaceId: FILES_SURFACE_ID,
      contextScopeBinding: { source: "active" },
      defaultRegion: "right",
      defaultPlacement: "tab",
    },
  });

  registerPanePickerContribution({
    id: "core.editor-center",
    owner: "core",
    title: "Editor in center",
    description: "Edit files in the main area",
    icon: "FilePenLine",
    category: "core",
    open: {
      surfaceId: FILES_SURFACE_ID,
      contextScopeBinding: { source: "active" },
      defaultRegion: "main",
      defaultPlacement: "tab",
    },
  });

  registerPanePickerContribution({
    id: "core.browser",
    owner: "core",
    title: BROWSER_SURFACE_TITLE,
    description: "Open websites and live previews",
    icon: "Globe",
    category: "core",
    open: {
      surfaceId: BROWSER_SURFACE_ID,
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
      surfaceId: "terminal",
      defaultRegion: "right",
      defaultPlacement: "tab",
      terminalBinding: {
        endpoint: {
          endpointId: "local-shell",
          providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
          resizePty: true,
          title: "Terminal",
          writable: true,
        },
      },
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

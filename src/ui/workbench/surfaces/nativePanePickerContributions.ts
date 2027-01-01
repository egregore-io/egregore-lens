import {
  listPanePickerContributions,
  registerPanePickerContribution,
  unregisterPanePickerContributionsByOwner,
} from "@/ui/workbench/protocol/panePickerContribution";
import { FILES_SURFACE_ID, FILES_SURFACE_TITLE } from "@/ui/features/files/filesSurface";
import { BROWSER_SURFACE_ID, BROWSER_SURFACE_TITLE } from "@/ui/features/browser/browserSurface";
import { MOCKUPS_SURFACE_ID, MOCKUPS_SURFACE_TITLE } from "@/ui/features/mockups/mockupsSurface";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "@/ui/terminal/provider/electronTerminalProvider";
import { egregoreChatEnabled } from "@/lib/buildFeatures";

export function registerNativePanePickerContributions(): void {
  if (nativePanePickerContributionsRegistered()) return;

  registerPanePickerContribution({
    id: "core.files",
    owner: "core",
    title: FILES_SURFACE_TITLE,
    description: "Browse and open files in this rail",
    icon: "FileDiff",
    category: "core",
    order: 30,
    drawing: "sheets",
    open: {
      surfaceId: FILES_SURFACE_ID,
      contextScopeBinding: { source: "active" },
      defaultRegion: "right",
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
    order: 40,
    drawing: "globe",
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
    order: 50,
    drawing: "steps",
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

  if (egregoreChatEnabled) {
    registerPanePickerContribution({
      id: "core.side-chat",
      owner: "core",
      title: "Side chat",
      description: "Start a side conversation",
      icon: "MessageSquarePlus",
      category: "core",
      order: 100,
      open: { surfaceId: "chat" },
    });
  }

  registerPanePickerContribution({
    id: "core.mockups",
    owner: "core",
    title: MOCKUPS_SURFACE_TITLE,
    description: "Look at the mock-ups of the project",
    icon: "LayoutTemplate",
    category: "core",
    order: 120,
    atFirst: false,
    drawing: "frames",
    open: { surfaceId: MOCKUPS_SURFACE_ID, defaultRegion: "right", defaultPlacement: "tab" },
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

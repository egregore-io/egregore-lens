import { useMemo } from "react";
import type {
  ExtensionRailContribution,
  ExtensionSurfaceContribution,
  RegisteredExtension,
  WindowPortSnapshot,
} from "@/ports";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import {
  listExtensionRailContributions,
  listExtensionSurfaces,
} from "@/stores/extensions";

type ExtensionSurfaceEntry = {
  extension: RegisteredExtension;
  surface: ExtensionSurfaceContribution;
};

type ExtensionRailEntry = {
  extension: RegisteredExtension;
  rail: ExtensionRailContribution;
};

export type ProjectRailExtensionState = {
  activeExtensionPane: WorkbenchPane | null;
  activeExtensionSurfaceKey: string | null;
  activeRailContribution: ExtensionRailEntry | null;
  extensionSurfaces: ExtensionSurfaceEntry[];
};

export function useProjectRailExtensionState(
  windows: WindowPortSnapshot,
): ProjectRailExtensionState {
  const extensionSurfaces = useMemo(() => listExtensionSurfaces(), []);
  const extensionRailContributions = useMemo(
    () => listExtensionRailContributions(),
    [],
  );
  const activeExtensionPane = useMemo(
    () => findActiveExtensionPane(windows),
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activeRailContribution = useMemo(
    () =>
      resolveActiveRailContribution(
        activeExtensionPane,
        extensionRailContributions,
      ),
    [activeExtensionPane, extensionRailContributions],
  );

  return {
    activeExtensionPane,
    activeExtensionSurfaceKey: activeExtensionPane?.id ?? null,
    activeRailContribution,
    extensionSurfaces,
  };
}

function findActiveExtensionPane(
  windows: WindowPortSnapshot,
): WorkbenchPane | null {
  const activePane = [
    ...Object.values(windows.slots).flat(),
    ...windows.floatingPanes,
  ].find(
    (pane) => pane.id === windows.activePaneId && pane.kind === "extension",
  );
  return activePane ?? null;
}

function resolveActiveRailContribution(
  activePane: WorkbenchPane | null,
  railContributions: ExtensionRailEntry[],
): ExtensionRailEntry | null {
  if (!activePane?.extensionId || !activePane.surfaceId) return null;
  return (
    railContributions.find(
      ({ extension, rail }) =>
        extension.id === activePane.extensionId &&
        rail.surfaceId === activePane.surfaceId,
    ) ?? null
  );
}

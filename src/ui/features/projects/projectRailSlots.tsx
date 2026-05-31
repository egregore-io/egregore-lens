import { useMemo, type ComponentType } from "react";
import type {
  ExtensionRailContribution,
  ExtensionRailProject,
  ExtensionSurfaceContribution,
  RegisteredExtension,
  WindowPortSnapshot,
} from "@/ports";
import type { PaneParams, WorkbenchPane } from "@/ui/workbench/protocol";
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

export type ProjectRailSlotRenderProps = {
  addProjectFolder: (project: ExtensionRailProject) => void;
  createProject: () => void;
  newChatInProject: (project: ExtensionRailProject | null) => void;
  openExtensionSurface: (
    extensionId: string,
    surfaceId: string,
    params?: PaneParams,
    placement?: Partial<Pick<WorkbenchPane, "slot" | "chrome" | "title">>,
  ) => string | null;
  projects: ExtensionRailProject[];
};

export type ProjectRailSlotContribution = {
  activePane: WorkbenchPane;
  id: string;
  label: string;
  ownerId: string;
  ownerKind: "extension";
  Render: ComponentType<ProjectRailSlotRenderProps>;
};

export type ProjectRailSlotState = {
  activeExtensionSurfaceKey: string | null;
  activeRailSlot: ProjectRailSlotContribution | null;
  extensionSurfaces: ExtensionSurfaceEntry[];
};

export function useProjectRailSlots(
  windows: WindowPortSnapshot,
): ProjectRailSlotState {
  const extensionSurfaces = useMemo(() => listExtensionSurfaces(), []);
  const extensionRailContributions = useMemo(
    () => listExtensionRailContributions(),
    [],
  );
  const activePane = useMemo(
    () => findActivePane(windows),
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activeRailSlot = useMemo(
    () => resolveActiveRailSlot(activePane, extensionRailContributions),
    [activePane, extensionRailContributions],
  );

  return {
    activeExtensionSurfaceKey:
      activePane?.kind === "extension" ? activePane.id : null,
    activeRailSlot,
    extensionSurfaces,
  };
}

function findActivePane(windows: WindowPortSnapshot): WorkbenchPane | null {
  const activePane = [
    ...Object.values(windows.slots).flat(),
    ...windows.floatingPanes,
  ].find((pane) => pane.id === windows.activePaneId);
  return activePane ?? null;
}

function resolveActiveRailSlot(
  activePane: WorkbenchPane | null,
  extensionRailContributions: ExtensionRailEntry[],
): ProjectRailSlotContribution | null {
  const extensionSlot = resolveExtensionRailSlot(
    activePane,
    extensionRailContributions,
  );
  return extensionSlot;
}

function resolveExtensionRailSlot(
  activePane: WorkbenchPane | null,
  railContributions: ExtensionRailEntry[],
): ProjectRailSlotContribution | null {
  if (
    activePane?.kind !== "extension" ||
    !activePane.extensionId ||
    !activePane.surfaceId
  ) {
    return null;
  }

  const match = railContributions.find(
    ({ extension, rail }) =>
      extension.id === activePane.extensionId &&
      rail.surfaceId === activePane.surfaceId,
  );
  if (!match) return null;

  const ExtensionRailRender = match.rail.Render;
  const slotId = `extension:${match.extension.id}:${match.rail.id}`;

  return {
    activePane,
    id: slotId,
    label: match.rail.label,
    ownerId: match.extension.id,
    ownerKind: "extension",
    Render(props) {
      return (
        <ExtensionRailRender
          activePane={activePane}
          addProjectFolder={props.addProjectFolder}
          contribution={match.rail}
          createProject={props.createProject}
          extension={match.extension}
          newChatInProject={props.newChatInProject}
          openSurface={(surfaceId, params = {}, placement) =>
            props.openExtensionSurface(
              match.extension.id,
              surfaceId,
              params,
              placement,
            )
          }
          projects={props.projects}
        />
      );
    },
  };
}

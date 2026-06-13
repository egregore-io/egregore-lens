import { useMemo, type ComponentType } from "react";
import type {
  ExtensionRailContribution,
  ExtensionRailProject,
  RegisteredExtension,
  WindowPortSnapshot,
} from "@/ports";
import {
  findActiveWorkbenchPane,
  type PaneParams,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import {
  listExtensionRailContributions,
  listExtensionSurfaces,
} from "@/stores/extensions";

export type ProjectRailSurfaceEntry = {
  Icon: ComponentType<{ className?: string }>;
  id: string;
  label: string;
  ownerId: string;
  ownerKind: string;
  surfaceId: string;
};

type ExtensionRailEntry = {
  extension: RegisteredExtension;
  rail: ExtensionRailContribution;
};

export type ProjectRailSlotRenderProps = {
  addProjectFolder: (project: ExtensionRailProject) => void;
  createProject: () => void;
  newChatInProject: (project: ExtensionRailProject | null) => void;
  openSurface: (
    ownerId: string,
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
  ownerKind: string;
  Render: ComponentType<ProjectRailSlotRenderProps>;
};

export type ProjectRailSlotState = {
  activeSurfaceKey: string | null;
  activeRailSlot: ProjectRailSlotContribution | null;
  surfaces: ProjectRailSurfaceEntry[];
};

export function useProjectRailSlots(
  windows: WindowPortSnapshot,
): ProjectRailSlotState {
  const surfaces = useMemo(() => collectProjectRailSurfaces(), []);
  const railContributions = useMemo(
    () => listExtensionRailContributions(),
    [],
  );
  const activePane = useMemo(
    () => findActivePane(windows),
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activeRailSlot = useMemo(
    () => resolveActiveRailSlot(activePane, railContributions),
    [activePane, railContributions],
  );

  return {
    activeSurfaceKey: surfaceKeyForActivePane(activePane, surfaces),
    activeRailSlot,
    surfaces,
  };
}

function findActivePane(windows: WindowPortSnapshot): WorkbenchPane | null {
  return findActiveWorkbenchPane(windows);
}

function resolveActiveRailSlot(
  activePane: WorkbenchPane | null,
  railContributions: ExtensionRailEntry[],
): ProjectRailSlotContribution | null {
  return resolveExtensionRailSlot(activePane, railContributions);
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
            props.openSurface(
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

function collectProjectRailSurfaces(): ProjectRailSurfaceEntry[] {
  return listExtensionSurfaces()
    .filter(({ surface }) => surface.listed !== false)
    .map(({ extension, surface }) => ({
      Icon: extension.Icon,
      id: `extension:${extension.id}:${surface.id}`,
      label: surface.label,
      ownerId: extension.id,
      ownerKind: "extension",
      surfaceId: surface.id,
    }));
}

function surfaceKeyForActivePane(
  activePane: WorkbenchPane | null,
  surfaces: ProjectRailSurfaceEntry[],
): string | null {
  if (!activePane) return null;
  return surfaces.some((surface) => surface.id === activePane.id)
    ? activePane.id
    : null;
}

import { useMemo, useSyncExternalStore, type ComponentType } from "react";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import type {
  ExtensionRailContribution,
  ExtensionRailProject,
  RegisteredExtension,
  WindowPortSnapshot,
} from "@/ports";
import {
  type ProjectCapability,
  type RailCapabilities,
  type RailContract,
} from "@/ui/workbench/contracts";
import {
  findActiveWorkbenchPane,
  type PaneParams,
  type SurfaceOpenInput,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import {
  listExtensionRailContributions,
  listExtensionSurfaces,
} from "@/stores/extensions";
import {
  registeredExtensionIsDisabled,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "@/stores/extensions/extensionHost";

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
  /** @deprecated Compatibility for pre-contract rails. Prefer
   * `contract.capabilities.project.addProjectFolder`. */
  addProjectFolder?: (project: ExtensionRailProject) => void;
  contract?: RailContract;
  /** @deprecated Prefer `contract.capabilities.project.createProject`. */
  createProject?: () => void;
  /** @deprecated Prefer `contract.capabilities.project.newChatInProject`. */
  newChatInProject?: (project: ExtensionRailProject | null) => void;
  /** @deprecated Prefer `contract.capabilities.layout.openSurface`. */
  openSurface?: (
    ownerId: string,
    surfaceId: string,
    params?: PaneParams,
    placement?: Partial<Pick<WorkbenchPane, "slot" | "chrome" | "title">>,
  ) => string | null;
  /** @deprecated Compatibility for pre-contract rails. Prefer
   * `contract.capabilities.project.projects`. */
  projects?: ExtensionRailProject[];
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
  layoutActiveSurface?: SurfaceInstance | null,
  layoutMainSurface?: SurfaceInstance | null,
): ProjectRailSlotState {
  const extensionsRevision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const surfaces = useMemo(
    () => collectProjectRailSurfaces(),
    [extensionsRevision],
  );
  const railContributions = useMemo(
    () => listExtensionRailContributions(),
    [extensionsRevision],
  );
  const focusedLayoutPane = useMemo(
    () => paneFromLayoutSurface(layoutActiveSurface ?? null),
    [layoutActiveSurface],
  );
  const mainLayoutPane = useMemo(
    () => paneFromLayoutSurface(layoutMainSurface ?? null),
    [layoutMainSurface],
  );
  const windowPane = useMemo(
    () => findActivePane(windows),
    [windows.activePaneId, windows.slots],
  );
  const activePane = focusedLayoutPane ?? mainLayoutPane ?? windowPane;
  const activeRailSlot = useMemo(
    () =>
      resolveActiveRailSlot(focusedLayoutPane, railContributions) ??
      resolveActiveRailSlot(mainLayoutPane, railContributions) ??
      resolveActiveRailSlot(windowPane, railContributions),
    [focusedLayoutPane, mainLayoutPane, windowPane, railContributions],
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

/** TILED extension surfaces live in the LAYOUT store, not the windows port —
 * the rail slot broke silently at the tiled cutover because this path only
 * ever saw windows panes. Synthesize the pane-shaped descriptor the resolver
 * needs from the layout's active surface. */
export function paneFromLayoutSurface(
  surface: SurfaceInstance | null,
): WorkbenchPane | null {
  if (
    !surface ||
    surface.kind !== "extension" ||
    !surface.extensionId ||
    !surface.extensionSurfaceId
  ) {
    return null;
  }
  return {
    id: `extension:${surface.extensionId}:${surface.extensionSurfaceId}`,
    kind: "extension",
    extensionId: surface.extensionId,
    surfaceId: surface.extensionSurfaceId,
    params: (surface.params ?? {}) as WorkbenchPane["params"],
    title: surface.title,
  } as WorkbenchPane;
}

function resolveActiveRailSlot(
  activePane: WorkbenchPane | null,
  railContributions: ExtensionRailEntry[],
): ProjectRailSlotContribution | null {
  return resolveExtensionRailSlot(activePane, railContributions);
}

export function resolveExtensionRailSlot(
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

  const forExtension = railContributions.filter(
    ({ extension, rail }) =>
      extension.id === activePane.extensionId &&
      !registeredExtensionIsDisabled(extension.id) &&
      rail.placement !== "section" &&
      rail.placement !== "footer" &&
      rail.placement !== "workspace",
  );
  // Exact surface match wins; a SINGLE-rail extension's section follows the
  // whole extension (nexus: channels/agents stay while a conversation is
  // active). Multi-rail extensions keep strict per-surface matching.
  const match =
    forExtension.find(({ rail }) => rail.surfaceId === activePane.surfaceId) ??
    (forExtension.length === 1 ? forExtension[0] : undefined);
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
      const contract = extensionRailContractForSlot(activePane, match, props);
      return (
        <ExtensionRailRender
          activePane={activePane}
          contribution={match.rail}
          contract={contract}
          extension={match.extension}
        />
      );
    },
  };
}

export function extensionRailContractForSlot(
  activePane: WorkbenchPane,
  match: ExtensionRailEntry,
  props: ProjectRailSlotRenderProps,
): RailContract {
  const base =
    props.contract ?? fallbackExtensionRailContract(activePane, match.rail);
  return {
    ...base,
    capabilities: extensionRailCapabilitiesForSlot(base, match, props),
  };
}

function extensionRailCapabilitiesForSlot(
  base: RailContract,
  match: ExtensionRailEntry,
  props: ProjectRailSlotRenderProps,
): RailCapabilities {
  return {
    ...base.capabilities,
    extension: {
      available: true,
      extensionId: match.extension.id,
      surfaceId: match.rail.surfaceId,
    },
    layout: extensionRailLayoutCapability(base, match, props),
    project: extensionRailProjectCapability(base, props),
  };
}

function extensionRailProjectCapability(
  base: RailContract,
  props: ProjectRailSlotRenderProps,
): RailCapabilities["project"] {
  const hasProjectInput =
    props.projects !== undefined ||
    props.addProjectFolder !== undefined ||
    props.createProject !== undefined ||
    props.newChatInProject !== undefined;
  if (!hasProjectInput) return base.capabilities.project;
  const project: ProjectCapability = {
    projects: props.projects ?? [],
    ...(props.addProjectFolder
      ? { addProjectFolder: props.addProjectFolder }
      : {}),
    ...(props.createProject ? { createProject: props.createProject } : {}),
    ...(props.newChatInProject
      ? { newChatInProject: props.newChatInProject }
      : {}),
  };
  return { available: true, ...project };
}

function extensionRailLayoutCapability(
  base: RailContract,
  match: ExtensionRailEntry,
  props: ProjectRailSlotRenderProps,
): RailCapabilities["layout"] {
  if (!props.openSurface) return base.capabilities.layout;
  return {
    available: true,
    openSurface(input) {
      return openExtensionRailSurface(match, props, input) ?? "";
    },
    updateSurfaceParams(surfaceId, params) {
      if (base.capabilities.layout.available) {
        base.capabilities.layout.updateSurfaceParams(surfaceId, params);
      }
    },
    focusSurface(surfaceId) {
      if (base.capabilities.layout.available) {
        base.capabilities.layout.focusSurface(surfaceId);
      }
    },
  };
}

function openExtensionRailSurface(
  match: ExtensionRailEntry,
  props: ProjectRailSlotRenderProps,
  input: SurfaceOpenInput,
): string | null {
  if (!props.openSurface || input.kind !== "extension") return null;
  const extensionId = input.extensionId ?? match.extension.id;
  const extensionSurfaceId =
    input.extensionSurfaceId ??
    extensionSurfaceIdFromSurfaceId(input.surfaceId) ??
    match.rail.surfaceId;
  const surface = match.extension.surfaces.find(
    (candidate) => candidate.id === extensionSurfaceId,
  );
  const slot = input.regionAffinity ?? surface?.preferredSlot ?? "main";
  const chrome = surface?.preferredChrome ?? chromeForSlot(slot);
  return props.openSurface(extensionId, extensionSurfaceId, input.params, {
    chrome,
    slot,
    title: input.title ?? surface?.label,
  });
}

function fallbackExtensionRailContract(
  activePane: WorkbenchPane,
  rail: ExtensionRailContribution,
): never {
  throw new Error(
    `conformanceGate: extension rail "${rail.id}" (surfaceId="${rail.surfaceId}") for pane "${activePane.id}" ` +
      `must provide a RailContract via props.contract. ` +
      `A non-conforming rail contribution will not load.`,
  );
}

function extensionSurfaceIdFromSurfaceId(surfaceId?: string): string | null {
  if (!surfaceId?.startsWith("extension:")) return surfaceId ?? null;
  const parts = surfaceId.split(":");
  return parts.length >= 3 ? parts[2] || null : null;
}

function chromeForSlot(
  slot: WorkbenchPane["slot"],
): WorkbenchPane["chrome"] {
  if (slot === "left") return "rail";
  if (slot === "right") return "inspector";
  if (slot === "bottom") return "dock";
  return "main";
}

/** Section-placement rail contributions render INLINE in the regular rail
 * (the prototype shape: base nav stays; the section slots in among the
 * rail's own sections). */
export function listInlineRailSections(): ExtensionRailEntry[] {
  return listExtensionRailContributions().filter(
    ({ extension, rail }) =>
      rail.placement === "section" && !registeredExtensionIsDisabled(extension.id),
  );
}

/** Footer-placement rail contributions fill the sticky rail footer seat
 * (e.g. CLI Manager's compact monochrome usage strip). When the owning plugin
 * is disabled or absent, this list is empty and the seat stays cleanly empty. */
export function listFooterRailSections(): ExtensionRailEntry[] {
  return listExtensionRailContributions().filter(
    ({ extension, rail }) =>
      rail.placement === "footer" && !registeredExtensionIsDisabled(extension.id),
  );
}

/** Workspace-placement rail contributions: blocks a plugin offers for the
 * Workspace. The person adds, moves and hides them like Lens's own sections. */
export function listWorkspaceRailBlocks(): ExtensionRailEntry[] {
  return listExtensionRailContributions().filter(
    ({ extension, rail }) =>
      rail.placement === "workspace" && !registeredExtensionIsDisabled(extension.id),
  );
}

function collectProjectRailSurfaces(): ProjectRailSurfaceEntry[] {
  return listExtensionSurfaces()
    .filter(
      ({ extension, surface }) =>
        surface.listed !== false && !registeredExtensionIsDisabled(extension.id),
    )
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

import type { WorkbenchLayoutState, RegionCapabilities, SurfaceInstance } from "@/ui/workbench/protocol/tiling";

const defaultRegionCaps: RegionCapabilities = {
  close: false,
  collapse: false,
  resize: false,
  tile: false,
};

/**
 * Minimal valid `WorkbenchLayoutState` with one main-region surface of the
 * given partial `SurfaceInstance`. Useful for testing cases where the surface
 * kind is unmodeled or otherwise does not map to a `ViewRef`.
 */
export function makeLayoutWithMainSurface(
  surfaceOverrides: Partial<SurfaceInstance> & { kind: SurfaceInstance["kind"] },
): WorkbenchLayoutState {
  const surfaceId = surfaceOverrides.id ?? "main-surface";
  const surfaceInstance: SurfaceInstance = {
    id: surfaceId,
    title: "Surface",
    closePolicy: "locked",
    regionAffinity: "main",
    ...surfaceOverrides,
  };
  return {
    schemaVersion: 2,
    activeRegionId: "main",
    activeSurfaceId: surfaceId,
    regions: {
      left: {
        id: "left",
        mode: "closed",
        capabilities: defaultRegionCaps,
        tree: null,
        activeSurfaceId: null,
        size: 0,
      },
      main: {
        id: "main",
        mode: "open",
        capabilities: defaultRegionCaps,
        tree: {
          id: "leaf-main",
          type: "leaf",
          surfaceId,
        },
        activeSurfaceId: surfaceId,
        size: 1,
      },
      right: {
        id: "right",
        mode: "closed",
        capabilities: defaultRegionCaps,
        tree: null,
        activeSurfaceId: null,
        size: 0,
      },
      bottom: {
        id: "bottom",
        mode: "closed",
        capabilities: defaultRegionCaps,
        tree: null,
        activeSurfaceId: null,
        size: 0,
      },
    },
    surfaces: {
      [surfaceId]: surfaceInstance,
    },
    floating: [],
    maximized: null,
  };
}

/**
 * Minimal valid `WorkbenchLayoutState` with one main-region chat surface.
 * Produces `{ kind: "session", sessionId }` when passed to `deriveViewState`
 * with `activeSessionId` set (no takeover, no activePage).
 */
export function makeLayoutWithMainChat(): WorkbenchLayoutState {
  const surfaceId = "chat-main";
  return {
    schemaVersion: 2,
    activeRegionId: "main",
    activeSurfaceId: surfaceId,
    regions: {
      left: {
        id: "left",
        mode: "closed",
        capabilities: defaultRegionCaps,
        tree: null,
        activeSurfaceId: null,
        size: 0,
      },
      main: {
        id: "main",
        mode: "open",
        capabilities: defaultRegionCaps,
        tree: {
          id: "leaf-main",
          type: "leaf",
          surfaceId,
        },
        activeSurfaceId: surfaceId,
        size: 1,
      },
      right: {
        id: "right",
        mode: "closed",
        capabilities: defaultRegionCaps,
        tree: null,
        activeSurfaceId: null,
        size: 0,
      },
      bottom: {
        id: "bottom",
        mode: "closed",
        capabilities: defaultRegionCaps,
        tree: null,
        activeSurfaceId: null,
        size: 0,
      },
    },
    surfaces: {
      [surfaceId]: {
        id: surfaceId,
        kind: "chat",
        title: "Chat",
        closePolicy: "locked",
        regionAffinity: "main",
      },
    },
    floating: [],
    maximized: null,
  };
}

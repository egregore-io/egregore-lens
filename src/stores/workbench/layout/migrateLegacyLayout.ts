import {
  createIdFactory,
  defaultClosePolicy,
  defaultRegionLayout,
  ensureMainInvariant,
  type IdFactory,
  type RegionId,
  type RegionLayout,
  type SurfaceInstance,
  type SurfaceKind,
  type TileDirection,
  type TileLeaf,
  type TileNode,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";

// ---------------------------------------------------------------------------
// One-way migration from the legacy WindowPort slot-array state into the v2
// surface tiling layout. We read the old shape and PRODUCE new state; we never
// mutate the old persisted key. See 03-layout-port.md "Migration From Existing
// State".
// ---------------------------------------------------------------------------

export type LegacyPaneLike = {
  id: string;
  slot: RegionId;
  kind: string;
  title?: string;
  sessionId?: string;
  extensionId?: string;
  params?: Record<string, unknown>;
};

export type LegacyLayoutInput = {
  slots: Partial<Record<RegionId, LegacyPaneLike[]>>;
  activePaneId?: string | null;
};

function mapKind(kind: string): SurfaceKind | null {
  switch (kind) {
    case "chat":
      return "chat";
    case "explorer":
      return "explorer";
    case "context":
      return "context";
    case "shell":
      return "shell";
    case "events":
      return "events";
    case "token-timeline":
      return "token-timeline";
    case "tool-detail":
      return "tool-detail";
    case "settings":
      return "settings";
    case "extension":
    case "extensions":
      return "extension";
    default:
      // rail/navigation kinds (agents, projects, sessions, scaffolds, profiles,
      // workflow) have no tile surface in the first pass.
      return null;
  }
}

/** Fold an ordered list of leaves into a chained binary split tree. */
function buildTree(
  leafNodes: TileLeaf[],
  direction: TileDirection,
  ids: IdFactory,
): TileNode | null {
  if (leafNodes.length === 0) return null;
  if (leafNodes.length === 1) return leafNodes[0];
  const [head, ...rest] = leafNodes;
  const tail = buildTree(rest, direction, ids) as TileNode;
  return {
    id: ids("split"),
    type: "split",
    direction,
    children: [head, tail],
    sizes: [0.5, 0.5],
  };
}

function regionSurfaces(
  panes: LegacyPaneLike[],
  region: RegionId,
  ids: IdFactory,
): { leaves: TileLeaf[]; surfaces: SurfaceInstance[]; firstChatId: string | null } {
  const out: TileLeaf[] = [];
  const surfaces: SurfaceInstance[] = [];
  let firstChatId: string | null = null;
  let seenChat = false;
  for (const pane of panes) {
    const kind = mapKind(pane.kind);
    if (!kind) continue;
    const isRootMain = region === "main" && kind === "chat" && !seenChat;
    if (kind === "chat") {
      seenChat = true;
      if (isRootMain) firstChatId = "";
    }
    const surface: SurfaceInstance = {
      id: ids("surface"),
      kind,
      title: pane.title ?? kind,
      closePolicy: defaultClosePolicy(region, isRootMain),
      regionAffinity: region,
      ...(pane.sessionId !== undefined ? { sessionId: pane.sessionId } : {}),
      ...(pane.extensionId !== undefined ? { extensionId: pane.extensionId } : {}),
      ...(pane.params !== undefined ? { params: pane.params } : {}),
    };
    if (isRootMain) firstChatId = surface.id;
    surfaces.push(surface);
    out.push({ id: ids("leaf"), type: "leaf", surfaceId: surface.id });
  }
  return { leaves: out, surfaces, firstChatId };
}

function buildRegion(
  regionId: RegionId,
  panes: LegacyPaneLike[],
  ids: IdFactory,
  surfacesOut: Record<string, SurfaceInstance>,
): RegionLayout {
  const direction: TileDirection = regionId === "right" ? "column" : "row";
  const built = regionSurfaces(panes, regionId, ids);
  for (const surface of built.surfaces) surfacesOut[surface.id] = surface;
  const tree =
    regionId === "right"
      ? buildRightRegionTree(built.leaves, built.surfaces, ids)
      : buildTree(built.leaves, direction, ids);
  const base = defaultRegionLayout(regionId);
  if (regionId === "left") {
    // left stays a rail without a tile tree in the first pass
    return { ...base, mode: "open" };
  }
  if (!tree) return base; // closed by default when no panes mapped
  return {
    ...base,
    mode: "open",
    tree,
    activeSurfaceId: built.leaves[0]?.surfaceId ?? null,
  };
}

function buildRightRegionTree(
  leaves: TileLeaf[],
  surfaces: SurfaceInstance[],
  ids: IdFactory,
): TileNode | null {
  if (leaves.length === 2) {
    const surfaceById = new Map(surfaces.map((surface) => [surface.id, surface]));
    const kinds = leaves.map((leaf) => surfaceById.get(leaf.surfaceId)?.kind).sort();
    if (kinds[0] === "context" && kinds[1] === "explorer") {
      return {
        ...leaves[0],
        tabSurfaceIds: leaves.map((leaf) => leaf.surfaceId),
      };
    }
  }
  return buildTree(leaves, "column", ids);
}

export function migrateLegacyLayout(
  legacy: LegacyLayoutInput,
  idFactory?: IdFactory,
): WorkbenchLayoutState {
  const ids = idFactory ?? createIdFactory();
  const surfaces: Record<string, SurfaceInstance> = {};
  const slots = legacy.slots ?? {};

  const regions: Record<RegionId, RegionLayout> = {
    left: buildRegion("left", slots.left ?? [], ids, surfaces),
    main: buildRegion("main", slots.main ?? [], ids, surfaces),
    right: buildRegion("right", slots.right ?? [], ids, surfaces),
    bottom: buildRegion("bottom", slots.bottom ?? [], ids, surfaces),
  };

  const mainActive = regions.main.activeSurfaceId;
  let state: WorkbenchLayoutState = {
    schemaVersion: 2,
    activeRegionId: "main",
    activeSurfaceId: mainActive ?? "",
    regions,
    surfaces,
    floating: [],
    maximized: null,
  };

  // Guarantee the main invariant even if legacy main had no chat (or was empty).
  state = ensureMainInvariant(state, ids);
  if (!state.surfaces[state.activeSurfaceId]) {
    const fallback = regions.main.activeSurfaceId ?? state.regions.main.activeSurfaceId;
    if (fallback) state = { ...state, activeSurfaceId: fallback };
  }
  return state;
}

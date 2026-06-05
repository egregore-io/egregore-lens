import {
  surfaceIdsInTree,
  type RegionId,
  type RegionLayout,
  type SurfaceInstance,
  type TileNode,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";

// ---------------------------------------------------------------------------
// Persistence for the surface tiling layout. We persist ONLY structural shape:
// region modes/sizes, tile tree ids + ratios, surface instances, active ids,
// and the maximize restore snapshot. Never stream text, file content, tool
// output, measured DOM sizes, or provider state.
//
// New schema key; we never overwrite the old workbench-window key. Migration is
// one-way. See docs/plans/surface-tiling-multiplexer/03-layout-port.md.
// ---------------------------------------------------------------------------

export const TILING_LAYOUT_STORAGE_KEY = "egregore-lens.surface-tiling-layout.v1";

const REGION_IDS: readonly RegionId[] = ["left", "main", "right", "bottom"];
const DEFAULT_RIGHT_SPLIT_SIZES = [0.6, 0.4] as const;

export function serializeLayout(state: WorkbenchLayoutState): string {
  // The state type is already structural-only; stringify directly.
  return JSON.stringify(state);
}

function isTileNode(value: unknown): value is TileNode {
  if (!value || typeof value !== "object") return false;
  const node = value as { type?: unknown };
  if (node.type === "leaf") {
    const leaf = value as { surfaceId?: unknown; tabSurfaceIds?: unknown };
    return (
      typeof leaf.surfaceId === "string" &&
      (leaf.tabSurfaceIds === undefined ||
        (Array.isArray(leaf.tabSurfaceIds) &&
          leaf.tabSurfaceIds.every((id) => typeof id === "string")))
    );
  }
  if (node.type === "split") {
    const split = value as { children?: unknown; sizes?: unknown };
    return (
      Array.isArray(split.children) &&
      split.children.length === 2 &&
      isTileNode(split.children[0]) &&
      isTileNode(split.children[1]) &&
      Array.isArray(split.sizes) &&
      split.sizes.length === 2
    );
  }
  return false;
}

function isRegionLayout(value: unknown): value is RegionLayout {
  if (!value || typeof value !== "object") return false;
  const region = value as Partial<RegionLayout>;
  if (typeof region.id !== "string") return false;
  if (region.tree !== null && !isTileNode(region.tree)) return false;
  return true;
}

/**
 * Parse + validate persisted layout. Returns `null` if the payload is missing,
 * not v2, structurally broken, or violates the `main` invariant — callers then
 * fall back to migration or the default layout.
 */
export function deserializeLayout(raw: string | null): WorkbenchLayoutState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const candidate = parsed as Partial<WorkbenchLayoutState>;
  if (candidate.schemaVersion !== 2) return null;
  if (!candidate.regions || typeof candidate.regions !== "object") return null;
  if (!candidate.surfaces || typeof candidate.surfaces !== "object") return null;

  for (const regionId of REGION_IDS) {
    const region = candidate.regions[regionId];
    if (!region || !isRegionLayout(region)) return null;
  }

  const main = candidate.regions.main;
  if (!main.tree || !isTileNode(main.tree)) return null;

  // Every referenced surface must exist; main must hold a chat.
  const surfaces = candidate.surfaces as WorkbenchLayoutState["surfaces"];
  let mainHasChat = false;
  for (const regionId of REGION_IDS) {
    const region = candidate.regions[regionId] as RegionLayout;
    for (const surfaceId of surfaceIdsInTree(region.tree)) {
      const surface = surfaces[surfaceId];
      if (!surface) return null;
      if (regionId === "main" && surface.kind === "chat") mainHasChat = true;
    }
  }
  if (!mainHasChat) return null;

  return normalizePersistedLayout(candidate as WorkbenchLayoutState);
}

function normalizePersistedLayout(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  const right = state.regions.right;
  const tree = normalizeLegacyRightDefaultSplit(
    right.tree,
    state.surfaces,
    right.activeSurfaceId,
  );
  if (tree === right.tree) return state;
  const activeSurfaceId =
    tree?.type === "leaf" ? tree.surfaceId : right.activeSurfaceId;
  return {
    ...state,
    regions: {
      ...state.regions,
      right: { ...right, tree, activeSurfaceId },
    },
  };
}

function normalizeLegacyRightDefaultSplit(
  tree: TileNode | null,
  surfaces: Record<string, SurfaceInstance>,
  activeSurfaceId: string | null,
): TileNode | null {
  if (!tree || tree.type !== "split") return tree;
  if (tree.direction !== "column") return tree;
  if (
    Math.abs(tree.sizes[0] - DEFAULT_RIGHT_SPLIT_SIZES[0]) > 0.001 ||
    Math.abs(tree.sizes[1] - DEFAULT_RIGHT_SPLIT_SIZES[1]) > 0.001
  ) {
    return tree;
  }
  const [first, second] = tree.children;
  if (first.type !== "leaf" || second.type !== "leaf") return tree;
  if (first.tabSurfaceIds?.length || second.tabSurfaceIds?.length) return tree;
  const ids = [first.surfaceId, second.surfaceId];
  const kinds = ids.map((id) => surfaces[id]?.kind).sort();
  if (kinds[0] !== "context" || kinds[1] !== "explorer") return tree;
  const active =
    activeSurfaceId && ids.includes(activeSurfaceId)
      ? activeSurfaceId
      : ids.find((id) => surfaces[id]?.kind === "explorer") ?? ids[0];
  return {
    ...first,
    surfaceId: active,
    tabSurfaceIds: ids,
  };
}

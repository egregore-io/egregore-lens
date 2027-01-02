import {
  activateSurfaceInTree,
  bringSplitsTogether,
  closeLeaf,
  createDefaultLeftRailPanes,
  createIdFactory,
  defaultRegionLayout,
  ensureMainInvariant,
  healLeftRailPanes,
  isStaticWindowTab,
  leafTabIds,
  leaves,
  mainPaneLeaf,
  moveTabToDefaultPane,
  normalizeLayoutChatBindings,
  removeUnreferencedSurfaces,
  surfaceIdsInTree,
  type FloatingOverlay,
  type FloatingSnapAnchor,
  type LeftRailChromeMode,
  type LeftRailDomain,
  type RegionId,
  type RegionLayout,
  type SurfaceCompanionOwner,
  type SurfaceInstance,
  type TileLeaf,
  type TileNode,
  type WorkbenchLayoutState,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import {
  defaultDetachableForKind,
  defaultDetachableForSurface,
} from "@/ui/workbench/surfaces/surfacePaneIds";
import {
  assertPaneContextCompatible,
  isPaneContextBinding,
} from "@/ui/workbench/protocol/paneContextBinding";
import {
  assertContextScopeCompatible,
  isContextScopeBinding,
} from "@/ui/workbench/protocol/contextScopeBinding";
import { isTerminalPaneBinding } from "@/ui/workbench/protocol/terminalBinding";
import { registeredSurfaceDefinition } from "@/ui/workbench/protocol/surfaceDefinitions";
import { isLocalShellSurface, localSessionShellKey } from "@/ui/terminal/localShell";

// ---------------------------------------------------------------------------
// Persistence for the surface tiling layout. We persist ONLY structural shape:
// region modes/sizes, tile tree ids + ratios, surface instances, active ids,
// and the maximize restore snapshot. Never stream text, file content, tool
// output, measured DOM sizes, or provider state.
//
// New schema key; we never overwrite the old workbench-window key. Migration is
// one-way. See the design notes.
// ---------------------------------------------------------------------------

export const TILING_LAYOUT_STORAGE_KEY = "egregore-lens.surface-tiling-layout.v1";
export const LEGACY_RAIL_SHELL_STORAGE_KEY = "lens.rail-shell.v1";

function isLeftRailChromeMode(value: unknown): value is LeftRailChromeMode {
  return value === "spine" || value === "expanded";
}

function isLeftRailDomain(value: unknown): value is LeftRailDomain {
  return (
    value === "sessions" ||
    value === "agents" ||
    value === "extensions" ||
    (typeof value === "string" && value.startsWith("ext:"))
  );
}

function isPersistedLeftPane(value: unknown): value is WorkbenchPane {
  if (!value || typeof value !== "object") return false;
  const pane = value as Partial<WorkbenchPane>;
  return (
    typeof pane.id === "string" &&
    pane.id.length > 0 &&
    typeof pane.title === "string" &&
    typeof pane.kind === "string"
  );
}

function normalizeLeftRegion(left: RegionLayout): RegionLayout {
  let changed = false;
  let leftPanes = left.leftPanes;
  if (leftPanes !== undefined) {
    if (!Array.isArray(leftPanes)) {
      leftPanes = undefined;
      changed = true;
    } else {
      const filtered = leftPanes
        .filter(isPersistedLeftPane)
        .map((pane) => (pane.slot === "left" ? pane : { ...pane, slot: "left" as const }));
      if (
        filtered.length !== leftPanes.length ||
        filtered.some((pane, idx) => pane !== leftPanes![idx])
      ) {
        leftPanes = filtered;
        changed = true;
      }
    }
  }
  const activeLeftPaneId =
    typeof left.activeLeftPaneId === "string"
      ? left.activeLeftPaneId
      : left.activeLeftPaneId === null
        ? null
        : undefined;
  if (activeLeftPaneId !== left.activeLeftPaneId) changed = true;

  const chromeMode = isLeftRailChromeMode(left.chromeMode)
    ? left.chromeMode
    : undefined;
  if (chromeMode !== left.chromeMode) changed = true;

  const railDomain = isLeftRailDomain(left.railDomain)
    ? left.railDomain
    : undefined;
  if (railDomain !== left.railDomain) changed = true;

  if (!changed) return left;
  const next: RegionLayout = { ...left };
  if (leftPanes === undefined) delete next.leftPanes;
  else next.leftPanes = leftPanes;
  if (activeLeftPaneId === undefined) delete next.activeLeftPaneId;
  else next.activeLeftPaneId = activeLeftPaneId;
  if (chromeMode === undefined) delete next.chromeMode;
  else next.chromeMode = chromeMode;
  if (railDomain === undefined) delete next.railDomain;
  else next.railDomain = railDomain;
  return next;
}

/**
 * One-way read-only boot migration for pre-Step-5 left-rail state.
 * Backfills default left-rail panes (`projects`) when absent from
 * `egregore-lens.surface-tiling-layout.v1`, reads `lens.rail-shell.v1` once
 * (read-only) if `chromeMode`/`railDomain` are absent, and drops any stranded
 * companion whose owner is not in `main`.
 */
export function migrateLegacyLeftRailOnBoot(
  layout: WorkbenchLayoutState,
  storage: Pick<Storage, "getItem"> | null,
  companionOwnerOf?: (pane: WorkbenchPane) => SurfaceCompanionOwner | null,
  defaultMode: LeftRailChromeMode = "expanded",
): WorkbenchLayoutState {
  let left = normalizeLeftRegion(layout.regions.left);

  if (left.leftPanes === undefined) {
    const panes = createDefaultLeftRailPanes();
    const activeId = panes[0]?.id ?? null;
    left = {
      ...left,
      leftPanes: panes,
      activeLeftPaneId: activeId,
    };
  }

  if (left.chromeMode === undefined || left.railDomain === undefined) {
    let migratedMode: LeftRailChromeMode | undefined;
    let migratedDomain: LeftRailDomain | undefined;
    try {
      const rawRailShell = storage?.getItem(LEGACY_RAIL_SHELL_STORAGE_KEY);
      if (rawRailShell) {
        const parsed = JSON.parse(rawRailShell) as { mode?: unknown; domain?: unknown };
        if (isLeftRailChromeMode(parsed.mode)) migratedMode = parsed.mode;
        if (isLeftRailDomain(parsed.domain)) migratedDomain = parsed.domain;
      }
    } catch {
      // Corrupt legacy rail-shell storage falls back to defaults.
    }
    left = {
      ...left,
      chromeMode: left.chromeMode ?? migratedMode ?? defaultMode,
      railDomain: left.railDomain ?? migratedDomain ?? "sessions",
    };
  }

  const withLeft: WorkbenchLayoutState =
    left === layout.regions.left
      ? layout
      : {
          ...layout,
          regions: {
            ...layout.regions,
            left,
          },
        };
  return healLeftRailPanes(withLeft, companionOwnerOf);
}

const REGION_IDS: readonly RegionId[] = ["left", "main", "right", "bottom"];
const DEFAULT_RIGHT_SPLIT_SIZES = [0.6, 0.4] as const;

export function serializeLayout(state: WorkbenchLayoutState): string {
  return JSON.stringify(withoutSessionShellProjections(state));
}

/** An operator's session Shell is a projection of a native window's live PTY,
 * not a durable pane. Old snapshots must not reopen it or retain its seat. */
function withoutSessionShellProjections(state: WorkbenchLayoutState): WorkbenchLayoutState {
  const retired = new Set(
    Object.entries(state.surfaces)
      .filter(([, surface]) => surface.kind === "terminal" && localSessionShellKey(surface.terminalBinding))
      .map(([id]) => id),
  );
  if (retired.size === 0) return state;

  const prune = (tree: TileNode | null): TileNode | null => {
    for (const id of surfaceIdsInTree(tree)) {
      if (tree && retired.has(id)) tree = closeLeaf(tree, id);
    }
    return tree;
  };
  const survivingSelection = (tree: TileNode | null, id: string | null): string | null =>
    id && !retired.has(id) ? id : leaves(tree)[0]?.surfaceId ?? null;

  const regions = { ...state.regions };
  for (const id of REGION_IDS) {
    const region = regions[id];
    const tree = prune(region.tree);
    const previousTree = region.previousTree ? prune(region.previousTree) : region.previousTree;
    const previousActiveSurfaceId =
      region.previousActiveSurfaceId !== undefined
        ? survivingSelection(previousTree ?? null, region.previousActiveSurfaceId)
        : undefined;
    if (
      tree === region.tree &&
      previousTree === region.previousTree &&
      previousActiveSurfaceId === region.previousActiveSurfaceId
    ) continue;
    regions[id] = {
      ...region,
      ...(region.tree && !tree && (id === "bottom" || id === "right") ? { mode: "closed" as const } : {}),
      tree,
      ...(previousTree === undefined ? {} : { previousTree }),
      ...(previousActiveSurfaceId === undefined ? {} : { previousActiveSurfaceId }),
      activeSurfaceId: survivingSelection(tree, region.activeSurfaceId),
    };
  }

  let maximized = state.maximized;
  if (maximized) {
    if (retired.has(maximized.surfaceId)) {
      maximized = null;
    } else {
      const tree = prune(maximized.restore.tree);
      if (tree !== maximized.restore.tree) {
        maximized = {
          ...maximized,
          restore: { tree, activeSurfaceId: survivingSelection(tree, maximized.restore.activeSurfaceId) },
        };
      }
    }
  }
  const surfaces = Object.fromEntries(Object.entries(state.surfaces).filter(([id]) => !retired.has(id)));
  const nextId = createIdFactory();
  const restored = ensureMainInvariant({
    ...state,
    regions,
    surfaces,
    maximized,
    floating: state.floating.filter((overlay) => !retired.has(overlay.ref.surfaceId)),
  }, (prefix) => {
    let id: string;
    do { id = nextId(`${prefix}-after-session-shell`); } while (id in state.surfaces);
    return id;
  });
  if (!retired.has(restored.activeSurfaceId)) return restored;
  const selected = restored.regions[restored.activeRegionId].activeSurfaceId;
  return {
    ...restored,
    activeRegionId: selected ? restored.activeRegionId : "main",
    activeSurfaceId: selected ?? restored.regions.main.activeSurfaceId ?? leaves(restored.regions.main.tree)[0].surfaceId,
  };
}

/**
 * story 3: the bottom Shell drawer is retired; shells are tabs in the work area's
 * bottom split. A Shell an older build left in the drawer (the bottom dock region) moves
 * there as a tab, keeping its surface id. One only kept in a closed drawer is dropped.
 */
function withDrawerShellsInWorkArea(state: WorkbenchLayoutState): WorkbenchLayoutState {
  const bottom = state.regions.bottom;
  const shells = [
    ...surfaceIdsInTree(bottom.tree),
    ...surfaceIdsInTree(bottom.previousTree ?? null),
  ].filter((id) => isLocalShellSurface(state.surfaces[id]));
  if (shells.length === 0) return state;
  const taken = new Set<string>(Object.keys(state.surfaces));
  const collect = (node: TileNode | null | undefined) => {
    if (!node) return;
    taken.add(node.id);
    if (node.type === "split") node.children.forEach(collect);
  };
  for (const region of Object.values(state.regions)) {
    collect(region.tree);
    collect(region.previousTree);
  }
  const nextId = createIdFactory();
  const ids = (prefix: string) => {
    let id: string;
    do { id = nextId(`${prefix}-shell-tab`); } while (taken.has(id));
    taken.add(id);
    return id;
  };
  let next = state;
  for (const id of new Set(shells)) next = moveTabToDefaultPane(next, id, ids);
  return next;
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
  if (
    region.previousTree !== undefined &&
    region.previousTree !== null &&
    !isTileNode(region.previousTree)
  ) {
    return false;
  }
  return true;
}

/**
 * Parse + validate persisted layout. Returns `null` if the payload is missing,
 * not revision 2, structurally broken, or violates the `main` invariant — callers then
 * start from the default revision 2 layout.
 */
export function deserializeLayout(
  raw: string | null,
  // Kept for callers: an open right rail now always restores, so a phone
  // asset reload needs no case of its own.
  _options: { resumeActivePage?: boolean } = {},
): WorkbenchLayoutState | null {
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

  // Every referenced surface must exist and match its map key so a crash-saved
  // layout can never pair a tree leaf id with a mismatched surface.id record.
  const surfaces = candidate.surfaces as WorkbenchLayoutState["surfaces"];
  for (const [surfaceKey, surface] of Object.entries(surfaces)) {
    if (!surface || typeof surface !== "object" || surface.id !== surfaceKey) {
      return null;
    }
  }
  for (const regionId of REGION_IDS) {
    const region = candidate.regions[regionId] as RegionLayout;
    if (regionId === "main") {
      for (const surfaceId of surfaceIdsInTree(region.tree)) {
        const surface = surfaces[surfaceId];
        if (!surface) return null;
      }
    } else if (region.tree) {
      let prunedTree: TileNode | null = region.tree;
      for (const surfaceId of surfaceIdsInTree(prunedTree)) {
        if (prunedTree && !surfaces[surfaceId]) prunedTree = closeLeaf(prunedTree, surfaceId);
      }
      if (prunedTree !== region.tree) {
        region.tree = prunedTree;
        if (!prunedTree && (regionId === "right" || regionId === "bottom")) {
          region.mode = "closed";
          region.activeSurfaceId = null;
        } else if (
          region.activeSurfaceId &&
          (!prunedTree || !surfaceIdsInTree(prunedTree).includes(region.activeSurfaceId))
        ) {
          region.activeSurfaceId = prunedTree ? leaves(prunedTree)[0]?.surfaceId ?? null : null;
        }
      }
    }
    if (region.previousTree) {
      let pruned: TileNode | null = region.previousTree;
      for (const surfaceId of surfaceIdsInTree(pruned)) {
        if (pruned && !surfaces[surfaceId]) pruned = closeLeaf(pruned, surfaceId);
      }
      if (pruned !== region.previousTree) {
        region.previousTree = pruned;
        if (
          region.previousActiveSurfaceId &&
          (!pruned || !surfaceIdsInTree(pruned).includes(region.previousActiveSurfaceId))
        ) {
          region.previousActiveSurfaceId = pruned ? leaves(pruned)[0]?.surfaceId ?? null : null;
        }
      }
    }
  }
  const restore = candidate.maximized?.wholeScreenRestore;
  if (restore) {
    const dockedIds = restore.dockedRightSurfaceIds;
    const stashedIds = restore.stashedRightSurfaceIds;
    const filteredDocked = Array.isArray(dockedIds)
      ? dockedIds.filter((id) => typeof id === "string" && Boolean(surfaces[id]))
      : dockedIds;
    const filteredStashed = Array.isArray(stashedIds)
      ? stashedIds.filter((id) => typeof id === "string" && Boolean(surfaces[id]))
      : stashedIds;
    if (
      (Array.isArray(dockedIds) && filteredDocked!.length !== dockedIds.length) ||
      (Array.isArray(stashedIds) && filteredStashed!.length !== stashedIds.length)
    ) {
      candidate.maximized = {
        ...candidate.maximized!,
        wholeScreenRestore: {
          ...restore,
          ...(Array.isArray(dockedIds) ? { dockedRightSurfaceIds: filteredDocked } : {}),
          ...(Array.isArray(stashedIds) ? { stashedRightSurfaceIds: filteredStashed } : {}),
        },
      };
    }
  }

  // C16 (§2.1 carrier door): a present-but-structurally-invalid persisted pane
  // context fails loud → null → cold default, rather than rehydrating a value
  // that native/plugin serialization would drop or mutate. The field is
  // optional with no default, so a valid one is preserved untouched by normalize.
  for (const surface of Object.values(surfaces)) {
    if (
      surface.paneContextBinding !== undefined &&
      !isPaneContextBinding(surface.paneContextBinding)
    ) {
      return null;
    }
    if (
      surface.contextScopeBinding !== undefined &&
      !isContextScopeBinding(surface.contextScopeBinding)
    ) {
      return null;
    }
    if (
      surface.terminalBinding !== undefined &&
      !isTerminalPaneBinding(surface.terminalBinding)
    ) {
      return null;
    }
    try {
      assertPaneContextCompatible({
        chatBinding: surface.chatBinding,
        associations: surface.associations,
        paneContextBinding: surface.paneContextBinding,
      });
      assertContextScopeCompatible({
        chatBinding: surface.chatBinding,
        paneContextBinding: surface.paneContextBinding,
        associations: surface.associations,
        contextScopeBinding: surface.contextScopeBinding,
      });
    } catch {
      return null;
    }
  }

  // Split panes come together first, where panes do not split, so that none of
  // their tabs is trimmed.
  // r2 trims main's restored tabs first; story 3 then drops session Shells and
  // moves a Shell left in the retired drawer into the work area's bottom split.
  return withDrawerShellsInWorkArea(
    withoutSessionShellProjections(
      keepMainPaneShownAndDeliberateTabs(
        bringSplitsTogether(normalizePersistedLayout(candidate as WorkbenchLayoutState)),
      ),
    ),
  );
}

/**
 * migration (Operator's 31-tab main pane): before r2 every open added a
 * tab to main. A restored main pane keeps its shown tab and the tabs that
 * were deliberately tabbed in (`tabbedIn`); the rest leave the layout. Their
 * chats stay reachable from the rail; drafts and queues live in memory only,
 * so a restart carried none of theirs anyway. Other panes keep their tabs.
 * (item 5): a window's static tab (Files, Browser: one per window,
 * ) is never pruned, whatever its marks and whichever path
 * brought it into main.
 */
function keepMainPaneShownAndDeliberateTabs(state: WorkbenchLayoutState): WorkbenchLayoutState {
  const tree = state.regions.main.tree;
  const leaf = mainPaneLeaf(state);
  if (!tree || !leaf) return state;
  const tabs = leafTabIds(leaf);
  if (tabs.length < 2) return state;
  const activeId = state.regions.main.activeSurfaceId;
  const shown = activeId && tabs.includes(activeId) ? activeId : leaf.surfaceId;
  const kept = tabs.filter((id) =>
    id === shown || state.surfaces[id]?.tabbedIn === true || isStaticWindowTab(state.surfaces[id]));
  if (kept.length === tabs.length) return state;
  const nextTree = replaceTreeLeaf(tree, leaf.id, {
    ...leaf,
    surfaceId: shown,
    tabSurfaceIds: kept.length > 1 ? kept : undefined,
  });
  return removeUnreferencedSurfaces({
    ...state,
    regions: { ...state.regions, main: { ...state.regions.main, tree: nextTree } },
  });
}

function replaceTreeLeaf(node: TileNode, leafId: string, next: TileLeaf): TileNode {
  if (node.type === "leaf") return node.id === leafId ? next : node;
  const first = replaceTreeLeaf(node.children[0], leafId, next);
  const second = replaceTreeLeaf(node.children[1], leafId, next);
  return first === node.children[0] && second === node.children[1]
    ? node
    : { ...node, children: [first, second] };
}

/** The drag limits of a rail/dock size (a share of the window), as in
 * resizeRegion. */
const REGION_SIZE_MIN = 0.05;
const REGION_SIZE_MAX = 0.9;

/**
 * A stored rail or dock size that is not a number in the drag range (NaN,
 * null, 0, a string, a value from an older build) is repaired to the region's
 * default on load, so the rail never restores to a sliver or a stray width.
 */
export function withSaneRegionSizes(state: WorkbenchLayoutState): WorkbenchLayoutState {
  let regions = state.regions;
  for (const regionId of ["left", "right", "bottom"] as const) {
    let region = regions[regionId];
    if (region.kindSizes !== undefined) {
      const stored: unknown = region.kindSizes;
      const entries = stored && typeof stored === "object" ? Object.entries(stored) : [];
      const sane = entries.filter(([, share]) => typeof share === "number" && share >= REGION_SIZE_MIN && share <= REGION_SIZE_MAX);
      if (sane.length !== entries.length || !entries.length) {
        region = { ...region, kindSizes: Object.fromEntries(sane) };
        regions = { ...regions, [regionId]: region };
      }
    }
    const size = (region as { size?: unknown }).size;
    if (typeof size === "number" && Number.isFinite(size) && size >= REGION_SIZE_MIN && size <= REGION_SIZE_MAX) continue;
    regions = { ...regions, [regionId]: { ...region, size: defaultRegionLayout(regionId).size } };
  }
  return regions === state.regions ? state : { ...state, regions };
}

function normalizePersistedLayout(persisted: WorkbenchLayoutState): WorkbenchLayoutState {
  const state = withSaneRegionSizes(persisted);
  // Backfill `detachable` first: snapshots serialized before the
  // window-placement contract carry no such field, so a restored surface would
  // never wire onDetach and the Detach affordance would silently vanish.
  const surfaces = backfillCardinality(backfillDetachable(state.surfaces));

  const right = state.regions.right;
  const tree = normalizeLegacyRightDefaultSplit(
    right.tree,
    surfaces,
    right.activeSurfaceId,
  );
  const bottom = normalizeLegacyOpenShellBottom(
    state.regions.bottom,
    surfaces,
  );
  const withTree =
    tree !== right.tree
      ? {
          ...right,
          tree,
          activeSurfaceId:
            tree?.type === "leaf" ? tree.surfaceId : right.activeSurfaceId,
        }
      : right;
  // The right rail restores exactly as it was left: open or closed, the
  // same tab and width (replacing the rule that
  // closed it on every boot). Below the narrow breakpoint and on a phone,
  // TiledLayout still steps an open rail aside at boot, so the chat shows
  // first; only its tab panel mounts (warm tabs), not the whole stack.
  // an older snapshot can hold a leaf whose shown tab is stale while
  // region.activeSurfaceId is right; the restored rail shows the active tab.
  const nextRight =
    withTree.mode === "open" && withTree.tree && withTree.activeSurfaceId
      ? (() => {
          const tree = activateSurfaceInTree(withTree.tree, withTree.activeSurfaceId);
          return tree === withTree.tree ? withTree : { ...withTree, tree };
        })()
      : withTree;
  const left = normalizeLeftRegion(state.regions.left);
  const floating = normalizeFloatingOverlays(state.floating, surfaces);
  const surfacesChanged = surfaces !== state.surfaces;
  const leftChanged = left !== state.regions.left;
  const rightChanged = nextRight !== right;
  const bottomChanged = bottom !== state.regions.bottom;
  const floatingChanged = floating !== state.floating;
  if (!surfacesChanged && !leftChanged && !rightChanged && !bottomChanged && !floatingChanged) {
    return normalizeLayoutChatBindings(state);
  }

  const activeAway =
    (bottomChanged && state.activeRegionId === "bottom") ||
    (rightChanged && state.activeRegionId === "right");
  const activeRegionId = activeAway ? "main" : state.activeRegionId;
  const activeSurfaceId = activeAway
    ? state.regions.main.activeSurfaceId ?? state.activeSurfaceId
    : state.activeSurfaceId;
  return normalizeLayoutChatBindings({
    ...state,
    activeRegionId,
    activeSurfaceId,
    surfaces,
    floating,
    regions: {
      ...state.regions,
      left,
      right: nextRight,
      bottom,
    },
  });
}

function normalizeFloatingReturnTo(
  value: unknown,
): FloatingSnapAnchor | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.region !== "main" && raw.region !== "right" && raw.region !== "bottom") {
    return undefined;
  }
  const anchor: FloatingSnapAnchor = { region: raw.region };
  if (typeof raw.leafId === "string" && raw.leafId.length > 0) {
    anchor.leafId = raw.leafId;
  }
  if (
    typeof raw.tabIndex === "number" &&
    Number.isInteger(raw.tabIndex) &&
    raw.tabIndex >= 0
  ) {
    anchor.tabIndex = raw.tabIndex;
  }
  return anchor;
}

function normalizeFloatingOverlays(
  floating: FloatingOverlay[] | undefined,
  surfaces: Record<string, SurfaceInstance>,
): FloatingOverlay[] {
  if (!Array.isArray(floating)) return [];
  let changed = false;
  const next: FloatingOverlay[] = [];
  for (const overlay of floating) {
    if (!overlay || !overlay.ref || !surfaces[overlay.ref.surfaceId]) {
      changed = true;
      continue;
    }
    if (overlay.returnTo === undefined) {
      next.push(overlay);
      continue;
    }
    const normalizedReturnTo = normalizeFloatingReturnTo(overlay.returnTo);
    if (normalizedReturnTo === overlay.returnTo) {
      next.push(overlay);
      continue;
    }
    changed = true;
    const copy: FloatingOverlay = { ...overlay };
    if (normalizedReturnTo === undefined) {
      delete copy.returnTo;
    } else {
      copy.returnTo = normalizedReturnTo;
    }
    next.push(copy);
  }
  return changed ? next : floating;
}

/**
 * Backfill `detachable` on rehydrated surfaces from their kind, mirroring
 * materializeSurface's default for the live-creation path. Only fills surfaces
 * where the field is absent (pre-contract snapshots) — any explicit value the
 * user/runtime already set is preserved. Returns the same reference when
 * nothing needed filling, so callers can cheaply detect "no change".
 */
function backfillDetachable(
  surfaces: Record<string, SurfaceInstance>,
): Record<string, SurfaceInstance> {
  let changed = false;
  const next: Record<string, SurfaceInstance> = {};
  for (const [id, surface] of Object.entries(surfaces)) {
    if (surface.detachable === undefined) {
      next[id] = { ...surface, detachable: defaultDetachableForKind(surface.kind) };
      changed = true;
    } else if (
      surface.kind === "extension" &&
      surface.detachable === false &&
      defaultDetachableForSurface(surface)
    ) {
      // Extension surfaces persisted while the old kind-level default pinned
      // them (detachable:false was never user intent). Their identity round-
      // trips through `extension:<extensionId>:<surfaceId>` now — recompute.
      next[id] = { ...surface, detachable: true };
      changed = true;
    } else {
      next[id] = surface;
    }
  }
  return changed ? next : surfaces;
}

function backfillCardinality(
  surfaces: Record<string, SurfaceInstance>,
): Record<string, SurfaceInstance> {
  let changed = false;
  const next: Record<string, SurfaceInstance> = {};
  for (const [id, surface] of Object.entries(surfaces)) {
    const cardinality = registeredSurfaceDefinition(surface)?.cardinality;
    if (surface.cardinality === undefined && cardinality !== undefined) {
      next[id] = { ...surface, cardinality };
      changed = true;
    } else {
      next[id] = surface;
    }
  }
  return changed ? next : surfaces;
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
  if (kinds[0] !== "context" || kinds[1] !== "files") return tree;
  const active =
    activeSurfaceId && ids.includes(activeSurfaceId)
      ? activeSurfaceId
      : ids.find((id) => surfaces[id]?.kind === "context") ?? ids[0];
  return {
    ...first,
    surfaceId: active,
    tabSurfaceIds: ids,
  };
}

function normalizeLegacyOpenShellBottom(
  bottom: RegionLayout,
  surfaces: Record<string, SurfaceInstance>,
): RegionLayout {
  if (bottom.mode !== "open" || !bottom.tree) return bottom;
  const bottomSurfaceIds = surfaceIdsInTree(bottom.tree);
  if (bottomSurfaceIds.length === 0) return bottom;
  const onlyShell = bottomSurfaceIds.every(
    (surfaceId) => surfaces[surfaceId]?.kind === "shell",
  );
  if (!onlyShell) return bottom;
  return {
    ...bottom,
    mode: "closed",
    previousTree: bottom.activeSurfaceId
      ? activateSurfaceInTree(bottom.tree, bottom.activeSurfaceId)
      : bottom.tree,
    previousActiveSurfaceId:
      bottom.activeSurfaceId ?? leaves(bottom.tree)[0]?.surfaceId ?? null,
    tree: null,
    activeSurfaceId: null,
  };
}

import {
  isOptionalRegion,
  type FloatingOverlay,
  type MaximizedSurface,
  type OptionalRegionId,
  type RegionId,
  type RegionLayout,
  type SurfaceClosePolicy,
  type SurfaceInstance,
  type SurfaceKind,
  type SurfaceOpenInput,
  type TileDirection,
  type TileLeaf,
  type TileNode,
  type TilePlacement,
  type TileSplit,
  type WorkbenchLayoutState,
} from "./tiling";
import type { SurfaceBindingDescriptor, WindowBounds } from "./panes";

// ---------------------------------------------------------------------------
// Pure, React-free reducer for the surface tiling multiplexer.
//
// Every export here is a pure function: same inputs produce the same output and
// nothing is mutated in place. Id minting is injected via `IdFactory` so the
// reducer stays deterministic under test. See
// docs/plans/surface-tiling-multiplexer/02-domain-model.md and 03-layout-port.md.
// ---------------------------------------------------------------------------

export type IdFactory = (prefix: string) => string;

/** Deterministic, dependency-free id factory. The store passes a real one. */
export function createIdFactory(seed = 0): IdFactory {
  let counter = seed;
  return (prefix) => `${prefix}-${(counter += 1)}`;
}

export type OpenResult = {
  state: WorkbenchLayoutState;
  surfaceId: string;
};

// --- Tree primitives -------------------------------------------------------

export function leaves(node: TileNode | null): TileLeaf[] {
  if (!node) return [];
  if (node.type === "leaf") return [node];
  return [...leaves(node.children[0]), ...leaves(node.children[1])];
}

function leafHasSurface(leaf: TileLeaf, surfaceId: string): boolean {
  return (
    leaf.surfaceId === surfaceId ||
    Boolean(leaf.tabSurfaceIds?.includes(surfaceId))
  );
}

function leafSurfaceIds(leaf: TileLeaf): string[] {
  if (!leaf.tabSurfaceIds?.length) return [leaf.surfaceId];
  const ids = [...leaf.tabSurfaceIds, leaf.surfaceId];
  return [...new Set(ids)];
}

function addTabToLeaf(
  node: TileNode,
  anchorSurfaceId: string,
  surfaceId: string,
): TileNode {
  if (node.type === "leaf") {
    if (!leafHasSurface(node, anchorSurfaceId)) return node;
    return {
      ...node,
      tabSurfaceIds: [...new Set([...leafSurfaceIds(node), surfaceId])],
    };
  }
  return {
    ...node,
    children: [
      addTabToLeaf(node.children[0], anchorSurfaceId, surfaceId),
      addTabToLeaf(node.children[1], anchorSurfaceId, surfaceId),
    ] as [TileNode, TileNode],
  };
}

export function surfaceIdsInTree(node: TileNode | null): string[] {
  const ids: string[] = [];
  for (const leaf of leaves(node)) ids.push(...leafSurfaceIds(leaf));
  return [...new Set(ids)];
}

export function findLeaf(
  node: TileNode | null,
  surfaceId: string,
): TileLeaf | null {
  if (!node) return null;
  if (node.type === "leaf") {
    return leafHasSurface(node, surfaceId) ? node : null;
  }
  return (
    findLeaf(node.children[0], surfaceId) ??
    findLeaf(node.children[1], surfaceId)
  );
}

export function findTilePath(
  node: TileNode | null,
  surfaceId: string,
): TileNode[] | null {
  if (!node) return null;
  if (node.type === "leaf") {
    return leafHasSurface(node, surfaceId) ? [node] : null;
  }
  for (const child of node.children) {
    const sub = findTilePath(child, surfaceId);
    if (sub) return [node, ...sub];
  }
  return null;
}

export function findSplitById(
  node: TileNode | null,
  splitId: string,
): TileSplit | null {
  if (!node || node.type === "leaf") return null;
  if (node.id === splitId) return node;
  return (
    findSplitById(node.children[0], splitId) ??
    findSplitById(node.children[1], splitId)
  );
}

// Minimum visible ratio for either side of a split. Also guards against
// floating-point underflow when two inputs differ by many orders of magnitude.
const MIN_SPLIT_RATIO = 0.02;

function normalizePair(a: number, b: number): [number, number] {
  const x = Number.isFinite(a) && a > 0 ? a : 0.5;
  const y = Number.isFinite(b) && b > 0 ? b : 0.5;
  const sum = x + y;
  // Overflow (sum === Infinity) or a degenerate sum: keep the larger side
  // dominant but never let either collapse to zero.
  if (!Number.isFinite(sum) || sum <= 0) {
    if (x === y) return [0.5, 0.5];
    return x > y ? [1 - MIN_SPLIT_RATIO, MIN_SPLIT_RATIO] : [MIN_SPLIT_RATIO, 1 - MIN_SPLIT_RATIO];
  }
  let nx = x / sum;
  // Floor tiny ratios (underflow from extreme magnitude gaps) then renormalize.
  if (nx < MIN_SPLIT_RATIO) nx = MIN_SPLIT_RATIO;
  else if (nx > 1 - MIN_SPLIT_RATIO) nx = 1 - MIN_SPLIT_RATIO;
  return [nx, 1 - nx];
}

/** Recursively re-normalize every split's ratios to finite, positive, sum-1. */
export function normalizeSplitSizes(node: TileNode): TileNode {
  if (node.type === "leaf") return node;
  const a = normalizeSplitSizes(node.children[0]);
  const b = normalizeSplitSizes(node.children[1]);
  return {
    ...node,
    children: [a, b],
    sizes: normalizePair(node.sizes[0], node.sizes[1]),
  };
}

export function splitLeaf(
  node: TileNode,
  surfaceId: string,
  direction: TileDirection,
  newLeaf: TileLeaf,
  splitId: string,
  placement: TilePlacement = "after",
  sizes: [number, number] = [0.5, 0.5],
): TileNode {
  if (node.type === "leaf") {
    if (!leafHasSurface(node, surfaceId)) return node;
    const children: [TileNode, TileNode] =
      placement === "before" ? [newLeaf, node] : [node, newLeaf];
    return {
      id: splitId,
      type: "split",
      direction,
      children,
      sizes: normalizePair(sizes[0], sizes[1]),
    };
  }
  const next0 = splitLeaf(
    node.children[0],
    surfaceId,
    direction,
    newLeaf,
    splitId,
    placement,
    sizes,
  );
  if (next0 !== node.children[0]) {
    return { ...node, children: [next0, node.children[1]] };
  }
  const next1 = splitLeaf(
    node.children[1],
    surfaceId,
    direction,
    newLeaf,
    splitId,
    placement,
    sizes,
  );
  if (next1 !== node.children[1]) {
    return { ...node, children: [node.children[0], next1] };
  }
  return node;
}

/** Replace the leaf for `oldSurfaceId` with `replacement` (leaf or split). */
export function replaceLeaf(
  node: TileNode,
  oldSurfaceId: string,
  replacement: TileNode,
): TileNode {
  if (node.type === "leaf") {
    return leafHasSurface(node, oldSurfaceId) ? replacement : node;
  }
  const next0 = replaceLeaf(node.children[0], oldSurfaceId, replacement);
  if (next0 !== node.children[0]) {
    return { ...node, children: [next0, node.children[1]] };
  }
  const next1 = replaceLeaf(node.children[1], oldSurfaceId, replacement);
  if (next1 !== node.children[1]) {
    return { ...node, children: [node.children[0], next1] };
  }
  return node;
}

/**
 * Remove the leaf for `surfaceId`. Collapsing rule: the parent split is replaced
 * by the surviving sibling. Returns `null` if the whole tree was that one leaf.
 */
export function closeLeaf(
  node: TileNode,
  surfaceId: string,
): TileNode | null {
  if (node.type === "leaf") {
    if (!leafHasSurface(node, surfaceId)) return node;
    const remaining = leafSurfaceIds(node).filter((id) => id !== surfaceId);
    if (remaining.length === 0) return null;
    const [active, ...rest] = remaining;
    return {
      ...node,
      surfaceId: active,
      ...(rest.length > 0 ? { tabSurfaceIds: remaining } : { tabSurfaceIds: undefined }),
    };
  }
  const next0 = closeLeaf(node.children[0], surfaceId);
  const next1 = closeLeaf(node.children[1], surfaceId);
  if (next0 === null && next1 === null) return null;
  if (next0 === null) return next1;
  if (next1 === null) return next0;
  if (next0 === node.children[0] && next1 === node.children[1]) return node;
  return { ...node, children: [next0, next1] };
}

export function activateSurfaceInTree(
  node: TileNode,
  surfaceId: string,
): TileNode {
  if (node.type === "leaf") {
    if (!leafHasSurface(node, surfaceId)) return node;
    return { ...node, surfaceId };
  }
  const next0 = activateSurfaceInTree(node.children[0], surfaceId);
  if (next0 !== node.children[0]) {
    return { ...node, children: [next0, node.children[1]] };
  }
  const next1 = activateSurfaceInTree(node.children[1], surfaceId);
  if (next1 !== node.children[1]) {
    return { ...node, children: [node.children[0], next1] };
  }
  return node;
}

export function resizeSplitTree(
  node: TileNode,
  splitId: string,
  sizes: [number, number],
): TileNode {
  if (node.type === "leaf") return node;
  if (node.id === splitId) {
    return { ...node, sizes: normalizePair(sizes[0], sizes[1]) };
  }
  const next0 = resizeSplitTree(node.children[0], splitId, sizes);
  if (next0 !== node.children[0]) {
    return { ...node, children: [next0, node.children[1]] };
  }
  const next1 = resizeSplitTree(node.children[1], splitId, sizes);
  if (next1 !== node.children[1]) {
    return { ...node, children: [node.children[0], next1] };
  }
  return node;
}

/** Defensive collapse pass: drop any split that lost a child, re-normalize. */
export function normalizeTreeAfterClose(
  node: TileNode | null,
): TileNode | null {
  if (!node) return null;
  if (node.type === "leaf") return node;
  const a = normalizeTreeAfterClose(node.children[0]);
  const b = normalizeTreeAfterClose(node.children[1]);
  if (!a && !b) return null;
  if (!a) return b;
  if (!b) return a;
  return { ...node, children: [a, b], sizes: normalizePair(node.sizes[0], node.sizes[1]) };
}

// --- Surface defaults ------------------------------------------------------

const DEFAULT_TITLES: Record<SurfaceKind, string> = {
  chat: "Chat",
  explorer: "Explorer",
  context: "Context",
  shell: "Shell",
  events: "Events",
  "token-timeline": "Token Timeline",
  "tool-detail": "Tool Detail",
  settings: "Settings",
  extension: "Extension",
  picker: "New pane",
};

export function defaultRegionForKind(kind: SurfaceKind): RegionId {
  switch (kind) {
    case "explorer":
    case "context":
    case "picker":
      return "right";
    case "shell":
    case "events":
    case "token-timeline":
      return "bottom";
    default:
      return "main";
  }
}

export function defaultClosePolicy(
  region: RegionId,
  isRootMain: boolean,
): SurfaceClosePolicy {
  if (region === "main") {
    // Root main chat is locked; secondary main chats collapse to their sibling.
    // `replace-with-empty-chat` stays supported but is opt-in, not a default.
    return isRootMain ? "locked" : "close-leaf";
  }
  if (isOptionalRegion(region)) return "close-region-if-last";
  return "close-leaf";
}

function materializeSurface(
  input: SurfaceOpenInput,
  region: RegionId,
  ids: IdFactory,
  isRootMain: boolean,
): SurfaceInstance {
  const id = input.surfaceId ?? ids("surface");
  const surfaceBinding = input.surfaceBinding ?? defaultSurfaceBindingForKind(input.kind, id);
  return {
    id,
    kind: input.kind,
    title: input.title ?? DEFAULT_TITLES[input.kind],
    closePolicy: input.closePolicy ?? defaultClosePolicy(region, isRootMain),
    regionAffinity: input.regionAffinity ?? region,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(surfaceBinding !== undefined ? { surfaceBinding } : {}),
    ...(input.extensionId !== undefined ? { extensionId: input.extensionId } : {}),
    ...(input.params !== undefined ? { params: input.params } : {}),
  };
}

function defaultSurfaceBindingForKind(
  kind: SurfaceKind,
  surfaceId: string,
): SurfaceBindingDescriptor | undefined {
  const scaffoldKey =
    kind === "explorer" ? "file_manager" :
    kind === "shell" ? "shell" :
    kind === "events" || kind === "token-timeline" ? "internal_notes" :
    undefined;
  if (!scaffoldKey) return undefined;
  return {
    direction: "bidirectional",
    mode: "follow-active-session",
    scaffoldKey,
    surfaceId,
  };
}

/** Singleton-ish dedupe: should `openSurface` focus an existing leaf instead? */
function matchingSurface(
  surfaces: Record<string, SurfaceInstance>,
  tree: TileNode | null,
  input: SurfaceOpenInput,
): SurfaceInstance | null {
  for (const leaf of leaves(tree)) {
    for (const surfaceId of leafSurfaceIds(leaf)) {
      const surface = surfaces[surfaceId];
      if (!surface || surface.kind !== input.kind) continue;
      if (input.kind === "chat") {
        if (input.sessionId && surface.sessionId === input.sessionId) return surface;
        continue;
      }
      if (input.extensionId && surface.extensionId !== input.extensionId) {
        continue;
      }
      return surface;
    }
  }
  return null;
}

// --- State helpers ---------------------------------------------------------

function cloneRegion(region: RegionLayout): RegionLayout {
  return { ...region, capabilities: { ...region.capabilities } };
}

function withRegion(
  state: WorkbenchLayoutState,
  regionId: RegionId,
  region: RegionLayout,
): WorkbenchLayoutState {
  return {
    ...state,
    regions: { ...state.regions, [regionId]: region },
  };
}

export function findSurfaceRegion(
  state: WorkbenchLayoutState,
  surfaceId: string,
): RegionId | null {
  for (const region of Object.values(state.regions)) {
    if (findLeaf(region.tree, surfaceId)) return region.id;
  }
  return null;
}

function firstSurfaceId(tree: TileNode | null): string | null {
  const list = leaves(tree);
  return list.length > 0 ? list[0].surfaceId : null;
}

function regionHasChat(
  state: WorkbenchLayoutState,
  tree: TileNode | null,
): boolean {
  return surfaceIdsInTree(tree).some((id) => state.surfaces[id]?.kind === "chat");
}

/**
 * Garbage-collect surfaces no longer referenced by any region tree, preserved
 * `previousTree`, floating overlay, or maximize restore snapshot.
 */
export function removeUnreferencedSurfaces(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  const referenced = new Set<string>();
  for (const region of Object.values(state.regions)) {
    for (const surfaceId of surfaceIdsInTree(region.tree)) referenced.add(surfaceId);
    for (const leaf of leaves(region.previousTree ?? null)) {
      for (const surfaceId of leafSurfaceIds(leaf)) referenced.add(surfaceId);
    }
  }
  for (const overlay of state.floating) {
    if (overlay.ref.type === "surface") referenced.add(overlay.ref.surfaceId);
  }
  if (state.maximized) {
    referenced.add(state.maximized.surfaceId);
    for (const leaf of leaves(state.maximized.restore.tree)) {
      for (const surfaceId of leafSurfaceIds(leaf)) referenced.add(surfaceId);
    }
  }
  const surfaces: Record<string, SurfaceInstance> = {};
  let changed = false;
  for (const [id, surface] of Object.entries(state.surfaces)) {
    if (referenced.has(id)) surfaces[id] = surface;
    else changed = true;
  }
  return changed ? { ...state, surfaces } : state;
}

/**
 * Guarantee the structural contract for `main`: it exists, has a non-null tree,
 * and contains at least one chat surface. Creates an empty chat if needed.
 */
export function ensureMainInvariant(
  state: WorkbenchLayoutState,
  ids: IdFactory,
): WorkbenchLayoutState {
  const main = state.regions.main;
  if (main && main.tree && regionHasChat(state, main.tree)) {
    return state;
  }
  const surface: SurfaceInstance = {
    id: ids("surface"),
    kind: "chat",
    title: DEFAULT_TITLES.chat,
    closePolicy: "locked",
    regionAffinity: "main",
  };
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: surface.id };
  const nextMain: RegionLayout = {
    ...(main ?? defaultRegionLayout("main")),
    mode: "open",
    tree: leaf,
    activeSurfaceId: surface.id,
  };
  let next = withRegion(state, "main", nextMain);
  next = { ...next, surfaces: { ...next.surfaces, [surface.id]: surface } };
  if (!next.surfaces[next.activeSurfaceId]) {
    next = { ...next, activeSurfaceId: surface.id, activeRegionId: "main" };
  }
  return next;
}

function refocusAfterRemoval(
  state: WorkbenchLayoutState,
  removedSurfaceId: string,
): WorkbenchLayoutState {
  if (state.activeSurfaceId !== removedSurfaceId) return state;
  const activeRegion = state.regions[state.activeRegionId];
  const fallbackInRegion = firstSurfaceId(activeRegion?.tree ?? null);
  if (fallbackInRegion) {
    return { ...state, activeSurfaceId: fallbackInRegion };
  }
  const mainSurface = firstSurfaceId(state.regions.main.tree);
  return {
    ...state,
    activeRegionId: "main",
    activeSurfaceId: mainSurface ?? state.activeSurfaceId,
  };
}

// --- Region defaults & default layout --------------------------------------

const REGION_CAPABILITIES: Record<RegionId, RegionLayout["capabilities"]> = {
  left: { close: true, collapse: true, resize: true, tile: false },
  main: { close: false, collapse: false, resize: false, tile: true },
  right: { close: true, collapse: true, resize: true, tile: true },
  bottom: { close: true, collapse: true, resize: true, tile: true },
};

const REGION_DEFAULT_SIZE: Record<RegionId, number> = {
  left: 0.18,
  main: 1,
  right: 0.3,
  bottom: 0.3,
};

export function defaultRegionLayout(regionId: RegionId): RegionLayout {
  return {
    id: regionId,
    mode: regionId === "main" ? "open" : "closed",
    capabilities: { ...REGION_CAPABILITIES[regionId] },
    tree: null,
    activeSurfaceId: null,
    size: REGION_DEFAULT_SIZE[regionId],
  };
}

/**
 * Default tile tree for an optional region when it is opened with no preserved
 * `previousTree`. Right defaults to a tabbed Explorer stack; bottom to a shell.
 */
export function defaultRegionTree(
  regionId: OptionalRegionId,
  ids: IdFactory,
): { tree: TileNode; surfaces: SurfaceInstance[]; activeSurfaceId: string } {
  const make = (kind: SurfaceKind): { leaf: TileLeaf; surface: SurfaceInstance } => {
    const surface = materializeSurface({ kind }, regionId, ids, false);
    return { leaf: { id: ids("leaf"), type: "leaf", surfaceId: surface.id }, surface };
  };
  if (regionId === "right") {
    const explorer = make("explorer");
    const context = make("context");
    return {
      tree: {
        ...explorer.leaf,
        tabSurfaceIds: [explorer.surface.id, context.surface.id],
      },
      surfaces: [explorer.surface, context.surface],
      activeSurfaceId: explorer.surface.id,
    };
  }
  if (regionId === "bottom") {
    const shell = make("shell");
    return { tree: shell.leaf, surfaces: [shell.surface], activeSurfaceId: shell.surface.id };
  }
  // left has no tile tree in the first pass.
  const placeholder = make("settings");
  return { tree: placeholder.leaf, surfaces: [placeholder.surface], activeSurfaceId: placeholder.surface.id };
}

export function createDefaultLayout(ids: IdFactory): WorkbenchLayoutState {
  const rootChat = materializeSurface({ kind: "chat", title: "New conversation" }, "main", ids, true);
  const rootLeaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: rootChat.id };

  const surfaces: Record<string, SurfaceInstance> = { [rootChat.id]: rootChat };

  const regions: Record<RegionId, RegionLayout> = {
    left: { ...defaultRegionLayout("left"), mode: "open" },
    main: {
      ...defaultRegionLayout("main"),
      mode: "open",
      tree: rootLeaf,
      activeSurfaceId: rootChat.id,
    },
    right: defaultRegionLayout("right"),
    bottom: defaultRegionLayout("bottom"),
  };

  return {
    schemaVersion: 2,
    activeRegionId: "main",
    activeSurfaceId: rootChat.id,
    regions,
    surfaces,
    floating: [],
    maximized: null,
  };
}

// --- Command reducers ------------------------------------------------------

export function openSurface(
  state: WorkbenchLayoutState,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  const regionId = input.regionAffinity ?? defaultRegionForKind(input.kind);
  let region = cloneRegion(state.regions[regionId]);
  let next = state;

  // Reopen a closed optional region (restoring its preserved tree if any).
  if (regionId !== "main" && region.mode !== "open") {
    next = restoreRegion(next, regionId as OptionalRegionId, ids);
    region = cloneRegion(next.regions[regionId]);
  }

  const existing = matchingSurface(next.surfaces, region.tree, input);
  if (existing) {
    return { state: focusSurface(next, existing.id), surfaceId: existing.id };
  }

  const surface = materializeSurface(input, regionId, ids, false);
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: surface.id };

  let tree: TileNode;
  if (!region.tree) {
    tree = leaf;
  } else {
    const anchor = region.activeSurfaceId ?? firstSurfaceId(region.tree);
    tree = !anchor
      ? leaf
      : input.placement === "tab"
        ? addTabToLeaf(region.tree, anchor, surface.id)
        : splitLeaf(region.tree, anchor, "row", leaf, ids("split"));
  }

  region = { ...region, mode: "open", tree, activeSurfaceId: surface.id };
  next = withRegion(next, regionId, region);
  next = {
    ...next,
    surfaces: { ...next.surfaces, [surface.id]: surface },
    activeRegionId: regionId,
    activeSurfaceId: surface.id,
  };
  next = ensureMainInvariant(next, ids);
  return { state: next, surfaceId: surface.id };
}

export function replaceRegionSurface(
  state: WorkbenchLayoutState,
  regionId: Exclude<RegionId, "left">,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  const region = cloneRegion(state.regions[regionId]);
  const surface = materializeSurface(
    { ...input, regionAffinity: regionId },
    regionId,
    ids,
    regionId === "main" && input.kind === "chat",
  );
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: surface.id };
  let next = withRegion(state, regionId, {
    ...region,
    mode: "open",
    tree: leaf,
    activeSurfaceId: surface.id,
  });
  next = {
    ...next,
    activeRegionId: regionId,
    activeSurfaceId: surface.id,
    surfaces: {
      ...next.surfaces,
      [surface.id]: surface,
    },
  };
  const checked =
    regionId === "main" && input.kind !== "chat"
      ? next
      : ensureMainInvariant(next, ids);
  return { state: removeUnreferencedSurfaces(checked), surfaceId: surface.id };
}

// Swap one surface for another IN PLACE: same leaf, same tab stack, same
// splits. This is the picker's "become the chosen surface" primitive -
// replaceRegionSurface collapses the region tree, which would destroy
// neighboring tabs/splits.
export function convertSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  const current = state.surfaces[surfaceId];
  if (!current) return { state, surfaceId };
  const regionId = current.regionAffinity;
  const region = cloneRegion(state.regions[regionId]);
  const surface = materializeSurface(
    { ...input, regionAffinity: regionId },
    regionId,
    ids,
    false,
  );
  const swap = (node: TileNode): TileNode => {
    if (node.type === "leaf") {
      if (!leafHasSurface(node, surfaceId)) return node;
      return {
        ...node,
        surfaceId: node.surfaceId === surfaceId ? surface.id : node.surfaceId,
        tabSurfaceIds: node.tabSurfaceIds?.map((id) =>
          id === surfaceId ? surface.id : id,
        ),
      };
    }
    return {
      ...node,
      children: [swap(node.children[0]), swap(node.children[1])] as [
        TileNode,
        TileNode,
      ],
    };
  };
  const surfaces = { ...state.surfaces, [surface.id]: surface };
  delete surfaces[surfaceId];
  let next = withRegion(state, regionId, {
    ...region,
    tree: region.tree ? swap(region.tree) : region.tree,
    activeSurfaceId:
      region.activeSurfaceId === surfaceId
        ? surface.id
        : region.activeSurfaceId,
  });
  next = {
    ...next,
    surfaces,
    activeSurfaceId:
      next.activeSurfaceId === surfaceId ? surface.id : next.activeSurfaceId,
  };
  return { state: next, surfaceId: surface.id };
}

export function splitSurface(
  state: WorkbenchLayoutState,
  sourceSurfaceId: string,
  direction: TileDirection,
  input: SurfaceOpenInput,
  ids: IdFactory,
  placement: TilePlacement = "after",
): OpenResult {
  const regionId = findSurfaceRegion(state, sourceSurfaceId);
  if (!regionId) return { state, surfaceId: "" };
  const region = cloneRegion(state.regions[regionId]);
  if (!region.tree) return { state, surfaceId: "" };

  const surface = materializeSurface(input, regionId, ids, false);
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: surface.id };
  const sourceTree = activateSurfaceInTree(region.tree, sourceSurfaceId);
  const tree = splitLeaf(
    sourceTree,
    sourceSurfaceId,
    direction,
    leaf,
    ids("split"),
    placement,
  );

  let next = withRegion(state, regionId, {
    ...region,
    tree,
    activeSurfaceId: surface.id,
  });
  next = {
    ...next,
    surfaces: { ...next.surfaces, [surface.id]: surface },
    activeRegionId: regionId,
    activeSurfaceId: surface.id,
  };
  next = ensureMainInvariant(next, ids);
  return { state: next, surfaceId: surface.id };
}

export function closeSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
  ids: IdFactory,
): WorkbenchLayoutState {
  const surface = state.surfaces[surfaceId];
  if (!surface) return state;
  if (surface.closePolicy === "locked") return state;

  const regionId = findSurfaceRegion(state, surfaceId);
  if (!regionId) return state;
  const region = cloneRegion(state.regions[regionId]);
  if (!region.tree) return state;

  // Replace-with-empty-chat: swap the leaf for a fresh empty chat in place.
  if (surface.closePolicy === "replace-with-empty-chat") {
    const replacement = materializeSurface({ kind: "chat" }, regionId, ids, false);
    const replacementLeaf: TileLeaf = {
      id: ids("leaf"),
      type: "leaf",
      surfaceId: replacement.id,
    };
    const tree = replaceLeaf(region.tree, surfaceId, replacementLeaf);
    let next = withRegion(state, regionId, {
      ...region,
      tree,
      activeSurfaceId: replacement.id,
    });
    next = { ...next, surfaces: { ...next.surfaces, [replacement.id]: replacement } };
    next = refocusAfterRemovalReplacing(next, surfaceId, replacement.id, regionId);
    next = ensureMainInvariant(next, ids);
    return removeUnreferencedSurfaces(next);
  }

  const prevTree = region.tree;
  const nextTree = closeLeaf(region.tree, surfaceId);

  let next: WorkbenchLayoutState;
  if (nextTree === null && isOptionalRegion(regionId)) {
    // Final leaf in an optional region: close the region, preserve for restore.
    next = withRegion(state, regionId, {
      ...region,
      mode: "closed",
      tree: null,
      previousTree: prevTree,
      activeSurfaceId: null,
    });
    next = { ...next, activeRegionId: "main" };
  } else {
    next = withRegion(state, regionId, {
      ...region,
      tree: nextTree,
      activeSurfaceId: firstSurfaceId(nextTree),
    });
  }

  next = refocusAfterRemoval(next, surfaceId);
  next = ensureMainInvariant(next, ids);
  return removeUnreferencedSurfaces(next);
}

function refocusAfterRemovalReplacing(
  state: WorkbenchLayoutState,
  removedSurfaceId: string,
  replacementSurfaceId: string,
  regionId: RegionId,
): WorkbenchLayoutState {
  if (state.activeSurfaceId !== removedSurfaceId) return state;
  return { ...state, activeRegionId: regionId, activeSurfaceId: replacementSurfaceId };
}

export function moveSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
  targetRegion: Exclude<RegionId, "left">,
  ids: IdFactory,
  targetSurfaceId?: string,
): WorkbenchLayoutState {
  const sourceRegionId = findSurfaceRegion(state, surfaceId);
  if (!sourceRegionId || sourceRegionId === targetRegion) return state;
  const surface = state.surfaces[surfaceId];
  if (!surface) return state;
  if (surface.closePolicy === "locked") return state;

  // Detach from source.
  const source = cloneRegion(state.regions[sourceRegionId]);
  const sourcePrev = source.tree;
  const sourceTree = source.tree ? closeLeaf(source.tree, surfaceId) : null;

  let next: WorkbenchLayoutState;
  if (sourceTree === null && isOptionalRegion(sourceRegionId)) {
    next = withRegion(state, sourceRegionId, {
      ...source,
      mode: "closed",
      tree: null,
      previousTree: sourcePrev,
      activeSurfaceId: null,
    });
  } else {
    next = withRegion(state, sourceRegionId, {
      ...source,
      tree: sourceTree,
      activeSurfaceId: firstSurfaceId(sourceTree),
    });
  }

  // Re-home the surface affinity and attach to target.
  const movedSurface: SurfaceInstance = { ...surface, regionAffinity: targetRegion };
  next = { ...next, surfaces: { ...next.surfaces, [surfaceId]: movedSurface } };

  let target = cloneRegion(next.regions[targetRegion]);
  if (target.mode !== "open" && targetRegion !== "main") {
    next = restoreRegion(next, targetRegion as OptionalRegionId, ids);
    target = cloneRegion(next.regions[targetRegion]);
  }
  const movedLeaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId };
  let targetTree: TileNode;
  if (!target.tree) {
    targetTree = movedLeaf;
  } else {
    const anchor =
      (targetSurfaceId && findLeaf(target.tree, targetSurfaceId)
        ? targetSurfaceId
        : target.activeSurfaceId) ?? firstSurfaceId(target.tree);
    targetTree = anchor
      ? splitLeaf(target.tree, anchor, "row", movedLeaf, ids("split"))
      : movedLeaf;
  }
  next = withRegion(next, targetRegion, {
    ...target,
    mode: "open",
    tree: targetTree,
    activeSurfaceId: surfaceId,
  });
  next = { ...next, activeRegionId: targetRegion, activeSurfaceId: surfaceId };
  next = ensureMainInvariant(next, ids);
  return removeUnreferencedSurfaces(next);
}

export function focusSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
): WorkbenchLayoutState {
  const regionId = findSurfaceRegion(state, surfaceId);
  if (!regionId) return state;
  const region = cloneRegion(state.regions[regionId]);
  const tree = region.tree ? activateSurfaceInTree(region.tree, surfaceId) : region.tree;
  const next = withRegion(state, regionId, { ...region, tree, activeSurfaceId: surfaceId });
  return { ...next, activeRegionId: regionId, activeSurfaceId: surfaceId };
}

export function resizeSplit(
  state: WorkbenchLayoutState,
  splitId: string,
  sizes: [number, number],
): WorkbenchLayoutState {
  for (const region of Object.values(state.regions)) {
    if (!region.tree) continue;
    if (!findSplitById(region.tree, splitId)) continue;
    const tree = resizeSplitTree(region.tree, splitId, sizes);
    if (tree === region.tree) return state;
    return withRegion(state, region.id, { ...cloneRegion(region), tree });
  }
  return state;
}

// --- Maximize --------------------------------------------------------------

export function maximizeSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
): WorkbenchLayoutState {
  const regionId = findSurfaceRegion(state, surfaceId);
  if (!regionId) return state;
  const region = state.regions[regionId];
  const maximized: MaximizedSurface = {
    surfaceId,
    regionId,
    restore: { tree: region.tree, activeSurfaceId: region.activeSurfaceId },
  };
  return {
    ...state,
    maximized,
    activeRegionId: regionId,
    activeSurfaceId: surfaceId,
  };
}

export function restoreMaximizedSurface(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  if (!state.maximized) return state;
  // GC: the maximize snapshot may have been the last reference to a surface
  // (e.g. its region was closed while maximized). Drop orphans on restore.
  return removeUnreferencedSurfaces({ ...state, maximized: null });
}

// --- Floating overlays -----------------------------------------------------

const DEFAULT_FLOATING_BOUNDS: WindowBounds = {
  x: 96,
  y: 72,
  width: 760,
  height: 560,
};

function nextFloatingZ(floating: FloatingOverlay[]): number {
  return floating.reduce((max, o) => Math.max(max, o.zIndex), 100) + 1;
}

/** Detach a tiled surface from its region and float it as an overlay. */
export function floatSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
  ids: IdFactory,
  bounds?: Partial<WindowBounds>,
): WorkbenchLayoutState {
  const surface = state.surfaces[surfaceId];
  if (!surface || surface.closePolicy === "locked") return state;
  const regionId = findSurfaceRegion(state, surfaceId);
  if (!regionId) return state;

  const region = cloneRegion(state.regions[regionId]);
  const prevTree = region.tree;
  const nextTree = region.tree ? closeLeaf(region.tree, surfaceId) : null;
  let next: WorkbenchLayoutState;
  if (nextTree === null && isOptionalRegion(regionId)) {
    next = withRegion(state, regionId, {
      ...region,
      mode: "closed",
      tree: null,
      previousTree: prevTree,
      activeSurfaceId: null,
    });
  } else {
    next = withRegion(state, regionId, {
      ...region,
      tree: nextTree,
      activeSurfaceId: firstSurfaceId(nextTree),
    });
  }

  const overlay: FloatingOverlay = {
    id: ids("overlay"),
    ref: { type: "surface", surfaceId },
    bounds: { ...DEFAULT_FLOATING_BOUNDS, ...bounds },
    state: "normal",
    zIndex: nextFloatingZ(next.floating),
  };
  next = { ...next, floating: [...next.floating, overlay] };
  next = refocusAfterRemoval(next, surfaceId);
  return ensureMainInvariant(next, ids);
}

export function focusFloatingSurface(
  state: WorkbenchLayoutState,
  overlayId: string,
): WorkbenchLayoutState {
  const overlay = state.floating.find((o) => o.id === overlayId);
  if (!overlay) return state;
  const zIndex = nextFloatingZ(state.floating);
  const floating = state.floating.map((o) =>
    o.id === overlayId ? { ...o, state: "normal" as const, zIndex } : o,
  );
  const active =
    overlay.ref.type === "surface" ? overlay.ref.surfaceId : state.activeSurfaceId;
  return { ...state, floating, activeSurfaceId: active };
}

export function moveFloatingOverlay(
  state: WorkbenchLayoutState,
  overlayId: string,
  bounds: WindowBounds,
): WorkbenchLayoutState {
  const floating = state.floating.map((o) =>
    o.id === overlayId ? { ...o, bounds } : o,
  );
  return { ...state, floating };
}

/** Close a floating overlay. Its surface is GC'd (it was detached on float). */
export function closeFloatingSurface(
  state: WorkbenchLayoutState,
  overlayId: string,
  ids: IdFactory,
): WorkbenchLayoutState {
  if (!state.floating.some((o) => o.id === overlayId)) return state;
  const next = {
    ...state,
    floating: state.floating.filter((o) => o.id !== overlayId),
  };
  return removeUnreferencedSurfaces(ensureMainInvariant(next, ids));
}

/** Dock a floating overlay's surface back into a region through the tree. */
export function dockFloatingSurface(
  state: WorkbenchLayoutState,
  overlayId: string,
  targetRegion: Exclude<RegionId, "left">,
  ids: IdFactory,
): WorkbenchLayoutState {
  const overlay = state.floating.find((o) => o.id === overlayId);
  if (!overlay || overlay.ref.type !== "surface") return state;
  const surfaceId = overlay.ref.surfaceId;
  let next: WorkbenchLayoutState = {
    ...state,
    floating: state.floating.filter((o) => o.id !== overlayId),
  };
  const surface = next.surfaces[surfaceId];
  if (!surface) return removeUnreferencedSurfaces(ensureMainInvariant(next, ids));

  let target = cloneRegion(next.regions[targetRegion]);
  if (target.mode !== "open" && targetRegion !== "main") {
    next = restoreRegion(next, targetRegion as OptionalRegionId, ids);
    target = cloneRegion(next.regions[targetRegion]);
  }
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId };
  let tree: TileNode;
  if (!target.tree) {
    tree = leaf;
  } else {
    const anchor = target.activeSurfaceId ?? firstSurfaceId(target.tree);
    tree = anchor
      ? splitLeaf(target.tree, anchor, "row", leaf, ids("split"))
      : leaf;
  }
  next = withRegion(next, targetRegion, {
    ...target,
    mode: "open",
    tree,
    activeSurfaceId: surfaceId,
  });
  next = {
    ...next,
    surfaces: {
      ...next.surfaces,
      [surfaceId]: { ...surface, regionAffinity: targetRegion },
    },
    activeRegionId: targetRegion,
    activeSurfaceId: surfaceId,
  };
  return ensureMainInvariant(next, ids);
}

// --- Region mode commands --------------------------------------------------

export function openRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
  ids: IdFactory,
): WorkbenchLayoutState {
  return restoreRegion(state, regionId, ids);
}

export function closeRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
): WorkbenchLayoutState {
  const region = cloneRegion(state.regions[regionId]);
  if (region.mode === "closed") return state;
  let next = withRegion(state, regionId, {
    ...region,
    mode: "closed",
    previousTree: region.tree ?? region.previousTree ?? null,
    tree: null,
    activeSurfaceId: null,
  });
  if (next.activeRegionId === regionId) {
    next = {
      ...next,
      activeRegionId: "main",
      activeSurfaceId:
        firstSurfaceId(next.regions.main.tree) ?? next.activeSurfaceId,
    };
  }
  return removeUnreferencedSurfaces(next);
}

export function collapseRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
): WorkbenchLayoutState {
  const region = cloneRegion(state.regions[regionId]);
  if (region.mode === "collapsed") return state;
  return withRegion(state, regionId, { ...region, mode: "collapsed" });
}

export function restoreRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
  ids: IdFactory,
): WorkbenchLayoutState {
  const region = cloneRegion(state.regions[regionId]);
  if (region.tree) {
    return withRegion(state, regionId, { ...region, mode: "open" });
  }
  if (region.previousTree) {
    return withRegion(state, regionId, {
      ...region,
      mode: "open",
      tree: region.previousTree,
      previousTree: null,
      activeSurfaceId: firstSurfaceId(region.previousTree),
    });
  }
  if (regionId === "left") {
    return withRegion(state, regionId, { ...region, mode: "open" });
  }
  const created = defaultRegionTree(regionId, ids);
  const surfaces = { ...state.surfaces };
  for (const surface of created.surfaces) surfaces[surface.id] = surface;
  const next = withRegion({ ...state, surfaces }, regionId, {
    ...region,
    mode: "open",
    tree: created.tree,
    previousTree: null,
    activeSurfaceId: created.activeSurfaceId,
  });
  return next;
}

export function resizeRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
  size: number,
): WorkbenchLayoutState {
  const clamped = Number.isFinite(size) ? Math.min(0.9, Math.max(0.05, size)) : state.regions[regionId].size;
  const region = cloneRegion(state.regions[regionId]);
  if (region.size === clamped) return state;
  return withRegion(state, regionId, { ...region, size: clamped });
}

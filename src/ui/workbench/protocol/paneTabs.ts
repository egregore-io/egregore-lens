import { paneSplittingEnabled } from "@/lib/buildFeatures";
import { TASK_DISCUSSION_RESOLVER_ID } from "@/ports/extensions/taskDiscussionTarget";
import type {
  SurfaceInstance,
  SurfaceOpenInput,
  TileLeaf,
  TileNode,
  TileSplit,
  WorkbenchLayoutState,
} from "./tiling";

// ---------------------------------------------------------------------------
// Panes and their tabs (story 1). A pane is a TileLeaf of the work
// area's tile tree; its tabs are `tabSurfaceIds` in order; its active tab is
// `surfaceId`. Pure helpers only: the reducer (layoutReducer.openTab/moveTab)
// does the state changes.
// ---------------------------------------------------------------------------

/** Where a new tab goes. */
export type PaneTarget =
  /** The main (top, chat) pane: the first pane holding a chat, else the first pane. */
  | "main"
  /** The work area's bottom split, spanning the work area; created if absent. */
  | "bottom"
  /** A tab in the pane to the right of the current one (split if none). Never a default. */
  | "right"
  /** A tab in the pane below the current one (split if none). Never a default. */
  | "below"
  /** A tab in the current pane. */
  | "current"
  /** The right rail (outside the work area): the window's static Files and
   * Browser tabs live there by default (railfix). */
  | "rail";

/** The kinds the default-placement table knows. */
export type TabPlacementKind =
  | "chat"
  | "terminal"
  | "browser"
  | "file"
  | "ticket"
  | "page"
  | "plugin"
  | "other";

/**
 * Default placement per kind. From the approved main design mock-up (Operator,
 * ): the top pane holds the chat and takes tickets, pages and plugin
 * views as tabs in its strip; terminals go into the bottom split. Operator's
 * ruling in the earlier design (railfix) overrides main design for the window's two
 * static tabs: the Files tab (a chat file link, any file open) and the Browser
 * open in the right rail, as they did before. The ONE table: change a
 * default here. An opener may still name its own target ("Open as tab in
 * main", Move to center).
 */
export const DEFAULT_PANE_TARGET: Readonly<Record<TabPlacementKind, PaneTarget>> = {
  chat: "main",
  file: "rail",
  ticket: "main",
  page: "main",
  plugin: "main",
  terminal: "bottom",
  browser: "rail",
  other: "current",
};

type PlacementSource = Pick<
  SurfaceInstance,
  | "kind"
  | "sessionId"
  | "chatBinding"
  | "extensionId"
  | "extensionSurfaceId"
  | "params"
  | "terminalBinding"
  | "presentation"
>;

export function tabPlacementKindOf(source: PlacementSource): TabPlacementKind {
  // A chat-bound thing is a chat, unless it is a ticket's discussion.
  if (source.chatBinding?.resolverId === TASK_DISCUSSION_RESOLVER_ID) return "ticket";
  if (source.chatBinding) return "chat";
  if (source.kind === "chat" || source.presentation === "chat") return "chat";
  switch (source.kind) {
    case "terminal":
    case "shell":
      return "terminal";
    case "browser":
      return "browser";
    case "files":
    case "mockups":
      return "file";
    case "page":
      return "page";
    case "extension":
      return "plugin";
    default:
      return "other";
  }
}

export function defaultPaneTargetFor(source: PlacementSource): PaneTarget {
  return DEFAULT_PANE_TARGET[tabPlacementKindOf(source)];
}

/** A window's static tab (one per window, holding its
 *  files or pages as sub-tabs): the Files tab and the Browser tab. A restore
 * never prunes one from main. */
export function isStaticWindowTab(surface: Pick<SurfaceInstance, "kind"> | null | undefined): boolean {
  return surface?.kind === "files" || surface?.kind === "browser";
}

/** A pane's tabs, in order (the active tab included once). */
export function leafTabIds(leaf: TileLeaf): string[] {
  if (!leaf.tabSurfaceIds?.length) return [leaf.surfaceId];
  return [...new Set([...leaf.tabSurfaceIds, leaf.surfaceId])];
}

export function treeLeaves(node: TileNode | null | undefined): TileLeaf[] {
  if (!node) return [];
  if (node.type === "leaf") return [node];
  return [...treeLeaves(node.children[0]), ...treeLeaves(node.children[1])];
}

export function findLeafById(
  node: TileNode | null | undefined,
  leafId: string,
): TileLeaf | null {
  return treeLeaves(node).find((leaf) => leaf.id === leafId) ?? null;
}

export function leafHoldingSurface(
  node: TileNode | null | undefined,
  surfaceId: string,
): TileLeaf | null {
  return treeLeaves(node).find((leaf) => leafTabIds(leaf).includes(surfaceId)) ?? null;
}

/** Root-to-node path of splits above `leafId` (each with the side it took). */
function pathToLeaf(
  node: TileNode,
  leafId: string,
): { split: TileSplit; side: 0 | 1 }[] | null {
  if (node.type === "leaf") return node.id === leafId ? [] : null;
  for (const side of [0, 1] as const) {
    const sub = pathToLeaf(node.children[side], leafId);
    if (sub) return [{ split: node, side }, ...sub];
  }
  return null;
}

/**
 * The pane right of (or below) `leafId`: the first pane of the nearest row
 * (column) split where `leafId` sits in the first half. Null when none.
 */
export function neighborLeaf(
  tree: TileNode | null | undefined,
  leafId: string,
  side: "right" | "below",
): TileLeaf | null {
  if (!tree) return null;
  const path = pathToLeaf(tree, leafId);
  if (!path) return null;
  const direction = side === "right" ? "row" : "column";
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const step = path[index]!;
    if (step.split.direction === direction && step.side === 0) {
      return treeLeaves(step.split.children[1])[0] ?? null;
    }
  }
  return null;
}

/** The main pane: the first pane of the top part holding a chat, else the
 * top part's first pane (the bottom split is never the main pane). */
export function mainPaneLeaf(state: WorkbenchLayoutState): TileLeaf | null {
  const tree = state.regions.main?.tree;
  const top =
    tree && tree.type === "split" && tree.direction === "column" ? tree.children[0] : tree;
  const leaves = treeLeaves(top);
  return (
    leaves.find((leaf) =>
      leafTabIds(leaf).some((id) => {
        const surface = state.surfaces[id];
        return surface ? tabPlacementKindOf(surface) === "chat" : false;
      }),
    ) ??
    leaves[0] ??
    null
  );
}

/** The pane you are in: the one holding `from`, else main's active tab, else the first. */
export function currentPaneLeaf(
  state: WorkbenchLayoutState,
  from?: string | null,
): TileLeaf | null {
  const tree = state.regions.main?.tree;
  return (
    (from ? leafHoldingSurface(tree, from) : null) ??
    (state.regions.main?.activeSurfaceId
      ? leafHoldingSurface(tree, state.regions.main.activeSurfaceId)
      : null) ??
    treeLeaves(tree)[0] ??
    null
  );
}

export type PaneTargetResolution =
  | { kind: "tab"; leafId: string }
  /** replace the pane's shown thing (main shows its one thing). */
  | { kind: "replace"; leafId: string }
  | { kind: "split"; leafId: string; edge: PaneEdge }
  /** A new bottom split under the whole work area (main design's shell row). */
  | { kind: "split-root"; edge: "bottom" }
  /** Not the work area: the right rail (railfix). */
  | { kind: "rail" };

export type PaneEdge = "left" | "right" | "top" | "bottom";

/**
 * whether a work-area pane draws its tab strip. The ONE decision:
 * the main pane shows its one thing with no strip, and draws the strip only
 * once it holds a second (deliberately tabbed-in) tab, or while a tab is
 * being dragged (so its strip is a drop target). Every other pane keeps it.
 */
export function paneShowsTabStrip(
  state: WorkbenchLayoutState,
  leaf: TileLeaf,
  tabDragActive: boolean,
): boolean {
  if (mainPaneLeaf(state)?.id !== leaf.id) return true;
  return tabDragActive || leafTabIds(leaf).length > 1;
}

/** The work area's bottom split: the first pane of the lower half of a root
 * column split. Null when the work area has no bottom split yet. */
export function bottomPaneLeaf(tree: TileNode | null | undefined): TileLeaf | null {
  if (!tree || tree.type === "leaf" || tree.direction !== "column") return null;
  return treeLeaves(tree.children[1])[0] ?? null;
}

/**
 * Where panes do not split: the work-area pane a tab joins instead of making
 * one beside `leaf`. A terminal belongs to the bottom pane (null when there is
 * none yet), and nothing else is put among the terminals.
 */
export function paneInsteadOfSplit(
  tree: TileNode,
  leaf: TileLeaf,
  isTerminal: boolean,
): TileLeaf | null {
  const bottom = bottomPaneLeaf(tree);
  if (isTerminal) return bottom;
  return bottom?.id === leaf.id ? treeLeaves(tree)[0]! : leaf;
}

/**
 * Where a new tab of `input` lands in the work area: the kind's default
 * (DEFAULT_PANE_TARGET) unless the opener names a target.
 */
export function resolvePaneTarget(
  state: WorkbenchLayoutState,
  input: SurfaceOpenInput,
  options: { target?: PaneTarget; from?: string | null; asTab?: boolean } = {},
  splitting = paneSplittingEnabled,
): PaneTargetResolution | null {
  const tree = state.regions.main?.tree;
  if (!tree) return null;
  const target = options.target ?? defaultPaneTargetFor(input);
  const current = currentPaneLeaf(state, options.from);
  if (!current) return null;
  if (!splitting && (target === "bottom" || target === "right" || target === "below")) {
    const pane = paneInsteadOfSplit(tree, current, tabPlacementKindOf(input) === "terminal");
    return pane ? { kind: "tab", leafId: pane.id } : { kind: "split-root", edge: "bottom" };
  }
  switch (target) {
    case "rail":
      return { kind: "rail" };
    case "current":
      return { kind: "tab", leafId: current.id };
    case "main": {
      // (Operator): "by default tabs don't show on main". A plain open
      // into main replaces its shown thing; a second tab there comes only
      // from a deliberate tab-in (moveTab onto its strip, or a dwell).
      const main = mainPaneLeaf(state) ?? current;
      // "Open as tab in main" (Operator, r2) tabs in deliberately. The Files tab
      // is a window's static tab (one per window, holding
      // its files as sub-tabs): it joins beside the chat.
      if (options.asTab || tabPlacementKindOf(input) === "file") return { kind: "tab", leafId: main.id };
      return { kind: "replace", leafId: main.id };
    }
    case "bottom": {
      const bottom = bottomPaneLeaf(tree);
      return bottom ? { kind: "tab", leafId: bottom.id } : { kind: "split-root", edge: "bottom" };
    }
    case "right":
    case "below": {
      const neighbor = neighborLeaf(tree, current.id, target);
      if (neighbor) return { kind: "tab", leafId: neighbor.id };
      return { kind: "split", leafId: current.id, edge: target === "right" ? "right" : "bottom" };
    }
  }
}

/** Where a dragged tab is dropped: a strip position, or a pane edge/centre. */
export type TabDropTarget =
  | { kind: "tab"; leafId: string; index?: number }
  | { kind: "split"; leafId: string; edge: PaneEdge };

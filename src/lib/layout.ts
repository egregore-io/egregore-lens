// Layout types. Surfaces are referenced by string id; the surface registry
// (lib/surfaces.ts) maps id → component. The shell renders a LayoutNode tree
// without knowing whether a surface is scaffold-backed or a primary surface.

export type SlotKind = "rail" | "center" | "side" | "dock" | "window";

export type LayoutNode = SplitNode | TabsNode;

export interface SplitNode {
  type: "split";
  direction: "horizontal" | "vertical";
  children: LayoutNode[];
  sizes?: number[];
  minSizes?: number[];
  maxSizes?: number[];
}

export interface TabsNode {
  type: "tabs";
  slot: SlotKind;
  // Surface ids in tab order. Empty means "no content".
  surfaces: string[];
  active?: string;
  // Hide this leaf when `surfaces` is empty (e.g. the right pane collapses
  // when no file is open).
  collapseWhenEmpty?: boolean;
}

// Modes are layout presets over the shared surface set. Pluggable: a third
// party can register a new mode the same way as the built-ins.
export interface ModeDef {
  id: string;
  name: string;
  defaultLayout: LayoutNode;
  // Project mode = true (drag-to-split, tab-tear). Generalist/Terminal = false.
  allowUserSplits: boolean;
}

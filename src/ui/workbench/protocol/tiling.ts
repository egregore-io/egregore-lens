import type {
  FloatingWindowState,
  SurfaceAssociation,
  WindowBounds,
  WorkbenchPane,
} from "./panes";
import type { ChatPaneBinding } from "./chatPaneBinding";
import type { ContextScopeBinding } from "./contextScopeBinding";
import type { TerminalPaneBinding } from "./terminalBinding";
import type { PaneContextBinding } from "./paneContextBinding";
import type { NavProvenance } from "../contracts/conformanceGate";

// ---------------------------------------------------------------------------
// Surface tiling multiplexer - core domain types.
//
// These types describe STRUCTURAL layout only: region modes, binary tile trees,
// split ratios, surface references, and maximize/floating refs. They must never
// carry stream text, file content, tool output, measured DOM sizes, or any
// feature-private state. See the design notes.
// ---------------------------------------------------------------------------

/** Workbench regions. `main` is the only permanent region. */
export type RegionId = "left" | "main" | "right" | "bottom";

export type SurfaceCardinality = 1;

/** Regions that own a tile tree and may be closed (everything but `main`). */
export type OptionalRegionId = Exclude<RegionId, "main">;

export const TILING_REGION_IDS: readonly RegionId[] = [
  "left",
  "main",
  "right",
  "bottom",
];

export type SurfaceKind =
  | "chat"
  | "files"
  | "browser"
  | "mockups"
  | "context"
  | "shell"
  | "terminal"
  | "logs"
  | "events"
  | "token-timeline"
  | "tool-detail"
  | "auxiliary"
  | "settings"
  | "extension"
  | "picker"
  // Generic app-page surface: renders any pane contribution in the main
  // region via params.contributionId (profiles, agents, extensions, …).
  | "page";

/**
 * Close behavior for a single mounted surface.
 *
 * - `locked`: cannot be closed (root main chat).
 * - `replace-with-empty-chat`: closing replaces the leaf with a fresh empty chat.
 * - `close-leaf`: closing collapses the parent split to the surviving sibling.
 * - `close-region-if-last`: like `close-leaf`, but closing the final leaf in an
 *   optional region closes the region (preserving the tree for restore).
 */
export type SurfaceClosePolicy =
  | "locked"
  | "replace-with-empty-chat"
  | "close-leaf"
  | "close-region-if-last";

/** Region-claim contract. "shared" surfaces join a region's tab stack;
 * "exclusive" surfaces own the WHOLE region: opening one replaces the
 * region's content, and opening anything else into a claimed region takes
 * the region back (the claim yields instead of trapping the panel). */
export type SurfaceRegionClaim = "shared" | "exclusive";

/** Companion contract. A companion surface exists only while its owner
 * surface is open in the main region: opening one without its owner is a
 * no-op, and every companion closes the moment its owner leaves main. */
export type SurfaceCompanionOwner = {
  extensionId: string;
  extensionSurfaceId: string;
};

/** A layout-level reference to a mounted surface. Never holds feature state. */
export type SurfaceInstance = {
  id: string;
  kind: SurfaceKind;
  title: string;
  closePolicy: SurfaceClosePolicy;
  regionAffinity: RegionId;
  /** Registered structural limit, evaluated independently per region. */
  cardinality?: SurfaceCardinality;
  regionClaim?: SurfaceRegionClaim;
  companionOf?: SurfaceCompanionOwner;
  sessionId?: string;
  chatBinding?: ChatPaneBinding;
  /** C16 descriptive pane context. Optional persisted structural state (C1). */
  paneContextBinding?: PaneContextBinding;
  /** C17 execution/read context. Optional persisted structural state (C1). */
  contextScopeBinding?: ContextScopeBinding;
  /** C18 durable terminal endpoint. Optional persisted structural state (C1). */
  terminalBinding?: TerminalPaneBinding;
  associations?: SurfaceAssociation[];
  extensionId?: string;
  extensionSurfaceId?: string;
  params?: Record<string, unknown>;
  /** How the user leaves this region when this surface holds an exclusive claim
   * or is part of a takeover view. Threaded from SurfaceOpenInput through
   * materializeSurface so frames can render the exit control. */
  exit?: RegionExit;
  /**
   * Threaded from the surface contribution at materialization time. The frame
   * reads this to decide whether to apply the header-offset inset to the body
   * wrapper. Absent for non-main surfaces (no-op).
   */
  headerInset?: "offset" | "under";
  /** The surface renders its OWN header (e.g. a nexus thread's channel bar),
   * so the tile frame suppresses its redundant title (→ spacer) while keeping
   * window-control actions. Generic: any self-headered main surface sets it. */
  ownsHeader?: boolean;
  /** Chrome presentation, threaded from the surface contribution. "chat" =
   * a primary chat projection: the rail suppresses its "Back to chat" exit
   * (you're already in a conversation). Default/absent = a distinct view. */
  presentation?: "chat" | "view" | "inspector";
  /** Whether this surface may open in a detached OS window (gate-checked). */
  detachable?: boolean;
  /** Original region this tab came from before moving to a detached window, so
   * closing the detached window brings a right-rail tab back to the right rail. */
  homeRegion?: RegionId;
  /**
   * deliberately tabbed into its pane (a drop on a strip, a dwell,
   * an opener that named a pane). The main pane keeps such tabs across a
   * restore; a plain open replaces main's one thing instead of adding a tab.
   * An older build ignores this field.
   */
  tabbedIn?: boolean;
  /** Positive slot-ownership proof stamped ONLY when an explicit-ID collision
   * forced `avoidSurfaceIdCollision` to mint a fresh `id`. Never copied by
   * `surfaceOpenInputFromInstance` (so splits/clones never inherit it). */
  remappedFromSurfaceId?: string;
};

export type TileDirection = "row" | "column";

export type TileLeaf = {
  id: string;
  type: "leaf";
  surfaceId: string;
  tabSurfaceIds?: string[];
};

export type TileSplit = {
  id: string;
  type: "split";
  direction: TileDirection;
  children: [TileNode, TileNode];
  sizes: [number, number];
};

export type TileNode = TileLeaf | TileSplit;

export type RegionMode = "open" | "closed" | "collapsed";

export type RegionCapabilities = {
  close: boolean;
  collapse: boolean;
  resize: boolean;
  tile: boolean;
};

export type LeftRailChromeMode = "spine" | "expanded";
export type LeftRailDomain = "sessions" | "agents" | "extensions" | `ext:${string}`;

export type RegionLayout = {
  id: RegionId;
  mode: RegionMode;
  capabilities: RegionCapabilities;
  tree: TileNode | null;
  previousTree?: TileNode | null;
  previousActiveSurfaceId?: string | null;
  /** Right tab selected before the Brief took focus, saved with the layout. */
  lastTabSurfaceId?: string;
  /** The width of the right rail for each kind of tab, saved with the layout. A brief has a width of its own. */
  kindSizes?: Readonly<Record<string, number>>;
  activeSurfaceId: string | null;
  size: number;
  /** Left-region rail panes folded from legacy WindowStore (Step 5). */
  leftPanes?: WorkbenchPane[];
  /** Active pane id inside the left rail (Step 5). */
  activeLeftPaneId?: string | null;
  /** Persisted expanded/spine preference for the collapsible left rail. */
  chromeMode?: LeftRailChromeMode;
  /** Persisted active spine domain for the left rail. */
  railDomain?: LeftRailDomain;
};

/** A floating overlay always references a tiled SURFACE. (Pane-floating was a
 *  separate windowing path that has been removed — the WindowPort store is now
 *  slot-only — so there is no longer a `pane` overlay variant.) */
export type FloatingOverlayRef = { type: "surface"; surfaceId: string };

export type FloatingDockTarget = "left" | "right" | "main" | "bottom";

export type FloatingSnapAnchor = {
  region: Exclude<RegionId, "left">;
  leafId?: string;
  tabIndex?: number;
};

export type FloatingOverlay = {
  id: string;
  ref: FloatingOverlayRef;
  /** A legacy singleton displaced from its tile because every region was full. */
  displacedOnReturn?: true;
  /** Where a popped-out overlay originated (`null` when opened directly as floating). */
  returnTo?: FloatingSnapAnchor | null;
  bounds: WindowBounds;
  state: FloatingWindowState;
  zIndex: number;
};

/** Structural rail state captured on entering whole-screen so leaving restores it cleanly. */
export type WholeScreenRestoreSnapshot = {
  leftChromeMode?: LeftRailChromeMode;
  rightMode?: RegionMode;
  rightSize?: number;
  rightActiveSurfaceId?: string | null;
  /** Surfaces present in `regions.right` before entering whole-screen (put away until leaving). */
  stashedRightSurfaceIds?: readonly string[];
  /** Surfaces explicitly docked into the regular right rail during whole-screen. */
  dockedRightSurfaceIds?: readonly string[];
  previousActiveRegionId?: RegionId;
  previousActiveSurfaceId?: string;
};

/** Snapshot of a region's tiling so maximize can restore it exactly. */
export type MaximizedSurface = {
  surfaceId: string;
  regionId: RegionId;
  restore: {
    tree: TileNode | null;
    activeSurfaceId: string | null;
  };
  wholeScreenRestore?: WholeScreenRestoreSnapshot;
};

export type WorkbenchLayoutState = {
  schemaVersion: 2;
  activeRegionId: RegionId;
  activeSurfaceId: string;
  regions: Record<RegionId, RegionLayout>;
  surfaces: Record<string, SurfaceInstance>;
  floating: FloatingOverlay[];
  maximized: MaximizedSurface | null;
};

export type SurfaceUpdateOptions = {
  title?: string;
};

/** Placement of a new leaf relative to the source leaf inside a new split. */
export type TilePlacement = "before" | "after";

// ---------------------------------------------------------------------------
// WorkbenchViewId — opaque string alias for a takeover view identifier.
// ---------------------------------------------------------------------------
export type WorkbenchViewId = string;

// ---------------------------------------------------------------------------
// RegionExit — canonical primitive describing how the user leaves an exclusive,
// locked, or takeover region/view state.  Defined here (not in contracts/) so
// SurfaceOpenInput can carry it without a circular import.  Every variant is
// self-contained: the resolver needs no ambient frame or region context.
// ---------------------------------------------------------------------------
// SurfaceOpenInput is defined immediately below and referenced in the union.
export type RegionExit =
  | { kind: "deactivate-view"; viewId: WorkbenchViewId }
  | { kind: "close-surface"; surfaceId: string }
  | { kind: "restore-base"; regionId: RegionId; base: SurfaceOpenInput }
  | { kind: "home"; target: SurfaceOpenInput };

/**
 * Input used to materialize a new `SurfaceInstance`. Title and close policy are
 * optional here; the reducer/registry fill sensible defaults.
 */
export type SurfaceOpenInput = {
  kind: SurfaceKind;
  title?: string;
  /** "tab" joins the active leaf's tab stack; "split" (default) tiles. */
  placement?: "split" | "tab";
  closePolicy?: SurfaceClosePolicy;
  regionAffinity?: RegionId;
  /** Registered-carried structural limit; callers cannot override it. */
  cardinality?: SurfaceCardinality;
  /** "exclusive" takes over the whole target region. See SurfaceRegionClaim. */
  regionClaim?: SurfaceRegionClaim;
  /** Bind this surface's lifetime to an owner in main. See SurfaceCompanionOwner. */
  companionOf?: SurfaceCompanionOwner;
  sessionId?: string;
  chatBinding?: ChatPaneBinding;
  associations?: SurfaceAssociation[];
  extensionId?: string;
  extensionSurfaceId?: string;
  params?: Record<string, unknown>;
  /**
   * Per-open: an open surface of the same kind (and extension surface) only
   * counts as this one when these params are equal too, so one surface kind
   * can hold several tabs (one per document) instead of one retargeted tab.
   * Never stored on the surface.
   */
  dedupeParams?: readonly string[];
  /**
   * Per-open: skip matching surfaces that currently live in floating overlays.
   * Used by center Back/Forward history restoration so restoring a center entry
   * materializes or focuses a tiled center surface instead of rewriting an
   * independent floating pane. Never stored on the surface.
   */
  ignoreFloatingMatch?: boolean;
  /**
   * Per-open: when the region shows something, join its tabs behind the shown
   * one. Focus, an expanded pane and a takeover stay as they are.
   * Never stored on the surface.
   */
  behind?: boolean;
  /**
   * Per-open: open into the regular right rail alongside an active whole-screen
   * surface without leaving whole-screen mode. Never stored on the surface.
   */
  wholeScreenRight?: boolean;
  /** Optional explicit surface id; otherwise the reducer mints one. */
  surfaceId?: string;
  /** How the user exits this surface when it exclusively claims a region or
   * carries a locked close policy. Required in the final gate (Task 5);
   * additive/optional in Task 1. */
  exit?: RegionExit;
  /** Threaded from the contribution at open time. The frame uses this to apply
   * the header-offset inset. Absent for non-main surfaces. */
  headerInset?: "offset" | "under";
  /** The surface renders its OWN header (e.g. a nexus thread's channel bar),
   * so the tile frame suppresses its redundant title (→ spacer) while keeping
   * window-control actions. Generic: any self-headered main surface sets it. */
  ownsHeader?: boolean;
  /** Chrome presentation from the contribution. "chat" = a primary chat
   * projection; the rail suppresses its "Back to chat" exit. */
  presentation?: "chat" | "view" | "inspector";
  /** Whether this surface may open in a detached OS window (gate-checked). */
  detachable?: boolean;
  /** Original region this tab came from before moving to a detached window. */
  homeRegion?: RegionId;
  /** Navigation-door provenance for main-region writes. Derived by the
   * NavigationProvider or by one of the closed exemption constants. */
  navProvenance?: NavProvenance;
  /** C16 descriptive pane subject/purpose/scope/origin. Per-open (C8): the
   * opener owns the context it passes. Never chat identity, routing, or dedupe. */
  paneContextBinding?: PaneContextBinding;
  /** C17 execution/read context. Per-open (C8); never dedupe or tab identity. */
  contextScopeBinding?: ContextScopeBinding;
  /** C18 durable terminal endpoint. Per-open (C8); never chat routing or dedupe. */
  terminalBinding?: TerminalPaneBinding;
};

/**
 * Clone a mounted surface's identity into a `SurfaceOpenInput`, so a DERIVED
 * surface (split, duplicate) materializes the same content AND the same
 * lock/close/companion/association semantics as its source instead of falling
 * back to kind-only defaults. Carries content identity (session / extension /
 * params), title, close policy, region claim, companion ownership, and
 * associations; omits the per-instance `id`, `regionAffinity`, and `placement`
 * (the reducer mints/decides those).
 *
 * `locked` is the singleton root-chat semantic and must never be duplicated, so
 * a derived surface downgrades it to `close-leaf` (a clone is always closable).
 */
export function surfaceOpenInputFromInstance(
  surface: SurfaceInstance,
): SurfaceOpenInput {
  return {
    kind: surface.kind,
    title: surface.title,
    closePolicy:
      surface.closePolicy === "locked" ? "close-leaf" : surface.closePolicy,
    ...(surface.regionClaim !== undefined
      ? { regionClaim: surface.regionClaim }
      : {}),
    ...(surface.cardinality !== undefined
      ? { cardinality: surface.cardinality }
      : {}),
    ...(surface.companionOf !== undefined
      ? { companionOf: surface.companionOf }
      : {}),
    ...(surface.sessionId !== undefined ? { sessionId: surface.sessionId } : {}),
    ...(surface.chatBinding !== undefined
      ? { chatBinding: surface.chatBinding }
      : {}),
    ...(surface.associations !== undefined
      ? { associations: surface.associations }
      : {}),
    ...(surface.extensionId !== undefined
      ? { extensionId: surface.extensionId }
      : {}),
    ...(surface.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: surface.extensionSurfaceId }
      : {}),
    ...(surface.params !== undefined ? { params: surface.params } : {}),
    ...(surface.headerInset !== undefined
      ? { headerInset: surface.headerInset }
      : {}),
    ...(surface.ownsHeader !== undefined
      ? { ownsHeader: surface.ownsHeader }
      : {}),
    ...(surface.presentation !== undefined
      ? { presentation: surface.presentation }
      : {}),
    ...(surface.detachable !== undefined ? { detachable: surface.detachable } : {}),
    ...(surface.homeRegion !== undefined ? { homeRegion: surface.homeRegion } : {}),
    ...(surface.paneContextBinding !== undefined
      ? { paneContextBinding: surface.paneContextBinding }
      : {}),
    ...(surface.contextScopeBinding !== undefined
      ? { contextScopeBinding: surface.contextScopeBinding }
      : {}),
    ...(surface.terminalBinding !== undefined
      ? { terminalBinding: surface.terminalBinding }
      : {}),
  };
}

export function isTileLeaf(node: TileNode): node is TileLeaf {
  return node.type === "leaf";
}

export function isTileSplit(node: TileNode): node is TileSplit {
  return node.type === "split";
}

export function isOptionalRegion(regionId: RegionId): regionId is OptionalRegionId {
  return regionId !== "main";
}

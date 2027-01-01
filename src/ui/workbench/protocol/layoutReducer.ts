import {
  isOptionalRegion,
  surfaceOpenInputFromInstance,
  TILING_REGION_IDS,
  type FloatingDockTarget,
  type FloatingOverlay,
  type FloatingSnapAnchor,
  type LeftRailChromeMode,
  type LeftRailDomain,
  type MaximizedSurface,
  type OptionalRegionId,
  type RegionId,
  type RegionLayout,
  type SurfaceClosePolicy,
  type SurfaceCompanionOwner,
  type SurfaceInstance,
  type SurfaceKind,
  type SurfaceOpenInput,
  type SurfaceUpdateOptions,
  type TileDirection,
  type TileLeaf,
  type TileNode,
  type TilePlacement,
  type TileSplit,
  type WorkbenchLayoutState,
} from "./tiling";
import {
  defaultChromeForSlot,
  type OpenPaneInput,
  type PaneParams,
  type SurfaceAssociation,
  type WindowBounds,
  type WorkbenchPane,
} from "./panes";
import { createDefaultLeftRailPanes } from "./defaultPanes";
import {
  assertPaneContextCompatible,
  isPaneContextBinding,
} from "./paneContextBinding";
import {
  assertContextScopeCompatible,
  isContextScopeBinding,
  type ContextScopeBinding,
} from "./contextScopeBinding";
import { isTerminalPaneBinding, terminalEndpointRefEquals } from "./terminalBinding";
import {
  assertExclusiveInputHasExit,
  assertNavProvenance,
  EXEMPT_LAYOUT_BOOTSTRAP,
  EXEMPT_PANE_TAB_OPEN,
  EXEMPT_REDUCER_STRUCTURAL,
} from "../contracts/conformanceGate";
import { paneSplittingEnabled } from "@/lib/buildFeatures";
import {
  defaultPaneTargetFor,
  findLeafById,
  isStaticWindowTab,
  leafHoldingSurface,
  leafTabIds,
  mainPaneLeaf,
  paneInsteadOfSplit,
  tabPlacementKindOf,
  treeLeaves,
  resolvePaneTarget,
  type PaneEdge,
  type PaneTarget,
  type TabDropTarget,
} from "./paneTabs";
import { buildRegionVacancyContract } from "../contracts/buildRegionVacancyContract";
import { defaultDetachableForSurface } from "../surfaces/surfacePaneIds";
import {
  chatPaneBindingEquals,
  chatPaneBindingKey,
  chatPaneBindingSurfaceIdKind,
  EGREGORE_SESSION_RESOLVER_ID,
  egregoreSessionChatBinding,
  egregoreSessionIdFromTargetBinding,
  isNameOnlyNexusChatBinding,
  NEXUS_CONVERSATION_RESOLVER_ID,
  normalizeChatPaneBinding,
  type ChatPaneBinding,
} from "./chatPaneBinding";
import { enforceSurfaceOpenInputPolicy } from "./surfaceOpenInputContract";
import {
  assertRegionHasCapacity,
  cardinalOccupant,
  regionHasExclusiveOccupant,
  rightRailRefusesDefaultOpen,
  singletonReturnConflict,
  surfaceDefinitionKey,
} from "./surfaceCardinality";
import { FILES_SCAFFOLD_KEY, FILES_SURFACE_TITLE, findWorkspaceFilesPane } from "@/ui/features/files/filesSurface";
import { BROWSER_SURFACE_TITLE } from "@/ui/features/browser/browserSurface";
import { MOCKUPS_SURFACE_TITLE } from "@/ui/features/mockups/mockupsSurface";

// ---------------------------------------------------------------------------
// Pure, React-free reducer for the surface tiling multiplexer.
//
// Every export here is a pure function: same inputs produce the same output and
// nothing is mutated in place. Id minting is injected via `IdFactory` so the
// reducer stays deterministic under test. See
// the design notes and 03-layout-port.md.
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
  return treeLeaves(node);
}

function leafHasSurface(leaf: TileLeaf, surfaceId: string): boolean {
  return (
    leaf.surfaceId === surfaceId ||
    Boolean(leaf.tabSurfaceIds?.includes(surfaceId))
  );
}

function leafSurfaceIds(leaf: TileLeaf): string[] {
  return leafTabIds(leaf);
}

function insertTabAt(
  existing: string[],
  surfaceId: string,
  tabIndex?: number,
): string[] {
  const deduped = existing.filter((id) => id !== surfaceId);
  if (tabIndex === undefined || !Number.isInteger(tabIndex) || tabIndex < 0) {
    return [...deduped, surfaceId];
  }
  const clamped = Math.min(tabIndex, deduped.length);
  return [...deduped.slice(0, clamped), surfaceId, ...deduped.slice(clamped)];
}

function addTabToLeaf(
  node: TileNode,
  anchorSurfaceId: string,
  surfaceId: string,
  tabIndex?: number,
): TileNode {
  if (node.type === "leaf") {
    if (!leafHasSurface(node, anchorSurfaceId)) return node;
    return {
      ...node,
      tabSurfaceIds: insertTabAt(leafSurfaceIds(node), surfaceId, tabIndex),
    };
  }
  const child0 = addTabToLeaf(node.children[0], anchorSurfaceId, surfaceId, tabIndex);
  const child1 = addTabToLeaf(node.children[1], anchorSurfaceId, surfaceId, tabIndex);
  if (child0 === node.children[0] && child1 === node.children[1]) return node;
  return {
    ...node,
    children: [child0, child1] as [TileNode, TileNode],
  };
}

function insertTabIntoLeafById(
  node: TileNode,
  leafId: string,
  surfaceId: string,
  tabIndex?: number,
): TileNode {
  if (node.type === "leaf") {
    if (node.id !== leafId) return node;
    return {
      ...node,
      surfaceId,
      tabSurfaceIds: insertTabAt(leafSurfaceIds(node), surfaceId, tabIndex),
    };
  }
  const child0 = insertTabIntoLeafById(node.children[0], leafId, surfaceId, tabIndex);
  if (child0 !== node.children[0]) {
    return { ...node, children: [child0, node.children[1]] };
  }
  const child1 = insertTabIntoLeafById(node.children[1], leafId, surfaceId, tabIndex);
  if (child1 !== node.children[1]) {
    return { ...node, children: [node.children[0], child1] };
  }
  return node;
}

export function surfaceIdsInTree(node: TileNode | null): string[] {
  const ids: string[] = [];
  for (const leaf of leaves(node)) ids.push(...leafSurfaceIds(leaf));
  return [...new Set(ids)];
}

/** True when the region currently SHOWS the given extension surface — some
 * leaf displays it as its visible tab. A surface buried behind another tab
 * does not count: companions follow what the user actually sees. Mirrors the
 * renderer's visible-tab resolution (TiledRegion). */
export function regionShowsExtensionSurface(
  state: WorkbenchLayoutState,
  regionId: RegionId,
  owner: { extensionId: string; extensionSurfaceId: string },
): boolean {
  const region = state.regions[regionId];
  if (!region?.tree) return false;
  return leaves(region.tree).some((leaf) => {
    const tabIds = leafSurfaceIds(leaf);
    const visibleId =
      region.activeSurfaceId && tabIds.includes(region.activeSurfaceId)
        ? region.activeSurfaceId
        : leaf.surfaceId;
    const surface = state.surfaces[visibleId];
    return (
      surface?.kind === "extension" &&
      surface.extensionId === owner.extensionId &&
      surface.extensionSurfaceId === owner.extensionSurfaceId
    );
  });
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

/** Change one tab in place, retaining the stack order and its displayed tab. */
function replaceSurfaceInTree(tree: TileNode, surfaceId: string, replacementId: string): TileNode {
  if (tree.type === "leaf") {
    if (!leafHasSurface(tree, surfaceId)) return tree;
    return {
      ...tree,
      surfaceId: tree.surfaceId === surfaceId ? replacementId : tree.surfaceId,
      tabSurfaceIds: tree.tabSurfaceIds?.map(id => id === surfaceId ? replacementId : id),
    };
  }
  const first = replaceSurfaceInTree(tree.children[0], surfaceId, replacementId);
  const second = replaceSurfaceInTree(tree.children[1], surfaceId, replacementId);
  if (first === tree.children[0] && second === tree.children[1]) return tree;
  return { ...tree, children: [first, second] };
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
    const tabs = leafSurfaceIds(node);
    const removedIndex = tabs.indexOf(surfaceId);
    const remaining = tabs.filter((id) => id !== surfaceId);
    if (remaining.length === 0) return null;
    const fallbackId = remaining[Math.max(0, removedIndex - 1)] ?? remaining[0];
    return {
      ...node,
      surfaceId: node.surfaceId === surfaceId ? fallbackId : node.surfaceId,
      tabSurfaceIds: remaining.length > 1 ? remaining : undefined,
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
    if (node.surfaceId === surfaceId) return node;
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
  files: FILES_SURFACE_TITLE,
  browser: BROWSER_SURFACE_TITLE,
  mockups: MOCKUPS_SURFACE_TITLE,
  context: "Context",
  shell: "Shell",
  terminal: "Terminal",
  logs: "Logs",
  events: "Events",
  "token-timeline": "Token Timeline",
  "tool-detail": "Tool Detail",
  auxiliary: "Auxiliary",
  settings: "Settings",
  extension: "Plugin",
  picker: "New pane",
  page: "Page",
};

export function defaultRegionForKind(kind: SurfaceKind): RegionId {
  switch (kind) {
    case "files":
    case "browser":
    case "mockups":
    case "context":
    case "auxiliary":
    case "picker":
      return "right";
    case "shell":
    case "logs":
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

const NEXUS_PLUGIN_ID = "lens.nexus";
const NEXUS_CONVERSATION_SURFACE_ID = "nexus-conversation";
const NEXUS_LEGACY_SIDE_CHAT_SURFACE_ID = "nexus-side-chat";

function isLegacyNexusSideChat(surface: {
  kind: SurfaceKind;
  extensionId?: string;
  extensionSurfaceId?: string;
}): boolean {
  return (
    surface.kind === "extension" &&
    surface.extensionId === NEXUS_PLUGIN_ID &&
    surface.extensionSurfaceId === NEXUS_LEGACY_SIDE_CHAT_SURFACE_ID
  );
}

function synthesizeLegacyNexusConversationBinding(
  params: Readonly<Record<string, unknown>> | undefined,
): ChatPaneBinding | undefined {
  if (!params) return undefined;
  const rawMode = params.mode;
  const mode =
    rawMode === "session" || rawMode === "dm" || rawMode === "thread"
      ? rawMode
      : null;
  if (!mode) return undefined;
  const target =
    typeof params.target === "string" && params.target.trim()
      ? params.target.trim()
      : "";
  const gatewayUrl =
    typeof params.gatewayUrl === "string" && params.gatewayUrl.trim()
      ? params.gatewayUrl.trim()
      : "";
  const agentId =
    typeof params.agentId === "string" && params.agentId.trim()
      ? params.agentId.trim()
      : "";
  const sessionId =
    typeof params.sessionId === "string" && params.sessionId.trim()
      ? params.sessionId.trim()
      : "";
  const me =
    typeof params.me === "string" && params.me.trim() ? params.me.trim() : "";
  const threadId =
    typeof params.threadId === "string" && params.threadId.trim()
      ? params.threadId.trim()
      : "";

  if (mode === "session" && !me && gatewayUrl && agentId && sessionId) {
    return {
      resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
      target: { mode: "session", gatewayUrl, agentId, sessionId },
    };
  }
  if (mode === "thread") {
    if (!target) return undefined;
    if (gatewayUrl) {
      return {
        resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
        target: {
          mode: "thread",
          gatewayUrl,
          target,
          ...(threadId ? { threadId } : {}),
        },
      };
    }
    return {
      resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
      target: { mode: "thread", target },
    };
  }
  if (!target) return undefined;
  return {
    resolverId: NEXUS_CONVERSATION_RESOLVER_ID,
    target: {
      mode,
      target,
      ...(agentId && sessionId ? { agentId, sessionId } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
      ...(me ? { me } : {}),
    },
  };
}

function normalizeSurfaceOpenInput(input: SurfaceOpenInput): SurfaceOpenInput {
  let next = input;
  if (isLegacyNexusSideChat(next)) {
    next = {
      ...next,
      extensionSurfaceId: NEXUS_CONVERSATION_SURFACE_ID,
    };
  }
  if (next.kind === "chat") {
    const hasExplicitSessionId = next.sessionId !== undefined;
    const rawSessionId =
      typeof next.sessionId === "string" ? next.sessionId.trim() : "";
    const boundSessionId = egregoreSessionIdFromTargetBinding(next.chatBinding);
    if (rawSessionId) {
      const bindingOutOfSync =
        next.chatBinding === undefined ||
        (next.chatBinding.resolverId === EGREGORE_SESSION_RESOLVER_ID &&
          boundSessionId !== rawSessionId);
      if (bindingOutOfSync || rawSessionId !== next.sessionId) {
        next = {
          ...next,
          sessionId: rawSessionId,
          ...(bindingOutOfSync
            ? { chatBinding: egregoreSessionChatBinding(rawSessionId) }
            : {}),
        };
      }
    } else if (hasExplicitSessionId) {
      if (
        next.sessionId !== "" ||
        next.chatBinding?.resolverId === EGREGORE_SESSION_RESOLVER_ID
      ) {
        next = {
          ...next,
          sessionId: "",
          ...(next.chatBinding?.resolverId === EGREGORE_SESSION_RESOLVER_ID
            ? { chatBinding: undefined }
            : {}),
        };
      }
    } else if (boundSessionId) {
      next = {
        ...next,
        sessionId: boundSessionId,
      };
    }
  }
  return next;
}

function materializeSurface(
  input: SurfaceOpenInput,
  region: RegionId,
  ids: IdFactory,
  isRootMain: boolean,
  remappedFromSurfaceId?: string,
): SurfaceInstance {
  const checkedInput = enforceSurfaceOpenInputPolicy(normalizeSurfaceOpenInput(input));
  assertNavProvenance(region, checkedInput.navProvenance ?? { kind: "direct" });
  // Gate: exclusive claims must carry an exit. Throws with a precise message
  // so dynamic paths (e.g. layout.openSurface called at runtime) are caught.
  assertExclusiveInputHasExit(checkedInput);
  const id = checkedInput.surfaceId ?? ids("surface");
  const associations =
    checkedInput.associations ??
    defaultScaffoldAssociationsForKind(checkedInput.kind);
  // §2.1 first carrier door: fail loud on a structurally-invalid pane context,
  // and on a same-kind conflict with chatBinding.bindingRef or an association.
  if (
    checkedInput.paneContextBinding !== undefined &&
    !isPaneContextBinding(checkedInput.paneContextBinding)
  ) {
    throw new Error("invalid paneContextBinding at open (§2.1 first carrier door)");
  }
  if (
    checkedInput.contextScopeBinding !== undefined &&
    !isContextScopeBinding(checkedInput.contextScopeBinding)
  ) {
    throw new Error("Invalid contextScopeBinding");
  }
  if (
    checkedInput.terminalBinding !== undefined &&
    !isTerminalPaneBinding(checkedInput.terminalBinding)
  ) {
    throw new Error("Invalid terminalBinding");
  }
  assertPaneContextCompatible({
    chatBinding: checkedInput.chatBinding,
    associations,
    paneContextBinding: checkedInput.paneContextBinding,
  });
  assertContextScopeCompatible({
    chatBinding: checkedInput.chatBinding,
    paneContextBinding: checkedInput.paneContextBinding,
    associations,
    contextScopeBinding: checkedInput.contextScopeBinding,
  });
  return {
    id,
    kind: checkedInput.kind,
    title: checkedInput.title ?? DEFAULT_TITLES[checkedInput.kind],
    closePolicy:
      checkedInput.closePolicy ?? defaultClosePolicy(region, isRootMain),
    regionAffinity: checkedInput.regionAffinity ?? region,
    ...(checkedInput.homeRegion !== undefined
      ? { homeRegion: checkedInput.homeRegion }
      : {}),
    ...(checkedInput.cardinality !== undefined
      ? { cardinality: checkedInput.cardinality }
      : {}),
    ...(checkedInput.regionClaim !== undefined
      ? { regionClaim: checkedInput.regionClaim }
      : {}),
    ...(checkedInput.companionOf !== undefined
      ? { companionOf: checkedInput.companionOf }
      : {}),
    ...(checkedInput.sessionId ? { sessionId: checkedInput.sessionId } : {}),
    ...(checkedInput.chatBinding !== undefined
      ? { chatBinding: checkedInput.chatBinding }
      : {}),
    ...(checkedInput.paneContextBinding !== undefined
      ? { paneContextBinding: checkedInput.paneContextBinding }
      : {}),
    ...(checkedInput.contextScopeBinding !== undefined
      ? { contextScopeBinding: checkedInput.contextScopeBinding }
      : {}),
    ...(checkedInput.terminalBinding !== undefined
      ? { terminalBinding: checkedInput.terminalBinding }
      : {}),
    ...(associations.length > 0 ? { associations } : {}),
    ...(checkedInput.extensionId !== undefined
      ? { extensionId: checkedInput.extensionId }
      : {}),
    ...(checkedInput.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: checkedInput.extensionSurfaceId }
      : {}),
    ...(checkedInput.params !== undefined ? { params: checkedInput.params } : {}),
    ...(checkedInput.exit !== undefined ? { exit: checkedInput.exit } : {}),
    ...(checkedInput.headerInset !== undefined
      ? { headerInset: checkedInput.headerInset }
      : {}),
    ...(checkedInput.ownsHeader !== undefined
      ? { ownsHeader: checkedInput.ownsHeader }
      : {}),
    ...(checkedInput.presentation !== undefined
      ? { presentation: checkedInput.presentation }
      : {}),
    detachable:
      checkedInput.detachable ?? defaultDetachableForSurface(checkedInput),
    ...(remappedFromSurfaceId !== undefined
      ? { remappedFromSurfaceId }
      : {}),
  };
}

function defaultScaffoldAssociationsForKind(
  kind: SurfaceKind,
): SurfaceAssociation[] {
  const scaffoldKey =
    kind === "files" ? FILES_SCAFFOLD_KEY :
    kind === "shell" ? "shell" :
    kind === "events" || kind === "token-timeline" ? "internal_notes" :
    undefined;
  if (!scaffoldKey) return [];
  return [
    {
      type: "scaffold",
      direction: "bidirectional",
      role: "context",
      scaffoldKey,
    },
  ];
}

/** Does this region's tree currently hold a surface with an exclusive claim? */
export function regionHoldsExclusiveSurface(
  surfaces: Record<string, SurfaceInstance>,
  tree: TileNode | null,
): boolean {
  for (const leaf of leaves(tree)) {
    for (const surfaceId of leafSurfaceIds(leaf)) {
      if (surfaces[surfaceId]?.regionClaim === "exclusive") return true;
    }
  }
  return false;
}

function hasParkedSharedTabs(
  surfaces: Record<string, SurfaceInstance>,
  region: { previousTree?: TileNode | null },
): boolean {
  return (
    region.previousTree != null &&
    !regionHoldsExclusiveSurface(surfaces, region.previousTree)
  );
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
      if (input.chatBinding || surface.chatBinding) {
        if (chatPaneBindingEquals(input.chatBinding, surface.chatBinding)) {
          return surface;
        }
        continue;
      }
      if (input.terminalBinding || surface.terminalBinding) {
        // Terminals dedupe on endpoint identity (providerId + endpointId) ONLY —
        // distinct endpoints are distinct panes; the same endpoint refocuses.
        // Without this, the kind-only fall-through below would collapse every
        // terminal onto the first one.
        const a = input.terminalBinding?.endpoint;
        const b = surface.terminalBinding?.endpoint;
        if (a && b && terminalEndpointRefEquals(a, b)) {
          return surface;
        }
        continue;
      }
      if (input.kind === "chat") {
        if (input.sessionId && surface.sessionId === input.sessionId) return surface;
        continue;
      }
      if (input.extensionId && surface.extensionId !== input.extensionId) {
        continue;
      }
      if (
        input.extensionSurfaceId &&
        surface.extensionSurfaceId !== input.extensionSurfaceId
      ) {
        continue;
      }
      // An app page is its contribution (pages are tabs now, so two
      // different pages can be open side by side; one kind is not one page).
      if (
        input.kind === "page" &&
        !sameDurableValue(surface.params?.contributionId, input.params?.contributionId)
      ) {
        continue;
      }
      // One tab per subject when the open asks for it (a document per tab).
      if (
        input.dedupeParams?.some(
          (key) => !sameDurableValue(surface.params?.[key], input.params?.[key]),
        )
      ) {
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

/** What a tab of the right rail is, as far as its width goes: all chats are one kind, every page of a plugin is its own. */
function kindOfTab(surface: SurfaceInstance): string {
  if (surface.kind === "chat" || surface.presentation === "chat") return "chat";
  if (surface.kind === "extension") return `${surface.extensionId}/${surface.extensionSurfaceId}`;
  if (surface.kind === "page") return `page/${String(surface.params?.contributionId ?? "")}`;
  return surface.kind;
}

/** Key in `regions.right.kindSizes` for a whole-screen surface's remembered right-rail width. */
export function wholeScreenRightSizeKey(surface: SurfaceInstance): string {
  return `whole-screen:${kindOfTab(surface)}`;
}

function isWholeScreenDockedRightSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
): boolean {
  return (
    state.maximized?.wholeScreenRestore?.dockedRightSurfaceIds?.includes(surfaceId) === true
  );
}

function withWholeScreenDockedRightSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
): WorkbenchLayoutState {
  const max = state.maximized;
  if (!max || surfaceId === max.surfaceId) return state;
  const prev = max.wholeScreenRestore?.dockedRightSurfaceIds ?? [];
  if (prev.includes(surfaceId)) return state;
  return {
    ...state,
    maximized: {
      ...max,
      wholeScreenRestore: {
        ...max.wholeScreenRestore,
        dockedRightSurfaceIds: [...prev, surfaceId],
      },
    },
  };
}

function withoutWholeScreenDockedRightSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
): WorkbenchLayoutState {
  const max = state.maximized;
  const prev = max?.wholeScreenRestore?.dockedRightSurfaceIds;
  if (!max || !prev || !prev.includes(surfaceId)) return state;
  return {
    ...state,
    maximized: {
      ...max,
      wholeScreenRestore: {
        ...max.wholeScreenRestore,
        dockedRightSurfaceIds: prev.filter((id) => id !== surfaceId),
      },
    },
  };
}

function replaceWholeScreenDockedRightSurface(
  state: WorkbenchLayoutState,
  oldId: string,
  newId: string,
): WorkbenchLayoutState {
  const max = state.maximized;
  const prev = max?.wholeScreenRestore?.dockedRightSurfaceIds;
  if (!max || !prev || !prev.includes(oldId)) return state;
  const nextIds = prev
    .filter((id) => id !== oldId && id !== newId)
    .concat(newId === max.surfaceId ? [] : [newId]);
  return {
    ...state,
    maximized: {
      ...max,
      wholeScreenRestore: {
        ...max.wholeScreenRestore,
        dockedRightSurfaceIds: nextIds,
      },
    },
  };
}

/** The kind whose width the rail has now. A brief has a width of its own and is none. */
function sizedKind(state: WorkbenchLayoutState, surfaceId: string | null): string | null {
  const surface = surfaceId ? state.surfaces[surfaceId] : undefined;
  return surface && surface.presentation !== "inspector" ? kindOfTab(surface) : null;
}

/** The width of the right rail goes with the kind of tab: from chat to chat it stays, another kind
 * comes with the width it had, and one that was never pulled with the default. */
function withSizeOfKind(state: WorkbenchLayoutState, region: RegionLayout, previous: string | null): RegionLayout {
  const right = state.regions.right;
  const before = sizedKind(state, previous);
  const now = sizedKind(state, region.activeSurfaceId);
  const kindSizes = before ? { ...right.kindSizes, [before]: right.size } : right.kindSizes;
  if (!now) return kindSizes ? { ...region, kindSizes } : region;
  // Nothing kept yet, as in a layout from before: it stays as wide as it is.
  if (!kindSizes) return region;
  return { ...region, kindSizes, size: kindSizes[now] ?? REGION_DEFAULT_SIZE.right };
}

function withRegion(
  state: WorkbenchLayoutState,
  regionId: RegionId,
  region: RegionLayout,
): WorkbenchLayoutState {
  const previous = state.regions[regionId].activeSurfaceId;
  if (regionId === "right" && previous && previous !== region.activeSurfaceId &&
      state.surfaces[previous]?.presentation !== "inspector") {
    region = { ...region, lastTabSurfaceId: previous };
  }
  if (regionId === "right" && previous !== region.activeSurfaceId) region = withSizeOfKind(state, region, previous);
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

function survivingSelection(tree: TileNode | null, selected: string | null): string | null {
  return selected && findLeaf(tree, selected) ? selected : firstSurfaceId(tree);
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
    referenced.add(overlay.ref.surfaceId);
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
  // Main must never be EMPTY — a fresh chat is the filler. A main that
  // holds any surface is fine: takeovers (settings, coding mode) replace
  // main with non-chat surfaces on purpose, and operations on OTHER
  // regions must not stomp them back to chat.
  const main = state.regions.main;
  if (
    main &&
    main.tree &&
    surfaceIdsInTree(main.tree).some((surfaceId) => state.surfaces[surfaceId])
  ) {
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
  const fallbackInRegion = activeRegion && survivingSelection(activeRegion.tree, activeRegion.activeSurfaceId);
  if (fallbackInRegion) {
    return { ...state, activeSurfaceId: fallbackInRegion };
  }
  const main = state.regions.main;
  const mainSurface = survivingSelection(main.tree, main.activeSurfaceId);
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
 * `previousTree`. Right defaults to Files; bottom to a shell.
 */
export function defaultRegionTree(
  regionId: OptionalRegionId,
  ids: IdFactory,
  rightDefault: "files" | "picker" = "files",
): { tree: TileNode; surfaces: SurfaceInstance[]; activeSurfaceId: string } {
  const make = (kind: SurfaceKind): { leaf: TileLeaf; surface: SurfaceInstance } => {
    const surface = materializeSurface({ kind }, regionId, ids, false);
    return { leaf: { id: ids("leaf"), type: "leaf", surfaceId: surface.id }, surface };
  };
  if (regionId === "right") {
    // Context is deliberately NOT in the default stack: it opens on demand
    // via the title bar's context-cycle chip.
    const explorer = make(rightDefault);
    return {
      tree: explorer.leaf,
      surfaces: [explorer.surface],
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

/** The title of the chat a fresh layout starts with. */
const NEW_CONVERSATION_TITLE = "New conversation";

export function createDefaultLayout(ids: IdFactory): WorkbenchLayoutState {
  const rootChat = materializeSurface(
    {
      kind: "chat",
      navProvenance: EXEMPT_LAYOUT_BOOTSTRAP,
      title: NEW_CONVERSATION_TITLE,
    },
    "main",
    ids,
    true,
  );
  const rootLeaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: rootChat.id };

  const surfaces: Record<string, SurfaceInstance> = { [rootChat.id]: rootChat };

  const defaultLeftPanes = createDefaultLeftRailPanes();
  const defaultActiveLeftPaneId = defaultLeftPanes[0]?.id ?? null;
  const regions: Record<RegionId, RegionLayout> = {
    left: {
      ...defaultRegionLayout("left"),
      mode: "open",
      leftPanes: markActiveLeftPanes(defaultLeftPanes, defaultActiveLeftPaneId),
      activeLeftPaneId: defaultActiveLeftPaneId,
      chromeMode: "expanded",
      railDomain: "sessions",
    },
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

/**
 * (story 4): a pop-out's first layout. The same layout model as the main
 * window, one per OS window; its left region stays closed (a pop-out draws its own slim
 * rail, if its window type has one, instead of the main window's rail).
 */
export function createPopoutLayout(ids: IdFactory): WorkbenchLayoutState {
  const base = createDefaultLayout(ids);
  return {
    ...base,
    regions: { ...base.regions, left: { ...base.regions.left, mode: "closed" } },
  };
}

// --- Command reducers ------------------------------------------------------

export function openSurface(
  state: WorkbenchLayoutState,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  input = enforceSurfaceOpenInputPolicy(normalizeSurfaceOpenInput(input));
  // Companion contract: a companion surface never opens without its owner
  // in the main region — the request is dropped, not deferred.
  if (
    input.companionOf &&
    !regionShowsExtensionSurface(state, "main", input.companionOf)
  ) {
    return { state, surfaceId: "" };
  }

  const regionId = input.regionAffinity ?? defaultRegionForKind(input.kind);
  assertNavProvenance(regionId, input.navProvenance ?? { kind: "direct" });
  if (input.behind) return openBehind(state, regionId, input, ids);
  const keepWholeScreenRight =
    regionId === "right" && input.wholeScreenRight === true && state.maximized != null;
  let region = cloneRegion(state.regions[regionId]);
  let next = keepWholeScreenRight ? state : uncoverSide(state, regionId);

  if (!keepWholeScreenRight) {
    const cardinal = cardinalOccupant(next, regionId, input);
    if (cardinal) {
      return focusExistingSurface(next, regionId, cardinal, input, ids);
    }

    const crossRegion = findCrossRegionMatch(next, input);
    if (crossRegion) {
      return focusExistingSurface(next, crossRegion.regionId, crossRegion.surface, input, ids);
    }
  }

  // Reopen a closed optional region (restoring its preserved tree if any).
  // A region opened BECAUSE a surface is arriving must not seed the default
  // stack (Explorer) — the arriving surface is the region's content; the
  // default tree is only for a user opening an empty rail by hand.
  if (regionId !== "main" && region.mode !== "open") {
    if (keepWholeScreenRight) {
      next =
        region.tree || region.previousTree
          ? {
              ...restoreRegion({ ...next, maximized: null }, regionId as OptionalRegionId, ids),
              maximized: next.maximized,
            }
          : withRegion(next, regionId, { ...region, mode: "open" });
    } else {
      next =
        region.tree || region.previousTree
          ? restoreRegion(next, regionId as OptionalRegionId, ids)
          : withRegion(next, regionId, { ...region, mode: "open" });
    }
    region = cloneRegion(next.regions[regionId]);
  }

  const existing = matchingSurface(next.surfaces, region.tree, input);
  if (existing) {
    if (keepWholeScreenRight) {
      const docked = withWholeScreenDockedRightSurface(next, existing.id);
      return {
        state: refreshOpenedSurface(focusSurface(docked, existing.id), existing.id, input),
        surfaceId: existing.id,
      };
    }
    // A maximized surface is presentation state for its owner, not a
    // permanent cover for the region. Opening a different surface there must
    // reveal the requested surface; reopening the owner preserves maximize.
    if (
      next.maximized?.regionId === regionId &&
      next.maximized.surfaceId !== existing.id
    ) {
      next = clearMaximizedState(next);
    }
    return {
      state: refreshOpenedSurface(focusSurface(next, existing.id), existing.id, input),
      surfaceId: existing.id,
    };
  }

  if (!keepWholeScreenRight && next.maximized?.regionId === regionId) {
    next = clearMaximizedState(next);
  }

  // Region-claim contract: exclusive surfaces own the whole region, and any
  // other open into a region currently held by an exclusive surface takes the
  // region over instead of tabbing into the takeover.
  if (regionId !== "left" && !keepWholeScreenRight) {
    const claimedRegion = regionId as Exclude<RegionId, "left">;
    if (input.regionClaim === "exclusive") {
      return replaceRegionSurface(next, claimedRegion, input, ids);
    }
    if (regionHoldsExclusiveSurface(next.surfaces, region.tree)) {
      return replaceRegionSurface(next, claimedRegion, input, ids);
    }
  }

  const resolvedOpen = avoidSurfaceIdCollision(input, next.surfaces, ids);
  const surface = materializeSurface(
    resolvedOpen.input,
    regionId,
    ids,
    false,
    resolvedOpen.remappedFromSurfaceId,
  );
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: surface.id };

  let surfaces = { ...next.surfaces, [surface.id]: surface };
  let tree: TileNode = leaf;
  if (region.tree) {
    const anchor = region.activeSurfaceId ?? firstSurfaceId(region.tree);
    if (anchor && (input.placement === "tab" || keepWholeScreenRight)) {
      tree = activateSurfaceInTree(addTabToLeaf(region.tree, anchor, surface.id), surface.id);
    } else if (anchor) {
      ({ tree, surfaces } = placeBeside(regionId, region.tree, anchor, "right", leaf, surfaces, ids));
    }
  }

  region = { ...region, mode: "open", tree, activeSurfaceId: surface.id };
  // What it is has to be known before it takes its place: the width goes with the kind.
  next = withRegion({ ...next, surfaces }, regionId, region);
  if (keepWholeScreenRight) {
    next = withWholeScreenDockedRightSurface(next, surface.id);
  }
  next = {
    ...next,
    activeRegionId: regionId,
    activeSurfaceId: surface.id,
  };
  next = ensureMainInvariant(next, ids);
  return {
    state: clearOrphanMaximized(next),
    surfaceId: surface.id,
  };
}

/**
 * Open without taking the front: the tab joins the shown pane behind its tabs.
 * A region that shows nothing opens with it, and the focus stays where it is.
 * A thing already open, or a region held by a takeover, stays as it is.
 */
function openBehind(
  state: WorkbenchLayoutState,
  regionId: RegionId,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  const kept = state.regions[regionId].tree ?? state.regions[regionId].previousTree ?? null;
  const open =
    cardinalOccupant(state, regionId, input) ??
    findCrossRegionMatch(state, input)?.surface ??
    matchingSurface(state.surfaces, kept, input);
  if (open) return { state, surfaceId: open.id };
  if (input.regionClaim === "exclusive" || regionHoldsExclusiveSurface(state.surfaces, kept)) {
    return { state, surfaceId: "" };
  }
  const shown = state.regions[regionId].mode === "open" && state.regions[regionId].tree !== null;
  // A closed rail opens under an expanded pane, which stays expanded.
  const next =
    !shown && kept && isOptionalRegion(regionId)
      ? { ...restoreRegion({ ...state, maximized: null }, regionId, ids), maximized: state.maximized }
      : state;
  const region = next.regions[regionId];
  const resolved = avoidSurfaceIdCollision(input, next.surfaces, ids);
  const surface = materializeSurface(resolved.input, regionId, ids, false, resolved.remappedFromSurfaceId);
  const anchor = region.tree ? survivingSelection(region.tree, region.activeSurfaceId) : null;
  const tree: TileNode =
    region.tree && anchor
      ? addTabToLeaf(region.tree, anchor, surface.id)
      : { id: ids("leaf"), type: "leaf", surfaceId: surface.id };
  const active = shown && anchor ? anchor : surface.id;
  return {
    state: {
      ...withRegion({ ...next, surfaces: { ...next.surfaces, [surface.id]: surface } }, regionId, {
        ...cloneRegion(region),
        mode: "open",
        tree: activateSurfaceInTree(tree, active),
        activeSurfaceId: active,
      }),
    },
    surfaceId: surface.id,
  };
}

/** Merge params into a mounted surface without touching its placement. */
export function updateSurfaceParams(
  state: WorkbenchLayoutState,
  surfaceId: string,
  params: Record<string, unknown>,
  options: SurfaceUpdateOptions = {},
): WorkbenchLayoutState {
  const surface = state.surfaces[surfaceId];
  if (!surface) return state;
  return {
    ...state,
    surfaces: {
      ...state.surfaces,
      [surfaceId]: {
        ...surface,
        ...(options.title !== undefined ? { title: options.title } : {}),
        params: { ...surface.params, ...params },
      },
    },
  };
}

/**
 * C14 I9: does this open name a different subject than the existing pane
 * shows? Only the inputs that select what a pane shows count: params (all of
 * them, structurally), the session, and the chat or terminal binding (by the
 * same identity the region's dedupe uses). An input the open does not carry
 * leaves the pane's own value in place, so it is never a retarget.
 */
function opensDifferentSubject(
  surface: SurfaceInstance,
  input: SurfaceOpenInput,
): boolean {
  if (input.params !== undefined && !sameDurableValue(input.params, surface.params ?? {})) {
    return true;
  }
  if (input.sessionId !== undefined && input.sessionId !== surface.sessionId) {
    return true;
  }
  if (
    input.chatBinding !== undefined &&
    !chatPaneBindingEquals(input.chatBinding, surface.chatBinding)
  ) {
    return true;
  }
  if (input.terminalBinding !== undefined) {
    const current = surface.terminalBinding?.endpoint;
    if (!current || !terminalEndpointRefEquals(input.terminalBinding.endpoint, current)) {
      return true;
    }
  }
  return false;
}

/** Structural equality over durable JSON values (object key order ignored). */
function sameDurableValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        sameDurableValue(leftRecord[key], rightRecord[key]),
    )
  );
}

function refreshOpenedSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
  input: SurfaceOpenInput,
): WorkbenchLayoutState {
  input = enforceSurfaceOpenInputPolicy(normalizeSurfaceOpenInput(input));
  const surface = state.surfaces[surfaceId];
  if (!surface) return state;
  if (input.contextScopeBinding !== undefined) {
    assertContextScopeCompatible({
      chatBinding: input.chatBinding ?? surface.chatBinding,
      paneContextBinding: input.paneContextBinding ?? surface.paneContextBinding,
      associations: input.associations ?? surface.associations,
      contextScopeBinding: input.contextScopeBinding,
    });
  }
  const clearedChatSession =
    input.kind === "chat" &&
    input.sessionId !== undefined &&
    !input.sessionId.trim() &&
    input.chatBinding === undefined;
  return {
    ...state,
    surfaces: {
      ...state.surfaces,
      [surfaceId]: {
        ...surface,
        title: input.title ?? surface.title,
        ...(input.extensionId !== undefined
          ? { extensionId: input.extensionId }
          : {}),
        ...(input.extensionSurfaceId !== undefined
          ? { extensionSurfaceId: input.extensionSurfaceId }
          : {}),
        ...(input.regionClaim !== undefined
          ? { regionClaim: input.regionClaim }
          : {}),
        ...(input.companionOf !== undefined
          ? { companionOf: input.companionOf }
          : {}),
        ...(clearedChatSession
          ? {
              sessionId: undefined,
              ...(surface.chatBinding?.resolverId === EGREGORE_SESSION_RESOLVER_ID
                ? { chatBinding: undefined }
                : {}),
            }
          : {
              ...(input.sessionId !== undefined
                ? { sessionId: input.sessionId }
                : {}),
              ...(input.chatBinding !== undefined
                ? { chatBinding: input.chatBinding }
                : {}),
            }),
        ...(input.paneContextBinding !== undefined
          ? { paneContextBinding: input.paneContextBinding }
          : {}),
        contextScopeBinding: input.contextScopeBinding,
        terminalBinding: input.terminalBinding,
        ...(input.associations !== undefined
          ? { associations: input.associations }
          : {}),
        ...(input.params !== undefined ? { params: input.params } : {}),
        ...(input.headerInset !== undefined
          ? { headerInset: input.headerInset }
          : {}),
        ...(input.ownsHeader !== undefined
          ? { ownsHeader: input.ownsHeader }
          : {}),
        ...(input.presentation !== undefined
          ? { presentation: input.presentation }
          : {}),
        ...(input.detachable !== undefined
          ? { detachable: input.detachable }
          : {}),
      },
    },
  };
}

function avoidSurfaceIdCollision(
  input: SurfaceOpenInput,
  surfaces: Record<string, SurfaceInstance>,
  ids: IdFactory,
): { input: SurfaceOpenInput; remappedFromSurfaceId?: string } {
  if (!input.surfaceId || !surfaces[input.surfaceId]) return { input };
  const freshId = ids("surface");
  return {
    input: {
      ...input,
      surfaceId: freshId,
      ...(input.exit?.kind === "close-surface" &&
      input.exit.surfaceId === input.surfaceId
        ? { exit: { ...input.exit, surfaceId: freshId } }
        : {}),
    },
    remappedFromSurfaceId: input.surfaceId,
  };
}

function matchesCollisionRemappedUnboundExtension(
  surface: SurfaceInstance,
  input: SurfaceOpenInput,
): boolean {
  if (
    !input.surfaceId ||
    input.chatBinding !== undefined ||
    surface.chatBinding !== undefined ||
    surface.remappedFromSurfaceId !== input.surfaceId ||
    input.kind !== "extension" ||
    surface.kind !== "extension" ||
    !input.extensionId ||
    !input.extensionSurfaceId ||
    surface.extensionId !== input.extensionId ||
    surface.extensionSurfaceId !== input.extensionSurfaceId
  ) {
    return false;
  }
  if (
    input.dedupeParams?.some(
      (key) => !sameDurableValue(surface.params?.[key], input.params?.[key]),
    )
  ) {
    return false;
  }
  return true;
}

function matchesProvedNameOnlyNexusConversation(
  surface: SurfaceInstance,
  input: SurfaceOpenInput,
): boolean {
  if (
    input.chatBinding !== undefined ||
    surface.chatBinding === undefined ||
    surface.kind !== "extension" ||
    input.kind !== "extension" ||
    surface.extensionId !== NEXUS_PLUGIN_ID ||
    input.extensionId !== NEXUS_PLUGIN_ID ||
    surface.extensionSurfaceId !== NEXUS_CONVERSATION_SURFACE_ID ||
    input.extensionSurfaceId !== NEXUS_CONVERSATION_SURFACE_ID
  ) {
    return false;
  }
  if (!isNameOnlyNexusChatBinding(surface.chatBinding)) return false;
  const inputBinding = synthesizeLegacyNexusConversationBinding(input.params);
  if (!inputBinding || !isNameOnlyNexusChatBinding(inputBinding)) return false;
  return chatPaneBindingEquals(surface.chatBinding, inputBinding);
}

function matchesCrossRegionSurface(
  surface: SurfaceInstance,
  input: SurfaceOpenInput,
): boolean {
  if (input.surfaceId && surface.id === input.surfaceId) {
    if (surface.chatBinding) {
      const clearingNativeChat =
        input.kind === "chat" &&
        surface.kind === "chat" &&
        input.sessionId !== undefined &&
        !input.sessionId.trim() &&
        input.chatBinding === undefined &&
        surface.chatBinding.resolverId === EGREGORE_SESSION_RESOLVER_ID;
      if (clearingNativeChat) return true;
      if (matchesProvedNameOnlyNexusConversation(surface, input)) return true;
      return Boolean(
        input.chatBinding &&
          chatPaneBindingEquals(surface.chatBinding, input.chatBinding),
      );
    }
    return true;
  }
  if (
    input.chatBinding &&
    surface.chatBinding &&
    chatPaneBindingEquals(surface.chatBinding, input.chatBinding)
  ) {
    return true;
  }
  if (matchesProvedNameOnlyNexusConversation(surface, input)) {
    return true;
  }
  if (input.kind === "chat" && surface.kind === "chat" && !surface.chatBinding) {
    const inputSessionId =
      (typeof input.sessionId === "string" && input.sessionId.trim()) ||
      egregoreSessionIdFromTargetBinding(input.chatBinding) ||
      "";
    const surfaceSessionId =
      typeof surface.sessionId === "string" ? surface.sessionId.trim() : "";
    return Boolean(inputSessionId && surfaceSessionId === inputSessionId);
  }
  return false;
}

export function findCrossRegionMatch(
  state: WorkbenchLayoutState,
  input: SurfaceOpenInput,
): { regionId: RegionId; surface: SurfaceInstance } | null {
  if (!input.surfaceId && !input.chatBinding) return null;

  if (!input.ignoreFloatingMatch) {
    for (const overlay of state.floating) {
      const surface = state.surfaces[overlay.ref.surfaceId];
      if (surface && matchesCrossRegionSurface(surface, input)) {
        return { regionId: surface.regionAffinity, surface };
      }
    }
  }

  for (const region of Object.values(state.regions)) {
    for (const surfaceId of surfaceIdsInTree(region.tree)) {
      const surface = state.surfaces[surfaceId];
      if (surface && matchesCrossRegionSurface(surface, input)) {
        return { regionId: region.id, surface };
      }
    }
  }

  for (const region of Object.values(state.regions)) {
    if (region.id === "main" || region.mode === "open" || !region.previousTree) continue;
    for (const surfaceId of surfaceIdsInTree(region.previousTree)) {
      const surface = state.surfaces[surfaceId];
      if (
        surface &&
        surface.regionAffinity === region.id &&
        matchesCrossRegionSurface(surface, input)
      ) {
        return { regionId: region.id, surface };
      }
    }
  }

  // Fallback for an unbound deterministic extension pane whose explicit ID
  // collided with a bound legacy singleton and was remapped (including when
  // floated or parked in a closed optional rail).
  if (
    input.surfaceId &&
    input.chatBinding === undefined &&
    input.kind === "extension" &&
    input.extensionId &&
    input.extensionSurfaceId
  ) {
    if (!input.ignoreFloatingMatch) {
      for (const overlay of state.floating) {
        const surface = state.surfaces[overlay.ref.surfaceId];
        if (surface && matchesCollisionRemappedUnboundExtension(surface, input)) {
          return { regionId: surface.regionAffinity, surface };
        }
      }
    }
    for (const region of Object.values(state.regions)) {
      for (const surfaceId of surfaceIdsInTree(region.tree)) {
        const surface = state.surfaces[surfaceId];
        if (surface && matchesCollisionRemappedUnboundExtension(surface, input)) {
          return { regionId: region.id, surface };
        }
      }
    }
    for (const region of Object.values(state.regions)) {
      if (region.id === "main" || region.mode === "open" || !region.previousTree) continue;
      for (const surfaceId of surfaceIdsInTree(region.previousTree)) {
        const surface = state.surfaces[surfaceId];
        if (
          surface &&
          surface.regionAffinity === region.id &&
          matchesCollisionRemappedUnboundExtension(surface, input)
        ) {
          return { regionId: region.id, surface };
        }
      }
    }
  }

  return null;
}

function focusExistingSurface(
  state: WorkbenchLayoutState,
  regionId: RegionId,
  surface: SurfaceInstance,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  let next = state;
  if (next.maximized && next.maximized.surfaceId !== surface.id) {
    next = clearMaximizedState(next);
  }
  const overlay = next.floating.find(
    (candidate) => candidate.ref.surfaceId === surface.id,
  );
  if (overlay) {
    return {
      state: refreshOpenedSurface(
        focusFloatingSurface(next, overlay.id),
        surface.id,
        input,
      ),
      surfaceId: surface.id,
    };
  }
  const region = next.regions[regionId];
  if (
    regionId !== "main" &&
    region.mode !== "open" &&
    (findLeaf(region.tree, surface.id) ||
      findLeaf(region.previousTree ?? null, surface.id))
  ) {
    next = restoreRegion(next, regionId as OptionalRegionId, ids);
  }
  return {
    state: refreshOpenedSurface(
      focusSurface(next, surface.id),
      surface.id,
      input,
    ),
    surfaceId: surface.id,
  };
}

/**
 * Open `input` as THE content of a region. In the work area (main) only a
 * takeover replaces the whole region (an exclusive claim, or a region held
 * by one); every other open is a tab (`openTab`), so the panes and tabs
 * already open stay (story 1).
 */
export function replaceRegionSurface(
  state: WorkbenchLayoutState,
  regionId: Exclude<RegionId, "left">,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  if (
    regionId === "main" &&
    input.regionClaim !== "exclusive" &&
    !regionHoldsExclusiveSurface(state.surfaces, state.regions.main.tree)
  ) {
    const result = openTab(state, input, ids, { requireNavProvenance: true });
    return { state: result.state, surfaceId: result.surfaceId };
  }
  return replaceWholeRegionSurface(state, regionId, input, ids);
}

function replaceWholeRegionSurface(
  state: WorkbenchLayoutState,
  regionId: Exclude<RegionId, "left">,
  input: SurfaceOpenInput,
  ids: IdFactory,
): OpenResult {
  input = enforceSurfaceOpenInputPolicy(
    normalizeSurfaceOpenInput({ ...input, regionAffinity: regionId }),
  );
  const cardinal = cardinalOccupant(state, regionId, input);
  if (cardinal) {
    return focusExistingSurface(state, regionId, cardinal, input, ids);
  }
  const crossRegion = findCrossRegionMatch(state, input);
  if (crossRegion) {
    const existingId = crossRegion.surface.id;
    let next: WorkbenchLayoutState = {
      ...state,
      floating: state.floating.filter(
        (overlay) => overlay.ref.surfaceId !== existingId,
      ),
    };
    for (const region of Object.values(next.regions)) {
      if (region.id === regionId) continue;
      const cleanedTree = region.tree ? closeLeaf(region.tree, existingId) : null;
      const cleanedPrevious = region.previousTree
        ? closeLeaf(region.previousTree, existingId)
        : null;
      if (
        cleanedTree === region.tree &&
        cleanedPrevious === (region.previousTree ?? null)
      ) {
        continue;
      }
      if (cleanedTree === null && isOptionalRegion(region.id)) {
        next = withRegion(next, region.id, {
          ...cloneRegion(region),
          mode: "closed",
          tree: null,
          previousTree: cleanedPrevious,
          activeSurfaceId: null,
        });
      } else {
        next = withRegion(next, region.id, {
          ...cloneRegion(region),
          tree: cleanedTree,
          previousTree: cleanedPrevious,
          activeSurfaceId: survivingSelection(cleanedTree, region.activeSurfaceId),
        });
      }
    }
    const targetRegion = cloneRegion(next.regions[regionId]);
    const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: existingId };
    const parkTargetTabs =
      isOptionalRegion(regionId) &&
      input.regionClaim === "exclusive" &&
      targetRegion.tree !== null &&
      !regionHoldsExclusiveSurface(next.surfaces, targetRegion.tree);
    next = withRegion(next, regionId, {
      ...targetRegion,
      mode: "open",
      tree: leaf,
      activeSurfaceId: existingId,
      ...(parkTargetTabs
        ? {
            previousTree: targetRegion.tree,
            previousActiveSurfaceId: targetRegion.activeSurfaceId,
          }
        : {}),
    });
    next = {
      ...next,
      activeRegionId: regionId,
      activeSurfaceId: existingId,
      surfaces: {
        ...next.surfaces,
        [existingId]: {
          ...crossRegion.surface,
          regionAffinity: regionId,
          ...(regionId === "main" && input.kind === "chat"
            ? { closePolicy: input.closePolicy ?? "locked" }
            : {}),
        },
      },
    };
    next = refreshOpenedSurface(next, existingId, input);
    if (next.maximized && next.maximized.surfaceId !== existingId) {
      next = clearMaximizedState(next);
    }
    const checked =
      regionId === "main" && input.kind !== "chat"
        ? next
        : ensureMainInvariant(next, ids);
    return {
      state: clearOrphanMaximized(removeUnreferencedSurfaces(checked)),
      surfaceId: existingId,
    };
  }
  const region = cloneRegion(state.regions[regionId]);
  const resolvedReplace = avoidSurfaceIdCollision(
    {
      ...input,
      regionAffinity: regionId,
    },
    state.surfaces,
    ids,
  );
  const surface = materializeSurface(
    resolvedReplace.input,
    regionId,
    ids,
    regionId === "main" && input.kind === "chat",
    resolvedReplace.remappedFromSurfaceId,
  );
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: surface.id };
  const parkExistingTabs =
    isOptionalRegion(regionId) &&
    input.regionClaim === "exclusive" &&
    region.tree !== null &&
    !regionHoldsExclusiveSurface(state.surfaces, region.tree);
  let next = withRegion(state, regionId, {
    ...region,
    mode: "open",
    tree: leaf,
    activeSurfaceId: surface.id,
    ...(parkExistingTabs
      ? {
          previousTree: region.tree,
          previousActiveSurfaceId: region.activeSurfaceId,
        }
      : {}),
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
  return {
    state: clearOrphanMaximized(removeUnreferencedSurfaces(checked)),
    surfaceId: surface.id,
  };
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
  input = enforceSurfaceOpenInputPolicy(normalizeSurfaceOpenInput(input));
  const regionId = current.regionAffinity;
  const region = cloneRegion(state.regions[regionId]);
  const wasWholeScreenDocked = isWholeScreenDockedRightSurface(state, surfaceId);
  const existing =
    cardinalOccupant(state, regionId, input, surfaceId) ??
    matchingSurface(state.surfaces, region.tree, input);
  if (existing && existing.id !== surfaceId) {
    const withoutPicker = closeSurface(state, surfaceId, ids);
    if (wasWholeScreenDocked && regionId === "right" && withoutPicker.maximized) {
      const docked = withWholeScreenDockedRightSurface(withoutPicker, existing.id);
      const { title: _entryTitle, ...refocusInput } = input;
      return {
        state: refreshOpenedSurface(
          focusSurface(docked, existing.id),
          existing.id,
          opensDifferentSubject(existing, input) ? input : refocusInput,
        ),
        surfaceId: existing.id,
      };
    }
    // C14 I9: a genuine refocus (the entry names no other subject than the
    // pane already shows) keeps the pane's own title, e.g. the agent a
    // generic "Nexus" entry lands on. An entry that retargets the pane takes
    // its own title with its target inputs, exactly as before.
    const { title: _entryTitle, ...refocusInput } = input;
    return focusExistingSurface(
      withoutPicker,
      regionId,
      existing,
      opensDifferentSubject(existing, input) ? input : refocusInput,
      ids,
    );
  }
  const surface = materializeSurface(
    {
      ...input,
      regionAffinity: regionId,
      ...(regionId === "main" && input.navProvenance === undefined
        ? { navProvenance: EXEMPT_REDUCER_STRUCTURAL }
        : {}),
    },
    regionId,
    ids,
    false,
  );
  const surfaces = { ...state.surfaces, [surface.id]: surface };
  delete surfaces[surfaceId];
  let next = withRegion(state, regionId, {
    ...region,
    tree: region.tree && replaceSurfaceInTree(region.tree, surfaceId, surface.id),
    activeSurfaceId:
      region.activeSurfaceId === surfaceId
        ? surface.id
        : region.activeSurfaceId,
  });
  next = {
    ...next,
    surfaces,
    ...(next.maximized?.surfaceId === surfaceId ? { maximized: null } : {}),
    activeSurfaceId:
      next.activeSurfaceId === surfaceId ? surface.id : next.activeSurfaceId,
  };
  if (wasWholeScreenDocked) {
    next = replaceWholeScreenDockedRightSurface(next, surfaceId, surface.id);
  }
  return { state: next, surfaceId: surface.id };
}

/**
 * The ONLY allowed mutation path for a mounted surface's C17
 * `contextScopeBinding`. Morph is explicit: renderers and hooks must never
 * rewrite the binding implicitly. An invalid binding fails loud (never a silent
 * no-op or strip); passing `undefined` clears the binding.
 */
export function setSurfaceContextScopeBinding(
  state: WorkbenchLayoutState,
  surfaceId: string,
  binding: ContextScopeBinding | undefined,
): WorkbenchLayoutState {
  const surface = state.surfaces[surfaceId];
  if (!surface) return state;
  if (binding !== undefined && !isContextScopeBinding(binding)) {
    throw new Error("Invalid contextScopeBinding");
  }
  if (binding !== undefined) {
    assertContextScopeCompatible({
      chatBinding: surface.chatBinding,
      paneContextBinding: surface.paneContextBinding,
      associations: surface.associations,
      contextScopeBinding: binding,
    });
  }
  return {
    ...state,
    surfaces: {
      ...state.surfaces,
      [surfaceId]: {
        ...surface,
        ...(binding !== undefined
          ? { contextScopeBinding: binding }
          : { contextScopeBinding: undefined }),
      },
    },
  };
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
  input = enforceSurfaceOpenInputPolicy(input);

  // Without splitting this is a tab, and a thing has one tab in its region.
  const open =
    cardinalOccupant(state, regionId, input) ??
    (paneSplittingEnabled ? null : matchingSurface(state.surfaces, region.tree, input));
  if (open) {
    return focusExistingSurface(state, regionId, open, input, ids);
  }

  const surface = materializeSurface(
    {
      ...input,
      ...(regionId === "main" && input.navProvenance === undefined
        ? { navProvenance: EXEMPT_REDUCER_STRUCTURAL }
        : {}),
    },
    regionId,
    ids,
    false,
  );
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId: surface.id };
  const sourceTree = activateSurfaceInTree(region.tree, sourceSurfaceId);
  const { tree, surfaces } = placeBeside(
    regionId,
    sourceTree,
    sourceSurfaceId,
    direction === "row"
      ? placement === "before" ? "left" : "right"
      : placement === "before" ? "top" : "bottom",
    leaf,
    { ...state.surfaces, [surface.id]: surface },
    ids,
  );

  let next = withRegion(state, regionId, {
    ...region,
    tree,
    activeSurfaceId: surface.id,
  });
  next = {
    ...next,
    surfaces,
    activeRegionId: regionId,
    activeSurfaceId: surface.id,
  };
  if (next.maximized) next = clearMaximizedState(next);
  next = ensureMainInvariant(next, ids);
  return { state: next, surfaceId: surface.id };
}

/** Swap two distinct surface IDs in place across a tile tree (no surfaces added or lost). */
function swapSurfaceIdsInTree(
  tree: TileNode,
  firstId: string,
  secondId: string,
): TileNode {
  if (tree.type === "leaf") {
    const hasFirst = leafHasSurface(tree, firstId);
    const hasSecond = leafHasSurface(tree, secondId);
    if (!hasFirst && !hasSecond) return tree;
    const swap = (id: string) =>
      id === firstId ? secondId : id === secondId ? firstId : id;
    return {
      ...tree,
      surfaceId: swap(tree.surfaceId),
      ...(tree.tabSurfaceIds
        ? { tabSurfaceIds: tree.tabSurfaceIds.map(swap) }
        : {}),
    };
  }
  const child0 = swapSurfaceIdsInTree(tree.children[0], firstId, secondId);
  const child1 = swapSurfaceIdsInTree(tree.children[1], firstId, secondId);
  if (child0 === tree.children[0] && child1 === tree.children[1]) return tree;
  return { ...tree, children: [child0, child1] };
}

/** Find a direct leaf-pair split whose first leaf holds `sourceId` and second holds `companionId`. */
function findDirectPairSplit(
  node: TileNode | null,
  sourceId: string,
  companionId: string,
): TileSplit | null {
  if (!node || node.type === "leaf") return null;
  const [first, second] = node.children;
  if (
    first.type === "leaf" &&
    second.type === "leaf" &&
    leafHasSurface(first, sourceId) &&
    leafHasSurface(second, companionId)
  ) {
    return node;
  }
  return (
    findDirectPairSplit(first, sourceId, companionId) ??
    findDirectPairSplit(second, sourceId, companionId)
  );
}

function replaceNodeById(node: TileNode, nodeId: string, replacement: TileNode): TileNode {
  if (node.id === nodeId) return replacement;
  if (node.type === "leaf") return node;
  const first = replaceNodeById(node.children[0], nodeId, replacement);
  const second = replaceNodeById(node.children[1], nodeId, replacement);
  if (first === node.children[0] && second === node.children[1]) return node;
  return { ...node, children: [first, second] };
}

/**
 * Pair an existing rail surface (`sourceSurfaceId`) with another open surface
 * (`companionSurfaceId`) in the SAME rail region by moving the companion out of
 * its tab slot into a split leaf beside `sourceSurfaceId`. No new surface is
 * created. Scoped to rail regions (non-`main`) until main navigation/focus
 * parity is wired. Repeat pairing in the same direction preserves existing
 * split sizing.
 */
export function pairSurfaces(
  state: WorkbenchLayoutState,
  sourceSurfaceId: string,
  companionSurfaceId: string,
  direction: TileDirection,
  ids: IdFactory,
): WorkbenchLayoutState {
  if (!sourceSurfaceId || !companionSurfaceId) return state;
  if (sourceSurfaceId === companionSurfaceId) return state;
  if (!state.surfaces[sourceSurfaceId] || !state.surfaces[companionSurfaceId]) {
    return state;
  }
  const sourceRegionId = findSurfaceRegion(state, sourceSurfaceId);
  const companionRegionId = findSurfaceRegion(state, companionSurfaceId);
  if (
    !sourceRegionId ||
    sourceRegionId === "main" ||
    !companionRegionId ||
    sourceRegionId !== companionRegionId
  ) {
    return state;
  }
  // Without splitting the companion stays a tab and comes to the front.
  if (!paneSplittingEnabled) return focusSurface(state, companionSurfaceId);
  const region = cloneRegion(state.regions[sourceRegionId]);
  if (!region.tree) return state;

  // Idempotent repeat pair in the same direction: keep existing split ID & sizes.
  const existingSplit = findDirectPairSplit(
    region.tree,
    sourceSurfaceId,
    companionSurfaceId,
  );
  if (existingSplit && existingSplit.direction === direction) {
    const activatedTree = activateSurfaceInTree(
      activateSurfaceInTree(region.tree, sourceSurfaceId),
      companionSurfaceId,
    );
    if (
      activatedTree === region.tree &&
      region.activeSurfaceId === companionSurfaceId &&
      state.activeRegionId === sourceRegionId &&
      state.activeSurfaceId === companionSurfaceId &&
      !state.maximized
    ) {
      return state;
    }
    let next = withRegion(state, sourceRegionId, {
      ...region,
      tree: activatedTree,
      activeSurfaceId: companionSurfaceId,
    });
    next = {
      ...next,
      activeRegionId: sourceRegionId,
      activeSurfaceId: companionSurfaceId,
    };
    if (next.maximized) next = clearMaximizedState(next);
    return ensureMainInvariant(next, ids);
  }

  const detached = closeLeaf(region.tree, companionSurfaceId);
  if (!detached || !findLeaf(detached, sourceSurfaceId)) return state;

  const companionLeaf: TileLeaf = {
    id: ids("leaf"),
    type: "leaf",
    surfaceId: companionSurfaceId,
  };
  const sourceTree = activateSurfaceInTree(detached, sourceSurfaceId);
  const tree = splitLeaf(
    sourceTree,
    sourceSurfaceId,
    direction,
    companionLeaf,
    ids("split"),
    "after",
  );
  if (tree === sourceTree) return state;

  let next = withRegion(state, sourceRegionId, {
    ...region,
    tree,
    activeSurfaceId: companionSurfaceId,
  });
  next = {
    ...next,
    activeRegionId: sourceRegionId,
    activeSurfaceId: companionSurfaceId,
  };
  if (next.maximized) next = clearMaximizedState(next);
  return ensureMainInvariant(next, ids);
}

/**
 * Swap the companion (second) leaf of rail `splitId` to show `nextSurfaceId`
 * (an existing open surface in the same rail region). The displaced companion
 * surface moves back into `nextSurfaceId`'s previous tab slot so no surface is
 * lost or duplicated. Scoped to rail regions (non-`main`).
 */
export function swapSplitCompanion(
  state: WorkbenchLayoutState,
  splitId: string,
  nextSurfaceId: string,
  ids?: IdFactory,
): WorkbenchLayoutState {
  if (!splitId || !nextSurfaceId || !state.surfaces[nextSurfaceId]) return state;

  let targetRegionId: RegionId | null = null;
  let split: TileSplit | null = null;
  for (const regionId of TILING_REGION_IDS) {
    const candidate = findSplitById(state.regions[regionId].tree, splitId);
    if (candidate) {
      targetRegionId = regionId;
      split = candidate;
      break;
    }
  }
  if (!targetRegionId || targetRegionId === "main" || !split) return state;

  const companionLeaf = split.children[1];
  if (companionLeaf.type !== "leaf") return state;
  if (findSurfaceRegion(state, nextSurfaceId) !== targetRegionId) return state;

  const region = cloneRegion(state.regions[targetRegionId]);
  if (!region.tree) return state;

  let tree: TileNode;
  if (leafHasSurface(companionLeaf, nextSurfaceId)) {
    if (companionLeaf.surfaceId === nextSurfaceId) return state;
    tree = activateSurfaceInTree(region.tree, nextSurfaceId);
  } else {
    tree = swapSurfaceIdsInTree(region.tree, companionLeaf.surfaceId, nextSurfaceId);
  }
  if (tree === region.tree) return state;

  let next = withRegion(state, targetRegionId, {
    ...region,
    tree,
    activeSurfaceId: nextSurfaceId,
  });
  next = {
    ...next,
    activeRegionId: targetRegionId,
    activeSurfaceId: nextSurfaceId,
  };
  if (next.maximized) next = clearMaximizedState(next);
  return ids ? ensureMainInvariant(next, ids) : next;
}

/**
 * rail pair (register B-083): clear a rail split of two leaves and return
 * the companion (and any tabs in its leaf) back into its partner's tab stack
 * without closing the surface. Scoped to rail regions (non-`main`).
 */
export function unpairSurface(
  state: WorkbenchLayoutState,
  companionSurfaceId: string,
): WorkbenchLayoutState {
  if (!companionSurfaceId) return state;
  const regionId = findSurfaceRegion(state, companionSurfaceId);
  if (!regionId || regionId === "main") return state;
  const region = state.regions[regionId];
  if (!region.tree) return state;
  const path = findTilePath(region.tree, companionSurfaceId);
  const parent = path && path.length >= 2 ? path[path.length - 2] : null;
  if (!parent || parent.type !== "split") return state;
  const companionLeaf = parent.children.find(
    (child): child is TileLeaf =>
      child.type === "leaf" && leafHasSurface(child, companionSurfaceId),
  );
  const partner = parent.children.find(
    (child): child is TileLeaf => child.type === "leaf" && child !== companionLeaf,
  );
  if (!companionLeaf || !partner) return state;

  const merged: TileLeaf = {
    ...partner,
    surfaceId: partner.surfaceId,
    tabSurfaceIds: [
      ...new Set([...leafSurfaceIds(partner), ...leafSurfaceIds(companionLeaf)]),
    ],
  };
  const tree = replaceNodeById(region.tree, parent.id, merged);
  let next = withRegion(state, regionId, {
    ...cloneRegion(region),
    tree,
    activeSurfaceId: partner.surfaceId,
  });
  next = {
    ...next,
    activeRegionId: regionId,
    activeSurfaceId: partner.surfaceId,
  };
  if (next.maximized) next = clearMaximizedState(next);
  return next;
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
    const replacement = materializeSurface(
      {
        kind: "chat",
        ...(regionId === "main"
          ? { navProvenance: EXEMPT_REDUCER_STRUCTURAL }
          : {}),
      },
      regionId,
      ids,
      false,
    );
    const tree = replaceSurfaceInTree(region.tree, surfaceId, replacement.id);
    const selected = region.activeSurfaceId === surfaceId ? replacement.id : region.activeSurfaceId;
    let next = withRegion({ ...state, surfaces: { ...state.surfaces, [replacement.id]: replacement } }, regionId, {
      ...region,
      tree,
      activeSurfaceId: survivingSelection(tree, selected),
    });
    next = refocusAfterRemovalReplacing(next, surfaceId, replacement.id, regionId);
    next = ensureMainInvariant(next, ids);
    return clearOrphanMaximized(purgeSurfaceFromPreservedTrees(next, surfaceId));
  }

  const prevTree = region.tree;
  const nextTree = closeLeaf(region.tree, surfaceId);

  // "The rail closes if nothing else is in there": route the now-possibly-empty
  // region through the RegionVacancy contract (one source of truth for collapse).
  const remainingSurfaceCount =
    nextTree === null ? 0 : surfaceIdsInTree(nextTree).length;
  const vacancy = buildRegionVacancyContract({ regionId, remainingSurfaceCount });

  let next: WorkbenchLayoutState;
  if (vacancy.action === "collapse") {
    // Optional region with nothing left: close the rail, preserve for restore.
    // If closing an exclusive surface that parked non-exclusive tabs, keep
    // those parked tabs instead of overwriting previousTree with the exclusive surface.
    const keepParkedTabs =
      surface.regionClaim === "exclusive" &&
      hasParkedSharedTabs(state.surfaces, region);
    next = withRegion(state, regionId, {
      ...region,
      mode: "closed",
      tree: null,
      previousTree: keepParkedTabs ? region.previousTree : prevTree,
      activeSurfaceId: null,
    });
  } else {
    next = withRegion(state, regionId, {
      ...region,
      tree: nextTree,
      activeSurfaceId: survivingSelection(nextTree, region.activeSurfaceId),
    });
  }

  next = withoutWholeScreenDockedRightSurface(next, surfaceId);
  next = refocusAfterRemoval(next, surfaceId);
  next = ensureMainInvariant(next, ids);
  return clearOrphanMaximized(purgeSurfaceFromPreservedTrees(next, surfaceId));
}

/** Companion invariant: every surface declaring `companionOf` must have its
 * owner open in the main region. Runs after every state change (like the
 * view slot locks), so a companion closes the moment its owner leaves main —
 * no matter which operation moved the owner out.
 *
 * Companion eviction is a system-level operation: it bypasses the `locked`
 * close policy (which only guards against user-initiated closes) by temporarily
 * downgrading the surface's closePolicy to `close-region-if-last` before
 * calling closeSurface. This ensures a companion declared with `locked` (e.g.
 * to hide the TileFrame X inside a locked-open slot) is still evicted correctly
 * when its owner leaves the main region. */
export function enforceCompanionSurfaces(
  state: WorkbenchLayoutState,
  ids: IdFactory,
): WorkbenchLayoutState {
  let next = state;
  for (const surface of Object.values(state.surfaces)) {
    if (!surface.companionOf) continue;
    if (regionShowsExtensionSurface(next, "main", surface.companionOf)) continue;
    const overlay = next.floating.find(
      (candidate) => candidate.ref.surfaceId === surface.id,
    );
    if (!overlay && surface.closePolicy === "locked") {
      // Bypass the locked guard for system-level companion eviction: temporarily
      // downgrade closePolicy so closeSurface can proceed.
      next = {
        ...next,
        surfaces: {
          ...next.surfaces,
          [surface.id]: { ...surface, closePolicy: "close-region-if-last" },
        },
      };
    }
    next = overlay
      ? closeFloatingSurface(next, overlay.id, ids)
      : closeSurface(next, surface.id, ids);
    // Eviction is final: scrub the companion out of preserved region trees so
    // restoring a region can never resurrect an orphaned companion.
    next = purgeSurfaceFromPreservedTrees(next, surface.id);
  }
  return next;
}

function purgeSurfaceFromPreservedTrees(
  state: WorkbenchLayoutState,
  surfaceId: string,
): WorkbenchLayoutState {
  let next = state;
  for (const region of Object.values(next.regions)) {
    if (!region.previousTree) continue;
    const scrubbed = closeLeaf(region.previousTree, surfaceId);
    if (scrubbed === region.previousTree) continue;
    next = withRegion(next, region.id, {
      ...cloneRegion(region),
      previousTree: scrubbed,
    });
  }
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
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
  const preservedSourceRegionId = sourceRegionId
    ? null
    : ((["right", "bottom", "left"] as const).find((id) => {
        const region = state.regions[id];
        return (
          region.mode !== "open" &&
          Boolean(region.previousTree && findLeaf(region.previousTree, surfaceId))
        );
      }) ?? null);
  if (sourceRegionId === targetRegion) return state;
  if (!sourceRegionId && !preservedSourceRegionId) return state;
  const surface = state.surfaces[surfaceId];
  if (!surface) return state;
  // System/dock-right moves of an anchored bound chat out of main are safe
  // because ensureMainInvariant keeps main populated with a fresh root chat.
  const hasAnchoredChatIdentity =
    Boolean(surface.chatBinding) ||
    (surface.kind === "chat" &&
      typeof surface.sessionId === "string" &&
      surface.sessionId.trim().length > 0);
  const unlockingBoundChatOutOfMain =
    surface.closePolicy === "locked" &&
    targetRegion !== "main" &&
    hasAnchoredChatIdentity &&
    surface.regionClaim !== "exclusive";
  if (surface.closePolicy === "locked" && !unlockingBoundChatOutOfMain) return state;
  if (surface.regionClaim === "exclusive") return state;
  // Settings stands in the centre only.
  if (surface.kind === "settings" && targetRegion !== "main") return state;
  if (regionHasExclusiveOccupant(state, targetRegion, surfaceId)) return state;
  assertRegionHasCapacity(state, targetRegion, surface, surfaceId);

  if (!sourceRegionId && preservedSourceRegionId === targetRegion) {
    return focusSurface(
      restoreRegion(state, targetRegion as OptionalRegionId, ids),
      surfaceId,
    );
  }

  let next: WorkbenchLayoutState = state;
  if (sourceRegionId) {
    // Detach from source.
    const source = cloneRegion(state.regions[sourceRegionId]);
    const sourceTree = source.tree ? closeLeaf(source.tree, surfaceId) : null;
    if (sourceTree === null && isOptionalRegion(sourceRegionId)) {
      next = withRegion(state, sourceRegionId, {
        ...source,
        mode: "closed",
        tree: null,
        previousTree: null,
        activeSurfaceId: null,
      });
    } else {
      next = withRegion(state, sourceRegionId, {
        ...source,
        tree: sourceTree,
        activeSurfaceId: survivingSelection(sourceTree, source.activeSurfaceId),
      });
    }
  }

  // Defensively scrub any stale persisted duplicate from all other regions' trees
  // and preserved trees before attaching the surface to targetRegion.
  for (const region of Object.values(next.regions)) {
    if (region.id === targetRegion) continue;
    const cleanedTree =
      region.id === sourceRegionId || !region.tree
        ? region.tree
        : closeLeaf(region.tree, surfaceId);
    const cleanedPrevious = region.previousTree
      ? closeLeaf(region.previousTree, surfaceId)
      : null;
    if (cleanedTree === region.tree && cleanedPrevious === (region.previousTree ?? null)) {
      continue;
    }
    if (cleanedTree === null && isOptionalRegion(region.id)) {
      next = withRegion(next, region.id, {
        ...cloneRegion(region),
        mode: "closed",
        tree: null,
        previousTree: cleanedPrevious,
        activeSurfaceId: null,
      });
    } else {
      next = withRegion(next, region.id, {
        ...cloneRegion(region),
        tree: cleanedTree,
        previousTree: cleanedPrevious,
        activeSurfaceId: survivingSelection(cleanedTree, region.activeSurfaceId),
      });
    }
  }

  // Re-home the surface affinity and attach to target. A move is not a
  // deliberate tab-in: the mark is dropped.
  const { tabbedIn: _wasTabbedIn, ...unmarked } = surface;
  const movedSurface: SurfaceInstance = {
    ...unmarked,
    regionAffinity: targetRegion,
    ...(unlockingBoundChatOutOfMain
      ? { closePolicy: defaultClosePolicy(targetRegion, false) }
      : {}),
  };
  next = { ...next, surfaces: { ...next.surfaces, [surfaceId]: movedSurface } };

  let target = cloneRegion(next.regions[targetRegion]);
  if (target.mode !== "open" && targetRegion !== "main" && (target.tree || target.previousTree)) {
    next = restoreRegion(next, targetRegion as OptionalRegionId, ids);
    target = cloneRegion(next.regions[targetRegion]);
  }
  const existingTargetTree = target.tree ? closeLeaf(target.tree, surfaceId) : null;
  const movedLeaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId };
  // (Operator): moving into main (Move to center, Back to a rail
  // instance) is an ordinary open: the placement table decides, so it
  // replaces main's one thing. "Open as tab in main" is the way to tab in.
  const mainResolution =
    targetRegion === "main" && existingTargetTree && !targetSurfaceId
      ? resolvePaneTarget(
          { ...next, regions: { ...next.regions, main: { ...target, tree: existingTargetTree } } },
          surfaceOpenInputFromInstance(movedSurface),
          { target: "main" },
        )
      : null;
  let targetTree: TileNode;
  if (!existingTargetTree) {
    targetTree = movedLeaf;
  } else if (mainResolution?.kind === "replace") {
    const replaced = replaceOneThingInLeafById(existingTargetTree, mainResolution.leafId, surfaceId, next.surfaces);
    targetTree = replaced.tree;
    if (replaced.appended) {
      next = { ...next, surfaces: markDeliberateTabIn(next.surfaces, existingTargetTree, mainResolution.leafId, surfaceId) };
    } else if (replaced.inheritsMark) {
      next = { ...next, surfaces: { ...next.surfaces, [surfaceId]: { ...movedSurface, tabbedIn: true } } };
    }
  } else if (mainResolution?.kind === "tab") {
    targetTree = activateSurfaceInTree(
      insertTabIntoLeafById(existingTargetTree, mainResolution.leafId, surfaceId),
      surfaceId,
    );
    // (item 4): the static Files tab joins main the same way
    // whichever path brings it: marked (and main's base with it), so the next
    // ordinary open does not replace it.
    next = {
      ...next,
      surfaces: markDeliberateTabIn(next.surfaces, existingTargetTree, mainResolution.leafId, surfaceId),
    };
  } else {
    const anchor =
      (targetSurfaceId && findLeaf(existingTargetTree, targetSurfaceId)
        ? targetSurfaceId
        : target.activeSurfaceId !== surfaceId && findLeaf(existingTargetTree, target.activeSurfaceId ?? "")
          ? target.activeSurfaceId
          : null) ?? firstSurfaceId(existingTargetTree);
    // Moving to center ("main") or to the right rail ("right") tabs into the
    // target leaf and makes the moved surface active (matching Open session /
    // Open to the side), rather than creating a 50/50 split.
    targetTree = !anchor
      ? movedLeaf
      : targetRegion === "main" || targetRegion === "right"
        ? activateSurfaceInTree(addTabToLeaf(existingTargetTree, anchor, surfaceId), surfaceId)
        : placeBeside(targetRegion, existingTargetTree, anchor, "right", movedLeaf, next.surfaces, ids).tree;
  }
  next = withRegion(next, targetRegion, {
    ...target,
    mode: "open",
    tree: targetTree,
    activeSurfaceId: surfaceId,
  });
  next = { ...next, activeRegionId: targetRegion, activeSurfaceId: surfaceId };
  if (
    next.maximized &&
    (next.maximized.surfaceId === surfaceId ||
      next.maximized.regionId === targetRegion)
  ) {
    next = clearMaximizedState(next, targetRegion);
  }
  next = ensureMainInvariant(next, ids);
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
}

export function focusSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
): WorkbenchLayoutState {
  const regionId = findSurfaceRegion(state, surfaceId);
  if (!regionId) return state;
  const dockedInWholeScreenRight =
    regionId === "right" && isWholeScreenDockedRightSurface(state, surfaceId);
  if (!dockedInWholeScreenRight) {
    state = uncoverSide(state, regionId);
  }
  const currentRegion = state.regions[regionId];
  const tree = currentRegion.tree ? activateSurfaceInTree(currentRegion.tree, surfaceId) : currentRegion.tree;
  // The tabs of the right rail are one group, also when it shows a pair. In
  // the work area a group is one pane's tabs.
  const large = state.maximized;
  const takesOver =
    !dockedInWholeScreenRight &&
    large?.regionId === regionId &&
    large.surfaceId !== surfaceId &&
    (regionId === "right" ||
      findLeaf(currentRegion.tree, surfaceId)?.tabSurfaceIds?.includes(large.surfaceId) === true);
  if (
    !takesOver &&
    tree === currentRegion.tree &&
    currentRegion.activeSurfaceId === surfaceId &&
    state.activeRegionId === regionId &&
    state.activeSurfaceId === surfaceId
  ) {
    return state;
  }
  const region = cloneRegion(currentRegion);
  const next = withRegion(state, regionId, { ...region, tree, activeSurfaceId: surfaceId });
  return {
    ...next,
    ...(takesOver ? { maximized: { surfaceId, regionId, restore: { tree, activeSurfaceId: surfaceId } } } : {}),
    activeRegionId: regionId,
    activeSurfaceId: surfaceId,
  };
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
  if (!regionId || regionId === "left") return state;
  const region = state.regions[regionId];
  const stashedRightSurfaceIds = surfaceIdsInTree(
    state.regions.right.tree ?? state.regions.right.previousTree ?? null,
  );
  const maximized: MaximizedSurface = {
    surfaceId,
    regionId,
    restore: { tree: region.tree, activeSurfaceId: region.activeSurfaceId },
    wholeScreenRestore: {
      ...(state.regions.left.chromeMode ? { leftChromeMode: state.regions.left.chromeMode } : {}),
      rightMode: state.regions.right.mode,
      rightSize: state.regions.right.size,
      rightActiveSurfaceId: state.regions.right.activeSurfaceId,
      stashedRightSurfaceIds,
      previousActiveRegionId: state.activeRegionId,
      previousActiveSurfaceId: state.activeSurfaceId,
    },
  };
  // A tab made large from its menu is the chosen one too.
  return { ...focusSurface({ ...state, maximized: null }, surfaceId), maximized };
}

function applyWholeScreenRestore(
  state: WorkbenchLayoutState,
  maximized: MaximizedSurface | null,
  preserveRegion?: RegionId,
): WorkbenchLayoutState {
  const snap = maximized?.wholeScreenRestore;
  if (!snap) return state;
  let next = state;
  if (snap.leftChromeMode && next.regions.left.chromeMode !== snap.leftChromeMode) {
    next = withRegion(next, "left", {
      ...cloneRegion(next.regions.left),
      chromeMode: snap.leftChromeMode,
    });
  }
  // Drop transient New-pane picker tabs opened during whole-screen so leaving
  // never strands an empty picker in the restored right rail.
  if (snap.dockedRightSurfaceIds && snap.dockedRightSurfaceIds.length > 0 && next.regions.right.tree) {
    let cleanedTree: TileNode | null = next.regions.right.tree;
    for (const id of snap.dockedRightSurfaceIds) {
      if (cleanedTree && next.surfaces[id]?.kind === "picker") {
        cleanedTree = closeLeaf(cleanedTree, id);
      }
    }
    if (cleanedTree !== next.regions.right.tree) {
      next = withRegion(next, "right", {
        ...cloneRegion(next.regions.right),
        tree: cleanedTree,
        activeSurfaceId: survivingSelection(cleanedTree, next.regions.right.activeSurfaceId),
      });
    }
  }
  const currentRight = next.regions.right;
  const restoredFromPrevious =
    preserveRegion !== "right" &&
    snap.rightMode === "open" &&
    currentRight.tree === null &&
    currentRight.previousTree != null;
  const targetRightMode =
    preserveRegion === "right"
      ? currentRight.mode
      : snap.rightMode === "open" && currentRight.tree === null && !restoredFromPrevious
        ? "closed"
        : snap.rightMode;
  const restoredSize =
    typeof snap.rightSize === "number" && Number.isFinite(snap.rightSize)
      ? snap.rightSize
      : currentRight.size;
  if (targetRightMode === "closed" && currentRight.mode !== "closed") {
    const keepParkedTabs =
      currentRight.tree != null &&
      regionHoldsExclusiveSurface(next.surfaces, currentRight.tree) &&
      hasParkedSharedTabs(next.surfaces, currentRight);
    const savedTree = keepParkedTabs
      ? currentRight.previousTree ?? null
      : currentRight.tree && snap.rightActiveSurfaceId && findLeaf(currentRight.tree, snap.rightActiveSurfaceId)
        ? activateSurfaceInTree(currentRight.tree, snap.rightActiveSurfaceId)
        : currentRight.tree ?? currentRight.previousTree ?? null;
    const savedActive = keepParkedTabs
      ? currentRight.previousActiveSurfaceId ?? null
      : snap.rightActiveSurfaceId && savedTree && findLeaf(savedTree, snap.rightActiveSurfaceId)
        ? snap.rightActiveSurfaceId
        : survivingSelection(savedTree, currentRight.activeSurfaceId);
    next = withRegion(next, "right", {
      ...cloneRegion(currentRight),
      mode: "closed",
      size: restoredSize,
      previousTree: savedTree,
      previousActiveSurfaceId: savedActive,
      tree: null,
      activeSurfaceId: null,
    });
  } else {
    let nextTree = restoredFromPrevious ? currentRight.previousTree ?? null : currentRight.tree;
    let nextActive = restoredFromPrevious
      ? survivingSelection(nextTree, snap.rightActiveSurfaceId ?? currentRight.previousActiveSurfaceId ?? null)
      : currentRight.activeSurfaceId;
    if (
      preserveRegion !== "right" &&
      snap.rightActiveSurfaceId &&
      nextTree &&
      findLeaf(nextTree, snap.rightActiveSurfaceId)
    ) {
      nextTree = activateSurfaceInTree(nextTree, snap.rightActiveSurfaceId);
      nextActive = snap.rightActiveSurfaceId;
    }
    if (
      restoredFromPrevious ||
      (targetRightMode && currentRight.mode !== targetRightMode) ||
      currentRight.size !== restoredSize ||
      nextTree !== currentRight.tree ||
      nextActive !== currentRight.activeSurfaceId
    ) {
      next = withRegion(next, "right", {
        ...cloneRegion(currentRight),
        ...(targetRightMode ? { mode: targetRightMode } : {}),
        size: restoredSize,
        tree: nextTree,
        ...(restoredFromPrevious ? { previousTree: null, previousActiveSurfaceId: null } : {}),
        activeSurfaceId: nextActive,
      });
    }
  }
  return next;
}

function regionOwnsSurfaceForMaximize(
  region: RegionLayout | undefined,
  surfaceId: string,
): boolean {
  if (!region || region.id === "left") return false;
  return (
    surfaceIdsInTree(region.tree).includes(surfaceId) ||
    surfaceIdsInTree(region.previousTree ?? null).includes(surfaceId)
  );
}

/**
 * In-place maximize renders inside the owning region's `RegionFrame` /
 * `TiledRegion` (`main`, `right`, `bottom`). Clear any `maximized` reference
 * whose surface no longer exists in any of those regions' `tree` or
 * `previousTree` so no orphan maximized surface can stay unmounted.
 */
export function clearOrphanMaximized(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  if (!state.maximized) return state;
  const { regionId, surfaceId } = state.maximized;
  const owner = state.regions[regionId];
  const isMounted =
    Boolean(state.surfaces[surfaceId]) &&
    (regionOwnsSurfaceForMaximize(owner, surfaceId) ||
      (["main", "right", "bottom"] as const).some((id) =>
        regionOwnsSurfaceForMaximize(state.regions[id], surfaceId),
      ));
  if (isMounted) return state;
  const leaving = state.maximized;
  return removeUnreferencedSurfaces(applyWholeScreenRestore({ ...state, maximized: null }, leaving));
}

function clearMaximizedState(
  state: WorkbenchLayoutState,
  preserveRegion?: RegionId,
): WorkbenchLayoutState {
  if (!state.maximized) return state;
  const leaving = state.maximized;
  return removeUnreferencedSurfaces(
    applyWholeScreenRestore({ ...state, maximized: null }, leaving, preserveRegion),
  );
}

/** A large pane of the centre covers the right rail. What is shown there ends the large size. */
function uncoverSide(state: WorkbenchLayoutState, regionId: RegionId): WorkbenchLayoutState {
  return regionId === "right" && state.maximized && state.maximized.regionId !== "right"
    ? clearMaximizedState(state) : state;
}

/** Whether the tab stands in the right rail of the window that has the whole screen. */
export function isBesideWholeScreen(state: WorkbenchLayoutState, surfaceId: string): boolean {
  return isWholeScreenDockedRightSurface(state, surfaceId);
}

/**
 * Do a change of the layout while a window has the whole screen and a right
 * rail of its own. What the change shows on the right becomes a tab of that
 * rail, and the window stays large. A change that shows something elsewhere
 * runs as it always does.
 */
export function changeBesideWholeScreen(
  state: WorkbenchLayoutState,
  change: (state: WorkbenchLayoutState) => WorkbenchLayoutState,
): WorkbenchLayoutState {
  const large = state.maximized;
  if (!large) return change(state);
  const next = change({ ...state, maximized: null });
  const shown = next.activeSurfaceId;
  if (
    shown === large.surfaceId ||
    findSurfaceRegion(next, shown) !== "right" ||
    findSurfaceRegion(next, large.surfaceId) !== large.regionId
  ) {
    return change(state);
  }
  return withWholeScreenDockedRightSurface({ ...next, maximized: large }, shown);
}

export function restoreMaximizedSurface(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  if (!state.maximized) return state;
  const leaving = state.maximized;
  const { regionId, surfaceId } = leaving;
  let next: WorkbenchLayoutState = applyWholeScreenRestore({ ...state, maximized: null }, leaving);
  const region = next.regions[regionId];
  if (region?.tree && surfaceIdsInTree(region.tree).includes(surfaceId)) {
    next = withRegion(next, regionId, {
      ...cloneRegion(region),
      mode: "open",
      tree: activateSurfaceInTree(region.tree, surfaceId),
      activeSurfaceId: surfaceId,
    });
    next = {
      ...next,
      activeRegionId: regionId,
      activeSurfaceId: surfaceId,
    };
  } else if (
    region &&
    !region.tree &&
    region.previousTree &&
    surfaceIdsInTree(region.previousTree).includes(surfaceId)
  ) {
    // Reopen the owning region onto its preserved tree so restoring an
    // expanded surface whose rail/dock was hidden un-maximizes in place
    // without unmounting the live surface or discarding local drafts.
    let tree: TileNode | null = region.previousTree;
    const floating = new Set(next.floating.map((overlay) => overlay.ref.surfaceId));
    for (const id of surfaceIdsInTree(tree)) {
      if (tree && (floating.has(id) || next.surfaces[id]?.regionAffinity !== regionId)) {
        tree = closeLeaf(tree, id);
      }
    }
    if (tree && surfaceIdsInTree(tree).includes(surfaceId)) {
      next = withRegion(next, regionId, {
        ...cloneRegion(region),
        mode: "open",
        tree: activateSurfaceInTree(tree, surfaceId),
        previousTree: null,
        previousActiveSurfaceId: null,
        activeSurfaceId: surfaceId,
      });
      next = {
        ...next,
        activeRegionId: regionId,
        activeSurfaceId: surfaceId,
      };
    }
  }
  // GC: the maximize snapshot may have been the last reference to a surface
  // (e.g. its region was closed while maximized after the surface was closed).
  // Drop orphans on restore.
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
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
  const preservedRegionId = regionId
    ? null
    : ((["right", "bottom", "left"] as const).find((id) => {
        const candidate = state.regions[id];
        return (
          candidate.mode !== "open" &&
          Boolean(candidate.previousTree && findLeaf(candidate.previousTree, surfaceId))
        );
      }) ?? null);
  const effectiveRegionId = regionId ?? preservedRegionId;
  if (!effectiveRegionId) return state;

  const region = cloneRegion(state.regions[effectiveRegionId]);
  const sourceTree = regionId ? region.tree : (region.previousTree ?? null);
  const sourceLeaf = sourceTree ? findLeaf(sourceTree, surfaceId) : null;
  const tabIndex = sourceLeaf
    ? leafSurfaceIds(sourceLeaf).indexOf(surfaceId)
    : -1;
  const returnTo: FloatingSnapAnchor = {
    region: effectiveRegionId === "left" ? "main" : effectiveRegionId,
    ...(sourceLeaf ? { leafId: sourceLeaf.id } : {}),
    ...(tabIndex >= 0 ? { tabIndex } : {}),
  };

  let next: WorkbenchLayoutState;
  if (regionId) {
    const nextTree = region.tree ? closeLeaf(region.tree, surfaceId) : null;
    if (nextTree === null && isOptionalRegion(regionId)) {
      next = withRegion(state, regionId, {
        ...region,
        mode: "closed",
        tree: null,
        previousTree: null,
        activeSurfaceId: null,
      });
    } else {
      next = withRegion(state, regionId, {
        ...region,
        tree: nextTree,
        activeSurfaceId: firstSurfaceId(nextTree),
      });
    }
  } else {
    const nextPrevious = region.previousTree
      ? closeLeaf(region.previousTree, surfaceId)
      : null;
    next = withRegion(state, effectiveRegionId, {
      ...region,
      previousTree: nextPrevious,
    });
  }

  const overlay: FloatingOverlay = {
    id: ids("overlay"),
    ref: { type: "surface", surfaceId },
    returnTo,
    bounds: { ...DEFAULT_FLOATING_BOUNDS, ...bounds },
    state: "normal",
    zIndex: nextFloatingZ(next.floating),
  };
  return ensureMainInvariant({
    ...next,
    ...(next.maximized?.surfaceId === surfaceId ? { maximized: null } : {}),
    floating: [...next.floating, overlay],
    activeSurfaceId: surfaceId,
    activeRegionId: effectiveRegionId,
  }, ids);
}

function surfaceMatchesOpenInput(
  surface: SurfaceInstance,
  input: SurfaceOpenInput,
): boolean {
  if (matchesCrossRegionSurface(surface, input)) return true;
  if (
    input.cardinality === 1 &&
    surface.cardinality === 1 &&
    surfaceDefinitionKey(surface) === surfaceDefinitionKey(input)
  ) {
    return true;
  }
  return (
    matchingSurface(
      { [surface.id]: surface },
      { id: "match-probe", type: "leaf", surfaceId: surface.id },
      input,
    ) !== null
  );
}

/** another tab of `leafId` (main) that is the same thing as
 *  `surface`, by surfaceMatchesOpenInput, else null. */
export function sameThingInLeaf(
  state: WorkbenchLayoutState,
  leafId: string,
  surface: SurfaceInstance,
): string | null {
  const leaf = state.regions.main.tree ? findLeafById(state.regions.main.tree, leafId) : null;
  if (!leaf) return null;
  const probe = normalizeSurfaceOpenInput(surfaceOpenInputFromInstance(surface));
  for (const id of leafTabIds(leaf)) {
    const other = state.surfaces[id];
    if (id !== surface.id && other && surfaceMatchesOpenInput(other, probe)) return id;
  }
  return null;
}

/**
 * (story 4): one instance per thing across OS windows. A tab open in another
 * window matches an open only when they name the same subject: the same tab, the same
 * chat (binding or session), the same terminal endpoint, the same app page, the same
 * plugin view (with its dedupe params). Kind-only seats are per window and never match
 * across windows: each window has its own Files and Browser tabs (static tabs), Settings,
 * logs and pickers; takeovers and the Brief stay where they are.
 */
export function surfaceMatchesOpenInputInAnotherWindow(
  surface: SurfaceInstance,
  rawInput: SurfaceOpenInput,
): boolean {
  const input = normalizeSurfaceOpenInput(rawInput);
  if (surface.presentation === "inspector" || surface.regionClaim === "exclusive") return false;
  if (input.regionClaim === "exclusive") return false;
  if (input.surfaceId && surface.id === input.surfaceId) return true;
  if (surface.kind !== input.kind) return false;
  // A native chat is its exact session, however each side spells it (a bare session id
  // or its normalized egregore.session binding).
  const sessionOf = (source: { sessionId?: string; chatBinding?: SurfaceInstance["chatBinding"] }) =>
    (typeof source.sessionId === "string" && source.sessionId.trim()) ||
    egregoreSessionIdFromTargetBinding(source.chatBinding) ||
    "";
  if (input.kind === "chat") {
    const a = sessionOf(input);
    const b = sessionOf(surface);
    if (a && b) return a === b;
  }
  if (input.chatBinding || surface.chatBinding) {
    return (
      Boolean(input.chatBinding && surface.chatBinding && chatPaneBindingEquals(input.chatBinding, surface.chatBinding)) ||
      matchesProvedNameOnlyNexusConversation(surface, input)
    );
  }
  if (input.terminalBinding || surface.terminalBinding) {
    const a = input.terminalBinding?.endpoint;
    const b = surface.terminalBinding?.endpoint;
    return Boolean(a && b && terminalEndpointRefEquals(a, b));
  }
  if (input.kind === "chat") return false;
  const dedupeHolds = !input.dedupeParams?.some(
    (key) => !sameDurableValue(surface.params?.[key], input.params?.[key]),
  );
  if (input.kind === "page") {
    return (
      input.params?.contributionId !== undefined &&
      sameDurableValue(surface.params?.contributionId, input.params?.contributionId) &&
      dedupeHolds
    );
  }
  if (input.kind === "extension") {
    return (
      Boolean(input.extensionId && input.extensionSurfaceId) &&
      surface.extensionId === input.extensionId &&
      surface.extensionSurfaceId === input.extensionSurfaceId &&
      dedupeHolds
    );
  }
  return false;
}

export type OpenTabLocation =
  | { placement: "tiled"; surface: SurfaceInstance; regionId: RegionId }
  | { placement: "parked"; surface: SurfaceInstance; regionId: RegionId }
  | { placement: "floating"; surface: SurfaceInstance; overlayId: string };

/**
 * railfix r4: the ONE reveal of the window's existing Files or Browser
 * tab when it sits in, or is parked in, a right rail that refuses default
 * opens (`rightRailRefusesDefaultOpen`: closed in the view, or held by a
 * takeover). The same instance floats (no copy), the rail stays closed, and a
 * maximize held by another surface is restored so the float is not covered.
 * Both routes use it: the reducer's openTab and the pane door
 * (paneActivation). Null when it does not apply.
 */
export function revealRefusedRailSurface(
  state: WorkbenchLayoutState,
  location: OpenTabLocation,
  rightLockedClosed: boolean,
  ids: IdFactory,
): WorkbenchLayoutState | null {
  if (location.placement === "floating" || location.regionId !== "right") return null;
  if (!isStaticWindowTab(location.surface)) return null;
  if (!rightRailRefusesDefaultOpen(state, rightLockedClosed, location.surface.id)) return null;
  const visible =
    state.maximized && state.maximized.surfaceId !== location.surface.id
      ? clearOrphanMaximized(clearMaximizedState(state))
      : state;
  const floated = floatSurface(visible, location.surface.id, ids);
  return floated === visible ? null : floated;
}

/**
 * One instance per thing (story 1): where the open thing this open
 * asks for already lives, by the same match every open uses
 * (surfaceMatchesOpenInput: chat binding, session, terminal endpoint,
 * extension view, page, dedupe params, cardinality). The work area (main) is
 * searched first, then the bottom, right and left regions, then floats (a
 * history restore, ignoreFloatingMatch, skips floats), then the trees a
 * closed region keeps.
 */
export function findOpenTab(
  state: WorkbenchLayoutState,
  rawInput: SurfaceOpenInput,
): OpenTabLocation | null {
  // Compare like with like: surfaces hold normalized bindings (a native
  // chat's session id becomes its egregore.session binding).
  const input = normalizeSurfaceOpenInput(rawInput);
  const matches = (surfaceId: string) => {
    const surface = state.surfaces[surfaceId];
    return surface && surfaceMatchesOpenInput(surface, input) ? surface : null;
  };
  const order = ["main", "bottom", "right", "left"] as const;
  for (const regionId of order) {
    for (const id of surfaceIdsInTree(state.regions[regionId]?.tree ?? null)) {
      const surface = matches(id);
      if (surface) return { placement: "tiled", surface, regionId };
    }
  }
  if (!input.ignoreFloatingMatch) {
    for (const overlay of state.floating) {
      const surface = matches(overlay.ref.surfaceId);
      if (surface) return { placement: "floating", surface, overlayId: overlay.id };
    }
  }
  for (const regionId of order) {
    const region = state.regions[regionId];
    if (!region || region.mode === "open") continue;
    for (const id of surfaceIdsInTree(region.previousTree ?? null)) {
      const surface = matches(id);
      if (surface) return { placement: "parked", surface, regionId };
    }
  }
  return null;
}

/**
 * Open a surface directly as a floating overlay (with `returnTo: null`).
 * - If a matching surface is already floating, focus/raise it.
 * - If a matching surface is already mounted in a tiled region, reveal/focus
 *   that docked surface without ripping it out of its docked slot.
 */
export function openFloatingSurface(
  state: WorkbenchLayoutState,
  input: SurfaceOpenInput,
  ids: IdFactory,
  bounds?: Partial<WindowBounds>,
): OpenResult {
  input = enforceSurfaceOpenInputPolicy(normalizeSurfaceOpenInput(input));
  if (
    input.companionOf &&
    !regionShowsExtensionSurface(state, "main", input.companionOf)
  ) {
    return { state, surfaceId: "" };
  }

  const existingOverlay = state.floating.find((overlay) => {
    const surface = state.surfaces[overlay.ref.surfaceId];
    return Boolean(surface && surfaceMatchesOpenInput(surface, input));
  });
  if (existingOverlay) {
    return {
      state: focusFloatingSurface(state, existingOverlay.id),
      surfaceId: existingOverlay.ref.surfaceId,
    };
  }

  for (const regionId of ["main", "right", "bottom"] as const) {
    const region = state.regions[regionId];
    if (region.mode !== "open" || !region.tree) continue;
    const matchId = surfaceIdsInTree(region.tree).find((id) => {
      const surface = state.surfaces[id];
      return Boolean(surface && surfaceMatchesOpenInput(surface, input));
    });
    if (!matchId) continue;
    let next = state;
    if (next.maximized && next.maximized.surfaceId !== matchId) {
      next = clearMaximizedState(next);
    }
    return {
      state: focusSurface(next, matchId),
      surfaceId: matchId,
    };
  }

  let baseState = state;
  for (const regionId of ["right", "bottom", "left"] as const) {
    const region = baseState.regions[regionId];
    if (!region.previousTree) continue;
    let cleanedPrevious: TileNode | null = region.previousTree;
    for (const id of surfaceIdsInTree(region.previousTree)) {
      const candidate = baseState.surfaces[id];
      if (candidate && surfaceMatchesOpenInput(candidate, input)) {
        cleanedPrevious = cleanedPrevious ? closeLeaf(cleanedPrevious, id) : null;
      }
    }
    if (cleanedPrevious !== region.previousTree) {
      baseState = withRegion(baseState, regionId, {
        ...cloneRegion(region),
        previousTree: cleanedPrevious,
      });
    }
  }

  const regionAffinity = input.regionAffinity ?? defaultRegionForKind(input.kind);
  const resolvedFloat = avoidSurfaceIdCollision(input, baseState.surfaces, ids);
  const surface = materializeSurface(
    resolvedFloat.input,
    regionAffinity,
    ids,
    false,
    resolvedFloat.remappedFromSurfaceId,
  );
  const overlay: FloatingOverlay = {
    id: ids("overlay"),
    ref: { type: "surface", surfaceId: surface.id },
    returnTo: null,
    bounds: { ...DEFAULT_FLOATING_BOUNDS, ...bounds },
    state: "normal",
    zIndex: nextFloatingZ(baseState.floating),
  };
  return {
    state: clearOrphanMaximized(
      removeUnreferencedSurfaces({
        ...baseState,
        surfaces: { ...baseState.surfaces, [surface.id]: surface },
        floating: [...baseState.floating, overlay],
        activeSurfaceId: surface.id,
      }),
    ),
    surfaceId: surface.id,
  };
}

export function focusFloatingSurface(
  state: WorkbenchLayoutState,
  overlayId: string,
): WorkbenchLayoutState {
  const overlay = state.floating.find((o) => o.id === overlayId);
  if (!overlay) return state;
  const alreadyTopmost = state.floating.every(
    (other) => other.id === overlayId || other.zIndex < overlay.zIndex,
  );
  if (
    alreadyTopmost &&
    overlay.state === "normal" &&
    state.activeSurfaceId === overlay.ref.surfaceId
  ) {
    return state;
  }
  const zIndex = nextFloatingZ(state.floating);
  const floating = state.floating.map((o) =>
    o.id === overlayId ? { ...o, state: "normal" as const, zIndex } : o,
  );
  return { ...state, floating, activeSurfaceId: overlay.ref.surfaceId };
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
  const overlay = state.floating.find((item) => item.id === overlayId);
  if (!overlay) return state;
  const next = { ...state, floating: state.floating.filter((o) => o.id !== overlayId) };
  return clearOrphanMaximized(
    removeUnreferencedSurfaces(
      ensureMainInvariant(refocusAfterRemoval(next, overlay.ref.surfaceId), ids),
    ),
  );
}

/** Dock a floating overlay's surface back into a region through the tree. */
export function dockFloatingSurface(
  state: WorkbenchLayoutState,
  overlayId: string,
  targetRegion: FloatingDockTarget,
  ids: IdFactory,
): WorkbenchLayoutState {
  const overlay = state.floating.find((o) => o.id === overlayId);
  if (!overlay) return state;
  const surfaceId = overlay.ref.surfaceId;
  const surface = state.surfaces[surfaceId];
  const targetTreeRegion: Exclude<RegionId, "left"> =
    targetRegion === "left" ? "main" : targetRegion;
  if (
    surface &&
    targetRegion === "left" &&
    (surface.closePolicy === "locked" || surface.regionClaim === "exclusive")
  ) {
    return state;
  }
  if (regionHasExclusiveOccupant(state, targetTreeRegion, surfaceId)) return state;
  const returning = surface?.regionAffinity === targetTreeRegion;
  if (surface && !returning) assertRegionHasCapacity(state, targetTreeRegion, surface, surfaceId);
  let next: WorkbenchLayoutState = {
    ...state,
    floating: state.floating.filter((o) => o.id !== overlayId),
  };
  const nextSurface = next.surfaces[surfaceId];
  if (!nextSurface) return clearOrphanMaximized(removeUnreferencedSurfaces(ensureMainInvariant(next, ids)));

  let target = cloneRegion(next.regions[targetTreeRegion]);
  if (
    target.mode !== "open" &&
    targetTreeRegion !== "main" &&
    (target.tree || target.previousTree)
  ) {
    next = restoreRegion(next, targetTreeRegion, ids);
    target = cloneRegion(next.regions[targetTreeRegion]);
  }
  const conflict = singletonReturnConflict(next, targetTreeRegion, nextSurface);
  if (conflict) {
    const { occupant, spare } = conflict;
    if (overlay.displacedOnReturn || occupant.closePolicy === "locked") {
      // A displaced pane can still return if a slot was freed. If all three
      // slots remain occupied its explicit "Close extra pane" dismisses it.
      return spare
        ? dockFloatingSurface(state, overlayId, spare, ids)
        : clearOrphanMaximized(focusSurface(removeUnreferencedSurfaces(next), occupant.id));
    }
    if (spare) {
      next = moveSurface(next, occupant.id, spare, ids);
      target = cloneRegion(next.regions[targetTreeRegion]);
    } else {
      target.tree = target.tree && closeLeaf(target.tree, occupant.id);
      target.previousTree = target.previousTree && closeLeaf(target.previousTree, occupant.id);
      if (!next.floating.some((item) => item.ref.surfaceId === occupant.id)) {
        next.floating = [...next.floating, {
          ...overlay, id: ids("overlay"), ref: { type: "surface", surfaceId: occupant.id }, displacedOnReturn: true,
        }];
      }
    }
  }
  // Legacy snapshots can still reference the returning pane in a restored tree.
  const baseTree = target.tree ? closeLeaf(target.tree, surfaceId) : null;
  const leaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId };
  let surfaces: WorkbenchLayoutState["surfaces"] = {
    ...next.surfaces,
    [surfaceId]: { ...nextSurface, regionAffinity: targetTreeRegion },
  };
  let tree: TileNode;
  if (!baseTree) {
    tree = leaf;
  } else if (targetRegion === "left") {
    ({ tree, surfaces } = placeBeside(targetTreeRegion, baseTree, null, "left", leaf, surfaces, ids));
  } else {
    const returnAnchor =
      overlay.returnTo && overlay.returnTo.region === targetTreeRegion
        ? overlay.returnTo
        : null;
    const restoredInSavedLeaf = returnAnchor?.leafId
      ? insertTabIntoLeafById(baseTree, returnAnchor.leafId, surfaceId, returnAnchor.tabIndex)
      : baseTree;
    if (restoredInSavedLeaf !== baseTree) {
      tree = restoredInSavedLeaf;
    } else {
      const active = target.activeSurfaceId;
      const anchor =
        active && active !== surfaceId && findLeaf(baseTree, active)
          ? active
          : firstSurfaceId(baseTree);
      // Collapsed-leaf fallback: when the saved leaf no longer exists, append
      // to the fallback right-rail leaf without splicing an unrelated leaf's
      // tab order using the collapsed leaf's old index (only apply a legacy
      // tabIndex when no leafId was recorded); main and bottom keep the
      // side-by-side split.
      const fallbackTabIndex = returnAnchor?.leafId ? undefined : returnAnchor?.tabIndex;
      if (!anchor) {
        tree = leaf;
      } else if (targetTreeRegion === "right") {
        tree = activateSurfaceInTree(
          addTabToLeaf(baseTree, anchor, surfaceId, fallbackTabIndex),
          surfaceId,
        );
      } else {
        ({ tree, surfaces } = placeBeside(targetTreeRegion, baseTree, anchor, "right", leaf, surfaces, ids));
      }
    }
  }
  next = withRegion(next, targetTreeRegion, {
    ...target,
    mode: "open",
    tree,
    activeSurfaceId: surfaceId,
  });
  next = {
    ...next,
    surfaces,
    activeRegionId: targetTreeRegion,
    activeSurfaceId: surfaceId,
  };
  if (
    next.maximized &&
    (next.maximized.surfaceId === surfaceId ||
      next.maximized.regionId === targetTreeRegion)
  ) {
    next = clearMaximizedState(next);
  }
  return clearOrphanMaximized(ensureMainInvariant(next, ids));
}

function isSurfaceLeftOfMain(
  state: WorkbenchLayoutState,
  surfaceId: string,
): boolean {
  const mainTree = state.regions.main.tree;
  if (!mainTree || !findLeaf(mainTree, surfaceId)) return false;
  if (mainTree.type === "split" && mainTree.direction === "row") {
    return findLeaf(mainTree.children[0], surfaceId) !== null;
  }
  return surfaceIdsInTree(mainTree).length === 1;
}

/**
 * Snap a surface (whether currently floating OR tiled in `main`/`right`/`bottom`)
 * into `"left" | "right" | "main" | "bottom"`.
 */
export function snapSurface(
  state: WorkbenchLayoutState,
  surfaceId: string,
  target: FloatingDockTarget,
  ids: IdFactory,
): WorkbenchLayoutState {
  const floatingOverlay = state.floating.find(
    (overlay) => overlay.ref.surfaceId === surfaceId,
  );
  if (floatingOverlay) {
    return dockFloatingSurface(state, floatingOverlay.id, target, ids);
  }
  if (target !== "left") {
    const currentRegion = findSurfaceRegion(state, surfaceId);
    if (currentRegion === target) {
      let next = state;
      if (target !== "main" && next.regions[target].mode !== "open") {
        next = restoreRegion(next, target, ids);
      }
      return focusSurface(next, surfaceId);
    }
    return moveSurface(state, surfaceId, target, ids);
  }

  const surface = state.surfaces[surfaceId];
  if (
    !surface ||
    surface.closePolicy === "locked" ||
    surface.regionClaim === "exclusive"
  ) {
    return state;
  }
  if (regionHasExclusiveOccupant(state, "main", surfaceId)) return state;
  const sourceRegionId = findSurfaceRegion(state, surfaceId);
  if (
    isSurfaceLeftOfMain(state, surfaceId) ||
    (!paneSplittingEnabled && sourceRegionId === "main")
  ) {
    return focusSurface(state, surfaceId);
  }

  const preservedSourceRegionId = sourceRegionId
    ? null
    : ((["right", "bottom", "left"] as const).find((id) => {
        const region = state.regions[id];
        return (
          region.mode !== "open" &&
          Boolean(region.previousTree && findLeaf(region.previousTree, surfaceId))
        );
      }) ?? null);
  if (!sourceRegionId && !preservedSourceRegionId) return state;

  if (sourceRegionId !== "main" && surface.regionAffinity !== "main") {
    assertRegionHasCapacity(state, "main", surface, surfaceId);
  }

  let next = state;
  if (sourceRegionId) {
    const source = cloneRegion(state.regions[sourceRegionId]);
    const sourceTree = source.tree ? closeLeaf(source.tree, surfaceId) : null;
    if (sourceTree === null && isOptionalRegion(sourceRegionId)) {
      next = withRegion(state, sourceRegionId, {
        ...source,
        mode: "closed",
        tree: null,
        previousTree: null,
        activeSurfaceId: null,
      });
    } else {
      next = withRegion(state, sourceRegionId, {
        ...source,
        tree: sourceTree,
        activeSurfaceId: survivingSelection(sourceTree, source.activeSurfaceId),
      });
    }
  }

  for (const region of Object.values(next.regions)) {
    if (region.id === "main") continue;
    const cleanedTree =
      region.id === sourceRegionId || !region.tree
        ? region.tree
        : closeLeaf(region.tree, surfaceId);
    const cleanedPrevious = region.previousTree
      ? closeLeaf(region.previousTree, surfaceId)
      : null;
    if (
      cleanedTree === region.tree &&
      cleanedPrevious === (region.previousTree ?? null)
    ) {
      continue;
    }
    if (cleanedTree === null && isOptionalRegion(region.id)) {
      next = withRegion(next, region.id, {
        ...cloneRegion(region),
        mode: "closed",
        tree: null,
        previousTree: cleanedPrevious,
        activeSurfaceId: null,
      });
    } else {
      next = withRegion(next, region.id, {
        ...cloneRegion(region),
        tree: cleanedTree,
        previousTree: cleanedPrevious,
        activeSurfaceId: survivingSelection(cleanedTree, region.activeSurfaceId),
      });
    }
  }

  const main = cloneRegion(next.regions.main);
  const existingMainTree = main.tree ? closeLeaf(main.tree, surfaceId) : null;
  const movedLeaf: TileLeaf = { id: ids("leaf"), type: "leaf", surfaceId };
  const movedSurfaces: WorkbenchLayoutState["surfaces"] = {
    ...next.surfaces,
    [surfaceId]: { ...surface, regionAffinity: "main" },
  };
  const { tree: nextMainTree, surfaces } = existingMainTree
    ? placeBeside("main", existingMainTree, null, "left", movedLeaf, movedSurfaces, ids)
    : { tree: movedLeaf, surfaces: movedSurfaces };

  next = withRegion(next, "main", {
    ...main,
    mode: "open",
    tree: nextMainTree,
    activeSurfaceId: surfaceId,
  });
  next = {
    ...next,
    surfaces,
    activeRegionId: "main",
    activeSurfaceId: surfaceId,
  };
  if (
    next.maximized &&
    (next.maximized.surfaceId === surfaceId ||
      next.maximized.regionId === "main")
  ) {
    next = clearMaximizedState(next);
  }
  next = ensureMainInvariant(next, ids);
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
}

// --- Region mode commands --------------------------------------------------

export function openRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
  ids: IdFactory,
): WorkbenchLayoutState {
  return restoreRegion(state, regionId, ids);
}

/** Clean-slate reset of the transient regions (Operator: every new chat is a
 * clean slate — CLEAN it). Right + bottom close AND drop their trees
 * INCLUDING previousTree, so a later "Show side panel" starts fresh instead
 * of resurrecting the previous session's panes. Main and the left rail are
 * untouched. */
export function cleanTransientRegions(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  let next = state;
  for (const regionId of ["right", "bottom"] as const) {
    const region = next.regions[regionId];
    if (
      !region ||
      (region.mode === "closed" && !region.tree && !region.previousTree)
    ) {
      continue;
    }
    next = withRegion(next, regionId, {
      ...cloneRegion(region),
      mode: "closed",
      tree: null,
      previousTree: null,
      previousActiveSurfaceId: null,
      activeSurfaceId: null,
    });
  }
  if (next === state) return state;
  if (next.activeRegionId === "right" || next.activeRegionId === "bottom") {
    next = {
      ...next,
      activeRegionId: "main",
      activeSurfaceId:
        firstSurfaceId(next.regions.main.tree) ?? next.activeSurfaceId,
    };
  }
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
}

export function closeRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
): WorkbenchLayoutState {
  const region = cloneRegion(state.regions[regionId]);
  if (region.mode === "closed") return state;
  const keepParkedTabs =
    region.tree != null &&
    regionHoldsExclusiveSurface(state.surfaces, region.tree) &&
    hasParkedSharedTabs(state.surfaces, region);
  const savedTree = keepParkedTabs
    ? region.previousTree ?? null
    : region.tree && region.activeSurfaceId
      ? activateSurfaceInTree(region.tree, region.activeSurfaceId)
      : region.tree ?? region.previousTree ?? null;
  const savedActiveSurfaceId = keepParkedTabs
    ? region.previousActiveSurfaceId ?? null
    : region.tree
      ? region.activeSurfaceId ?? firstSurfaceId(region.tree)
      : region.previousActiveSurfaceId ?? null;
  let next = withRegion(state, regionId, {
    ...region,
    mode: "closed",
    previousTree: savedTree,
    previousActiveSurfaceId: savedActiveSurfaceId,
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
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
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
  state = uncoverSide(state, regionId);
  const region = cloneRegion(state.regions[regionId]);
  if (region.tree) {
    return withRegion(state, regionId, { ...region, mode: "open" });
  }
  if (region.previousTree) {
    // Older snapshots could preserve a moved or floating pane in a closed rail.
    let tree: TileNode | null = region.previousTree;
    const floating = new Set(state.floating.map((overlay) => overlay.ref.surfaceId));
    for (const id of surfaceIdsInTree(tree)) {
      if (tree && (floating.has(id) || state.surfaces[id]?.regionAffinity !== regionId)) tree = closeLeaf(tree, id);
    }
    if (tree) {
      const restoredActiveId = survivingSelection(
        tree,
        region.previousActiveSurfaceId ?? null,
      );
      const restoredTree = restoredActiveId
        ? activateSurfaceInTree(tree, restoredActiveId)
        : tree;
      return clearOrphanMaximized(withRegion(state, regionId, {
        ...region,
        mode: "open",
        tree: restoredTree,
        previousTree: null,
        previousActiveSurfaceId: null,
        activeSurfaceId: restoredActiveId,
      }));
    }
  }
  if (regionId === "left") {
    return withRegion(state, regionId, { ...region, mode: "open" });
  }
  // Opening the empty rail while Files is centered must not spawn another
  // editor or pull the user's centered one away. Offer the New pane picker.
  const files = regionId === "right" ? findWorkspaceFilesPane(state, "right") : null;
  const created = defaultRegionTree(regionId, ids, files && files.seat !== "right" ? "picker" : "files");
  const reserved = cardinalOccupant(state, regionId, created.surfaces[0]!);
  const overlay = reserved && state.floating.find((candidate) => candidate.ref.surfaceId === reserved.id);
  if (overlay) return dockFloatingSurface(state, overlay.id, regionId, ids);
  const surfaces = { ...state.surfaces };
  for (const surface of created.surfaces) surfaces[surface.id] = surface;
  const next = withRegion({ ...state, surfaces }, regionId, {
    ...region,
    mode: "open",
    tree: created.tree,
    previousTree: null,
    previousActiveSurfaceId: null,
    activeSurfaceId: created.activeSurfaceId,
  });
  return clearOrphanMaximized(next);
}

export function resizeRegion(
  state: WorkbenchLayoutState,
  regionId: OptionalRegionId,
  size: number,
): WorkbenchLayoutState {
  const clamped = Number.isFinite(size) ? Math.min(0.9, Math.max(0.05, size)) : state.regions[regionId].size;
  const region = cloneRegion(state.regions[regionId]);
  const maxSurface =
    regionId === "right" && state.maximized
      ? state.surfaces[state.maximized.surfaceId]
      : undefined;
  const wholeScreenKey =
    maxSurface &&
    maxSurface.kind !== "chat" &&
    maxSurface.presentation !== "chat" &&
    maxSurface.kind !== "context" &&
    maxSurface.presentation !== "inspector"
      ? wholeScreenRightSizeKey(maxSurface)
      : null;
  if (region.size === clamped && (!wholeScreenKey || region.kindSizes?.[wholeScreenKey] === clamped)) {
    return state;
  }
  const kind =
    regionId === "right"
      ? wholeScreenKey ?? sizedKind(state, region.activeSurfaceId)
      : null;
  return withRegion(state, regionId, {
    ...region,
    size: clamped,
    ...(kind ? { kindSizes: { ...region.kindSizes, [kind]: clamped } } : {}),
  });
}

function migratePersistedChatSurface(surface: SurfaceInstance): {
  surface: SurfaceInstance;
  wasLegacySideChat: boolean;
  synthesizedBinding: boolean;
  hadLegacyNativeShape: boolean;
} {
  let next = surface;
  let wasLegacySideChat = false;
  let synthesizedBinding = false;
  let hadLegacyNativeShape = false;

  if (isLegacyNexusSideChat(next)) {
    wasLegacySideChat = true;
    next = {
      ...next,
      extensionSurfaceId: NEXUS_CONVERSATION_SURFACE_ID,
      ...(next.presentation === undefined ? { presentation: "chat" } : {}),
      ...(next.headerInset === undefined ? { headerInset: "under" } : {}),
    };
  }

  if (
    next.kind === "extension" &&
    next.extensionId === NEXUS_PLUGIN_ID &&
    next.extensionSurfaceId === NEXUS_CONVERSATION_SURFACE_ID
  ) {
    const hasStaleSynthesizedBinding =
      isLegacyChatSingletonSlotId(next.id) &&
      next.chatBinding?.resolverId === NEXUS_CONVERSATION_RESOLVER_ID &&
      next.chatBinding.bindingRef === undefined &&
      typeof next.chatBinding.target.mode === "string" &&
      typeof next.params?.mode === "string" &&
      next.chatBinding.target.mode !== next.params.mode;
    if (hasStaleSynthesizedBinding) {
      const healed = synthesizeLegacyNexusConversationBinding(next.params);
      synthesizedBinding = Boolean(healed);
      const {
        chatBinding: _staleBinding,
        paneContextBinding: _staleContext,
        ...rest
      } = next;
      next = {
        ...rest,
        ...(healed ? { chatBinding: healed } : {}),
      };
    } else if (!next.chatBinding) {
      const synthesized = synthesizeLegacyNexusConversationBinding(next.params);
      if (synthesized) {
        synthesizedBinding = true;
        next = { ...next, chatBinding: synthesized };
      }
    }
  }

  if (next.kind === "chat") {
    const rawSessionId =
      typeof next.sessionId === "string" ? next.sessionId.trim() : "";
    const boundSessionId = egregoreSessionIdFromTargetBinding(next.chatBinding);
    const sessionId = rawSessionId || boundSessionId || "";
    if (sessionId) {
      const missingBinding = next.chatBinding === undefined;
      const staleSessionBinding =
        rawSessionId.length > 0 &&
        next.chatBinding?.resolverId === EGREGORE_SESSION_RESOLVER_ID &&
        boundSessionId !== rawSessionId;
      const missingSessionId = !rawSessionId && boundSessionId !== null;
      hadLegacyNativeShape = missingBinding || staleSessionBinding || missingSessionId;
      if (
        missingBinding ||
        staleSessionBinding ||
        missingSessionId ||
        rawSessionId !== next.sessionId
      ) {
        next = {
          ...next,
          sessionId,
          ...(missingBinding || staleSessionBinding
            ? { chatBinding: egregoreSessionChatBinding(sessionId) }
            : {}),
        };
      }
    } else if (next.sessionId !== undefined) {
      next = {
        ...next,
        sessionId: undefined,
        ...(next.chatBinding?.resolverId === EGREGORE_SESSION_RESOLVER_ID
          ? { chatBinding: undefined }
          : {}),
      };
    }
  }

  return {
    surface: next,
    wasLegacySideChat,
    synthesizedBinding,
    hadLegacyNativeShape,
  };
}

function isLegacyChatSingletonSlotId(surfaceId: string): boolean {
  if (surfaceId === "chat") return true;
  for (const region of TILING_REGION_IDS) {
    if (
      surfaceId === `extension:${NEXUS_PLUGIN_ID}:${NEXUS_LEGACY_SIDE_CHAT_SURFACE_ID}:${region}` ||
      surfaceId === `extension:${NEXUS_PLUGIN_ID}:${NEXUS_CONVERSATION_SURFACE_ID}:${region}`
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Normalize legacy `chatBinding` targets through their registered resolver
 * normalizers, migrate retired `nexus-side-chat` surfaces and un-bound native
 * `sessionId` chat panes onto canonical bindings, and deduplicate any surfaces
 * that resolve to the same chat identity across regions, floating overlays,
 * and preserved rail trees so one chat always occupies at most one surface.
 */
export function normalizeLayoutChatBindings(
  state: WorkbenchLayoutState,
): WorkbenchLayoutState {
  const orderedIds: string[] = [];
  const visited = new Set<string>();
  const pushId = (id: string | null | undefined) => {
    if (!id || visited.has(id)) return;
    visited.add(id);
    orderedIds.push(id);
  };

  // Priority: main (active first) -> floating (topmost first) -> open optional
  // regions (active first) -> closed optional regions' preserved trees.
  const mainIds = surfaceIdsInTree(state.regions.main.tree);
  if (
    state.regions.main.activeSurfaceId &&
    mainIds.includes(state.regions.main.activeSurfaceId)
  ) {
    pushId(state.regions.main.activeSurfaceId);
  }
  for (const id of mainIds) pushId(id);

  for (const overlay of [...state.floating].sort((a, b) => b.zIndex - a.zIndex)) {
    pushId(overlay.ref.surfaceId);
  }

  for (const regionId of ["right", "bottom", "left"] as const) {
    const region = state.regions[regionId];
    const ids = surfaceIdsInTree(region.tree);
    if (region.activeSurfaceId && ids.includes(region.activeSurfaceId)) {
      pushId(region.activeSurfaceId);
    }
    for (const id of ids) pushId(id);
  }

  for (const regionId of ["right", "bottom", "left"] as const) {
    const region = state.regions[regionId];
    for (const id of surfaceIdsInTree(region.previousTree ?? null)) {
      pushId(id);
    }
  }

  const seenDeterministic = new Map<
    string,
    { surfaceId: string; idKind: "canonical" | "legacy-alias" }
  >();
  const duplicates = new Set<string>();
  let normalizedSurfaces: Record<string, SurfaceInstance> | null = null;

  for (const surfaceId of orderedIds) {
    const original = state.surfaces[surfaceId];
    if (!original) continue;
    const migrated = migratePersistedChatSurface(original);
    let surface = migrated.surface;

    if (!surface.chatBinding) {
      if (surface !== original) {
        normalizedSurfaces ??= { ...state.surfaces };
        normalizedSurfaces[surfaceId] = surface;
      }
      continue;
    }

    let normalizedBinding;
    let bindingKey: string;
    let idKind: "canonical" | "legacy-alias" | null;
    try {
      idKind = chatPaneBindingSurfaceIdKind(surfaceId, surface.chatBinding);
      normalizedBinding = normalizeChatPaneBinding(surface.chatBinding);
      bindingKey = chatPaneBindingKey(normalizedBinding);
    } catch {
      if (surface !== original) {
        normalizedSurfaces ??= { ...state.surfaces };
        normalizedSurfaces[surfaceId] = surface;
      }
      continue;
    }

    const migratedToAlias =
      migrated.wasLegacySideChat ||
      migrated.synthesizedBinding ||
      migrated.hadLegacyNativeShape;
    // Never coerce independently minted split IDs (idKind === null and not a
    // legacy singleton slot) into "legacy-alias": pre-upgrade intentional split
    // clones must migrate their binding/surfaceId cleanly and survive restore.
    if (migratedToAlias && (idKind !== null || isLegacyChatSingletonSlotId(surfaceId))) {
      idKind = "legacy-alias";
    }

    const identityKey =
      surface.kind === "extension"
        ? `ext:${surface.extensionId ?? ""}:${surface.extensionSurfaceId ?? ""}:${bindingKey}`
        : `${surface.kind}:${bindingKey}`;

    // Independently minted panes (e.g. intentional Split right/down clones,
    // where idKind is null) are always preserved; only a pair of deterministic
    // chat-binding opener ids (or legacy un-normalized native/alias panes) where
    // at least one is a pre-upgrade legacy alias proves an accidental duplicate.
    let isHistoricalAliasDuplicate = false;
    if (idKind !== null) {
      const winner = seenDeterministic.get(identityKey);
      if (winner === undefined) {
        seenDeterministic.set(identityKey, { surfaceId, idKind });
      } else if (
        winner.surfaceId !== surfaceId &&
        (winner.idKind === "legacy-alias" || idKind === "legacy-alias")
      ) {
        isHistoricalAliasDuplicate = true;
      }
    }

    if (isHistoricalAliasDuplicate) {
      duplicates.add(surfaceId);
    } else {
      if (normalizedBinding !== surface.chatBinding) {
        surface = { ...surface, chatBinding: normalizedBinding };
      }
      if (surface !== original) {
        normalizedSurfaces ??= { ...state.surfaces };
        normalizedSurfaces[surfaceId] = surface;
      }
    }
  }

  for (const [surfaceId, original] of Object.entries(state.surfaces)) {
    if (visited.has(surfaceId)) continue;
    const migrated = migratePersistedChatSurface(original);
    let surface = migrated.surface;
    if (surface.chatBinding) {
      try {
        const normalizedBinding = normalizeChatPaneBinding(surface.chatBinding);
        if (normalizedBinding !== surface.chatBinding) {
          surface = { ...surface, chatBinding: normalizedBinding };
        }
      } catch {
        // Leave malformed bindings untouched.
      }
    }
    if (surface !== original) {
      normalizedSurfaces ??= { ...state.surfaces };
      normalizedSurfaces[surfaceId] = surface;
    }
  }

  if (!normalizedSurfaces && duplicates.size === 0) {
    return clearOrphanMaximized(state);
  }

  let next: WorkbenchLayoutState = normalizedSurfaces
    ? { ...state, surfaces: normalizedSurfaces }
    : state;

  if (duplicates.size === 0) return clearOrphanMaximized(next);

  const nextFloating = next.floating.filter(
    (overlay) => !duplicates.has(overlay.ref.surfaceId),
  );
  if (nextFloating.length !== next.floating.length) {
    next = { ...next, floating: nextFloating };
  }

  for (const region of Object.values(next.regions)) {
    let cleanedTree = region.tree;
    let cleanedPrevious = region.previousTree ?? null;
    for (const dupId of duplicates) {
      if (cleanedTree) cleanedTree = closeLeaf(cleanedTree, dupId);
      if (cleanedPrevious) cleanedPrevious = closeLeaf(cleanedPrevious, dupId);
    }
    if (
      cleanedTree === region.tree &&
      cleanedPrevious === (region.previousTree ?? null)
    ) {
      continue;
    }
    if (cleanedTree === null && isOptionalRegion(region.id)) {
      next = withRegion(next, region.id, {
        ...cloneRegion(region),
        mode: "closed",
        tree: null,
        previousTree: cleanedPrevious,
        activeSurfaceId: null,
      });
    } else {
      next = withRegion(next, region.id, {
        ...cloneRegion(region),
        tree: cleanedTree,
        previousTree: cleanedPrevious,
        activeSurfaceId: survivingSelection(cleanedTree, region.activeSurfaceId),
      });
    }
  }

  if (next.maximized && duplicates.has(next.maximized.surfaceId)) {
    next = { ...next, maximized: null };
  }

  if (next.activeSurfaceId && duplicates.has(next.activeSurfaceId)) {
    const activeRegion = next.regions[next.activeRegionId];
    const survivingInRegion =
      activeRegion && activeRegion.mode === "open"
        ? activeRegion.activeSurfaceId
        : null;
    if (survivingInRegion) {
      next = { ...next, activeSurfaceId: survivingInRegion };
    } else {
      const mainFallback =
        next.regions.main.activeSurfaceId ??
        firstSurfaceId(next.regions.main.tree) ??
        next.activeSurfaceId;
      next = {
        ...next,
        activeRegionId: "main",
        activeSurfaceId: mainFallback,
      };
    }
  }

  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
}

// --- Left-rail panes & chrome (Step 5) -------------------------------

function markActiveLeftPanes(
  panes: readonly WorkbenchPane[],
  activePaneId: string | null,
): WorkbenchPane[] {
  return panes.map((pane) => ({
    ...pane,
    slot: "left" as const,
    active: pane.id === activePaneId,
  }));
}

function paneFromLeftRailInput(
  input: OpenPaneInput,
  paneId: string,
): WorkbenchPane {
  const shouldFocus = input.focus ?? true;
  return {
    ...input,
    active: shouldFocus,
    chrome: input.chrome ?? defaultChromeForSlot("left"),
    closable: input.closable ?? true,
    id: paneId,
    params: input.params ?? {},
    pinned: input.pinned ?? false,
    slot: "left",
  };
}

export function leftRailPanesOf(state: WorkbenchLayoutState): WorkbenchPane[] {
  return state.regions.left.leftPanes ?? [];
}

export function openLeftRailPanes(
  state: WorkbenchLayoutState,
  inputs: readonly OpenPaneInput[],
  closePaneIds: readonly string[] = [],
  ids: IdFactory = (prefix) => `${prefix}-${Date.now().toString(36)}`,
): { state: WorkbenchLayoutState; paneIds: string[] } {
  const left = state.regions.left;
  const closeSet = new Set(closePaneIds);
  let nextPanes = (left.leftPanes ?? []).filter((pane) => !closeSet.has(pane.id));
  let activePaneId =
    left.activeLeftPaneId && !closeSet.has(left.activeLeftPaneId)
      ? left.activeLeftPaneId
      : null;

  const paneIds: string[] = [];
  for (const input of inputs) {
    const paneId = input.id ?? ids("pane");
    paneIds.push(paneId);
    const pane = paneFromLeftRailInput(input, paneId);
    nextPanes = nextPanes.filter((existing) => existing.id !== paneId);
    nextPanes.push(pane);
    if (input.focus ?? true) activePaneId = paneId;
  }

  if (!activePaneId || !nextPanes.some((pane) => pane.id === activePaneId)) {
    activePaneId = nextPanes[0]?.id ?? null;
  }
  const marked = markActiveLeftPanes(nextPanes, activePaneId);
  return {
    paneIds,
    state: withRegion(state, "left", {
      ...cloneRegion(left),
      leftPanes: marked,
      activeLeftPaneId: activePaneId,
    }),
  };
}

export function closeLeftRailPanes(
  state: WorkbenchLayoutState,
  paneIds: readonly string[],
): WorkbenchLayoutState {
  if (paneIds.length === 0) return state;
  const left = state.regions.left;
  const current = left.leftPanes ?? [];
  const remove = new Set(paneIds);
  const nextPanes = current.filter((pane) => !remove.has(pane.id));
  if (nextPanes.length === current.length) return state;
  const activePaneId =
    left.activeLeftPaneId && nextPanes.some((pane) => pane.id === left.activeLeftPaneId)
      ? left.activeLeftPaneId
      : nextPanes[0]?.id ?? null;
  return withRegion(state, "left", {
    ...cloneRegion(left),
    leftPanes: markActiveLeftPanes(nextPanes, activePaneId),
    activeLeftPaneId: activePaneId,
  });
}

export function focusLeftRailPane(
  state: WorkbenchLayoutState,
  paneId: string,
): WorkbenchLayoutState {
  const left = state.regions.left;
  const current = left.leftPanes ?? [];
  if (!current.some((pane) => pane.id === paneId)) return state;
  if (left.activeLeftPaneId === paneId && current.every((p) => p.active === (p.id === paneId))) {
    return state;
  }
  return withRegion(state, "left", {
    ...cloneRegion(left),
    leftPanes: markActiveLeftPanes(current, paneId),
    activeLeftPaneId: paneId,
  });
}

export function updateLeftRailPaneParams(
  state: WorkbenchLayoutState,
  paneId: string,
  params: PaneParams,
  options?: SurfaceUpdateOptions,
): WorkbenchLayoutState {
  const left = state.regions.left;
  const current = left.leftPanes ?? [];
  if (!current.some((pane) => pane.id === paneId)) return state;
  const nextPanes = current.map((pane) =>
    pane.id === paneId
      ? {
          ...pane,
          params: { ...pane.params, ...params },
          ...(options?.title !== undefined ? { title: options.title } : {}),
        }
      : pane,
  );
  return withRegion(state, "left", {
    ...cloneRegion(left),
    leftPanes: nextPanes,
  });
}

export function pinLeftRailPane(
  state: WorkbenchLayoutState,
  paneId: string,
  pinned: boolean,
): WorkbenchLayoutState {
  const left = state.regions.left;
  const current = left.leftPanes ?? [];
  const target = current.find((pane) => pane.id === paneId);
  if (!target || target.pinned === pinned) return state;
  return withRegion(state, "left", {
    ...cloneRegion(left),
    leftPanes: current.map((pane) =>
      pane.id === paneId ? { ...pane, pinned } : pane,
    ),
  });
}

export function setLeftRailChrome(
  state: WorkbenchLayoutState,
  patch: { chromeMode?: LeftRailChromeMode; railDomain?: LeftRailDomain },
): WorkbenchLayoutState {
  const left = state.regions.left;
  const nextMode = patch.chromeMode ?? left.chromeMode ?? "expanded";
  const nextDomain = patch.railDomain ?? left.railDomain ?? "sessions";
  if (left.chromeMode === nextMode && left.railDomain === nextDomain) {
    return state;
  }
  return withRegion(state, "left", {
    ...cloneRegion(left),
    chromeMode: nextMode,
    railDomain: nextDomain,
  });
}

export function healLeftRailPanes(
  state: WorkbenchLayoutState,
  companionOwnerOf?: (pane: WorkbenchPane) => SurfaceCompanionOwner | null,
  options?: { allowEmpty?: boolean },
): WorkbenchLayoutState {
  const left = state.regions.left;
  const current = left.leftPanes ?? [];
  let changed = left.leftPanes === undefined;

  let surviving = current;
  if (companionOwnerOf && current.length > 0) {
    const filtered = current.filter((pane) => {
      const owner = companionOwnerOf(pane);
      if (!owner) return true;
      return regionShowsExtensionSurface(state, "main", owner);
    });
    if (filtered.length !== current.length) {
      surviving = filtered;
      changed = true;
    }
  }

  if (!options?.allowEmpty && left.mode !== "closed" && surviving.length === 0) {
    const defaults = createDefaultLeftRailPanes();
    if (defaults.length > 0) {
      surviving = defaults;
      changed = true;
    }
  }

  const nextActive =
    left.activeLeftPaneId && surviving.some((pane) => pane.id === left.activeLeftPaneId)
      ? left.activeLeftPaneId
      : surviving[0]?.id ?? null;
  if (nextActive !== (left.activeLeftPaneId ?? null)) {
    changed = true;
  }
  if (
    !changed &&
    surviving.every((pane) => pane.slot === "left" && pane.active === (pane.id === nextActive))
  ) {
    return state;
  }
  return withRegion(state, "left", {
    ...cloneRegion(left),
    leftPanes: markActiveLeftPanes(surviving, nextActive),
    activeLeftPaneId: nextActive,
  });
}

// --- Panes and tabs (story 1) -----------------------------------------

export type OpenTabOptions = {
  /** Where the tab goes; absent, the kind's default (paneTabs DEFAULT_PANE_TARGET). */
  target?: PaneTarget;
  /** The surface the open came from (its pane is "the current pane"). */
  from?: string | null;
  /** "Open as tab in main": a tab beside main's one thing, not in
   * its place (a deliberate tab-in; main's strip shows). */
  asTab?: boolean;
  /** railfix r3: the view keeps the right rail closed (its slot lock).
   * The layout store fills it; with a rail default it floats the tab. */
  rightRailLockedClosed?: boolean;
  /** railfix r5: visibility-only reveal from the pane door; preserves
   * existing per-open bindings when floating a parked rail tab. */
  revealOnly?: boolean;
  /** Keep the navigation gate: an open with no navigation provenance fails
   * (the `replaceRegionSurface("main")` door). Otherwise the tab open is its
   * own exemption and the layout announces the main focus for history. */
  requireNavProvenance?: boolean;
};

export type OpenTabResult = OpenResult & {
  /** True when the open found the thing already open and focused it. */
  jumped: boolean;
};

function splitLeafById(
  tree: TileNode,
  leafId: string,
  edge: PaneEdge,
  newLeaf: TileLeaf,
  splitId: string,
): TileNode {
  const leaf = findLeafById(tree, leafId);
  if (!leaf) return tree;
  const direction: TileDirection = edge === "left" || edge === "right" ? "row" : "column";
  const before = edge === "left" || edge === "top";
  const split: TileSplit = {
    id: splitId,
    type: "split",
    direction,
    children: before ? [newLeaf, leaf] : [leaf, newLeaf],
    sizes: [0.5, 0.5],
  };
  return replaceNodeById(tree, leafId, split);
}

/**
 * Put `leaf` in a pane of its own beside the pane of `anchorSurfaceId` (beside
 * the whole tree when null). The one place that turns a split into a tab: where
 * panes do not split, the leaf's surface joins the pane that is there, in front.
 * In main such a tab is marked deliberate, so a restore keeps it; a terminal
 * goes to the bottom pane, which it makes when there is none.
 */
function placeBeside(
  regionId: RegionId,
  tree: TileNode,
  anchorSurfaceId: string | null,
  edge: PaneEdge,
  leaf: TileLeaf,
  surfaces: WorkbenchLayoutState["surfaces"],
  ids: IdFactory,
): { tree: TileNode; surfaces: WorkbenchLayoutState["surfaces"] } {
  const anchor = anchorSurfaceId ? leafHoldingSurface(tree, anchorSurfaceId) : null;
  if (paneSplittingEnabled) {
    if (anchor) return { tree: splitLeafById(tree, anchor.id, edge, leaf, ids("split")), surfaces };
    return { tree: splitWhole(tree, edge, leaf, ids("split"), [0.5, 0.5]), surfaces };
  }
  const pane = anchor ?? treeLeaves(tree)[0]!;
  const joinPane = (target: TileLeaf) => insertTabIntoLeafById(tree, target.id, leaf.surfaceId);
  if (regionId !== "main") return { tree: joinPane(pane), surfaces };
  const surface = surfaces[leaf.surfaceId];
  const isTerminal = surface !== undefined && tabPlacementKindOf(surface) === "terminal";
  const target = paneInsteadOfSplit(tree, pane, isTerminal);
  if (!target) {
    return { tree: splitWhole(tree, "bottom", leaf, ids("split"), BOTTOM_PANE_SIZES), surfaces };
  }
  return {
    tree: joinPane(target),
    surfaces: isTerminal ? surfaces : markDeliberateTabIn(surfaces, tree, target.id, leaf.surfaceId),
  };
}

/** main design: the bottom pane's share when it is made. */
const BOTTOM_PANE_SIZES: [number, number] = [0.62, 0.38];

/** Put `leaf` beside the whole tree, on that edge. */
function splitWhole(
  tree: TileNode,
  edge: PaneEdge,
  leaf: TileLeaf,
  splitId: string,
  sizes: [number, number],
): TileSplit {
  return {
    id: splitId,
    type: "split",
    direction: edge === "left" || edge === "right" ? "row" : "column",
    children: edge === "left" || edge === "top" ? [leaf, tree] : [tree, leaf],
    sizes: [...sizes],
  };
}

function replaceLeafById(tree: TileNode, leafId: string, next: TileLeaf): TileNode {
  return replaceNodeById(tree, leafId, next);
}

/**
 * (item 6, Operator: Sender plus 13 tabbed-in agents came back without
 * Sender): a deliberate tab-in to a pane makes the pane's shown base part of
 * the set the user built, so a restore keeps it too. Only the shown base is
 * marked: an old non-deliberate pile still prunes to it. One helper for every
 * deliberate path (openTab "as tab"/named pane/Files, moveTab, moveSurface).
 */
function markDeliberateTabIn(
  surfaces: WorkbenchLayoutState["surfaces"],
  tree: TileNode | null | undefined,
  leafId: string,
  incomingId: string,
): WorkbenchLayoutState["surfaces"] {
  const leaf = tree ? findLeafById(tree, leafId) : null;
  const next = { ...surfaces };
  const mark = (id: string) => {
    const surface = next[id];
    if (surface && surface.tabbedIn !== true) next[id] = { ...surface, tabbedIn: true };
  };
  mark(incomingId);
  if (leaf && leaf.surfaceId !== incomingId) mark(leaf.surfaceId);
  return next;
}

/**
 * put `surfaceId` in the place of the pane's one thing.
 * r2.1: that is the tab being shown (an ordinary open navigates what you
 * see), except the window's static Files tab, which is never replaced: with
 * Files shown, the first other tab is. The newcomer takes over that slot's
 * deliberate mark, so a deliberately built set keeps its size across a
 * restore. With no other tab, it joins as a tab (r2.2: an append is a
 * tab-in, so the newcomer and the pane's base are marked and survive a
 * restore together; see `appended`).
 */
function replaceOneThingInLeafById(
  tree: TileNode,
  leafId: string,
  surfaceId: string,
  surfaces: WorkbenchLayoutState["surfaces"],
): { tree: TileNode; inheritsMark: boolean; appended: boolean } {
  const leaf = findLeafById(tree, leafId);
  if (!leaf) return { tree, inheritsMark: false, appended: false };
  const tabs = leafTabIds(leaf);
  const replaceable = (id: string) => surfaces[id]?.kind !== "files";
  const target = replaceable(leaf.surfaceId) ? leaf.surfaceId : tabs.find(replaceable);
  const next = target ? tabs.map((id) => (id === target ? surfaceId : id)) : [...tabs, surfaceId];
  return {
    tree: replaceLeafById(tree, leafId, {
      ...leaf,
      surfaceId,
      tabSurfaceIds: next.length > 1 ? next : undefined,
    }),
    inheritsMark: Boolean(target && surfaces[target]?.tabbedIn),
    appended: !target,
  };
}

/**
 * Open a tab in the work area. One instance per thing: when the thing is
 * already open anywhere (tabIdentity), its tab is focused where it lives
 * (`jumped`). Otherwise the tab lands in the pane the kind's default (or the
 * opener's `target`) names, splitting the current pane when that pane does
 * not exist yet. A takeover (exclusive claim) still replaces the region.
 */
export function openTab(
  state: WorkbenchLayoutState,
  rawInput: SurfaceOpenInput,
  ids: IdFactory,
  options: OpenTabOptions = {},
): OpenTabResult {
  const input = enforceSurfaceOpenInputPolicy(
    normalizeSurfaceOpenInput({ ...rawInput, regionAffinity: "main", placement: "tab" }),
  );
  if (
    input.companionOf &&
    !regionShowsExtensionSurface(state, "main", input.companionOf)
  ) {
    return { state, surfaceId: "", jumped: false };
  }
  // r4: a kind whose default is the right rail (Files, Browser) never takes
  // over Center, so a Center takeover does not route it into main: it is found
  // where it lives, revealed, or opened in (or floated beside) the rail below.
  const railDefault =
    options.target === "rail" || (!options.target && defaultPaneTargetFor(input) === "rail");
  if (
    input.regionClaim === "exclusive" ||
    (!railDefault && regionHoldsExclusiveSurface(state.surfaces, state.regions.main.tree))
  ) {
    return { ...replaceWholeRegionSurface(state, "main", input, ids), jumped: false };
  }

  const open = findOpenTab(state, input);
  // r4: the window's Files or Browser tab already in (or parked in) a right
  // rail the view keeps closed or a takeover holds is revealed the one way
  // the pane door reveals it: the same instance floats, the rail stays closed.
  const floated = open ? revealRefusedRailSurface(state, open, options.rightRailLockedClosed === true, ids) : null;
  if (floated) {
    // r5: a direct openTab refreshes per-open fields (C8) like focusExistingSurface;
    // a visibility-only pane-door reveal (revealOnly) keeps the parked tab's bindings.
    const refreshed = options.revealOnly ? floated : refreshOpenedSurface(floated, open!.surface.id, input);
    return { state: refreshed, surfaceId: open!.surface.id, jumped: true };
  }
  // A registered one-per-region surface already in the work area is the
  // same seat too (the layout's cardinality contract, as openSurface keeps it).
  const cardinal = open ? null : cardinalOccupant(state, "main", input);
  const existing = open
    ? {
        regionId: open.placement === "floating" ? open.surface.regionAffinity : open.regionId,
        surface: open.surface,
      }
    : cardinal
      ? { regionId: "main" as RegionId, surface: cardinal }
      : findCrossRegionMatch(state, input);
  if (existing) {
    let next = state;
    if (next.maximized && next.maximized.surfaceId !== existing.surface.id) {
      next = clearMaximizedState(next);
    }
    // Like any open (C8), a jump refreshes the per-open bindings this open
    // carries; a visibility-only reveal focuses the tab instead of opening.
    const focused = focusExistingSurface(next, existing.regionId, existing.surface, input, ids);
    return { ...focused, jumped: true };
  }

  const resolution = resolvePaneTarget(state, input, options);
  // railfix: a kind whose default is the right rail (the static Files
  // and Browser tabs) opens there, as an ordinary rail open.
  if (resolution?.kind === "rail") {
    // r3: a rail closed in the view or held by a takeover keeps its owner;
    // the tab floats (the same check as the pane door).
    const railInput: SurfaceOpenInput = { ...rawInput, regionAffinity: "right", placement: "tab" };
    const opened = rightRailRefusesDefaultOpen(state, options.rightRailLockedClosed === true)
      ? openFloatingSurface(state, { ...railInput, closePolicy: "close-leaf" }, ids)
      : openSurface(state, railInput, ids);
    // r2: like every openTab, the opened tab is not left behind a maximized pane.
    const visible =
      opened.state.maximized && opened.state.maximized.surfaceId !== opened.surfaceId
        ? clearOrphanMaximized(clearMaximizedState(opened.state))
        : opened.state;
    return { state: visible, surfaceId: opened.surfaceId, jumped: false };
  }
  const main = cloneRegion(state.regions.main);
  if (!resolution || !main.tree) {
    const opened = openSurface(state, input, ids);
    return { ...opened, jumped: false };
  }
  const resolved = avoidSurfaceIdCollision(input, state.surfaces, ids);
  const surface = materializeSurface(
    {
      ...resolved.input,
      navProvenance:
        resolved.input.navProvenance ??
        (options.requireNavProvenance ? undefined : EXEMPT_PANE_TAB_OPEN),
    },
    "main",
    ids,
    false,
    resolved.remappedFromSurfaceId,
  );
  const newLeaf = (): TileLeaf => ({ id: ids("leaf"), type: "leaf", surfaceId: surface.id });
  // an opener that named a pane tabs in deliberately (kept across
  // a restore); a plain open into main replaces its shown thing.
  if (resolution.kind === "tab") surface.tabbedIn = true;
  const replaced =
    resolution.kind === "replace"
      ? replaceOneThingInLeafById(main.tree, resolution.leafId, surface.id, state.surfaces)
      : null;
  // r2.1: taking a deliberate slot keeps the set's size across a restore.
  if (replaced?.inheritsMark) surface.tabbedIn = true;
  const tree: TileNode =
    resolution.kind === "tab"
      ? insertTabIntoLeafById(main.tree, resolution.leafId, surface.id)
      : replaced
        ? replaced.tree
      : resolution.kind === "split"
        ? splitLeafById(main.tree, resolution.leafId, resolution.edge, newLeaf(), ids("split"))
        // main design: the bottom split spans the whole work area.
        : splitWhole(main.tree, "bottom", newLeaf(), ids("split"), BOTTOM_PANE_SIZES);
  let next = withRegion(state, "main", {
    ...main,
    mode: "open",
    tree,
    activeSurfaceId: surface.id,
  });
  next = {
    ...next,
    surfaces:
      resolution.kind === "tab" || (resolution.kind === "replace" && replaced?.appended)
        ? markDeliberateTabIn({ ...next.surfaces, [surface.id]: surface }, main.tree, resolution.leafId, surface.id)
        : { ...next.surfaces, [surface.id]: surface },
    activeRegionId: "main",
    activeSurfaceId: surface.id,
  };
  if (next.maximized) next = clearMaximizedState(next);
  next = ensureMainInvariant(next, ids);
  // The replaced thing leaves the layout; its draft and queue stay in their
  // registries (keyed by the chat), so reopening it restores them.
  if (resolution.kind === "replace") next = removeUnreferencedSurfaces(next);
  return { state: clearOrphanMaximized(next), surfaceId: surface.id, jumped: false };
}

/**
 * Move an open tab to a work-area pane: onto a pane's strip (at `index`), or
 * onto a pane's edge (a new pane that way). The tab keeps its surface id, so
 * everything keyed by it (draft, scroll, editor state) comes along. A tab
 * leaving the rail or the drawer is taken out of there. Takeovers, the
 * Brief's companions and locked tabs from outside main do not move.
 */
export function moveTab(
  state: WorkbenchLayoutState,
  surfaceId: string,
  target: TabDropTarget,
  ids: IdFactory,
): WorkbenchLayoutState {
  const surface = state.surfaces[surfaceId];
  if (!surface) return state;
  if (surface.regionClaim === "exclusive" || surface.companionOf) return state;
  if (surface.presentation === "inspector") return state;
  const sourceRegionId = findSurfaceRegion(state, surfaceId);
  // (item 5): a floating window is a source too; the same
  // instance (id, state) leaves its overlay and joins the pane.
  const floatingSource =
    !sourceRegionId && state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId);
  if ((!sourceRegionId && !floatingSource) || sourceRegionId === "left") return state;
  if (surface.closePolicy === "locked" && sourceRegionId !== "main") return state;
  // Where panes do not split, an edge of a pane is that pane.
  if (!paneSplittingEnabled && target.kind === "split") target = { kind: "tab", leafId: target.leafId };
  const main = state.regions.main;
  if (!main.tree || !findLeafById(main.tree, target.leafId)) return state;
  if (regionHasExclusiveOccupant(state, "main", surfaceId)) return state;

  const sourceLeaf =
    sourceRegionId === "main" ? leafHoldingSurface(main.tree, surfaceId) : null;

  // (item 6): a pane never holds two tabs of the same thing (the
  // one identity match every open uses). Dropped onto a pane that already
  // shows it, the moved tab closes (its chat's draft is retained by the
  // draft registry when it unmounts) and the pane's own tab is focused.
  if (target.kind === "tab" && sourceLeaf?.id !== target.leafId) {
    const twin = sameThingInLeaf(state, target.leafId, surface);
    if (twin) {
      const overlay = state.floating.find((item) => item.ref.surfaceId === surfaceId);
      const closed = overlay
        ? closeFloatingSurface(state, overlay.id, ids)
        : closeSurface(state, surfaceId, ids);
      return focusSurface(closed, twin);
    }
  }

  // Reorder inside one pane.
  if (target.kind === "tab" && sourceLeaf && sourceLeaf.id === target.leafId) {
    const tabs = leafTabIds(sourceLeaf);
    const from = tabs.indexOf(surfaceId);
    const rest = tabs.filter((id) => id !== surfaceId);
    let at = target.index ?? tabs.length;
    if (at > from) at -= 1;
    at = Math.max(0, Math.min(at, rest.length));
    const order = [...rest.slice(0, at), surfaceId, ...rest.slice(at)];
    const tree = replaceLeafById(main.tree, sourceLeaf.id, {
      ...sourceLeaf,
      surfaceId,
      tabSurfaceIds: order.length > 1 ? order : undefined,
    });
    // placed on its strip by hand: a deliberate tab (r2.1: and
    // the pane's base with it).
    const marked = { ...state, surfaces: markDeliberateTabIn(state.surfaces, main.tree, sourceLeaf.id, surfaceId) };
    return focusSurface(withRegion(marked, "main", { ...cloneRegion(main), tree }), surfaceId);
  }
  // A pane's only tab cannot be split off that same pane.
  if (
    target.kind === "split" &&
    sourceLeaf &&
    sourceLeaf.id === target.leafId &&
    leafTabIds(sourceLeaf).length < 2
  ) {
    return state;
  }

  // Take the tab out of where it is (a floating one leaves its overlay too).
  let next = takeTabOut(state, surfaceId, sourceRegionId);

  // Put it in the target pane.
  const targetRegion = cloneRegion(next.regions.main);
  const targetTree = targetRegion.tree;
  if (!targetTree || !findLeafById(targetTree, target.leafId)) return state;
  const tree =
    target.kind === "tab"
      ? insertTabIntoLeafById(targetTree, target.leafId, surfaceId, target.index)
      : splitLeafById(
          targetTree,
          target.leafId,
          target.edge,
          { id: ids("leaf"), type: "leaf", surfaceId },
          ids("split"),
        );
  next = withRegion(next, "main", {
    ...targetRegion,
    mode: "open",
    tree,
    activeSurfaceId: surfaceId,
  });
  // a drop on a strip marks the pane's base as deliberate too.
  const baseMarked =
    target.kind === "tab" ? markDeliberateTabIn(next.surfaces, targetTree, target.leafId, surfaceId) : next.surfaces;
  next = {
    ...next,
    surfaces: {
      ...baseMarked,
      [surfaceId]: {
        ...surface,
        regionAffinity: "main",
        ...(sourceRegionId !== "main" && surface.closePolicy !== "locked"
          ? { closePolicy: defaultClosePolicy("main", false) }
          : {}),
        // dropped onto a pane's strip (or after a dwell): a
        // deliberate tab-in, kept across a restore.
        ...(target.kind === "tab" ? { tabbedIn: true } : {}),
      },
    },
    activeRegionId: "main",
    activeSurfaceId: surfaceId,
  };
  if (
    next.maximized &&
    (next.maximized.surfaceId === surfaceId || next.maximized.regionId === "main")
  ) {
    next = clearMaximizedState(next);
  }
  next = purgeSurfaceFromPreservedTrees(next, surfaceId);
  next = ensureMainInvariant(next, ids);
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
}

/** Where a tab that is carried by hand is put down: before which tab, or at the end. */
export type TabPlace = Readonly<{
  region: "main" | "right";
  before?: string | null;
  /** One of the panes of the center; without it the main one. */
  leafId?: string;
}>;

/** A brief alone does not keep the side open. It comes back with its own button. */
function closeSideOfBriefs(state: WorkbenchLayoutState): WorkbenchLayoutState {
  const { mode, tree } = state.regions.right;
  const ids = surfaceIdsInTree(tree);
  const onlyBriefs = ids.length > 0 && ids.every((id) => state.surfaces[id]?.presentation === "inspector");
  return mode === "open" && onlyBriefs ? closeRegion(state, "right") : state;
}

/**
 * Put a tab down in the center or in the right side, at its place among the tabs there.
 * It is the same tab: its id, and so everything kept under it, comes along. The brief
 * and what fills a region do not move.
 */
export function placeTab(
  state: WorkbenchLayoutState,
  surfaceId: string,
  place: TabPlace,
  ids: IdFactory,
): WorkbenchLayoutState {
  const surface = state.surfaces[surfaceId];
  if (!surface || surface.presentation === "inspector" || surface.companionOf || surface.regionClaim === "exclusive") return state;
  const from = findSurfaceRegion(state, surfaceId);
  if (!from || from === "left") return state;
  if (place.region === "main") {
    const leaf = place.leafId ? findLeafById(state.regions.main.tree, place.leafId) : mainPaneLeaf(state);
    if (!leaf) return state;
    const at = place.before ? leafTabIds(leaf).indexOf(place.before) : -1;
    const next = moveTab(state, surfaceId, { kind: "tab", leafId: leaf.id, ...(at < 0 ? {} : { index: at }) }, ids);
    return next !== state && from === "right" ? closeSideOfBriefs(next) : next;
  }
  let next = state;
  if (from !== "right") {
    const same = normalizeSurfaceOpenInput(surfaceOpenInputFromInstance(surface));
    const twin = surfaceIdsInTree(state.regions.right.tree)
      .find((id) => id !== surfaceId && state.surfaces[id] && surfaceMatchesOpenInput(state.surfaces[id], same));
    if (twin) return focusSurface(closeSurface(state, surfaceId, ids), twin);
    if (regionHasExclusiveOccupant(state, "right", surfaceId)) return state;
    next = moveSurface(state, surfaceId, "right", ids);
    if (next === state) return state;
  }
  const region = next.regions.right;
  const leaf = leafHoldingSurface(region.tree, surfaceId);
  if (!region.tree || !leaf) return next;
  const rest = leafTabIds(leaf).filter((id) => id !== surfaceId);
  const before = place.before ? rest.indexOf(place.before) : -1;
  const at = before < 0 ? rest.length : before;
  const order = [...rest.slice(0, at), surfaceId, ...rest.slice(at)];
  const tree = replaceLeafById(region.tree, leaf.id, { ...leaf, surfaceId, tabSurfaceIds: order.length > 1 ? order : undefined });
  return focusSurface(withRegion(next, "right", { ...cloneRegion(region), tree }), surfaceId);
}

/** Whether the tab may be put down there at all. */
export function canPlaceTab(state: WorkbenchLayoutState, surfaceId: string, region: TabPlace["region"]): boolean {
  let count = 0;
  try {
    return findSurfaceRegion(state, surfaceId) === region
      ? state.surfaces[surfaceId]?.presentation !== "inspector"
      : placeTab(state, surfaceId, { region }, (kind) => `${kind}-tried-${count += 1}`) !== state;
  } catch {
    return false;
  }
}

/** Take a tab out of its region (and any float), keeping nothing of it there: an emptied
 * optional region closes with no tree to restore. Shared by moveTab and releaseTab. */
function takeTabOut(
  state: WorkbenchLayoutState,
  surfaceId: string,
  sourceRegionId: RegionId | null,
): WorkbenchLayoutState {
  let next: WorkbenchLayoutState = state;
  if (sourceRegionId) {
    const source = cloneRegion(state.regions[sourceRegionId]);
    const sourceTree = source.tree ? closeLeaf(source.tree, surfaceId) : null;
    if (sourceTree === null && isOptionalRegion(sourceRegionId)) {
      next = withRegion(next, sourceRegionId, {
        ...source,
        mode: "closed",
        tree: null,
        previousTree: null,
        activeSurfaceId: null,
      });
    } else {
      next = withRegion(next, sourceRegionId, {
        ...source,
        tree: sourceTree,
        activeSurfaceId: survivingSelection(sourceTree, source.activeSurfaceId),
      });
    }
  }
  return {
    ...next,
    floating: next.floating.filter((overlay) => overlay.ref.surfaceId !== surfaceId),
  };
}

/**
 * Whether a tab may leave this window for another OS window (story 4): the
 * same tabs that may move between panes (moveTab's rule): not a takeover, not the Brief
 * or a Brief companion, not a locked tab (the main chat lane, shown as Workspace when the
 * chat is off), not a left-rail pane. An in-window float may leave too.
 */
export function canTabLeaveWindow(state: WorkbenchLayoutState, surfaceId: string): boolean {
  const surface = state.surfaces[surfaceId];
  if (!surface) return false;
  if (surface.regionClaim === "exclusive" || surface.companionOf) return false;
  if (surface.presentation === "inspector" || surface.closePolicy === "locked") return false;
  const regionId = findSurfaceRegion(state, surfaceId);
  if (regionId) return regionId !== "left";
  return state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId);
}

/**
 * (story 4): the tab has moved to another OS window. It leaves this window
 * entirely: no kept tree restores it here and no surface record stays behind (unlike a
 * close, which keeps a closed rail's tree to restore). Main is never left empty (its
 * filler applies).
 */
export function releaseTab(
  state: WorkbenchLayoutState,
  surfaceId: string,
  ids: IdFactory,
): WorkbenchLayoutState {
  const regionId = findSurfaceRegion(state, surfaceId);
  const floating = state.floating.some((overlay) => overlay.ref.surfaceId === surfaceId);
  if (!state.surfaces[surfaceId] || (!regionId && !floating)) return state;
  let next = takeTabOut(state, surfaceId, regionId);
  if (next.maximized?.surfaceId === surfaceId) next = clearMaximizedState(next);
  next = purgeSurfaceFromPreservedTrees(next, surfaceId);
  if (next.activeSurfaceId === surfaceId || !next.surfaces[next.activeSurfaceId]) {
    const mainActive = next.regions.main.activeSurfaceId;
    if (mainActive) next = { ...next, activeRegionId: "main", activeSurfaceId: mainActive };
  }
  next = ensureMainInvariant(next, ids);
  const { [surfaceId]: _released, ...surfaces } = next.surfaces;
  next = { ...next, surfaces };
  return clearOrphanMaximized(removeUnreferencedSurfaces(next));
}

/** Main's filler: the fresh "New conversation" a window gets when nothing else is open. */
export function isPristineFiller(surface: SurfaceInstance | undefined): boolean {
  return Boolean(
    surface &&
      surface.kind === "chat" &&
      !surface.chatBinding &&
      !surface.sessionId?.trim() &&
      !surface.extensionId &&
      (surface.title === DEFAULT_TITLES.chat || surface.title === NEW_CONVERSATION_TITLE),
  );
}

/** The tabs a window really holds: its work-area and rail tabs and its in-window floats,
 * without main's filler. */
export function windowTabIds(state: WorkbenchLayoutState): string[] {
  const ids: string[] = [];
  for (const regionId of ["main", "bottom", "right"] as const) {
    const region = state.regions[regionId];
    for (const id of surfaceIdsInTree(region?.tree ?? null)) {
      if (!isPristineFiller(state.surfaces[id]) && !ids.includes(id)) ids.push(id);
    }
  }
  for (const overlay of state.floating) {
    const id = overlay.ref.surfaceId;
    if (state.surfaces[id] && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * (story 4): a tab arriving from another OS window. It keeps its surface id
 * (so the state it brought, keyed by that id, is its own) and lands like any open: in its
 * kind's default pane, or focused where an identical tab already is. In a window that
 * already holds work (the main window taking tabs back), it tabs in beside main's shown
 * thing instead of replacing it. With `replaceFiller` (a pop-out), a window whose main
 * holds only its filler gives that seat to the arrival, whatever its kind.
 */
export function adoptTab(
  state: WorkbenchLayoutState,
  input: SurfaceOpenInput,
  ids: IdFactory,
  options: { replaceFiller?: boolean } = {},
): OpenTabResult {
  const fillers = surfaceIdsInTree(state.regions.main.tree).filter((id) => isPristineFiller(state.surfaces[id]));
  const onlyFiller = Boolean(options.replaceFiller) && fillers.length > 0 && windowTabIds(state).length === 0;
  const returnToRightRail =
    !onlyFiller && (input.homeRegion === "right" || input.regionAffinity === "right");
  const opened = openTab(
    state,
    { ...input, navProvenance: EXEMPT_PANE_TAB_OPEN },
    ids,
    onlyFiller ? {} : { asTab: true, ...(returnToRightRail ? { target: "rail" } : {}) },
  );
  if (!opened.surfaceId || !onlyFiller) return opened;
  let next = opened.state;
  // A rail kind (Files, Browser) that opened in the rail takes main's seat instead.
  const mainLeaf = mainPaneLeaf(next);
  if (mainLeaf && findSurfaceRegion(next, opened.surfaceId) !== "main") {
    next = moveTab(next, opened.surfaceId, { kind: "tab", leafId: mainLeaf.id }, ids);
  }
  for (const filler of fillers) {
    if (filler === opened.surfaceId || !next.surfaces[filler]) continue;
    const regionId = findSurfaceRegion(next, filler);
    if (!regionId) continue;
    next = takeTabOut(next, filler, regionId);
    const { [filler]: _filler, ...surfaces } = next.surfaces;
    next = { ...next, surfaces };
  }
  next = ensureMainInvariant(next, ids);
  next = clearOrphanMaximized(removeUnreferencedSurfaces(next));
  if (next.surfaces[opened.surfaceId]) {
    const regionId = findSurfaceRegion(next, opened.surfaceId);
    if (regionId) next = { ...next, activeRegionId: regionId, activeSurfaceId: opened.surfaceId };
  }
  return { ...opened, state: next };
}

/**
 * Put an open tab in its kind's default pane (paneTabs DEFAULT_PANE_TARGET), keeping its
 * surface id and so its state (story 3: a Shell left in the retired bottom drawer
 * moves to the work area's bottom split). When the work area has no bottom split yet, one
 * is made spanning the work area, as an open would. A tab only parked in a closed region's
 * kept tree is dropped from there (that region is not shown). Focus is not moved.
 */
export function moveTabToDefaultPane(
  state: WorkbenchLayoutState,
  surfaceId: string,
  ids: IdFactory,
): WorkbenchLayoutState {
  const surface = state.surfaces[surfaceId];
  const mainTree = state.regions.main.tree;
  if (!surface || !mainTree) return state;
  if (!findSurfaceRegion(state, surfaceId)) {
    return purgeSurfaceFromPreservedTrees(state, surfaceId);
  }
  const resolution = resolvePaneTarget(state, surface, {});
  // a kind whose default is main replaces main's one thing; moving an
  // open tab there is not this helper's job (it re-homes bottom-split kinds).
  // A rail default (Files, Browser) is not this helper's job either.
  if (!resolution || resolution.kind === "replace" || resolution.kind === "rail") return state;
  let next: WorkbenchLayoutState;
  if (resolution.kind === "tab") {
    next = moveTab(state, surfaceId, { kind: "tab", leafId: resolution.leafId }, ids);
  } else if (resolution.kind === "split") {
    next = moveTab(state, surfaceId, resolution, ids);
  } else {
    // Into the first pane, then out of it into a new bottom split spanning the work area.
    const first = treeLeaves(mainTree)[0];
    if (!first) return state;
    next = moveTab(state, surfaceId, { kind: "tab", leafId: first.id }, ids);
    const tree = next.regions.main.tree;
    const rest = tree ? closeLeaf(tree, surfaceId) : null;
    if (next === state || !rest) return state;
    next = withRegion(next, "main", {
      ...cloneRegion(next.regions.main),
      tree: {
        id: ids("split"),
        type: "split",
        direction: "column",
        children: [rest, { id: ids("leaf"), type: "leaf", surfaceId }],
        sizes: [0.62, 0.38],
      },
    });
  }
  if (next === state) return state;
  // Keep what was focused before the move, unless the moved tab was it.
  const previous = state.activeSurfaceId;
  if (
    previous !== surfaceId &&
    state.surfaces[previous] &&
    findSurfaceRegion(next, previous) === state.activeRegionId
  ) {
    next = { ...next, activeRegionId: state.activeRegionId, activeSurfaceId: previous };
    const previousMain = state.regions.main.activeSurfaceId;
    if (previousMain && findSurfaceRegion(next, previousMain) === "main") {
      next = withRegion(next, "main", { ...cloneRegion(next.regions.main), activeSurfaceId: previousMain });
    }
  }
  return next;
}

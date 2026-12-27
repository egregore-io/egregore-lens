import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { LayoutPort } from "@/ports";
import { useLayoutPortOptional } from "@/stores/workbench/layout/layoutStore";
import {
  activateSurfaceInTree,
  closeLeaf,
  ensureMainInvariant,
  findLeaf,
  findSurfaceRegion,
  isOptionalRegion,
  leaves,
  regionHasExclusiveOccupant,
  removeUnreferencedSurfaces,
  surfaceIdsInTree,
  type IdFactory,
  type SurfaceInstance,
  type TileLeaf,
  type TileNode,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";

export const PREVIEW_PLACEMENT_STORAGE_KEY = "lens.explorer.previewPlacement";

export type PreviewPlacementMode =
  | "auto"
  | "floating"
  | "left"
  | "right"
  | "center"
  | "bottom"
  | "pinned";
export type ChatSide = "left" | "right";
export type ResolvedPreviewSide = "left" | "right" | "pinned";
export type FilesPlacement = "floating" | "left" | "right" | "center" | "bottom";

function isPreviewPlacementMode(value: unknown): value is PreviewPlacementMode {
  return (
    value === "auto" ||
    value === "floating" ||
    value === "left" ||
    value === "right" ||
    value === "center" ||
    value === "bottom" ||
    value === "pinned"
  );
}

let currentPlacement: PreviewPlacementMode | null = null;
const placementListeners = new Set<() => void>();

function readStoredPlacement(): PreviewPlacementMode {
  if (typeof window === "undefined") return "auto";
  try {
    const raw = window.localStorage.getItem(PREVIEW_PLACEMENT_STORAGE_KEY);
    return isPreviewPlacementMode(raw) ? raw : "auto";
  } catch {
    return "auto";
  }
}

export function getPreviewPlacement(): PreviewPlacementMode {
  if (currentPlacement === null) {
    currentPlacement = readStoredPlacement();
  }
  return currentPlacement;
}

export function setPreviewPlacement(mode: PreviewPlacementMode): void {
  if (!isPreviewPlacementMode(mode)) return;
  const previous = getPreviewPlacement();
  currentPlacement = mode;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(PREVIEW_PLACEMENT_STORAGE_KEY, mode);
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }
  if (previous !== mode) {
    for (const listener of [...placementListeners]) listener();
  }
}

export function subscribePreviewPlacement(listener: () => void): () => void {
  placementListeners.add(listener);
  return () => {
    placementListeners.delete(listener);
  };
}

export function usePreviewPlacementMode(): PreviewPlacementMode {
  return useSyncExternalStore(
    subscribePreviewPlacement,
    getPreviewPlacement,
    getPreviewPlacement,
  );
}

// --- Relocation state preservation across region moves/splits ----------------

export type RelocatedExplorerSnapshot = {
  visitId: string;
  activeFile: WorkspaceFileReadResult | null;
  previewCache: Record<string, WorkspaceFileReadResult>;
  selectedPaths: Array<[string, string]>;
  fileVisit: number;
  /** Bound session ID when captured; non-pinned suspended snapshots fence against cross-session rehydration. */
  sessionId?: string | null;
};

export type RelocatedTextEditSnapshot = {
  editingPath: string | null;
  binding: unknown;
  draft: string;
  confirmingSave: boolean;
  error: string | null;
  actionId?: string | null;
  keptDrafts: Array<{
    id: string;
    path: string;
    name: string;
    text: string;
    pending: boolean;
  }>;
  sessionId?: string | null;
};

export type RelocatedPdfEditSnapshot = {
  grant: {
    grantId: string;
    filePath: string;
    selectedPath: string;
    visitId: string | null;
    owner: string | null;
    baselineSha256: string | null;
    baselineSizeBytes: number | null;
  } | null;
  dirty: boolean;
  structuralDirty: boolean;
  confirmingSave: boolean;
  error: string | null;
  hasDigitalSignature: boolean;
  signedWriteConsentKey: string | null;
  signedDecisionRequired: boolean;
  mutationRevision: number;
  sessionId?: string | null;
  /** Best-effort grant discard callback if a suspended PDF tab is closed without remounting. */
  onDiscard?: () => void;
};

export type RelocatedPdfViewerSnapshot = {
  filePath: string;
  sessionId?: string | null;
  editedBase?: {
    bytes: Uint8Array;
    sha256: string;
    diskSha256: string;
  };
  snapshot: unknown;
  savedBaseline: unknown;
  undoStack: unknown[];
  redoStack: unknown[];
  editRevision: number;
  extraSources: Array<[string, Uint8Array]>;
  activePageIdx: number;
  originalNumPages: number;
};

export type RelocatedBinaryEditSnapshot = {
  path: string;
  visitId: string;
  grantId: string;
  stagedPath: string;
  sha256: string | null;
  sizeBytes: number | null;
  dirty: boolean;
  editCount: number;
  confirmingSave: boolean;
  validationError: { title?: string; message: string; errors?: readonly string[] } | null;
  saveError: string | null;
  sessionId?: string | null;
  /** Best-effort grant discard callback used if a suspended (background) Files tab is closed without remounting. */
  onDiscard?: () => void;
};

export type InFlightTextSaveRecord = {
  editingPath: string;
  binding: unknown;
  contents: string;
  actionId: string;
  owner: string | null;
  sessionId?: string | null;
  keepEditing: boolean;
  settled: boolean;
  outcome?: "saved" | "uncertain" | "failed";
  savedResult?: unknown;
  error?: string | null;
  listeners: Set<() => void>;
};

const relocatingSurfaces = new Map<string, ReturnType<typeof setTimeout> | null>();
const suspendedSurfaces = new Set<string>();
const relocatedExplorerSnapshots = new Map<string, RelocatedExplorerSnapshot>();
const relocatedTextEditSnapshots = new Map<string, RelocatedTextEditSnapshot>();
const inFlightTextSaves = new Map<string, InFlightTextSaveRecord>();
const relocatedBinaryEditSnapshots = new Map<string, RelocatedBinaryEditSnapshot>();
const relocatedPdfEditSnapshots = new Map<string, RelocatedPdfEditSnapshot>();
const relocatedPdfViewerSnapshots = new Map<string, RelocatedPdfViewerSnapshot>();

export function markSurfaceRelocating(surfaceId: string): void {
  const existing = relocatingSurfaces.get(surfaceId);
  if (existing) clearTimeout(existing);
  // Auto-expire safety net in case a layout move was refused and did not remount.
  const timer = setTimeout(() => {
    relocatingSurfaces.delete(surfaceId);
  }, 500);
  relocatingSurfaces.set(surfaceId, timer);
}

export function isSurfaceRelocating(surfaceId: string | null | undefined): boolean {
  return Boolean(surfaceId && relocatingSurfaces.has(surfaceId));
}

export function clearSurfaceRelocating(surfaceId: string | null | undefined): void {
  if (!surfaceId) return;
  const timer = relocatingSurfaces.get(surfaceId);
  if (timer) clearTimeout(timer);
  relocatingSurfaces.delete(surfaceId);
}

/**
 * Mark a Files surface as suspended (still alive in layout, e.g. hidden as a
 * background tab or in a collapsed region) so its unmount preserves visit +
 * binary staging state until the tab is re-shown or genuinely closed.
 */
export function markSurfaceSuspended(surfaceId: string): void {
  suspendedSurfaces.add(surfaceId);
}

export function isSurfaceSuspended(surfaceId: string | null | undefined): boolean {
  return Boolean(surfaceId && suspendedSurfaces.has(surfaceId));
}

export function clearSurfaceSuspended(surfaceId: string | null | undefined): void {
  if (!surfaceId) return;
  suspendedSurfaces.delete(surfaceId);
}

export function isSurfacePreserving(surfaceId: string | null | undefined): boolean {
  return isSurfaceRelocating(surfaceId) || isSurfaceSuspended(surfaceId);
}

export function clearSurfacePreserving(surfaceId: string | null | undefined): void {
  clearSurfaceRelocating(surfaceId);
  clearSurfaceSuspended(surfaceId);
}

/**
 * Fence non-pinned suspended Files snapshots by bound session so a tab hidden
 * across a main-session switch never rehydrates the old session's visit/draft.
 * Pinned placement explicitly survives session switches.
 */
export function isRelocatedSnapshotValidForSession(
  snapshotSessionId: string | null | undefined,
  currentSessionId: string | null | undefined,
): boolean {
  if (getPreviewPlacement() === "pinned") return true;
  if (snapshotSessionId === undefined || currentSessionId === undefined) return true;
  return snapshotSessionId === currentSessionId;
}

/**
 * Retire a suspended background Files surface when it is removed from layout
 * without remounting (or invalidated by a non-pinned cross-session switch),
 * discarding any held binary/PDF staging grants so nothing leaks.
 */
export function retireSuspendedFilesSurface(
  surfaceId: string | null | undefined,
  options?: { keepTextDraftForRecovery?: boolean },
): void {
  if (!surfaceId) return;
  const wasSuspended = suspendedSurfaces.has(surfaceId);
  const binarySnapshot = relocatedBinaryEditSnapshots.get(surfaceId);
  const pdfSnapshot = relocatedPdfEditSnapshots.get(surfaceId);
  if (options?.keepTextDraftForRecovery && relocatedTextEditSnapshots.has(surfaceId)) {
    relocatedExplorerSnapshots.delete(surfaceId);
    relocatedBinaryEditSnapshots.delete(surfaceId);
    relocatedPdfEditSnapshots.delete(surfaceId);
    relocatedPdfViewerSnapshots.delete(surfaceId);
  } else {
    clearRelocatedSnapshots(surfaceId);
  }
  if (wasSuspended) {
    binarySnapshot?.onDiscard?.();
    pdfSnapshot?.onDiscard?.();
  }
}

export type CarriedTextDraft = RelocatedTextEditSnapshot["keptDrafts"][number];
type CarriedTextDraftListener = (drafts: readonly CarriedTextDraft[]) => void;
const carriedTextDraftListeners = new Map<string, Set<CarriedTextDraftListener>>();

/** Listen for moved recovery drafts arriving for an already-mounted Files editor. */
export function subscribeCarriedTextDrafts(
  surfaceId: string,
  listener: CarriedTextDraftListener,
): () => void {
  let listeners = carriedTextDraftListeners.get(surfaceId);
  if (!listeners) {
    listeners = new Set();
    carriedTextDraftListeners.set(surfaceId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners?.size === 0) carriedTextDraftListeners.delete(surfaceId);
  };
}

/**
 * Push moved recovery drafts directly to any mounted editor on `surfaceId`.
 * Returns true when at least one mounted editor received them.
 */
export function deliverCarriedTextDrafts(
  surfaceId: string,
  drafts: readonly CarriedTextDraft[],
): boolean {
  const listeners = carriedTextDraftListeners.get(surfaceId);
  if (!listeners || listeners.size === 0) return false;
  for (const listener of [...listeners]) listener(drafts);
  return true;
}

export function saveRelocatedTextEditSnapshot(
  surfaceId: string,
  snapshot: RelocatedTextEditSnapshot,
): void {
  relocatedTextEditSnapshots.set(surfaceId, snapshot);
}

export function peekRelocatedTextEditSnapshot(
  surfaceId: string | null | undefined,
): RelocatedTextEditSnapshot | null {
  if (!surfaceId) return null;
  return relocatedTextEditSnapshots.get(surfaceId) ?? null;
}

export function clearRelocatedTextEditSnapshot(
  surfaceId: string | null | undefined,
): void {
  if (!surfaceId) return;
  relocatedTextEditSnapshots.delete(surfaceId);
}

export function registerInFlightTextSave(
  surfaceId: string,
  record: InFlightTextSaveRecord,
): void {
  inFlightTextSaves.set(surfaceId, record);
}

export function getInFlightTextSave(
  surfaceId: string | null | undefined,
): InFlightTextSaveRecord | null {
  if (!surfaceId) return null;
  return inFlightTextSaves.get(surfaceId) ?? null;
}

export function clearInFlightTextSave(
  surfaceId: string | null | undefined,
  record?: InFlightTextSaveRecord,
): void {
  if (!surfaceId) return;
  if (record && inFlightTextSaves.get(surfaceId) !== record) return;
  inFlightTextSaves.delete(surfaceId);
}

export function settleInFlightTextSave(
  surfaceId: string,
  record: InFlightTextSaveRecord,
  settlement: {
    outcome: "saved" | "uncertain" | "failed";
    savedResult?: unknown;
    error?: string | null;
  },
): void {
  record.settled = true;
  record.outcome = settlement.outcome;
  record.savedResult = settlement.savedResult;
  record.error = settlement.error ?? null;
  if (inFlightTextSaves.get(surfaceId) !== record) return;
  if (record.listeners.size > 0) {
    for (const listener of [...record.listeners]) listener();
    return;
  }
  // Settled while the Files surface was unmounted/hidden: reconcile the stored
  // snapshot ONLY when exact edit identity (path, actionId, sessionId, owner) matches,
  // so a late settlement from an earlier session never erases a new session's draft.
  inFlightTextSaves.delete(surfaceId);
  const snap = relocatedTextEditSnapshots.get(surfaceId);
  if (!snap || snap.editingPath !== record.editingPath) return;
  const snapOwner =
    (snap.binding as { owner?: string | null } | null | undefined)?.owner ?? null;
  if (
    snap.actionId !== record.actionId ||
    (snap.sessionId ?? null) !== (record.sessionId ?? null) ||
    snapOwner !== (record.owner ?? null)
  ) {
    return;
  }
  if (settlement.outcome === "saved" || settlement.outcome === "uncertain") {
    if (snap.keptDrafts.length > 0) {
      relocatedTextEditSnapshots.set(surfaceId, {
        ...snap,
        editingPath: null,
        binding: null,
        draft: "",
        confirmingSave: false,
        error: null,
        actionId: null,
      });
    } else {
      relocatedTextEditSnapshots.delete(surfaceId);
    }
  } else {
    relocatedTextEditSnapshots.set(surfaceId, {
      ...snap,
      confirmingSave: false,
      error: settlement.error ?? null,
      actionId: null,
    });
  }
}

export function clearRelocatedBinaryEditSnapshot(
  surfaceId: string | null | undefined,
): void {
  if (!surfaceId) return;
  relocatedBinaryEditSnapshots.delete(surfaceId);
}

export function saveRelocatedPdfEditSnapshot(
  surfaceId: string,
  snapshot: RelocatedPdfEditSnapshot,
): void {
  relocatedPdfEditSnapshots.set(surfaceId, snapshot);
}

export function peekRelocatedPdfEditSnapshot(
  surfaceId: string | null | undefined,
): RelocatedPdfEditSnapshot | null {
  if (!surfaceId) return null;
  return relocatedPdfEditSnapshots.get(surfaceId) ?? null;
}

export function clearRelocatedPdfEditSnapshot(
  surfaceId: string | null | undefined,
): void {
  if (!surfaceId) return;
  relocatedPdfEditSnapshots.delete(surfaceId);
}

export function saveRelocatedPdfViewerSnapshot(
  surfaceId: string,
  snapshot: RelocatedPdfViewerSnapshot,
): void {
  relocatedPdfViewerSnapshots.set(surfaceId, snapshot);
}

export function peekRelocatedPdfViewerSnapshot(
  surfaceId: string | null | undefined,
): RelocatedPdfViewerSnapshot | null {
  if (!surfaceId) return null;
  return relocatedPdfViewerSnapshots.get(surfaceId) ?? null;
}

export function clearRelocatedPdfViewerSnapshot(
  surfaceId: string | null | undefined,
): void {
  if (!surfaceId) return;
  relocatedPdfViewerSnapshots.delete(surfaceId);
}

export function saveRelocatedExplorerSnapshot(
  surfaceId: string,
  snapshot: RelocatedExplorerSnapshot,
): void {
  relocatedExplorerSnapshots.set(surfaceId, snapshot);
}

export function peekRelocatedExplorerSnapshot(
  surfaceId: string | null | undefined,
): RelocatedExplorerSnapshot | null {
  if (!surfaceId) return null;
  return relocatedExplorerSnapshots.get(surfaceId) ?? null;
}

export function consumeRelocatedExplorerSnapshot(
  surfaceId: string | null | undefined,
): RelocatedExplorerSnapshot | null {
  if (!surfaceId) return null;
  const snapshot = relocatedExplorerSnapshots.get(surfaceId) ?? null;
  if (snapshot) relocatedExplorerSnapshots.delete(surfaceId);
  return snapshot;
}

export function saveRelocatedBinaryEditSnapshot(
  surfaceId: string,
  snapshot: RelocatedBinaryEditSnapshot,
): void {
  relocatedBinaryEditSnapshots.set(surfaceId, snapshot);
}

export function consumeRelocatedBinaryEditSnapshot(
  surfaceId: string | null | undefined,
): RelocatedBinaryEditSnapshot | null {
  if (!surfaceId) return null;
  const snapshot = relocatedBinaryEditSnapshots.get(surfaceId) ?? null;
  if (snapshot) relocatedBinaryEditSnapshots.delete(surfaceId);
  return snapshot;
}

export function peekRelocatedBinaryEditSnapshot(
  surfaceId: string | null | undefined,
): RelocatedBinaryEditSnapshot | null {
  if (!surfaceId) return null;
  return relocatedBinaryEditSnapshots.get(surfaceId) ?? null;
}

export function clearRelocatedSnapshots(surfaceId: string | null | undefined): void {
  if (!surfaceId) return;
  clearSurfaceRelocating(surfaceId);
  suspendedSurfaces.delete(surfaceId);
  relocatedExplorerSnapshots.delete(surfaceId);
  relocatedTextEditSnapshots.delete(surfaceId);
  inFlightTextSaves.delete(surfaceId);
  relocatedBinaryEditSnapshots.delete(surfaceId);
  relocatedPdfEditSnapshots.delete(surfaceId);
  relocatedPdfViewerSnapshots.delete(surfaceId);
}

// --- Pure layout inspection & placement helpers ------------------------------

export function isChatSurface(surface: SurfaceInstance | undefined): boolean {
  if (!surface) return false;
  return surface.kind === "chat" || Boolean(surface.chatBinding);
}

function treeContainsChat(
  state: WorkbenchLayoutState,
  node: TileNode | null,
): boolean {
  if (!node) return false;
  return surfaceIdsInTree(node).some((id) => isChatSurface(state.surfaces[id]));
}

function treeContainsOnlyFiles(
  state: WorkbenchLayoutState,
  node: TileNode | null,
): boolean {
  if (!node) return false;
  const ids = surfaceIdsInTree(node);
  return ids.length > 0 && ids.every((id) => state.surfaces[id]?.kind === "files");
}

/**
 * Determine which side of the workspace currently holds the active chat
 * surface (`"left"` when in `main`, `"right"` when in `right`).
 */
export function resolveActiveChatSide(layoutState: WorkbenchLayoutState): ChatSide {
  const activeSurface = layoutState.surfaces[layoutState.activeSurfaceId];
  if (isChatSurface(activeSurface)) {
    const region = findSurfaceRegion(layoutState, activeSurface.id);
    if (region === "right") return "right";
    if (region === "main") return "left";
  }

  const right = layoutState.regions.right;
  const main = layoutState.regions.main;
  const rightHasChat =
    right.mode === "open" &&
    right.tree !== null &&
    (isChatSurface(layoutState.surfaces[right.activeSurfaceId ?? ""]) ||
      treeContainsChat(layoutState, right.tree));
  const mainActiveIsChat = isChatSurface(
    layoutState.surfaces[main.activeSurfaceId ?? ""],
  );
  const mainHasChat = treeContainsChat(layoutState, main.tree);

  const rightActiveIsChat = isChatSurface(
    layoutState.surfaces[right.activeSurfaceId ?? ""],
  );
  if (rightHasChat && (layoutState.activeRegionId === "right" || !mainActiveIsChat)) {
    if ((layoutState.activeRegionId === "right" && rightActiveIsChat) || !mainHasChat) {
      return "right";
    }
    if (rightActiveIsChat && !mainActiveIsChat) {
      return "right";
    }
  }

  if (
    main.tree?.type === "split" &&
    main.tree.direction === "row" &&
    treeContainsChat(layoutState, main.tree.children[1]) &&
    !treeContainsChat(layoutState, main.tree.children[0]) &&
    !treeContainsOnlyFiles(layoutState, main.tree.children[0])
  ) {
    return "right";
  }

  return "left";
}

export function resolvePreviewSide(
  mode: PreviewPlacementMode,
  activeChatSide: ChatSide,
): ResolvedPreviewSide {
  if (mode === "pinned") return "pinned";
  if (mode === "left" || mode === "right") return mode;
  return activeChatSide === "left" ? "right" : "left";
}

export function findFilesSurfaceId(
  layoutState: WorkbenchLayoutState,
  preferredSurfaceId?: string | null,
): string | null {
  if (
    preferredSurfaceId &&
    layoutState.surfaces[preferredSurfaceId]?.kind === "files" &&
    (findSurfaceRegion(layoutState, preferredSurfaceId) !== null ||
      isFilesFloating(layoutState, preferredSurfaceId))
  ) {
    return preferredSurfaceId;
  }
  for (const overlay of layoutState.floating) {
    if (layoutState.surfaces[overlay.ref.surfaceId]?.kind === "files") {
      return overlay.ref.surfaceId;
    }
  }
  for (const regionId of ["right", "main", "bottom"] as const) {
    const region = layoutState.regions[regionId];
    if (!region?.tree) continue;
    for (const id of surfaceIdsInTree(region.tree)) {
      if (layoutState.surfaces[id]?.kind === "files") return id;
    }
  }
  return null;
}

export function isFilesFloating(
  layoutState: WorkbenchLayoutState,
  filesSurfaceId: string,
): boolean {
  return layoutState.floating.some(
    (overlay) => overlay.ref.surfaceId === filesSurfaceId,
  );
}

export function currentFilesPlacement(
  layoutState: WorkbenchLayoutState,
  filesSurfaceId: string,
): FilesPlacement | null {
  if (isFilesFloating(layoutState, filesSurfaceId)) {
    return "floating";
  }
  const regionId = findSurfaceRegion(layoutState, filesSurfaceId);
  if (regionId === "right") return "right";
  if (regionId === "bottom") return "bottom";
  if (regionId === "main") {
    return isFilesDockedLeft(layoutState, filesSurfaceId) ? "left" : "center";
  }
  if (layoutState.maximized?.surfaceId === filesSurfaceId) {
    const maxRegion = layoutState.maximized.regionId;
    if (maxRegion === "right") return "right";
    if (maxRegion === "bottom") return "bottom";
    if (maxRegion === "main") return "center";
  }
  return null;
}

export function isFilesDockedLeft(
  layoutState: WorkbenchLayoutState,
  filesSurfaceId: string,
): boolean {
  const regionId = findSurfaceRegion(layoutState, filesSurfaceId);
  if (regionId !== "main") return false;
  const mainTree = layoutState.regions.main.tree;
  if (!mainTree) return false;
  if (mainTree.type === "split" && mainTree.direction === "row") {
    return findLeaf(mainTree.children[0], filesSurfaceId) !== null;
  }
  // Alone in main (or tabbed in main while chat is in right).
  return !treeContainsChat(layoutState, mainTree);
}

export function isFilesDockedRight(
  layoutState: WorkbenchLayoutState,
  filesSurfaceId: string,
): boolean {
  return (
    findSurfaceRegion(layoutState, filesSurfaceId) === "right" &&
    layoutState.regions.right.mode === "open"
  );
}

let placementNodeSeq = 0;
const defaultPlacementIds: IdFactory = (prefix) =>
  `${prefix}-place-${(placementNodeSeq += 1)}`;

function addTabToFirstLeaf(node: TileNode, surfaceId: string): TileNode {
  const first = leaves(node)[0];
  if (!first) return { id: defaultPlacementIds("leaf"), type: "leaf", surfaceId };
  const add = (current: TileNode): TileNode => {
    if (current.type === "leaf") {
      if (current.id !== first.id) return current;
      const existing = current.tabSurfaceIds?.length
        ? [...current.tabSurfaceIds, current.surfaceId]
        : [current.surfaceId];
      return {
        ...current,
        surfaceId,
        tabSurfaceIds: [...new Set([...existing, surfaceId])],
      };
    }
    return {
      ...current,
      children: [add(current.children[0]), add(current.children[1])],
    };
  };
  return add(node);
}

/**
 * Pure layout transform that places the `files` surface on the LEFT side of
 * `main` (never touching `left` RailRegion). When `main` holds a chat surface,
 * splits `main` horizontally (`direction: "row"`) with `files` in `children[0]`
 * and the chat tree in `children[1]`. When chat is in `right`, places `files`
 * in `main`.
 */
export function buildLeftDockedLayout(
  state: WorkbenchLayoutState,
  filesSurfaceId: string,
  ids: IdFactory = defaultPlacementIds,
): WorkbenchLayoutState {
  const surface = state.surfaces[filesSurfaceId];
  if (!surface) return state;
  if (surface.closePolicy === "locked" || surface.regionClaim === "exclusive") {
    return state;
  }
  if (regionHasExclusiveOccupant(state, "main", filesSurfaceId)) {
    return state;
  }

  if (isFilesDockedLeft(state, filesSurfaceId)) {
    const main = state.regions.main;
    const nextTree = main.tree
      ? activateSurfaceInTree(main.tree, filesSurfaceId)
      : main.tree;
    if (
      state.activeRegionId === "main" &&
      state.activeSurfaceId === filesSurfaceId &&
      main.activeSurfaceId === filesSurfaceId &&
      nextTree === main.tree
    ) {
      return state;
    }
    return {
      ...state,
      activeRegionId: "main",
      activeSurfaceId: filesSurfaceId,
      regions: {
        ...state.regions,
        main: {
          ...main,
          tree: nextTree,
          activeSurfaceId: filesSurfaceId,
        },
      },
    };
  }

  const sourceRegionId = findSurfaceRegion(state, filesSurfaceId);
  if (!sourceRegionId) return state;

  let next: WorkbenchLayoutState = {
    ...state,
    regions: { ...state.regions },
    surfaces: {
      ...state.surfaces,
      [filesSurfaceId]: { ...surface, regionAffinity: "main" },
    },
  };

  // Detach from source region.
  const sourceRegion = state.regions[sourceRegionId];
  const detachedSourceTree = sourceRegion.tree
    ? closeLeaf(sourceRegion.tree, filesSurfaceId)
    : null;
  if (detachedSourceTree === null && isOptionalRegion(sourceRegionId)) {
    next.regions[sourceRegionId] = {
      ...sourceRegion,
      capabilities: { ...sourceRegion.capabilities },
      mode: "closed",
      tree: null,
      previousTree: null,
      activeSurfaceId: null,
    };
  } else {
    const surviving =
      detachedSourceTree &&
      sourceRegion.activeSurfaceId &&
      findLeaf(detachedSourceTree, sourceRegion.activeSurfaceId)
        ? sourceRegion.activeSurfaceId
        : leaves(detachedSourceTree)[0]?.surfaceId ?? null;
    next.regions[sourceRegionId] = {
      ...sourceRegion,
      capabilities: { ...sourceRegion.capabilities },
      tree: detachedSourceTree,
      activeSurfaceId: surviving,
    };
  }

  // Scrub from any preserved previousTrees.
  for (const regionId of ["main", "right", "bottom"] as const) {
    const reg = next.regions[regionId];
    if (!reg.previousTree) continue;
    const scrubbed = closeLeaf(reg.previousTree, filesSurfaceId);
    if (scrubbed !== reg.previousTree) {
      next.regions[regionId] = {
        ...reg,
        capabilities: { ...reg.capabilities },
        previousTree: scrubbed,
      };
    }
  }

  // Place into `main` on the left side.
  const main = next.regions.main;
  const existingMainTree = main.tree ? closeLeaf(main.tree, filesSurfaceId) : null;
  const movedLeaf: TileLeaf = {
    id: ids("leaf"),
    type: "leaf",
    surfaceId: filesSurfaceId,
  };
  let nextMainTree: TileNode;
  if (!existingMainTree) {
    nextMainTree = movedLeaf;
  } else if (treeContainsChat(next, existingMainTree)) {
    nextMainTree = {
      id: ids("split"),
      type: "split",
      direction: "row",
      children: [movedLeaf, existingMainTree],
      sizes: [0.5, 0.5],
    };
  } else {
    nextMainTree = addTabToFirstLeaf(existingMainTree, filesSurfaceId);
  }

  next.regions.main = {
    ...main,
    capabilities: { ...main.capabilities },
    mode: "open",
    tree: nextMainTree,
    activeSurfaceId: filesSurfaceId,
  };
  next = {
    ...next,
    activeRegionId: "main",
    activeSurfaceId: filesSurfaceId,
    ...(next.maximized?.surfaceId === filesSurfaceId ? { maximized: null } : {}),
  };

  return removeUnreferencedSurfaces(ensureMainInvariant(next, ids));
}

export function applyPreviewPlacementToLayout(
  port: LayoutPort,
  filesSurfaceId: string,
  mode: PreviewPlacementMode,
): FilesPlacement | "pinned" {
  const activeChatSide = resolveActiveChatSide(port.state);
  const overlay = port.state.floating.find(
    (candidate) => candidate.ref.surfaceId === filesSurfaceId,
  );

  if (mode === "floating") {
    if (overlay) {
      port.focusFloatingSurface(overlay.id);
    } else {
      port.floatSurface(filesSurfaceId);
    }
    return "floating";
  }

  if (mode === "pinned") {
    if (overlay) {
      port.dockFloatingSurface(overlay.id, "right");
    } else {
      const regionId = findSurfaceRegion(port.state, filesSurfaceId);
      if (regionId !== "right") {
        port.moveSurface(filesSurfaceId, "right");
      } else if (port.state.regions.right.mode !== "open") {
        port.openRegion("right");
        port.focusSurface(filesSurfaceId);
      }
    }
    return "pinned";
  }

  if (mode === "center" || mode === "bottom") {
    const targetRegion = mode === "center" ? "main" : "bottom";
    if (overlay) {
      port.dockFloatingSurface(overlay.id, targetRegion);
    } else if (currentFilesPlacement(port.state, filesSurfaceId) !== mode) {
      port.snapSurface(filesSurfaceId, targetRegion);
    }
    return mode;
  }

  const desiredSide: "left" | "right" =
    mode === "auto"
      ? activeChatSide === "left"
        ? "right"
        : "left"
      : mode;

  if (overlay) {
    // Auto fallback off the right rail adds a tab in main rather than splitting main.
    port.dockFloatingSurface(
      overlay.id,
      mode === "auto" && desiredSide === "left" ? "main" : desiredSide,
    );
    return mode === "auto" && desiredSide === "left" ? "center" : desiredSide;
  }

  if (desiredSide === "right") {
    if (!isFilesDockedRight(port.state, filesSurfaceId)) {
      const currentRegion = findSurfaceRegion(port.state, filesSurfaceId);
      if (currentRegion === "right") {
        port.openRegion("right");
        port.focusSurface(filesSurfaceId);
      } else {
        port.moveSurface(filesSurfaceId, "right");
      }
    }
    return "right";
  }

  // Automatic fallback off the right rail must never create a split in main:
  // add Files as a focused tab in main instead (explicit `mode === "left"` still splits left).
  if (mode === "auto") {
    if (currentFilesPlacement(port.state, filesSurfaceId) !== "center") {
      port.snapSurface(filesSurfaceId, "main");
    }
    return "center";
  }

  // Explicit desiredSide === "left"
  if (!isFilesDockedLeft(port.state, filesSurfaceId)) {
    port.snapSurface(filesSurfaceId, "left");
  }
  return "left";
}

export function usePreviewPlacement(surfaceId?: string | null) {
  const mode = usePreviewPlacementMode();
  const layout = useLayoutPortOptional();
  const activeChatSide: ChatSide = layout
    ? resolveActiveChatSide(layout.state)
    : "left";
  const resolvedSide = resolvePreviewSide(mode, activeChatSide);
  const targetSurfaceId = layout
    ? findFilesSurfaceId(layout.state, surfaceId)
    : null;
  const livePlacement: FilesPlacement | null =
    layout && targetSurfaceId
      ? currentFilesPlacement(layout.state, targetSurfaceId)
      : null;
  const lastAutoChatSideRef = useRef<ChatSide | null>(null);

  const selectPlacement = useCallback(
    (nextMode: PreviewPlacementMode) => {
      setPreviewPlacement(nextMode);
      if (!layout) return;
      const targetId = findFilesSurfaceId(layout.state, surfaceId);
      if (!targetId) return;
      applyPreviewPlacementToLayout(layout, targetId, nextMode);
    },
    [layout, surfaceId],
  );

  // Reactively re-dock opposite the active chat whenever `mode === "auto"`
  // and the active chat switches sides (left <-> right), ONLY when docked —
  // never yanking a floating window back into a rail behind the user's back.
  useEffect(() => {
    if (mode !== "auto" || !layout) {
      lastAutoChatSideRef.current = null;
      return;
    }
    const targetId = findFilesSurfaceId(layout.state, surfaceId);
    if (!targetId) return;
    const placement = currentFilesPlacement(layout.state, targetId);
    if (
      !placement ||
      placement === "floating" ||
      placement === "bottom" ||
      placement === "center"
    ) {
      lastAutoChatSideRef.current = activeChatSide;
      return;
    }
    const prevChatSide = lastAutoChatSideRef.current;
    lastAutoChatSideRef.current = activeChatSide;
    // Never yank Files out of its opened/moved region on mount; only re-dock
    // when the active chat actually switches sides while mounted.
    if (prevChatSide === null || prevChatSide === activeChatSide) return;
    const desiredSide = resolvePreviewSide("auto", activeChatSide);
    const alreadyAligned =
      desiredSide === "right"
        ? isFilesDockedRight(layout.state, targetId)
        : currentFilesPlacement(layout.state, targetId) === "center";
    if (alreadyAligned) return;
    applyPreviewPlacementToLayout(layout, targetId, "auto");
  }, [activeChatSide, layout, mode, surfaceId]);

  return useMemo(
    () => ({
      mode,
      activeChatSide,
      resolvedSide,
      livePlacement,
      isPinned: mode === "pinned" && livePlacement !== "floating",
      selectPlacement,
    }),
    [activeChatSide, livePlacement, mode, resolvedSide, selectPlacement],
  );
}

/** Tests only. */
export function resetPreviewPlacementForTest(): void {
  currentPlacement = "auto";
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(PREVIEW_PLACEMENT_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  for (const timer of relocatingSurfaces.values()) {
    if (timer) clearTimeout(timer);
  }
  relocatingSurfaces.clear();
  suspendedSurfaces.clear();
  relocatedExplorerSnapshots.clear();
  relocatedTextEditSnapshots.clear();
  inFlightTextSaves.clear();
  relocatedBinaryEditSnapshots.clear();
  relocatedPdfEditSnapshots.clear();
  relocatedPdfViewerSnapshots.clear();
  for (const listener of [...placementListeners]) listener();
}

import { createStore, type StoreApi } from "zustand/vanilla";
import {
  createDefaultWorkbenchSlots,
  createEmptySlots,
  defaultChromeForSlot,
  isWorkbenchSlotsEmpty,
  type OpenPaneInput,
  type PaneParams,
  type SurfaceUpdateOptions,
  type WorkbenchPane,
  type WorkbenchSlotId,
  type WorkbenchSlots,
} from "@/ui/workbench/protocol";
import { regionShowsExtensionSurface } from "@/ui/workbench/protocol/layoutReducer";
import { getExtensionSurface } from "@/stores/extensions";
import {
  deserializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "@/stores/workbench/layout";
import {
  dropStrandedRailCompanions,
  type RailCompanionHealDeps,
} from "./railCompanionHeal";

// Workbench-engine window slice (see internal/plans/workbench-engine/PLAN.md, Phase 1/2).
// The window state that used to live in WindowStoreProvider's `useState` now lives in this vanilla
// Zustand store. The provider is a thin projection over it (useWindowPort() unchanged).
//
// WindowPort keeps non-tiling window state only: docked panes across the four workbench slots.
// Structural layout ownership (tiling, and the LIVE surface-floating layer) is LayoutPort's.
const STORAGE_KEY = "egregore-lens.workbench-windows.v1";

export interface PersistedWindowState {
  activePaneId: string | null;
  slots: WorkbenchSlots;
}

// The state-mutating WindowPort methods. The 3 native delegates (openNativePaneWindow /
// pickFolderPath / runNativeWindowCommand) stay on the port facade since they need `runtime`.
export interface WindowActions {
  focusPane(paneId: string): void;
  openPane(input: OpenPaneInput): string;
  openPanes(inputs: OpenPaneInput[], closePaneIds?: string[]): string[];
  closePane(paneId: string): void;
  closePanes(paneIds: string[]): void;
  movePane(paneId: string, slot: WorkbenchSlotId, index?: number): void;
  pinPane(paneId: string, pinned: boolean): void;
  updatePaneParams(
    paneId: string,
    params: PaneParams,
    options?: SurfaceUpdateOptions,
  ): void;
}

export type WindowStoreState = PersistedWindowState & { actions: WindowActions };
export type WindowStore = StoreApi<WindowStoreState>;

// Persisted projection — strips the action closures so persistence (and any snapshot) carries only
// the durable fields, never functions.
export const persisted = (s: WindowStoreState): PersistedWindowState => ({
  activePaneId: s.activePaneId,
  slots: s.slots,
});

// ---------------------------------------------------------------------------
// Pure helpers — slot/pane-oriented signatures.
// ---------------------------------------------------------------------------

export function addOrReplacePane(slots: WorkbenchSlots, pane: WorkbenchPane) {
  return insertPane(removePaneFromSlots(slots, pane.id), pane);
}

export function cloneSlots(slots: WorkbenchSlots): WorkbenchSlots {
  return {
    bottom: [...slots.bottom],
    left: [...slots.left],
    main: [...slots.main],
    right: [...slots.right],
  };
}

export function createId(prefix: string) {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function findFirstPaneId(slots: WorkbenchSlots) {
  return Object.values(slots).flat()[0]?.id ?? null;
}

export function findPane(slots: WorkbenchSlots, paneId: string) {
  return Object.values(slots)
    .flat()
    .find((pane) => pane.id === paneId);
}

export function insertPane(
  slots: WorkbenchSlots,
  pane: WorkbenchPane,
  index?: number,
): WorkbenchSlots {
  const next = cloneSlots(slots);
  const target = next[pane.slot];
  const targetIndex =
    typeof index === "number"
      ? Math.max(0, Math.min(index, target.length))
      : target.length;
  target.splice(targetIndex, 0, pane);
  return next;
}

export function mapPane(
  slots: WorkbenchSlots,
  paneId: string,
  mapper: (pane: WorkbenchPane) => WorkbenchPane,
) {
  return {
    bottom: slots.bottom.map((pane) => (pane.id === paneId ? mapper(pane) : pane)),
    left: slots.left.map((pane) => (pane.id === paneId ? mapper(pane) : pane)),
    main: slots.main.map((pane) => (pane.id === paneId ? mapper(pane) : pane)),
    right: slots.right.map((pane) => (pane.id === paneId ? mapper(pane) : pane)),
  };
}

export function markActive(slots: WorkbenchSlots, activePaneId: string | null) {
  return {
    bottom: slots.bottom.map((pane) => ({
      ...pane,
      active: pane.id === activePaneId,
    })),
    left: slots.left.map((pane) => ({
      ...pane,
      active: pane.id === activePaneId,
    })),
    main: slots.main.map((pane) => ({
      ...pane,
      active: pane.id === activePaneId,
    })),
    right: slots.right.map((pane) => ({
      ...pane,
      active: pane.id === activePaneId,
    })),
  };
}

export function normalizeSlots(slots: unknown): WorkbenchSlots {
  if (!slots || typeof slots !== "object") return createEmptySlots();
  const record = slots as Partial<WorkbenchSlots>;
  return {
    bottom: Array.isArray(record.bottom) ? record.bottom : [],
    left: Array.isArray(record.left) ? record.left : [],
    main: Array.isArray(record.main) ? record.main : [],
    right: Array.isArray(record.right) ? record.right : [],
  };
}

// The live companion invariant: a persisted window pane is a view-companion
// when its extension surface declares `companionOf`, and it is legitimate only
// while that owner surface holds the main region of the persisted layout. Reads
// the sibling registries/persistence at runtime (never at module load), so the
// extension surfaces (registered via App.tsx's side-effect import) and the
// last-session layout are both available by the time a store hydrates.
function liveCompanionHealDeps(): RailCompanionHealDeps {
  // Read the sibling layout persistence ONCE: the companion was written
  // alongside this same last-session layout, so comparing against it answers
  // "did that session leave the owner in main?" without racing this boot's
  // not-yet-hydrated layout store.
  const layoutState =
    typeof window === "undefined"
      ? null
      : deserializeLayout(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY));
  return {
    companionOwnerOf(pane) {
      if (pane.kind !== "extension" || !pane.extensionId) return null;
      const surfaceId = pane.extensionSurfaceId ?? pane.surfaceId;
      if (!surfaceId) return null;
      const companionOf = getExtensionSurface(pane.extensionId, surfaceId)?.surface
        .companionOf;
      return companionOf
        ? { extensionId: pane.extensionId, ownerSurfaceId: companionOf }
        : null;
    },
    ownerPresentInMain(owner) {
      if (!layoutState) return false;
      return regionShowsExtensionSurface(layoutState, "main", {
        extensionId: owner.extensionId,
        extensionSurfaceId: owner.ownerSurfaceId,
      });
    },
  };
}

// Heal persisted slots before they seed the store. Fresh state (every slot
// empty) seeds full defaults, as before. Two repairs run here:
//
// 1. Companion invariant (mirrors the layout store's enforceCompanionSurfaces):
//    a view-companion pane whose owner no longer holds main is STRANDED — e.g.
//    a coding-mode Files rail left behind when its session switched away. A
//    stranded companion in the left slot evicts the Projects nav and traps the
//    user with no way back, so it is dropped from every slot.
//
// 2. Partial-empty backfill: a persisted `left: []` (or a left slot emptied by
//    repair #1) while other slots are populated. An empty left slot builds a
//    null rail contract, so TiledLayout gates the left region out and the rail
//    silently never renders. Backfill ONLY the left slot from defaults:
//    main/right/bottom carry independently-driven default panes that must NOT be
//    reseeded from a partial-empty state.
function healPersistedSlots(
  slots: WorkbenchSlots,
  deps: RailCompanionHealDeps,
): WorkbenchSlots {
  if (isWorkbenchSlotsEmpty(slots)) return createDefaultWorkbenchSlots();
  const deStranded = dropStrandedRailCompanions(slots, deps);
  if (deStranded.left.length === 0) {
    return { ...deStranded, left: createDefaultWorkbenchSlots().left };
  }
  return deStranded;
}

export function readPersistedWindowState(): PersistedWindowState {
  const fallback = {
    activePaneId: null,
    slots: createDefaultWorkbenchSlots(),
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedWindowState>;
    const slots = normalizeSlots(parsed.slots);
    return {
      activePaneId:
        typeof parsed.activePaneId === "string" ? parsed.activePaneId : null,
      slots: healPersistedSlots(slots, liveCompanionHealDeps()),
    };
  } catch {
    return fallback;
  }
}

export function removePaneFromSlots(
  slots: WorkbenchSlots,
  paneId: string,
): WorkbenchSlots {
  return {
    bottom: slots.bottom.filter((pane) => pane.id !== paneId),
    left: slots.left.filter((pane) => pane.id !== paneId),
    main: slots.main.filter((pane) => pane.id !== paneId),
    right: slots.right.filter((pane) => pane.id !== paneId),
  };
}

export function removePanesFromSlots(
  slots: WorkbenchSlots,
  paneIds: Set<string>,
): WorkbenchSlots {
  return {
    bottom: slots.bottom.filter((pane) => !paneIds.has(pane.id)),
    left: slots.left.filter((pane) => !paneIds.has(pane.id)),
    main: slots.main.filter((pane) => !paneIds.has(pane.id)),
    right: slots.right.filter((pane) => !paneIds.has(pane.id)),
  };
}

export function writePersistedWindowState(value: PersistedWindowState) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Pure transitions: PersistedWindowState (+ args, ids pre-minted for the id-creating ones) →
// PersistedWindowState. `set` is applied by the action; bodies are unit-tested directly.
// ---------------------------------------------------------------------------

function paneFromInput(input: OpenPaneInput, paneId: string): WorkbenchPane {
  const shouldFocus = input.focus ?? true;
  return {
    ...input,
    active: shouldFocus,
    chrome: input.chrome ?? defaultChromeForSlot(input.slot),
    id: paneId,
  };
}

export function focusPaneTx(
  s: PersistedWindowState,
  paneId: string,
): PersistedWindowState {
  return {
    ...s,
    activePaneId: paneId,
    slots: markActive(s.slots, paneId),
  };
}

export function openPaneTx(
  s: PersistedWindowState,
  input: OpenPaneInput,
  paneId: string,
): PersistedWindowState {
  const shouldFocus = input.focus ?? true;
  const pane = paneFromInput(input, paneId);
  const nextSlots = addOrReplacePane(s.slots, pane);
  return {
    activePaneId: shouldFocus ? paneId : s.activePaneId,
    slots: shouldFocus ? markActive(nextSlots, paneId) : nextSlots,
  };
}

export function openPanesTx(
  s: PersistedWindowState,
  inputs: OpenPaneInput[],
  paneIds: string[],
  closePaneIds: string[] = [],
): PersistedWindowState {
  const closeIds = new Set(closePaneIds);
  let nextActivePaneId =
    s.activePaneId != null && closeIds.has(s.activePaneId)
      ? null
      : s.activePaneId;
  let nextSlots =
    closeIds.size > 0 ? removePanesFromSlots(s.slots, closeIds) : s.slots;

  inputs.forEach((input, i) => {
    const paneId = paneIds[i]!;
    const shouldFocus = input.focus ?? true;
    nextSlots = addOrReplacePane(nextSlots, paneFromInput(input, paneId));
    if (shouldFocus) nextActivePaneId = paneId;
  });

  return {
    activePaneId: nextActivePaneId,
    slots: markActive(nextSlots, nextActivePaneId),
  };
}

export function closePaneTx(
  s: PersistedWindowState,
  paneId: string,
): PersistedWindowState {
  const nextSlots = removePaneFromSlots(s.slots, paneId);
  const nextActivePaneId =
    s.activePaneId === paneId
      ? (findFirstPaneId(nextSlots) ?? null)
      : s.activePaneId;
  return {
    activePaneId: nextActivePaneId,
    slots: nextActivePaneId ? markActive(nextSlots, nextActivePaneId) : nextSlots,
  };
}

export function closePanesTx(
  s: PersistedWindowState,
  paneIds: string[],
): PersistedWindowState {
  const ids = new Set(paneIds);
  const nextSlots = removePanesFromSlots(s.slots, ids);
  const nextActivePaneId =
    s.activePaneId != null && ids.has(s.activePaneId)
      ? (findFirstPaneId(nextSlots) ?? null)
      : s.activePaneId;
  return {
    activePaneId: nextActivePaneId,
    slots: nextActivePaneId ? markActive(nextSlots, nextActivePaneId) : nextSlots,
  };
}

export function movePaneTx(
  s: PersistedWindowState,
  paneId: string,
  slot: WorkbenchSlotId,
  index?: number,
): PersistedWindowState {
  const pane = findPane(s.slots, paneId);
  if (!pane) return s;
  const movedPane = { ...pane, chrome: defaultChromeForSlot(slot), slot };
  const nextSlots = insertPane(
    removePaneFromSlots(s.slots, paneId),
    movedPane,
    index,
  );
  return {
    activePaneId: s.activePaneId,
    slots: markActive(nextSlots, s.activePaneId),
  };
}

export function pinPaneTx(
  s: PersistedWindowState,
  paneId: string,
  pinned: boolean,
): PersistedWindowState {
  return {
    ...s,
    slots: mapPane(s.slots, paneId, (pane) => ({ ...pane, pinned })),
  };
}

export function updatePaneParamsTx(
  s: PersistedWindowState,
  paneId: string,
  params: PaneParams,
  options: SurfaceUpdateOptions = {},
): PersistedWindowState {
  const updateParams = (pane: WorkbenchPane) => ({
    ...pane,
    ...(options.title !== undefined ? { title: options.title } : {}),
    params: { ...pane.params, ...params },
  });
  return {
    ...s,
    slots: mapPane(s.slots, paneId, updateParams),
  };
}

// ---------------------------------------------------------------------------
// The store: thin actions over the pure transitions, synchronous persistence on every commit.
// ---------------------------------------------------------------------------

export function createWindowStore(): WindowStore {
  const store = createStore<WindowStoreState>()((set, get) => ({
    ...readPersistedWindowState(),
    actions: {
      focusPane(paneId) {
        set(focusPaneTx(persisted(get()), paneId));
      },
      openPane(input) {
        const paneId = input.id ?? createId("pane");
        set(openPaneTx(persisted(get()), input, paneId));
        return paneId;
      },
      openPanes(inputs, closePaneIds = []) {
        if (inputs.length === 0 && closePaneIds.length === 0) return [];
        const paneIds = inputs.map((input) => input.id ?? createId("pane"));
        set(openPanesTx(persisted(get()), inputs, paneIds, closePaneIds));
        return paneIds;
      },
      closePane(paneId) {
        set(closePaneTx(persisted(get()), paneId));
      },
      closePanes(paneIds) {
        if (paneIds.length === 0) return;
        set(closePanesTx(persisted(get()), paneIds));
      },
      movePane(paneId, slot, index) {
        if (!findPane(get().slots, paneId)) return;
        set(movePaneTx(persisted(get()), paneId, slot, index));
      },
      pinPane(paneId, pinned) {
        set(pinPaneTx(persisted(get()), paneId, pinned));
      },
      updatePaneParams(paneId, params, options) {
        set(updatePaneParamsTx(persisted(get()), paneId, params, options));
      },
    },
  }));

  // Synchronous persistence — no debounce (matches the original commit() behavior).
  store.subscribe((state) => writePersistedWindowState(persisted(state)));

  // Persist the healed initial state once at creation. readPersistedWindowState
  // may have just dropped a stranded companion and restored the nav rail; write
  // that back so the repair is durable immediately, and so the persisted state
  // never diverges from the live store from t=0 (subscribe alone fires only on
  // later commits, which would leave a just-healed rail unsaved until then).
  writePersistedWindowState(persisted(store.getState()));

  return store;
}

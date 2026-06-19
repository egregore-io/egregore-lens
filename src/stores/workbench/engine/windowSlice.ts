import { createStore, type StoreApi } from "zustand/vanilla";
import {
  createDefaultWorkbenchSlots,
  createEmptySlots,
  defaultChromeForSlot,
  isWorkbenchSlotsEmpty,
  type FloatingWindow,
  type OpenPaneInput,
  type PaneParams,
  type WindowBounds,
  type WorkbenchPane,
  type WorkbenchSlotId,
  type WorkbenchSlots,
} from "@/ui/workbench/protocol";

// Workbench-engine window slice (see internal/plans/workbench-engine/PLAN.md, Phase 1/2).
// The window state that used to live in WindowStoreProvider's `useState` now lives in this vanilla
// Zustand store. The provider is a thin projection over it (compat-first: useWindowPort() unchanged).
//
// WindowPort keeps non-tiling window state only. Structural layout ownership is in LayoutPort
// (egregore-lens.surface-tiling-layout.v1).
const STORAGE_KEY = "egregore-lens.workbench-windows.v1";
const DEFAULT_FLOATING_BOUNDS: WindowBounds = {
  height: 560,
  width: 760,
  x: 96,
  y: 72,
};

export interface PersistedWindowState {
  activePaneId: string | null;
  floatingPanes: WorkbenchPane[];
  floatingWindows: FloatingWindow[];
  slots: WorkbenchSlots;
}

// The 15 state-mutating WindowPort methods. The 3 native delegates (openNativePaneWindow /
// pickFolderPath / runNativeWindowCommand) stay on the port facade since they need `runtime`.
export interface WindowActions {
  focusPane(paneId: string): void;
  openPane(input: OpenPaneInput): string;
  openPanes(inputs: OpenPaneInput[], closePaneIds?: string[]): string[];
  closePane(paneId: string): void;
  closePanes(paneIds: string[]): void;
  movePane(paneId: string, slot: WorkbenchSlotId, index?: number): void;
  pinPane(paneId: string, pinned: boolean): void;
  updatePaneParams(paneId: string, params: PaneParams): void;
  floatPane(paneId: string, bounds?: Partial<WindowBounds>): string;
  dockFloatingWindow(windowId: string, slot: WorkbenchSlotId, index?: number): void;
  closeFloatingWindow(windowId: string): void;
  focusFloatingWindow(windowId: string): void;
  moveFloatingWindow(windowId: string, bounds: WindowBounds): void;
  minimizeFloatingWindow(windowId: string): void;
  maximizeFloatingWindow(windowId: string): void;
}

export type WindowStoreState = PersistedWindowState & { actions: WindowActions };
export type WindowStore = StoreApi<WindowStoreState>;

// Persisted projection — strips the action closures so persistence (and any snapshot) carries only
// the 4 durable fields, never functions.
export const persisted = (s: WindowStoreState): PersistedWindowState => ({
  activePaneId: s.activePaneId,
  floatingPanes: s.floatingPanes,
  floatingWindows: s.floatingWindows,
  slots: s.slots,
});

// ---------------------------------------------------------------------------
// Pure helpers — moved VERBATIM from windowStore.tsx:580-772, slot/pane-oriented signatures intact.
// ---------------------------------------------------------------------------

export function addOrReplacePane(slots: WorkbenchSlots, pane: WorkbenchPane) {
  return insertPane(removePaneFromSlots(slots, pane.id), pane);
}

export function addOrReplaceFloatingPane(
  floatingPanes: WorkbenchPane[],
  pane: WorkbenchPane,
) {
  return [...floatingPanes.filter((item) => item.id !== pane.id), pane];
}

export function addOrReplaceFloatingWindow(
  floatingWindows: FloatingWindow[],
  floatingWindow: FloatingWindow,
) {
  const existing = floatingWindows.find(
    (item) => item.paneId === floatingWindow.paneId,
  );
  if (!existing) return [...floatingWindows, floatingWindow];
  return floatingWindows.map((item) =>
    item.paneId === floatingWindow.paneId
      ? {
          ...item,
          bounds: floatingWindow.bounds,
          state: floatingWindow.state,
          title: floatingWindow.title,
          zIndex: floatingWindow.zIndex,
        }
      : item,
  );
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

export function mapFloatingPane(
  panes: WorkbenchPane[],
  paneId: string,
  mapper: (pane: WorkbenchPane) => WorkbenchPane,
) {
  return panes.map((pane) => (pane.id === paneId ? mapper(pane) : pane));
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

export function markFloatingActive(
  panes: WorkbenchPane[],
  activePaneId: string | null,
) {
  return panes.map((pane) => ({
    ...pane,
    active: pane.id === activePaneId,
  }));
}

export function nextZIndex(floatingWindows: FloatingWindow[]) {
  return floatingWindows.reduce((max, item) => Math.max(max, item.zIndex), 100) + 1;
}

export function normalizeFloatingPanes(panes: unknown) {
  return Array.isArray(panes) ? panes : [];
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

// Heal persisted slots before they seed the store. Fresh state (every slot
// empty) seeds full defaults, as before. This ALSO repairs a partial-empty
// regression: a persisted `left: []` while other slots are populated. The
// windowed-engine migration could leave the rail's slot empty, and an empty
// left slot builds a null rail contract — so TiledLayout gates the left region
// out (showLeft = false) and the rail silently never renders, with no error.
// Backfill ONLY the left slot from defaults: main/right/bottom each carry
// several default-open panes and are driven independently, so they must NOT be
// reseeded from a partial-empty persisted state (that would inject stale panes).
function healPersistedSlots(slots: WorkbenchSlots): WorkbenchSlots {
  if (isWorkbenchSlotsEmpty(slots)) return createDefaultWorkbenchSlots();
  if (slots.left.length === 0) {
    return { ...slots, left: createDefaultWorkbenchSlots().left };
  }
  return slots;
}

export function readPersistedWindowState(): PersistedWindowState {
  const fallback = {
    activePaneId: null,
    floatingPanes: [],
    floatingWindows: [],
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
      floatingPanes: normalizeFloatingPanes(parsed.floatingPanes),
      floatingWindows: Array.isArray(parsed.floatingWindows)
        ? parsed.floatingWindows
        : [],
      slots: healPersistedSlots(slots),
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
// Pure transitions: PersistedWindowState (+ args, with ids pre-minted for the id-creating ones) →
// PersistedWindowState. Bodies are verbatim from windowStore.tsx:76-481, with `commit({...})`
// returned instead of called and closure reads taken from the `s` argument. Unit-tested directly.
// ---------------------------------------------------------------------------

function paneFromInput(input: OpenPaneInput, paneId: string): WorkbenchPane {
  const shouldFocus = input.focus ?? true;
  const shouldOpenFloating = input.floating || input.chrome === "floating";
  return {
    ...input,
    active: shouldFocus,
    chrome: shouldOpenFloating
      ? "floating"
      : (input.chrome ?? defaultChromeForSlot(input.slot)),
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
    floatingPanes: markFloatingActive(s.floatingPanes, paneId),
    slots: markActive(s.slots, paneId),
  };
}

export function openPaneTx(
  s: PersistedWindowState,
  input: OpenPaneInput,
  paneId: string,
  floatWindowId: string,
): PersistedWindowState {
  const shouldFocus = input.focus ?? true;
  const shouldOpenFloating = input.floating || input.chrome === "floating";
  const pane = paneFromInput(input, paneId);
  if (shouldOpenFloating) {
    const existingFloatingWindow = s.floatingWindows.find(
      (item) => item.paneId === paneId,
    );
    const nextFloatingPanes = addOrReplaceFloatingPane(s.floatingPanes, pane);
    const nextFloatingWindows = addOrReplaceFloatingWindow(s.floatingWindows, {
      bounds: {
        ...(existingFloatingWindow?.bounds ?? DEFAULT_FLOATING_BOUNDS),
        ...input.floatingBounds,
      },
      id: floatWindowId,
      paneId,
      state: "normal",
      title: pane.title,
      zIndex: nextZIndex(s.floatingWindows),
    });
    return {
      activePaneId: shouldFocus ? paneId : s.activePaneId,
      floatingPanes: shouldFocus
        ? markFloatingActive(nextFloatingPanes, paneId)
        : nextFloatingPanes,
      floatingWindows: nextFloatingWindows,
      slots: removePaneFromSlots(s.slots, paneId),
    };
  }
  const nextSlots = addOrReplacePane(s.slots, pane);
  return {
    activePaneId: shouldFocus ? paneId : s.activePaneId,
    floatingPanes: s.floatingPanes.filter((item) => item.id !== paneId),
    floatingWindows: s.floatingWindows.filter((item) => item.paneId !== paneId),
    slots: shouldFocus ? markActive(nextSlots, paneId) : nextSlots,
  };
}

export interface MintedPaneIds {
  paneId: string;
  floatWindowId: string;
}

export function openPanesTx(
  s: PersistedWindowState,
  inputs: OpenPaneInput[],
  minted: MintedPaneIds[],
  closePaneIds: string[] = [],
): PersistedWindowState {
  const closeIds = new Set(closePaneIds);
  let nextActivePaneId =
    s.activePaneId != null && closeIds.has(s.activePaneId)
      ? null
      : s.activePaneId;
  let nextFloatingPanes = s.floatingPanes.filter(
    (pane) => !closeIds.has(pane.id),
  );
  let nextFloatingWindows = s.floatingWindows.filter(
    (item) => !closeIds.has(item.paneId),
  );
  let nextSlots =
    closeIds.size > 0 ? removePanesFromSlots(s.slots, closeIds) : s.slots;

  inputs.forEach((input, i) => {
    const paneId = minted[i]!.paneId;
    const shouldFocus = input.focus ?? true;
    const shouldOpenFloating = input.floating || input.chrome === "floating";
    const pane = paneFromInput(input, paneId);

    if (shouldOpenFloating) {
      const existingFloatingWindow = nextFloatingWindows.find(
        (item) => item.paneId === paneId,
      );
      nextFloatingPanes = addOrReplaceFloatingPane(nextFloatingPanes, pane);
      nextFloatingWindows = addOrReplaceFloatingWindow(nextFloatingWindows, {
        bounds: {
          ...(existingFloatingWindow?.bounds ?? DEFAULT_FLOATING_BOUNDS),
          ...input.floatingBounds,
        },
        id: minted[i]!.floatWindowId,
        paneId,
        state: "normal",
        title: pane.title,
        zIndex: nextZIndex(nextFloatingWindows),
      });
      nextSlots = removePaneFromSlots(nextSlots, paneId);
    } else {
      nextFloatingPanes = nextFloatingPanes.filter((item) => item.id !== paneId);
      nextFloatingWindows = nextFloatingWindows.filter(
        (item) => item.paneId !== paneId,
      );
      nextSlots = addOrReplacePane(nextSlots, pane);
    }

    if (shouldFocus) nextActivePaneId = paneId;
  });

  return {
    activePaneId: nextActivePaneId,
    floatingPanes: markFloatingActive(nextFloatingPanes, nextActivePaneId),
    floatingWindows: nextFloatingWindows,
    slots: markActive(nextSlots, nextActivePaneId),
  };
}

export function closePaneTx(
  s: PersistedWindowState,
  paneId: string,
): PersistedWindowState {
  const nextSlots = removePaneFromSlots(s.slots, paneId);
  const nextFloatingPanes = s.floatingPanes.filter((pane) => pane.id !== paneId);
  const nextFloatingWindows = s.floatingWindows.filter(
    (item) => item.paneId !== paneId,
  );
  const nextActivePaneId =
    s.activePaneId === paneId
      ? (findFirstPaneId(nextSlots) ?? nextFloatingPanes[0]?.id ?? null)
      : s.activePaneId;
  return {
    activePaneId: nextActivePaneId,
    floatingPanes: markFloatingActive(nextFloatingPanes, nextActivePaneId),
    floatingWindows: nextFloatingWindows,
    slots: nextActivePaneId
      ? markActive(nextSlots, nextActivePaneId)
      : nextSlots,
  };
}

export function closePanesTx(
  s: PersistedWindowState,
  paneIds: string[],
): PersistedWindowState {
  const ids = new Set(paneIds);
  const nextSlots = removePanesFromSlots(s.slots, ids);
  const nextFloatingPanes = s.floatingPanes.filter((pane) => !ids.has(pane.id));
  const nextFloatingWindows = s.floatingWindows.filter(
    (item) => !ids.has(item.paneId),
  );
  const nextActivePaneId =
    s.activePaneId != null && ids.has(s.activePaneId)
      ? (findFirstPaneId(nextSlots) ?? nextFloatingPanes[0]?.id ?? null)
      : s.activePaneId;
  return {
    activePaneId: nextActivePaneId,
    floatingPanes: markFloatingActive(nextFloatingPanes, nextActivePaneId),
    floatingWindows: nextFloatingWindows,
    slots: nextActivePaneId
      ? markActive(nextSlots, nextActivePaneId)
      : nextSlots,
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
    floatingPanes: s.floatingPanes,
    floatingWindows: s.floatingWindows,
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
    floatingPanes: mapFloatingPane(s.floatingPanes, paneId, (pane) => ({
      ...pane,
      pinned,
    })),
    slots: mapPane(s.slots, paneId, (pane) => ({ ...pane, pinned })),
  };
}

export function updatePaneParamsTx(
  s: PersistedWindowState,
  paneId: string,
  params: PaneParams,
): PersistedWindowState {
  const updateParams = (pane: WorkbenchPane) => ({
    ...pane,
    params: { ...pane.params, ...params },
  });
  return {
    ...s,
    floatingPanes: mapFloatingPane(s.floatingPanes, paneId, updateParams),
    slots: mapPane(s.slots, paneId, updateParams),
  };
}

export function floatPaneTx(
  s: PersistedWindowState,
  paneId: string,
  bounds: Partial<WindowBounds> | undefined,
  windowId: string,
): PersistedWindowState | null {
  const pane = findPane(s.slots, paneId);
  if (!pane) return null;
  const nextFloatingWindow: FloatingWindow = {
    bounds: { ...DEFAULT_FLOATING_BOUNDS, ...bounds },
    id: windowId,
    paneId,
    state: "normal",
    title: pane.title,
    zIndex: nextZIndex(s.floatingWindows),
  };
  return {
    activePaneId: paneId,
    floatingPanes: [
      ...s.floatingPanes,
      { ...pane, active: true, chrome: "floating" },
    ],
    floatingWindows: [...s.floatingWindows, nextFloatingWindow],
    slots: removePaneFromSlots(s.slots, paneId),
  };
}

export function dockFloatingWindowTx(
  s: PersistedWindowState,
  windowId: string,
  slot: WorkbenchSlotId,
  index?: number,
): PersistedWindowState | null {
  const floatingWindow = s.floatingWindows.find((item) => item.id === windowId);
  if (!floatingWindow) return null;
  const floatingPane = s.floatingPanes.find(
    (pane) => pane.id === floatingWindow.paneId,
  );
  if (!floatingPane) return null;
  const pane: WorkbenchPane = {
    ...floatingPane,
    active: true,
    chrome: defaultChromeForSlot(slot),
    slot,
  };
  const nextFloatingPanes = s.floatingPanes.filter((item) => item.id !== pane.id);
  const nextFloatingWindows = s.floatingWindows.filter(
    (item) => item.id !== windowId,
  );
  const nextSlots = insertPane(s.slots, pane, index);
  return {
    activePaneId: pane.id,
    floatingPanes: markFloatingActive(nextFloatingPanes, pane.id),
    floatingWindows: nextFloatingWindows,
    slots: markActive(nextSlots, pane.id),
  };
}

// closeFloatingWindow has two branches: a pinned/non-closable pane docks back (this transition);
// otherwise it delegates to closePane (handled in the action). Returns null when there is nothing
// to dock back (window/pane missing, or the pane is closable → caller should delegate to closePane).
export function closeFloatingWindowDockTx(
  s: PersistedWindowState,
  windowId: string,
): { next: PersistedWindowState } | { delegateClosePaneId: string } | null {
  const floatingWindow = s.floatingWindows.find((item) => item.id === windowId);
  if (!floatingWindow) return null;
  const floatingPane = s.floatingPanes.find(
    (pane) => pane.id === floatingWindow.paneId,
  );
  if (!floatingPane) return null;
  if (floatingPane.pinned || floatingPane.closable === false) {
    const slot = floatingPane.slot;
    const pane: WorkbenchPane = {
      ...floatingPane,
      active: true,
      chrome: defaultChromeForSlot(slot),
      slot,
    };
    const nextFloatingPanes = s.floatingPanes.filter((item) => item.id !== pane.id);
    const nextFloatingWindows = s.floatingWindows.filter(
      (item) => item.id !== windowId,
    );
    const nextSlots = insertPane(s.slots, pane);
    return {
      next: {
        activePaneId: pane.id,
        floatingPanes: markFloatingActive(nextFloatingPanes, pane.id),
        floatingWindows: nextFloatingWindows,
        slots: markActive(nextSlots, pane.id),
      },
    };
  }
  return { delegateClosePaneId: floatingWindow.paneId };
}

export function focusFloatingWindowTx(
  s: PersistedWindowState,
  windowId: string,
): PersistedWindowState | null {
  const focusedWindow = s.floatingWindows.find((item) => item.id === windowId);
  if (!focusedWindow) return null;
  const zIndex = nextZIndex(s.floatingWindows);
  return {
    activePaneId: focusedWindow.paneId,
    floatingPanes: markFloatingActive(s.floatingPanes, focusedWindow.paneId),
    floatingWindows: s.floatingWindows.map((item) =>
      item.id === windowId ? { ...item, state: "normal", zIndex } : item,
    ),
    slots: markActive(s.slots, focusedWindow.paneId),
  };
}

export function moveFloatingWindowTx(
  s: PersistedWindowState,
  windowId: string,
  bounds: WindowBounds,
): PersistedWindowState {
  return {
    ...s,
    floatingWindows: s.floatingWindows.map((item) =>
      item.id === windowId ? { ...item, bounds } : item,
    ),
  };
}

export function minimizeFloatingWindowTx(
  s: PersistedWindowState,
  windowId: string,
): PersistedWindowState {
  const floatingWindow = s.floatingWindows.find((item) => item.id === windowId);
  return {
    ...s,
    activePaneId:
      s.activePaneId === floatingWindow?.paneId ? null : s.activePaneId,
    floatingPanes:
      s.activePaneId === floatingWindow?.paneId
        ? markFloatingActive(s.floatingPanes, null)
        : s.floatingPanes,
    floatingWindows: s.floatingWindows.map((item) =>
      item.id === windowId ? { ...item, state: "minimized" } : item,
    ),
  };
}

export function maximizeFloatingWindowTx(
  s: PersistedWindowState,
  windowId: string,
): PersistedWindowState {
  const zIndex = nextZIndex(s.floatingWindows);
  const floatingWindow = s.floatingWindows.find((item) => item.id === windowId);
  return {
    ...s,
    activePaneId: floatingWindow?.paneId ?? s.activePaneId,
    floatingPanes: floatingWindow
      ? markFloatingActive(s.floatingPanes, floatingWindow.paneId)
      : s.floatingPanes,
    floatingWindows: s.floatingWindows.map((item) =>
      item.id === windowId
        ? {
            ...item,
            state: item.state === "maximized" ? "normal" : "maximized",
            zIndex,
          }
        : item,
    ),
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
        set(openPaneTx(persisted(get()), input, paneId, createId("float")));
        return paneId;
      },
      openPanes(inputs, closePaneIds = []) {
        if (inputs.length === 0 && closePaneIds.length === 0) return [];
        const minted: MintedPaneIds[] = inputs.map((input) => ({
          paneId: input.id ?? createId("pane"),
          floatWindowId: createId("float"),
        }));
        set(openPanesTx(persisted(get()), inputs, minted, closePaneIds));
        return minted.map((m) => m.paneId);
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
      updatePaneParams(paneId, params) {
        set(updatePaneParamsTx(persisted(get()), paneId, params));
      },
      floatPane(paneId, bounds) {
        const windowId = createId("float");
        const next = floatPaneTx(persisted(get()), paneId, bounds, windowId);
        if (!next) return "";
        set(next);
        return windowId;
      },
      dockFloatingWindow(windowId, slot, index) {
        const next = dockFloatingWindowTx(persisted(get()), windowId, slot, index);
        if (next) set(next);
      },
      closeFloatingWindow(windowId) {
        const result = closeFloatingWindowDockTx(persisted(get()), windowId);
        if (!result) return;
        if ("delegateClosePaneId" in result) {
          get().actions.closePane(result.delegateClosePaneId);
          return;
        }
        set(result.next);
      },
      focusFloatingWindow(windowId) {
        const next = focusFloatingWindowTx(persisted(get()), windowId);
        if (next) set(next);
      },
      moveFloatingWindow(windowId, bounds) {
        set(moveFloatingWindowTx(persisted(get()), windowId, bounds));
      },
      minimizeFloatingWindow(windowId) {
        set(minimizeFloatingWindowTx(persisted(get()), windowId));
      },
      maximizeFloatingWindow(windowId) {
        set(maximizeFloatingWindowTx(persisted(get()), windowId));
      },
    },
  }));

  // Synchronous persistence — no debounce (matches the original commit() behavior). The initial
  // state is NOT written (subscribe fires only on subsequent commits), same as before.
  store.subscribe((state) => writePersistedWindowState(persisted(state)));

  return store;
}

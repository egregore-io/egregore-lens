import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { WindowPort } from "@/ports";
import { useLensRuntime } from "@/runtime";
import {
  createEmptySlots,
  createDefaultWorkbenchSlots,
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

// WindowPort keeps non-tiling window state only. Structural layout ownership is
// in LayoutPort (egregore-lens.surface-tiling-layout.v1).
const STORAGE_KEY = "egregore-lens.workbench-windows.v1";
const DEFAULT_FLOATING_BOUNDS: WindowBounds = {
  height: 560,
  width: 760,
  x: 96,
  y: 72,
};

type PersistedWindowState = {
  activePaneId: string | null;
  floatingPanes: WorkbenchPane[];
  floatingWindows: FloatingWindow[];
  slots: WorkbenchSlots;
};

const WindowStoreContext = createContext<WindowPort | null>(null);

export function WindowStoreProvider({ children }: { children: ReactNode }) {
  const runtime = useLensRuntime();
  const initial = readPersistedWindowState();
  const [slots, setSlots] = useState<WorkbenchSlots>(initial.slots);
  const [floatingPanes, setFloatingPanes] = useState<WorkbenchPane[]>(
    initial.floatingPanes,
  );
  const [floatingWindows, setFloatingWindows] = useState<FloatingWindow[]>(
    initial.floatingWindows,
  );
  const [activePaneId, setActivePaneId] = useState<string | null>(
    initial.activePaneId,
  );

  const commit = useCallback((next: PersistedWindowState) => {
    setSlots(next.slots);
    setFloatingPanes(next.floatingPanes);
    setFloatingWindows(next.floatingWindows);
    setActivePaneId(next.activePaneId);
    writePersistedWindowState(next);
  }, []);

  const currentState = useCallback(
    (): PersistedWindowState => ({
      activePaneId,
      floatingPanes,
      floatingWindows,
      slots,
    }),
    [activePaneId, floatingPanes, floatingWindows, slots],
  );

  const focusPane = useCallback(
    (paneId: string) => {
      commit({
        ...currentState(),
        activePaneId: paneId,
        floatingPanes: markFloatingActive(floatingPanes, paneId),
        slots: markActive(slots, paneId),
      });
    },
    [commit, currentState, floatingPanes, slots],
  );

  const openPane = useCallback(
    (input: OpenPaneInput) => {
      const paneId = input.id ?? createId("pane");
      const shouldFocus = input.focus ?? true;
      const shouldOpenFloating = input.floating || input.chrome === "floating";
      const pane: WorkbenchPane = {
        ...input,
        active: shouldFocus,
        chrome: shouldOpenFloating
          ? "floating"
          : (input.chrome ?? defaultChromeForSlot(input.slot)),
        id: paneId,
      };
      if (shouldOpenFloating) {
        const existingFloatingWindow = floatingWindows.find(
          (item) => item.paneId === paneId,
        );
        const nextFloatingPanes = addOrReplaceFloatingPane(floatingPanes, pane);
        const nextFloatingWindows = addOrReplaceFloatingWindow(
          floatingWindows,
          {
            bounds: {
              ...(existingFloatingWindow?.bounds ?? DEFAULT_FLOATING_BOUNDS),
              ...input.floatingBounds,
            },
            id: createId("float"),
            paneId,
            state: "normal",
            title: pane.title,
            zIndex: nextZIndex(floatingWindows),
          },
        );
        commit({
          activePaneId: shouldFocus ? paneId : activePaneId,
          floatingPanes: shouldFocus
            ? markFloatingActive(nextFloatingPanes, paneId)
            : nextFloatingPanes,
          floatingWindows: nextFloatingWindows,
          slots: removePaneFromSlots(slots, paneId),
        });
        return paneId;
      }
      const nextSlots = addOrReplacePane(slots, pane);
      commit({
        activePaneId: shouldFocus ? paneId : activePaneId,
        floatingPanes: floatingPanes.filter((item) => item.id !== paneId),
        floatingWindows: floatingWindows.filter((item) => item.paneId !== paneId),
        slots: shouldFocus ? markActive(nextSlots, paneId) : nextSlots,
      });
      return paneId;
    },
    [activePaneId, commit, floatingPanes, floatingWindows, slots],
  );

  const openPanes = useCallback(
    (inputs: OpenPaneInput[], closePaneIds: string[] = []) => {
      if (inputs.length === 0 && closePaneIds.length === 0) return [];
      const closeIds = new Set(closePaneIds);
      let nextActivePaneId =
        activePaneId != null && closeIds.has(activePaneId)
          ? null
          : activePaneId;
      let nextFloatingPanes = floatingPanes.filter(
        (pane) => !closeIds.has(pane.id),
      );
      let nextFloatingWindows = floatingWindows.filter(
        (item) => !closeIds.has(item.paneId),
      );
      let nextSlots =
        closeIds.size > 0 ? removePanesFromSlots(slots, closeIds) : slots;
      const paneIds: string[] = [];

      for (const input of inputs) {
        const paneId = input.id ?? createId("pane");
        const shouldFocus = input.focus ?? true;
        const shouldOpenFloating = input.floating || input.chrome === "floating";
        const pane: WorkbenchPane = {
          ...input,
          active: shouldFocus,
          chrome: shouldOpenFloating
            ? "floating"
            : (input.chrome ?? defaultChromeForSlot(input.slot)),
          id: paneId,
        };
        paneIds.push(paneId);

        if (shouldOpenFloating) {
          const existingFloatingWindow = nextFloatingWindows.find(
            (item) => item.paneId === paneId,
          );
          nextFloatingPanes = addOrReplaceFloatingPane(nextFloatingPanes, pane);
          nextFloatingWindows = addOrReplaceFloatingWindow(
            nextFloatingWindows,
            {
              bounds: {
                ...(existingFloatingWindow?.bounds ?? DEFAULT_FLOATING_BOUNDS),
                ...input.floatingBounds,
              },
              id: createId("float"),
              paneId,
              state: "normal",
              title: pane.title,
              zIndex: nextZIndex(nextFloatingWindows),
            },
          );
          nextSlots = removePaneFromSlots(nextSlots, paneId);
        } else {
          nextFloatingPanes = nextFloatingPanes.filter(
            (item) => item.id !== paneId,
          );
          nextFloatingWindows = nextFloatingWindows.filter(
            (item) => item.paneId !== paneId,
          );
          nextSlots = addOrReplacePane(nextSlots, pane);
        }

        if (shouldFocus) nextActivePaneId = paneId;
      }

      commit({
        activePaneId: nextActivePaneId,
        floatingPanes: markFloatingActive(nextFloatingPanes, nextActivePaneId),
        floatingWindows: nextFloatingWindows,
        slots: markActive(nextSlots, nextActivePaneId),
      });
      return paneIds;
    },
    [activePaneId, commit, floatingPanes, floatingWindows, slots],
  );

  const closePane = useCallback(
    (paneId: string) => {
      const nextSlots = removePaneFromSlots(slots, paneId);
      const nextFloatingPanes = floatingPanes.filter((pane) => pane.id !== paneId);
      const nextFloatingWindows = floatingWindows.filter(
        (item) => item.paneId !== paneId,
      );
      const nextActivePaneId =
        activePaneId === paneId
          ? (findFirstPaneId(nextSlots) ?? nextFloatingPanes[0]?.id ?? null)
          : activePaneId;
      commit({
        activePaneId: nextActivePaneId,
        floatingPanes: markFloatingActive(nextFloatingPanes, nextActivePaneId),
        floatingWindows: nextFloatingWindows,
        slots: nextActivePaneId
          ? markActive(nextSlots, nextActivePaneId)
          : nextSlots,
      });
    },
    [activePaneId, commit, floatingPanes, floatingWindows, slots],
  );

  const closePanes = useCallback(
    (paneIds: string[]) => {
      const ids = new Set(paneIds);
      if (ids.size === 0) return;
      const nextSlots = removePanesFromSlots(slots, ids);
      const nextFloatingPanes = floatingPanes.filter((pane) => !ids.has(pane.id));
      const nextFloatingWindows = floatingWindows.filter(
        (item) => !ids.has(item.paneId),
      );
      const nextActivePaneId =
        activePaneId != null && ids.has(activePaneId)
          ? (findFirstPaneId(nextSlots) ?? nextFloatingPanes[0]?.id ?? null)
          : activePaneId;
      commit({
        activePaneId: nextActivePaneId,
        floatingPanes: markFloatingActive(nextFloatingPanes, nextActivePaneId),
        floatingWindows: nextFloatingWindows,
        slots: nextActivePaneId
          ? markActive(nextSlots, nextActivePaneId)
          : nextSlots,
      });
    },
    [activePaneId, commit, floatingPanes, floatingWindows, slots],
  );

  const movePane = useCallback(
    (paneId: string, slot: WorkbenchSlotId, index?: number) => {
      const pane = findPane(slots, paneId);
      if (!pane) return;
      const movedPane = {
        ...pane,
        chrome: defaultChromeForSlot(slot),
        slot,
      };
      const nextSlots = insertPane(
        removePaneFromSlots(slots, paneId),
        movedPane,
        index,
      );
      commit({
        activePaneId,
        floatingPanes,
        floatingWindows,
        slots: markActive(nextSlots, activePaneId),
      });
    },
    [activePaneId, commit, floatingPanes, floatingWindows, slots],
  );

  const pinPane = useCallback(
    (paneId: string, pinned: boolean) => {
      commit({
        ...currentState(),
        floatingPanes: mapFloatingPane(floatingPanes, paneId, (pane) => ({
          ...pane,
          pinned,
        })),
        slots: mapPane(slots, paneId, (pane) => ({ ...pane, pinned })),
      });
    },
    [commit, currentState, floatingPanes, slots],
  );

  const updatePaneParams = useCallback(
    (paneId: string, params: PaneParams) => {
      const updateParams = (pane: WorkbenchPane) => ({
        ...pane,
        params: { ...pane.params, ...params },
      });
      commit({
        ...currentState(),
        floatingPanes: mapFloatingPane(floatingPanes, paneId, updateParams),
        slots: mapPane(slots, paneId, updateParams),
      });
    },
    [commit, currentState, floatingPanes, slots],
  );

  const floatPane = useCallback(
    (paneId: string, bounds?: Partial<WindowBounds>) => {
      const pane = findPane(slots, paneId);
      if (!pane) return "";
      const windowId = createId("float");
      const nextFloatingWindow: FloatingWindow = {
        bounds: { ...DEFAULT_FLOATING_BOUNDS, ...bounds },
        id: windowId,
        paneId,
        state: "normal",
        title: pane.title,
        zIndex: nextZIndex(floatingWindows),
      };
      commit({
        activePaneId: paneId,
        floatingPanes: [
          ...floatingPanes,
          { ...pane, active: true, chrome: "floating" },
        ],
        floatingWindows: [...floatingWindows, nextFloatingWindow],
        slots: removePaneFromSlots(slots, paneId),
      });
      return windowId;
    },
    [commit, floatingPanes, floatingWindows, slots],
  );

  const dockFloatingWindow = useCallback(
    (windowId: string, slot: WorkbenchSlotId, index?: number) => {
      const floatingWindow = floatingWindows.find((item) => item.id === windowId);
      if (!floatingWindow) return;
      const floatingPane = floatingPanes.find(
        (pane) => pane.id === floatingWindow.paneId,
      );
      if (!floatingPane) return;
      const pane: WorkbenchPane = {
        ...floatingPane,
        active: true,
        chrome: defaultChromeForSlot(slot),
        slot,
      };
      const nextFloatingPanes = floatingPanes.filter((item) => item.id !== pane.id);
      const nextFloatingWindows = floatingWindows.filter(
        (item) => item.id !== windowId,
      );
      const nextSlots = insertPane(slots, pane, index);
      commit({
        activePaneId: pane.id,
        floatingPanes: markFloatingActive(nextFloatingPanes, pane.id),
        floatingWindows: nextFloatingWindows,
        slots: markActive(nextSlots, pane.id),
      });
    },
    [commit, floatingPanes, floatingWindows, slots],
  );

  const closeFloatingWindow = useCallback(
    (windowId: string) => {
      const floatingWindow = floatingWindows.find((item) => item.id === windowId);
      if (!floatingWindow) return;
      const floatingPane = floatingPanes.find(
        (pane) => pane.id === floatingWindow.paneId,
      );
      if (!floatingPane) return;
      if (floatingPane.pinned || floatingPane.closable === false) {
        const slot = floatingPane.slot;
        const pane: WorkbenchPane = {
          ...floatingPane,
          active: true,
          chrome: defaultChromeForSlot(slot),
          slot,
        };
        const nextFloatingPanes = floatingPanes.filter(
          (item) => item.id !== pane.id,
        );
        const nextFloatingWindows = floatingWindows.filter(
          (item) => item.id !== windowId,
        );
        const nextSlots = insertPane(slots, pane);
        commit({
          activePaneId: pane.id,
          floatingPanes: markFloatingActive(nextFloatingPanes, pane.id),
          floatingWindows: nextFloatingWindows,
          slots: markActive(nextSlots, pane.id),
        });
        return;
      }
      closePane(floatingWindow.paneId);
    },
    [closePane, commit, floatingPanes, floatingWindows, slots],
  );

  const focusFloatingWindow = useCallback(
    (windowId: string) => {
      const focusedWindow = floatingWindows.find((item) => item.id === windowId);
      if (!focusedWindow) return;
      const zIndex = nextZIndex(floatingWindows);
      commit({
        activePaneId: focusedWindow.paneId,
        floatingPanes: markFloatingActive(floatingPanes, focusedWindow.paneId),
        floatingWindows: floatingWindows.map((item) =>
          item.id === windowId ? { ...item, state: "normal", zIndex } : item,
        ),
        slots: markActive(slots, focusedWindow.paneId),
      });
    },
    [commit, floatingPanes, floatingWindows, slots],
  );

  const moveFloatingWindow = useCallback(
    (windowId: string, bounds: WindowBounds) => {
      commit({
        ...currentState(),
        floatingWindows: floatingWindows.map((item) =>
          item.id === windowId ? { ...item, bounds } : item,
        ),
      });
    },
    [commit, currentState, floatingWindows],
  );

  const minimizeFloatingWindow = useCallback(
    (windowId: string) => {
      const floatingWindow = floatingWindows.find((item) => item.id === windowId);
      commit({
        ...currentState(),
        activePaneId:
          activePaneId === floatingWindow?.paneId ? null : activePaneId,
        floatingPanes:
          activePaneId === floatingWindow?.paneId
            ? markFloatingActive(floatingPanes, null)
            : floatingPanes,
        floatingWindows: floatingWindows.map((item) =>
          item.id === windowId ? { ...item, state: "minimized" } : item,
        ),
      });
    },
    [activePaneId, commit, currentState, floatingPanes, floatingWindows],
  );

  const maximizeFloatingWindow = useCallback(
    (windowId: string) => {
      const zIndex = nextZIndex(floatingWindows);
      const floatingWindow = floatingWindows.find((item) => item.id === windowId);
      commit({
        ...currentState(),
        activePaneId: floatingWindow?.paneId ?? activePaneId,
        floatingPanes: floatingWindow
          ? markFloatingActive(floatingPanes, floatingWindow.paneId)
          : floatingPanes,
        floatingWindows: floatingWindows.map((item) =>
          item.id === windowId
            ? {
                ...item,
                state: item.state === "maximized" ? "normal" : "maximized",
                zIndex,
              }
            : item,
        ),
      });
    },
    [activePaneId, commit, currentState, floatingPanes, floatingWindows],
  );

  const openNativePaneWindow = useCallback<WindowPort["openNativePaneWindow"]>(
    async (input) => {
      if (!runtime.capabilities.supportsNativePaneWindows) return;
      await runtime.windows.openNativePaneWindow(input);
    },
    [runtime],
  );

  const pickFolderPath = useCallback<WindowPort["pickFolderPath"]>(
    async () => {
      if (!runtime.capabilities.supportsFolderPicker) return undefined;
      return runtime.windows.pickFolderPath();
    },
    [runtime],
  );

  const runNativeWindowCommand = useCallback<
    WindowPort["runNativeWindowCommand"]
  >(
    async (command) => {
      if (
        !runtime.capabilities.supportsNativeWindowControls &&
        command !== "close"
      ) {
        return;
      }
      await runtime.windows.runNativeWindowCommand(command);
    },
    [runtime],
  );

  const value = useMemo<WindowPort>(
    () => ({
      activePaneId,
      closePane,
      closePanes,
      closeFloatingWindow,
      dockFloatingWindow,
      floatingPanes,
      floatingWindows,
      floatPane,
      focusFloatingWindow,
      focusPane,
      maximizeFloatingWindow,
      minimizeFloatingWindow,
      moveFloatingWindow,
      movePane,
      openPane,
      openNativePaneWindow,
      openPanes,
      pickFolderPath,
      pinPane,
      runNativeWindowCommand,
      slots,
      updatePaneParams,
    }),
    [
      activePaneId,
      closePane,
      closePanes,
      closeFloatingWindow,
      dockFloatingWindow,
      floatingPanes,
      floatingWindows,
      floatPane,
      focusFloatingWindow,
      focusPane,
      maximizeFloatingWindow,
      minimizeFloatingWindow,
      moveFloatingWindow,
      movePane,
      openPane,
      openNativePaneWindow,
      openPanes,
      pickFolderPath,
      pinPane,
      runNativeWindowCommand,
      slots,
      updatePaneParams,
    ],
  );

  return (
    <WindowStoreContext.Provider value={value}>
      {children}
    </WindowStoreContext.Provider>
  );
}

export function useWindowPort(): WindowPort {
  const value = useContext(WindowStoreContext);
  if (!value) {
    throw new Error("useWindowPort must be used inside WindowStoreProvider");
  }
  return value;
}

function addOrReplacePane(slots: WorkbenchSlots, pane: WorkbenchPane) {
  return insertPane(removePaneFromSlots(slots, pane.id), pane);
}

function addOrReplaceFloatingPane(
  floatingPanes: WorkbenchPane[],
  pane: WorkbenchPane,
) {
  return [...floatingPanes.filter((item) => item.id !== pane.id), pane];
}

function addOrReplaceFloatingWindow(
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

function cloneSlots(slots: WorkbenchSlots): WorkbenchSlots {
  return {
    bottom: [...slots.bottom],
    left: [...slots.left],
    main: [...slots.main],
    right: [...slots.right],
  };
}

function createId(prefix: string) {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function findFirstPaneId(slots: WorkbenchSlots) {
  return Object.values(slots).flat()[0]?.id ?? null;
}

function findPane(slots: WorkbenchSlots, paneId: string) {
  return Object.values(slots)
    .flat()
    .find((pane) => pane.id === paneId);
}

function insertPane(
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

function mapFloatingPane(
  panes: WorkbenchPane[],
  paneId: string,
  mapper: (pane: WorkbenchPane) => WorkbenchPane,
) {
  return panes.map((pane) => (pane.id === paneId ? mapper(pane) : pane));
}

function mapPane(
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

function markActive(slots: WorkbenchSlots, activePaneId: string | null) {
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

function markFloatingActive(panes: WorkbenchPane[], activePaneId: string | null) {
  return panes.map((pane) => ({
    ...pane,
    active: pane.id === activePaneId,
  }));
}

function nextZIndex(floatingWindows: FloatingWindow[]) {
  return floatingWindows.reduce((max, item) => Math.max(max, item.zIndex), 100) + 1;
}

function normalizeFloatingPanes(panes: unknown) {
  return Array.isArray(panes) ? panes : [];
}

function normalizeSlots(slots: unknown): WorkbenchSlots {
  if (!slots || typeof slots !== "object") return createEmptySlots();
  const record = slots as Partial<WorkbenchSlots>;
  return {
    bottom: Array.isArray(record.bottom) ? record.bottom : [],
    left: Array.isArray(record.left) ? record.left : [],
    main: Array.isArray(record.main) ? record.main : [],
    right: Array.isArray(record.right) ? record.right : [],
  };
}

function readPersistedWindowState(): PersistedWindowState {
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
      slots: isWorkbenchSlotsEmpty(slots) ? createDefaultWorkbenchSlots() : slots,
    };
  } catch {
    return fallback;
  }
}

function removePaneFromSlots(slots: WorkbenchSlots, paneId: string): WorkbenchSlots {
  return {
    bottom: slots.bottom.filter((pane) => pane.id !== paneId),
    left: slots.left.filter((pane) => pane.id !== paneId),
    main: slots.main.filter((pane) => pane.id !== paneId),
    right: slots.right.filter((pane) => pane.id !== paneId),
  };
}

function removePanesFromSlots(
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

function writePersistedWindowState(value: PersistedWindowState) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
}

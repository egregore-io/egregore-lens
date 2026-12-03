import { useMemo, type ReactNode } from "react";
import type { WindowPort } from "@/ports";
import { useLensRuntime } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";

// T-639 Step 5: WindowStore has been retired. Left-rail panes and chrome now
// live inside LayoutStore (`egregore-lens.surface-tiling-layout.v1`).
//
// `WindowStoreProvider` is retained as a zero-state pass-through wrapper so
// existing test and shell trees keep mounting unchanged, and `useWindowPort()`
// projects directly over `LayoutStore` (when present) plus the native host
// window capabilities (`pickFolderPath`, `runNativeWindowCommand`).

export function WindowStoreProvider({ children }: { children: ReactNode }) {
  return children;
}

const EMPTY_LIST: never[] = [];

export function useWindowPort(): WindowPort {
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntime();
  return useMemo<WindowPort>(() => {
    const leftPanes = layout?.state.regions.left.leftPanes ?? EMPTY_LIST;
    const activePaneId = layout?.state.regions.left.activeLeftPaneId ?? null;
    return {
      activePaneId,
      slots: {
        left: leftPanes,
        main: EMPTY_LIST,
        right: EMPTY_LIST,
        bottom: EMPTY_LIST,
      },
      focusPane(paneId) {
        layout?.focusLeftRailPane?.(paneId);
      },
      openPane(input) {
        return layout?.openLeftRailPanes?.([input])[0] ?? input.id ?? "";
      },
      openPanes(inputs, closePaneIds) {
        return layout?.openLeftRailPanes?.(inputs, closePaneIds) ?? [];
      },
      closePane(paneId) {
        layout?.closeLeftRailPanes?.([paneId]);
      },
      closePanes(paneIds) {
        layout?.closeLeftRailPanes?.(paneIds);
      },
      movePane() {
        // Structural region moves belong to LayoutPort.moveSurface.
      },
      pinPane(paneId, pinned) {
        layout?.pinLeftRailPane?.(paneId, pinned);
      },
      updatePaneParams(paneId, params, options) {
        layout?.updateLeftRailPaneParams?.(paneId, params, options);
      },
      pickFolderPath: async () => {
        if (!runtime.capabilities.supportsFolderPicker) return undefined;
        return runtime.windows.pickFolderPath();
      },
      runNativeWindowCommand: async (command) => {
        if (
          !runtime.capabilities.supportsNativeWindowControls &&
          command !== "close"
        ) {
          return;
        }
        await runtime.windows.runNativeWindowCommand(command);
      },
    };
  }, [layout, runtime]);
}

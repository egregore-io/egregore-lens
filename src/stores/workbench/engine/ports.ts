import type { WindowPort } from "@/ports";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import type { PersistedWindowState, WindowActions } from "./windowSlice";

// Assemble the exact WindowPort shape from a window-store state snapshot + its actions + the
// runtime. The 3 native delegates KEEP their capability guards verbatim (windowStore.tsx:485/493/504)
// so web/test/native behavior stays byte-identical.
export function windowPortFor(
  state: PersistedWindowState,
  actions: WindowActions,
  runtime: LensRuntimeContract,
): WindowPort {
  return {
    activePaneId: state.activePaneId,
    floatingPanes: state.floatingPanes,
    floatingWindows: state.floatingWindows,
    slots: state.slots,
    ...actions,
    openNativePaneWindow: async (input) => {
      if (!runtime.capabilities.supportsNativePaneWindows) return;
      await runtime.windows.openNativePaneWindow(input);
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
}

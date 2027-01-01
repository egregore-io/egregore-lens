export { useLayoutStatePort } from "./layoutStatePortAdapter";
export {
  LAYOUT_MAIN_SURFACE_FOCUSED_EVENT,
  LayoutStoreProvider,
  useLayoutPort,
  useLayoutPortOptional,
  useLayoutOnPress,
} from "./layoutStore";
export {
  enforceViewSlotLocks,
  getActiveViewSlotLocks,
  isLeftRailToggleLocked,
  isSlotStateAllowed,
  setActiveViewSlotLocks,
  useWorkbenchViewSlotLocks,
  type ViewSlotLocks,
} from "./viewSlotLocks";
export {
  deserializeLayout,
  LEGACY_RAIL_SHELL_STORAGE_KEY,
  migrateLegacyLeftRailOnBoot,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "./persistence";
export {
  contextScopeSnapshotFromLayoutState,
  useContextScopeSnapshot,
} from "./contextScopeSnapshot";
export { openAsTabInMain } from "./deliberateMainTab";

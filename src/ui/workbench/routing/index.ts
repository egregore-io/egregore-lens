export { renderPane, resolvePane, usePaneResolver } from "./paneResolver";
export {
  requestPaneActivation,
  requestSurfaceParamsUpdate,
  usePaneActivationEvents,
  type PaneActivationOptions,
} from "./paneActivation";
export {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewActivation,
  requestWorkbenchViewDeactivation,
  useWorkbenchViewActivationEvents,
  useWorkbenchViewSlotLocks,
  WORKBENCH_VIEW_DEACTIVATED_EVENT,
} from "./viewActivation";
export {
  setPanelDragActive,
  type PanelDragOrientation,
} from "./panelDragSignals";

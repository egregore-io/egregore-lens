import { useMemo } from "react";
import type { LayoutPort } from "@/ports";
import type { SurfaceContractLayoutActions } from "./buildSurfaceContract";

export function pickLayoutCommands(port: LayoutPort): SurfaceContractLayoutActions {
  return {
    openSurface: port.openSurface,
    updateSurfaceParams: port.updateSurfaceParams,
    focusSurface: port.focusSurface,
    closeSurface: port.closeSurface,
    splitSurface: port.splitSurface,
    floatSurface: port.floatSurface,
    openNativeSurfaceWindow: port.openNativeSurfaceWindow,
  };
}

export function useLayoutCommands(port: LayoutPort): SurfaceContractLayoutActions {
  return useMemo(
    () => pickLayoutCommands(port),
    [
      port.openSurface,
      port.updateSurfaceParams,
      port.focusSurface,
      port.closeSurface,
      port.splitSurface,
      port.floatSurface,
      port.openNativeSurfaceWindow,
    ],
  );
}

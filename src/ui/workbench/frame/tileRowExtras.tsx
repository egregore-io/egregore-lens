/**
 * Row extras for work-area panes (T-910 story 1). The lone main pane used to
 * seat its row in the app header, and only that seat got the surface's
 * contribution header controls and the chat's Brief button. Every pane now
 * draws its own row, so the shell provides those extras here and every pane
 * gets them the same way, wherever it sits.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";

export type TileRowExtras = {
  /** Shown in place of the row's identity when the surface declares none. */
  identityFallback?: (surface: SurfaceInstance) => ReactNode;
  /** Shown in the row's tools when the surface declares no header. */
  extraTools?: (surface: SurfaceInstance) => ReactNode;
  /** Shown just before the row's corner capsule. */
  beforeCapsule?: (surface: SurfaceInstance) => ReactNode;
};

export const TileRowExtrasContext = createContext<TileRowExtras | null>(null);

export function useTileRowExtras(): TileRowExtras | null {
  return useContext(TileRowExtrasContext);
}

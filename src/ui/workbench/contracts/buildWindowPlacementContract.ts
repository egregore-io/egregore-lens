import type { RegionId } from "../protocol/tiling";
import type { WindowBounds } from "../protocol/panes";
import { assertSurfacePlacementAllowed } from "./conformanceGate";
import type { WindowPlacementMode } from "./windowPlacementConstants";

export type WindowPlacement =
  | { mode: "tiled"; regionId: Exclude<RegionId, "left"> }
  | { mode: "overlay"; bounds?: Partial<WindowBounds> }
  | {
      mode: "detached-window";
      title: string;
      /** The surface's on-screen size at detach time — the native window
       *  opens with the same width x height so detaching doesn't reflow. */
      bounds?: Partial<WindowBounds>;
    };

export type BuildWindowPlacementContractInput = {
  requested: WindowPlacementMode;
  detachable: boolean;
  regionId: Exclude<RegionId, "left">;
  title: string;
  bounds?: Partial<WindowBounds>;
};

export function buildWindowPlacementContract(
  input: BuildWindowPlacementContractInput,
): WindowPlacement {
  if (input.requested === "detached-window") {
    assertSurfacePlacementAllowed(input.detachable);
    return { mode: "detached-window", title: input.title, bounds: input.bounds };
  }
  if (input.requested === "overlay") {
    return { mode: "overlay", bounds: input.bounds };
  }
  return { mode: "tiled", regionId: input.regionId };
}

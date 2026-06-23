export const WINDOW_PLACEMENT_MODES = [
  "tiled",
  "overlay",
  "detached-window",
] as const;
export type WindowPlacementMode = (typeof WINDOW_PLACEMENT_MODES)[number];

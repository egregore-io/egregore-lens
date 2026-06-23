export type RailZone = "primary" | "extensions-group";

export type RailPlacementContract = {
  zone: RailZone;
  depth: number;
};

export type BuildRailPlacementContractInput = {
  /** Where the node lives when not pinned. */
  defaultZone: RailZone;
  defaultDepth: number;
  /** Pinned promotes to the primary zone at depth 0 (first-class). */
  pinned: boolean;
};

export function buildRailPlacementContract(
  input: BuildRailPlacementContractInput,
): RailPlacementContract {
  if (input.pinned) return { zone: "primary", depth: 0 };
  return { zone: input.defaultZone, depth: input.defaultDepth };
}

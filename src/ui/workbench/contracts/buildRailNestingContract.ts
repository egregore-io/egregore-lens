import type { CSSProperties } from "react";
import { assertRailDepthWithinBounds } from "./conformanceGate";
import { RAIL_DEPTH_VAR } from "./railNestingConstants";

/** 0-based integer nesting depth of a rail node (0 = top-level/first-class). */
export type RailDepth = number;

export type RailNestingContract = {
  depth: RailDepth;
  /** Spread onto the row element; sets the depth custom property. */
  style: CSSProperties;
  /** Class that consumes the depth var for margin-inline-start. */
  className: string;
};

export type BuildRailNestingContractInput = { depth: number };

export function buildRailNestingContract(
  input: BuildRailNestingContractInput,
): RailNestingContract {
  assertRailDepthWithinBounds(input.depth);
  return {
    depth: input.depth,
    style: { [RAIL_DEPTH_VAR]: input.depth } as CSSProperties,
    className: "lens-rail-indent",
  };
}

/** Convenience for rows that only need the style object. */
export function railNestingStyle(depth: number): CSSProperties {
  return buildRailNestingContract({ depth }).style;
}

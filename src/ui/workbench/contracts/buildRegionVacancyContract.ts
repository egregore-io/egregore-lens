import { isOptionalRegion, type RegionId } from "../protocol/tiling";
import { assertRegionVacancyCollapsible } from "./conformanceGate";

/**
 * What happens to a region once a surface has left it (detach-as-move, move to
 * another region, or close).
 */
export type RegionVacancy =
  | { action: "collapse"; regionId: RegionId }
  | { action: "retain" };

/**
 * Decide a region's fate after a surface leaves it. An OPTIONAL region
 * (left / right / bottom — the nav, side, and dock rails) with no surfaces
 * remaining collapses: the rail closes, its tree preserved for restore. The
 * essential `main` region (which always holds a chat) and any region that still
 * holds a surface retain.
 *
 * This is the single source of truth for "the rail closes if nothing else is
 * in there" — `closeSurface` and the detach applier both route through it, so
 * the rule lives in one gate-checked place instead of being re-derived inline.
 */
export function buildRegionVacancyContract(input: {
  regionId: RegionId;
  remainingSurfaceCount: number;
}): RegionVacancy {
  if (input.remainingSurfaceCount > 0 || !isOptionalRegion(input.regionId)) {
    return { action: "retain" };
  }
  const vacancy: RegionVacancy = {
    action: "collapse",
    regionId: input.regionId,
  };
  // Fail loud if a future edit ever routes a non-optional region here.
  assertRegionVacancyCollapsible(vacancy.regionId);
  return vacancy;
}

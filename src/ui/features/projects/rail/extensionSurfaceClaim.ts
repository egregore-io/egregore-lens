import type { ExtensionSurfaceContribution } from "@/ports/extensions/ExtensionPort";

// Pure predicate over the real contribution shape (regionClaim lives directly on
// the surface). The caller resolves the surface via getExtensionSurface(...).
export function surfaceContributionIsExclusive(
  surface: Pick<ExtensionSurfaceContribution, "regionClaim"> | null | undefined,
): boolean {
  return surface?.regionClaim === "exclusive";
}

export function runRailSurfaceOpen(deps: {
  isExclusive: boolean;
  openExtensionSurface: () => string | null;
  closePage: () => void;
}): string | null {
  const paneId = deps.openExtensionSurface();
  // Refused placement (null) must leave the active page untouched.
  // Exclusive surfaces are region-replaced by openSurface already; a following
  // closePage would be redundant AND clobber the just-opened surface. Skip it.
  if (paneId !== null && !deps.isExclusive) deps.closePage();
  return paneId;
}

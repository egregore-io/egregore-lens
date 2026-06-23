/**
 * Conformance gate — Task 5 (Phase D).
 *
 * Enforces the rule: every exclusive region claim (regionClaim:"exclusive") OR
 * takeover view composition MUST carry a valid RegionExit.
 *
 * Criterion: exclusive ∨ takeover — NOT closePolicy:"locked" alone.
 * The root main chat is legitimately locked + non-exclusive and must compile
 * with no exit.
 *
 * Throws with a precise message so contributors know exactly what to fix.
 */
import type { ExtensionSurfaceContribution } from "@/ports/extensions/ExtensionPort";
import { isOptionalRegion, type RegionId, type SurfaceOpenInput } from "../protocol/tiling";
import type { PaneContribution } from "../protocol/paneContributions";
import type { WorkbenchViewDefinition } from "../protocol/views";
import { MAX_RAIL_DEPTH } from "./railNestingConstants";

type MainSurfaceContribution = ExtensionSurfaceContribution | PaneContribution;

function isExtensionSurface(
  c: MainSurfaceContribution,
): c is ExtensionSurfaceContribution {
  return "preferredSlot" in c;
}

/**
 * Assert that a surface contribution that occupies the main region declares
 * headerInset: "offset" | "under". Non-main contributions are always allowed.
 *
 * Call this inside registerPaneContribution (for native panes) and inside the
 * extension surface registry's register() implementation (for extension surfaces).
 */
export function assertSurfaceDeclaresHeaderInset(
  contribution: MainSurfaceContribution,
): void {
  const id = contribution.id;
  const occupiesMain = isExtensionSurface(contribution)
    ? contribution.preferredSlot === "main"
    : contribution.defaultPane?.slot === "main";

  if (!occupiesMain) return;
  if (contribution.headerInset !== undefined) return;

  throw new Error(
    `conformanceGate: surface "${id}" occupies main but does not declare` +
      ` headerInset: "offset" | "under".` +
      ` Add headerInset to the surface contribution registration.`,
  );
}

/**
 * Assert that a SurfaceOpenInput carrying regionClaim:"exclusive" also carries
 * a valid RegionExit. Also rejects a "home" exit on a takeover-owned region
 * (companion surfaces are takeover-unsafe — they must use deactivate-view).
 *
 * Call this in materializeSurface / layout.openSurface before constructing the
 * SurfaceInstance so dynamic paths are covered even when types are widened.
 */
export function assertExclusiveInputHasExit(input: SurfaceOpenInput): void {
  if (input.regionClaim !== "exclusive") return;

  if (!input.exit) {
    throw new Error(
      `conformanceGate: exclusive regionClaim requires an exit on surface kind="${input.kind}"` +
        (input.extensionSurfaceId
          ? ` extensionSurfaceId="${input.extensionSurfaceId}"`
          : "") +
        `. Provide a RegionExit (e.g. { kind: "close-surface", surfaceId }) on the input.`,
    );
  }

  // A "home" exit inside a takeover-owned region is unsafe: it would open
  // the home surface while the takeover snapshot, slot locks, and active-view
  // marker stay live — leaving the workbench half-deactivated.
  if (input.exit.kind === "home" && input.companionOf) {
    throw new Error(
      `conformanceGate: home exit is takeover-unsafe on a companionOf surface kind="${input.kind}"` +
        ` extensionSurfaceId="${input.companionOf.extensionSurfaceId}".` +
        ` Use { kind: "deactivate-view", viewId } instead.`,
    );
  }
}

/**
 * Assert that a WorkbenchViewDefinition (takeover view) carries a view-level
 * exit on its composition. Extension views and first-party views both route
 * through registerWorkbenchView, so this single gate covers all registration
 * paths including host.views.register.
 */
export function assertWorkbenchViewHasExit(view: WorkbenchViewDefinition): void {
  if (!view.composition.exit) {
    throw new Error(
      `conformanceGate: exit is required on takeover view id="${view.id}" title="${view.title}".` +
        ` Add exit: { kind: "deactivate-view", viewId: "${view.id}" } to the composition.`,
    );
  }
}

/**
 * Rail nesting contract gate: a rail node's depth must be an integer within
 * [0, MAX_RAIL_DEPTH]. Fires at contract construction, like
 * assertSurfaceDeclaresHeaderInset fires at surface registration.
 */
export function assertRailDepthWithinBounds(depth: number): void {
  if (!Number.isInteger(depth) || depth < 0 || depth > MAX_RAIL_DEPTH) {
    throw new Error(
      `Rail depth must be an integer in [0, ${MAX_RAIL_DEPTH}]; got ${depth}.`,
    );
  }
}

/**
 * Window-placement gate: a surface may only be sent to a detached OS window if
 * it declared `detachable: true`. Fires at placement construction, mirroring
 * assertSurfaceDeclaresHeaderInset.
 */
export function assertSurfacePlacementAllowed(detachable: boolean): void {
  if (!detachable) {
    throw new Error(
      "Surface cannot open in a detached window: it did not declare `detachable: true`.",
    );
  }
}

/**
 * Assert that a region the RegionVacancy contract wants to COLLAPSE is actually
 * an optional region. The nav / side / dock rails (left / right / bottom) close
 * when vacated; only `main` (which always holds a chat) is essential and must
 * never collapse. Guards buildRegionVacancyContract's collapse arm.
 */
export function assertRegionVacancyCollapsible(regionId: RegionId): void {
  if (!isOptionalRegion(regionId)) {
    throw new Error(
      `RegionVacancy: region "${regionId}" is essential (non-optional) and must not collapse when vacated; only the optional right/bottom rails close.`,
    );
  }
}

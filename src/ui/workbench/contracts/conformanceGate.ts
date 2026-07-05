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
type NavDrivenOperation = "to" | "record" | "reconcile";
type NavExemptionReason =
  | "layout-bootstrap"
  | "marketplace-self-materialize"
  | "reducer-structural";
const NAV_BRAND: unique symbol = Symbol("NavProvenance");

type BrandedNavProvenance = { readonly [NAV_BRAND]: true };

export type NavProvenance =
  | { kind: "direct" }
  | ({ kind: "nav-driven"; op: NavDrivenOperation } & BrandedNavProvenance)
  | ({ kind: "exempt"; reason: NavExemptionReason } & BrandedNavProvenance);

export function markNavDriven(op: NavDrivenOperation): NavProvenance {
  return { kind: "nav-driven", op, [NAV_BRAND]: true };
}

export const EXEMPT_LAYOUT_BOOTSTRAP: NavProvenance = {
  kind: "exempt",
  reason: "layout-bootstrap",
  [NAV_BRAND]: true,
};

export const EXEMPT_MARKETPLACE_SELF_MATERIALIZE: NavProvenance = {
  kind: "exempt",
  reason: "marketplace-self-materialize",
  [NAV_BRAND]: true,
};

export const EXEMPT_REDUCER_STRUCTURAL: NavProvenance = {
  kind: "exempt",
  reason: "reducer-structural",
  [NAV_BRAND]: true,
};

function isExtensionSurface(
  c: MainSurfaceContribution,
): c is ExtensionSurfaceContribution {
  return "preferredSlot" in c;
}

export function assertNavProvenance(
  regionId: RegionId,
  provenance: NavProvenance,
): void {
  if (regionId !== "main") return;

  if (provenance.kind === "direct") {
    throw new Error(
      `conformanceGate: direct layout.openSurface for the main region bypassed navigation history.` +
        ` Route this write through NavigationProvider via navigation.to, navigation.record, or navigation.reconcile,` +
        ` or use one of the enumerated navigation-door exemptions.`,
    );
  }

  if (!Object.hasOwn(provenance, NAV_BRAND)) {
    throw new Error(
      `conformanceGate: ${provenance.kind} navigation provenance carries no brand;` +
        ` it was not minted by markNavDriven or the enumerated exemption constants.`,
    );
  }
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
 * Assert that app-header right-zone seats can only be declared by main-surface
 * contributions. Right-zone controls describe the active MAIN surface; a left,
 * right, or bottom contribution declaring one would be unreachable or would
 * smuggle controls into another surface's header.
 */
export function assertHeaderRightControlsMainSurface(
  contribution: MainSurfaceContribution,
): void {
  if (!contribution.HeaderRightControls) return;

  const id = contribution.id;
  const occupiesMain = isExtensionSurface(contribution)
    ? contribution.preferredSlot === "main"
    : contribution.defaultPane?.slot === "main";

  if (occupiesMain) return;

  throw new Error(
    `conformanceGate: surface "${id}" declares HeaderRightControls but does not occupy main.` +
      ` Move HeaderRightControls to a main-surface contribution or remove it.`,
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

// ---------------------------------------------------------------------------
// P1-6 uniqueness invariants (B5 + B6) — invariant #6 (single-renderer /
// single-source). Error contract is contract §6:
//   `[plugin-gate] <id>: <locus> <violation>. <EXACT FIX>.`
// A gate error that does not name the id, the locus, the violated invariant,
// AND the fix is itself a bug.
// ---------------------------------------------------------------------------

/**
 * B5 — within a plugin, contribution ids must be unique per plane (surfaces /
 * rail / commands / ...). A plugin that registers two contributions with the
 * same id in one install is ambiguous at resolution; throw at registration.
 *
 * Stateless: the caller (the per-plugin registry) performs the `.has(id)` check
 * and passes the result; the assert owns only the error contract.
 */
export function assertContributionIdUnique(
  pluginId: string,
  plane: string,
  contributionId: string,
  isDuplicate: boolean,
): void {
  if (!isDuplicate) return;
  throw new Error(
    `[plugin-gate] ${pluginId}: ${plane}.register(${JSON.stringify(contributionId)})` +
      ` duplicates an id already registered in this plugin.` +
      ` Contribution ids must be unique within a plugin` +
      ` — remove the earlier registration or use a distinct id.`,
  );
}

/**
 * B6 — a plugin's manifest namespace (the LAST dotted segment of its id) is the
 * global backend command namespace, so it must be globally unique. Throws when a
 * DIFFERENT plugin already owns the namespace. Same-id re-registration (HMR /
 * update) is allowed (`ownerId === pluginId`). Stateless: the caller owns the
 * namespace→owner map and passes the current owner (or undefined).
 */
export function assertPluginNamespaceUnique(
  pluginId: string,
  namespace: string,
  ownerId: string | undefined,
): void {
  if (ownerId === undefined || ownerId === pluginId) return;
  throw new Error(
    `[plugin-gate] ${pluginId}: manifest namespace ${JSON.stringify(namespace)}` +
      ` is already owned by plugin ${JSON.stringify(ownerId)}.` +
      ` The last id segment is the global backend namespace` +
      ` — choose a plugin id with a unique last segment.`,
  );
}

/**
 * P1-9 — new main-region plugin surfaces must come through the manifest-fed
 * path so headerInset / chrome / restore params resolve from the manifest. The
 * legacy bundled ids are grandfathered only until wave 2 ports them.
 */
export function assertPluginMainSurfaceManifestBacked(
  pluginId: string,
  surfaceId: string,
  isManifestBacked: boolean,
  isGrandfatheredLegacy: boolean,
): void {
  if (isManifestBacked || isGrandfatheredLegacy) return;
  throw new Error(
    `[plugin-gate] ${pluginId}: surfaces.register(${JSON.stringify(surfaceId)})` +
      ` declares a main-region surface outside the manifest-fed plugin path.` +
      ` Declare this surface in plugins/${pluginId}/lens-plugin.json` +
      ` contributes.surfaces with headerInset, or port the legacy builtin` +
      ` before registering new main surfaces.`,
  );
}

/**
 * P1-9 — command registry ids are globally visible. Host-level command ids must
 * be prefixed by the plugin id; manifest command ids stay bare in JSON and are
 * prefixed by the manifest bridge before entering this registry.
 */
export function assertPluginCommandIdNamespaced(
  pluginId: string,
  commandId: string,
): void {
  const prefix = `${pluginId}:`;
  if (commandId.startsWith(prefix)) return;
  throw new Error(
    `[plugin-gate] ${pluginId}: commands.register(${JSON.stringify(commandId)})` +
      ` is not plugin-namespaced.` +
      ` Prefix command ids with ${JSON.stringify(prefix)}` +
      ` or declare them in lens-plugin.json so the manifest bridge derives it.`,
  );
}

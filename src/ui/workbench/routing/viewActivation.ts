import { useEffect, useRef } from "react";
import {
  deserializeLayout,
  serializeLayout,
  setActiveViewSlotLocks,
  useLayoutMax,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { uiDebug } from "@/lib/uiLog";
import { useWindowPort } from "@/stores/workbench/windows";
import {
  createPaneInputForContribution,
  findWorkbenchPaneByContributionId,
  getWorkbenchView,
  paneInputsForViewComposition,
  paneContributionIdForPane,
  surfaceOpenInputForViewSeed,
  viewCompositionForView,
  type WorkbenchLayoutState,
  type WorkbenchSlotId,
  type WorkbenchViewComposition,
  type SurfaceOpenInput,
  type OptionalRegionId,
  type RegionId,
  type SurfaceSeed,
  viewSlotPoliciesForComposition,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";
import type { LayoutPort } from "@/ports";
import { regionHoldsExclusiveSurface } from "@/ui/workbench/protocol/layoutReducer";

// ---------------------------------------------------------------------------
// Workbench view activation — THE contract for full-workspace takeovers
// (settings today; any future view). Activating a view snapshots the
// workspace it displaces; deactivating restores it. The snapshot persists in
// localStorage so a reload while the view is open still restores correctly.
//
// View pane requests with slot "main" are routed through the SURFACE layer
// (main/right/bottom render tiled surfaces, not window panes); all other
// slots go through the window-pane store.
// ---------------------------------------------------------------------------

const ACTIVATE_VIEW_EVENT = "lens:activate-workbench-view";
const DEACTIVATE_VIEW_EVENT = "lens:deactivate-workbench-view";
/** Fired AFTER a view takeover is torn down, whatever triggered it. Feature
 * state keyed to a view's lifetime (e.g. per-session mode badges) listens
 * here instead of trusting its own exit affordance to be the only path out. */
export const WORKBENCH_VIEW_DEACTIVATED_EVENT =
  "lens:workbench-view-deactivated";
const VIEW_RESTORE_KEY = "lens.view-restore.v1";

// ---------------------------------------------------------------------------
// Augment-mode activation — opens surfaces additively, records ONLY newly-
// created ids (so deactivation closes exactly those, never pre-existing ones).
// ---------------------------------------------------------------------------

// Surfaces NEWLY CREATED by each active augment view, keyed by viewId, so
// deactivation closes exactly those and nothing the user already had open.
const augmentActivationRecord = new Map<string, string[]>();

/** A narrow view of LayoutPort so augment tests can supply a fake. */
export type AugmentLayout = Pick<
  LayoutPort,
  "state" | "openSurface" | "closeSurface" | "focusSurface"
>;

/** Of the ids returned by openSurface, return only those newly created
 * (not present in the pre-activation surface set). De-duplicated. */
export function newlyCreatedSurfaceIds(
  before: ReadonlySet<string>,
  returned: readonly string[],
): string[] {
  const out = new Set<string>();
  for (const id of returned) if (id && !before.has(id)) out.add(id);
  return [...out];
}

/** Throws if an augment surface seed is locked (would leak on teardown) OR
 * region-exclusive (would replace the region instead of adding to it). */
export function assertAugmentSurfaceAdditive(seed: SurfaceSeed): void {
  if (seed.closePolicy === "locked") {
    throw new Error(
      `Augment surface "${seed.surfaceId}" must be closeable, but declares closePolicy:"locked". ` +
        `Augment surfaces are torn down on deactivation; use takeover mode for locked surfaces.`,
    );
  }
  if (seed.regionClaim === "exclusive") {
    throw new Error(
      `Augment surface "${seed.surfaceId}" must be additive, but declares regionClaim:"exclusive". ` +
        `openSurface routes an exclusive input to replaceRegionSurface and replaces the whole region; ` +
        `that is a takeover, not an augment. Use takeover mode for exclusive surfaces.`,
    );
  }
}

/** Open augment surfaces additively; record only newly-created ids by viewId. */
export function applyAugmentActivation(
  layout: AugmentLayout,
  viewId: string,
  composition: WorkbenchViewComposition,
): void {
  // Idempotent re-entry: an already-active augment view's surfaces are already
  // open, so re-activation is a no-op. Do NOT close-then-reopen — closeSurface
  // uses the async commit path (does not advance stateRef), while the
  // synchronous re-open reads stateRef.current and would dedupe onto the
  // not-yet-closed surfaces. No-op keeps the record intact.
  if (augmentActivationRecord.has(viewId)) return;

  const seeds = activationSurfaceSeeds(composition);
  // Pre-scan EVERY seed before opening any — a later invalid seed must not
  // leave earlier surfaces half-opened.
  for (const seed of seeds) assertAugmentSurfaceAdditive(seed);

  const before = new Set(Object.keys(layout.state.surfaces));
  const openedBySeed = new Map<string, string>(); // seed.surfaceId → actual returned id
  for (const seed of seeds) {
    // Additivity also requires the target region not currently hold an exclusive
    // surface — openSurface replaces the whole region in that case
    // (layoutReducer.ts:724-734), clobbering the holder. Skip such a seed;
    // never destroy a pre-existing exclusive surface.
    const region = layout.state.regions[seed.regionAffinity];
    // A CLOSED optional region restores previousTree on reopen, so an exclusive
    // holder hiding there would reappear and be replaced. Check the effective
    // tree: the current one, or the one that will be restored.
    const effectiveTree = region.tree ?? region.previousTree ?? null;
    if (regionHoldsExclusiveSurface(layout.state.surfaces, effectiveTree)) {
      console.warn(
        `[augment] skipping "${seed.surfaceId}": region "${seed.regionAffinity}" holds (or will ` +
          `restore) an exclusive surface; opening would replace it.`,
      );
      continue;
    }
    const opened = layout.openSurface(surfaceOpenInputForViewSeed(seed));
    if (opened) openedBySeed.set(seed.surfaceId, opened);
  }
  augmentActivationRecord.set(
    viewId,
    newlyCreatedSurfaceIds(before, [...openedBySeed.values()]),
  );

  // Focus the ACTUAL returned id for the focus seed, not the seed id —
  // openSurface may dedupe/refocus and return a different id.
  if (composition.focusSurfaceId) {
    const focusId =
      openedBySeed.get(composition.focusSurfaceId) ?? composition.focusSurfaceId;
    layout.focusSurface(focusId);
  }
}

/** Close exactly the recorded surfaces for viewId; no-op if no record exists. */
export function applyAugmentDeactivation(layout: AugmentLayout, viewId: string): void {
  const recorded = augmentActivationRecord.get(viewId);
  if (recorded === undefined) return; // no record → safe no-op
  augmentActivationRecord.delete(viewId);
  for (const id of recorded) layout.closeSurface(id);
}

/** Dependencies injected into the augment handler branch so effects are testable. */
export type AugmentActivationDeps = {
  layout: AugmentLayout;
  setSlotLocks: (locks: ReturnType<typeof viewSlotPoliciesForComposition>) => void;
  applyRegionPolicies: (composition: WorkbenchViewComposition) => void;
};

/** Handler-branch wrapper for augment activation — sets slot locks, applies
 * region policies, opens+records surfaces, writes NO restore snapshot. */
export function activateAugmentView(
  deps: AugmentActivationDeps,
  viewId: string,
  view: WorkbenchViewDefinition,
  composition: WorkbenchViewComposition,
): void {
  deps.setSlotLocks(viewSlotPoliciesForComposition(view, composition));
  deps.applyRegionPolicies(composition);
  applyAugmentActivation(deps.layout, viewId, composition);
  // No writeRestoreSnapshot call — augment never persists a restore snapshot.
}

/** Handler-branch wrapper for augment deactivation — clears slot locks and
 * closes exactly the recorded (newly-created) surfaces. */
export function deactivateAugmentView(
  deps: { layout: AugmentLayout; clearSlotLocks: () => void },
  viewId: string,
): void {
  deps.clearSlotLocks();
  applyAugmentDeactivation(deps.layout, viewId);
}

/** The view id a reload would restore — i.e. the takeover active right now.
 * Null when no view takeover is up. */
export function activeWorkbenchViewIdFromSnapshot(): string | null {
  if (typeof window === "undefined") return null;
  return readRestoreSnapshot()?.viewId ?? null;
}

type ViewRestoreSnapshot = {
  viewId: string;
  layout: string;
  leftPaneContributions: string[];
};

export type WorkbenchViewActivationOptions = {
  params?: Record<string, unknown>;
};

function readRestoreSnapshot(): ViewRestoreSnapshot | null {
  try {
    const raw = window.localStorage.getItem(VIEW_RESTORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ViewRestoreSnapshot>;
    if (typeof parsed.viewId !== "string" || typeof parsed.layout !== "string") {
      return null;
    }
    return {
      viewId: parsed.viewId,
      layout: parsed.layout,
      leftPaneContributions: Array.isArray(parsed.leftPaneContributions)
        ? parsed.leftPaneContributions.filter(
            (id): id is string => typeof id === "string",
          )
        : [],
    };
  } catch {
    return null;
  }
}

function writeRestoreSnapshot(snapshot: ViewRestoreSnapshot | null): void {
  try {
    if (snapshot === null) window.localStorage.removeItem(VIEW_RESTORE_KEY);
    else window.localStorage.setItem(VIEW_RESTORE_KEY, JSON.stringify(snapshot));
  } catch {
    // persistence is best-effort; in-session restore still works via the
    // snapshot taken at activation time
  }
}

export function requestWorkbenchViewActivation(
  viewId: string,
  options: WorkbenchViewActivationOptions = {},
): void {
  window.dispatchEvent(
    new CustomEvent(ACTIVATE_VIEW_EVENT, {
      detail: { params: options.params ?? {}, viewId },
    }),
  );
}

export function requestWorkbenchViewDeactivation(viewId: string): void {
  window.dispatchEvent(
    new CustomEvent(DEACTIVATE_VIEW_EVENT, { detail: { viewId } }),
  );
}

export function useWorkbenchViewActivationEvents(): void {
  const windows = useWindowPort();
  const layoutMax = useLayoutMax();
  const layout = useLayoutPort();
  // Port identities change with every layout state update; the handlers read
  // through this ref so the window listeners register exactly once.
  const portsRef = useRef({ layout, layoutMax, windows });
  portsRef.current = { layout, layoutMax, windows };

  // Reload guard. Locks live in memory and activation only happens on user
  // action, so a reload while a takeover view is up would otherwise leave
  // activeLocks empty — enforceViewSlotLocks runs vacuously and the
  // per-session layout restore can reopen a locked-closed panel. The restore
  // snapshot only exists while a view is active, so its presence at mount
  // means we reloaded mid-takeover: re-establish the view's locks/policies.
  useEffect(() => {
    const snapshot = readRestoreSnapshot();
    if (!snapshot) return;
    const view = getWorkbenchView(snapshot.viewId);
    if (!view) {
      writeRestoreSnapshot(null);
      return;
    }
    // Trust, but verify: the marker can outlive the takeover (a crash, an
    // old session, a definition change). Only re-establish the view's locks
    // when its main surface is ACTUALLY still in the persisted layout —
    // otherwise discard the stale marker and repair the left rail it may
    // have torn down, instead of half-applying a takeover over a normal
    // workspace.
    const composition = viewCompositionForView(view);
    if (!viewMainSurfacePresent(composition, layout.state)) {
      uiDebug(
        "view-activation",
        `stale view marker "${snapshot.viewId}" (main does not hold the view) — discarding`,
      );
      writeRestoreSnapshot(null);
      setActiveViewSlotLocks({});
      if (windows.slots.left.length === 0) {
        const restoredInputs = (
          snapshot.leftPaneContributions.length
            ? snapshot.leftPaneContributions
            : ["projects"]
        )
          .map((contributionId) => createPaneInputForContribution(contributionId))
          .filter((input): input is NonNullable<typeof input> => input !== null)
          .map((input) => ({ ...input, focus: false, slot: "left" as const }));
        if (restoredInputs.length > 0) windows.openPanes(restoredInputs, []);
      }
      window.dispatchEvent(
        new CustomEvent(WORKBENCH_VIEW_DEACTIVATED_EVENT, {
          detail: { viewId: snapshot.viewId },
        }),
      );
      return;
    }
    uiDebug(
      "view-activation",
      `reload with view "${snapshot.viewId}" active — restoring slot locks`,
    );
    setActiveViewSlotLocks(viewSlotPoliciesForComposition(view, composition));
    applyRegionPolicies(composition, layoutMax);
    // Mount-only by design: the snapshot can only be present across a reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const handleActivateView = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const { layout, layoutMax, windows } = portsRef.current;
      const viewId = stringValue(event.detail?.viewId);
      if (!viewId) return;
      const view = getWorkbenchView(viewId);
      if (!view) return;
      const activationParams = recordValue(event.detail?.params);
      const composition = viewCompositionForView(view, activationParams);
      uiDebug("view-activation", `activating view "${viewId}"`);

      // Augment mode: additive open — no snapshot, no rail teardown.
      if (composition.mode === "augment") {
        activateAugmentView(
          {
            layout,
            setSlotLocks: setActiveViewSlotLocks,
            applyRegionPolicies: (c) => applyRegionPolicies(c, layoutMax),
          },
          viewId,
          view,
          composition,
        );
        return; // skip snapshot write and rail teardown entirely
      }
      // Takeover path continues below.

      // Snapshot the workspace being displaced — once. Re-activating a view
      // that's already up must not overwrite the real workspace snapshot.
      if (readRestoreSnapshot() === null) {
        uiDebug("view-activation", "workspace snapshot saved");
        writeRestoreSnapshot({
          viewId,
          layout: serializeLayout(layout.state),
          leftPaneContributions: windows.slots.left.map((pane) =>
            paneContributionIdForPane(pane),
          ),
        });
      }

      const paneIdsToClose = (view.closeContributionIds ?? [])
        .map((contributionId) =>
          findWorkbenchPaneByContributionId(windows, contributionId),
        )
        .filter((pane) => pane != null)
        .map((pane) => pane.id);
      // Locks go live BEFORE the policies run: from this point every layout
      // transition is held to the view's slot contract by the stores.
      setActiveViewSlotLocks(viewSlotPoliciesForComposition(view, composition));
      applyRegionPolicies(composition, layoutMax);

      const openedSurfaceIds = new Map<string, string>();
      for (const surface of activationSurfaceSeeds(composition)) {
        const opened = layout.openSurface(surfaceOpenInputForViewSeed(surface));
        if (opened) openedSurfaceIds.set(surface.surfaceId, opened);
      }
      const focusSurfaceId = composition.focusSurfaceId
        ? openedSurfaceIds.get(composition.focusSurfaceId) ??
          composition.focusSurfaceId
        : null;
      if (focusSurfaceId) layout.focusSurface(focusSurfaceId);

      const paneInputs = paneInputsForViewComposition(composition);
      // Tear down the left rail only when the view actually claims left
      // (its own left panes, or a locked-closed policy). A composed view
      // that leaves left alone keeps the rail — and keeps the active pane
      // valid, so nothing falls back to refocusing a chat into main.
      const viewClaimsLeft = compositionClaimsRegion(composition, "left");
      const leftPaneIds = viewClaimsLeft
        ? windows.slots.left.map((pane) => pane.id)
        : [];
      const paneIdsToCloseAll = [...paneIdsToClose, ...leftPaneIds];
      if (paneInputs.length > 0 || paneIdsToCloseAll.length > 0) {
        windows.openPanes(paneInputs, paneIdsToCloseAll);
      }
    };

    const handleDeactivateView = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const { layout, windows } = portsRef.current;
      const viewId = stringValue(event.detail?.viewId);
      if (!viewId) return;
      const view = getWorkbenchView(viewId);
      if (!view) return;
      const composition = viewCompositionForView(view);

      // Augment mode: close only the recorded (newly-created) surfaces; never
      // touch the restore snapshot — augment never wrote one.
      if (composition.mode === "augment") {
        deactivateAugmentView({ layout, clearSlotLocks: () => setActiveViewSlotLocks({}) }, viewId);
        window.dispatchEvent(
          new CustomEvent(WORKBENCH_VIEW_DEACTIVATED_EVENT, { detail: { viewId } }),
        );
        return;
      }
      // Takeover deactivation continues below.

      const snapshot = readRestoreSnapshot();
      uiDebug(
        "view-activation",
        `deactivating view "${viewId}" (snapshot ${snapshot ? "found" : "missing"})`,
      );
      writeRestoreSnapshot(null);
      setActiveViewSlotLocks({});

      const viewPanesToClose = windowPaneIdsForComposition(windows, composition);

      const restoredInputs = (snapshot?.leftPaneContributions ?? [])
        .map((contributionId) => createPaneInputForContribution(contributionId))
        .filter((input): input is NonNullable<typeof input> => input !== null)
        .map((input) => ({ ...input, focus: false, slot: "left" as const }));
      if (restoredInputs.length > 0) {
        windows.openPanes(restoredInputs, viewPanesToClose);
      } else {
        const projectsInput = createPaneInputForContribution("projects");
        if (projectsInput) {
          windows.openPanes(
            [{ ...projectsInput, focus: false, slot: "left" }],
            viewPanesToClose,
          );
        } else {
          windows.closePanes(viewPanesToClose);
        }
      }

      const deactivation = deactivationPlanForComposition(
        composition,
        snapshot?.layout,
      );
      if (deactivation.restoredLayout) {
        layout.restoreLayout(deactivation.restoredLayout);
      } else {
        const fallback = deactivation.fallback;
        layout.replaceRegionSurface("main", fallback.mainSurface);
        for (const region of fallback.closeRegions) layout.closeRegion(region);
      }
      window.dispatchEvent(
        new CustomEvent(WORKBENCH_VIEW_DEACTIVATED_EVENT, {
          detail: { viewId },
        }),
      );
    };

    window.addEventListener(ACTIVATE_VIEW_EVENT, handleActivateView);
    window.addEventListener(DEACTIVATE_VIEW_EVENT, handleDeactivateView);
    return () => {
      window.removeEventListener(ACTIVATE_VIEW_EVENT, handleActivateView);
      window.removeEventListener(DEACTIVATE_VIEW_EVENT, handleDeactivateView);
    };
  }, []);
}

/** Does the layout still hold the view composition's main surface? */
export function viewMainSurfacePresent(
  composition: WorkbenchViewComposition,
  state: WorkbenchLayoutState,
): boolean {
  const mainSurfaces = composition.surfaces.filter(
    (surface) => surface.regionAffinity === "main",
  );
  if (mainSurfaces.length === 0) return false;
  return Object.values(state.surfaces).some((surface) => {
    return mainSurfaces.some((seed) => surfaceMatchesSeed(surface, seed));
  });
}

export type ViewDeactivationFallback = {
  mainSurface: SurfaceOpenInput;
  closeRegions: OptionalRegionId[];
  restoreRails: RegionId[];
};

export type ViewDeactivationPlan =
  | {
      restoredLayout: WorkbenchLayoutState;
      fallback: null;
    }
  | {
      restoredLayout: null;
      fallback: ViewDeactivationFallback;
    };

export function deactivationPlanForComposition(
  composition: WorkbenchViewComposition,
  snapshotLayout?: string | null,
): ViewDeactivationPlan {
  const restoredLayout = snapshotLayout ? deserializeLayout(snapshotLayout) : null;
  if (restoredLayout) {
    return {
      restoredLayout,
      fallback: null,
    };
  }
  return {
    restoredLayout: null,
    fallback: deactivationFallbackForComposition(composition),
  };
}

export function deactivationFallbackForComposition(
  composition: WorkbenchViewComposition,
): ViewDeactivationFallback {
  return {
    mainSurface: mainFallbackSurface(composition),
    closeRegions: (["right", "bottom"] as const).filter((region) =>
      compositionClaimsRegion(composition, region),
    ),
    restoreRails: (["left"] as const).filter((region) =>
      compositionClaimsRegion(composition, region),
    ),
  };
}

function applyRegionPolicies(
  composition: WorkbenchViewComposition,
  layoutMax: ReturnType<typeof useLayoutMax>,
) {
  for (const [slot, region] of Object.entries(composition.regions) as Array<
    [WorkbenchSlotId, WorkbenchViewComposition["regions"][WorkbenchSlotId]]
  >) {
    if (!region?.mode) continue;
    // setSlotOpen drives the tiled region and mirrors the legacy boolean.
    if (region.mode === "open") layoutMax.setSlotOpen(slot, true);
    if (region.mode === "closed") layoutMax.setSlotOpen(slot, false);
  }
}

// Active-view slot locks now live in the store layer (where the layout
// stores ENFORCE them on every transition — see viewSlotLocks.ts). Chrome
// keeps importing the hook from here to hide controls for locked slots.
export { useWorkbenchViewSlotLocks } from "@/stores/workbench/layout";

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function recordValue(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function activationSurfaceSeeds(
  composition: WorkbenchViewComposition,
): SurfaceSeed[] {
  return composition.surfaces
    .filter((surface) => surface.regionAffinity !== "left")
    .sort((left, right) => activationOrder(left) - activationOrder(right));
}

function activationOrder(surface: SurfaceSeed): number {
  if (surface.regionAffinity === "main" && !surface.companionOf) return 0;
  if (surface.regionAffinity === "main") return 1;
  if (!surface.companionOf) return 2;
  return 3;
}

function compositionClaimsRegion(
  composition: WorkbenchViewComposition,
  regionId: RegionId,
): boolean {
  if (composition.rails[regionId]) return true;
  if (composition.regions[regionId]?.tenancy?.claimedBy) return true;
  return composition.surfaces.some(
    (surface) =>
      surface.regionAffinity === regionId &&
      surface.regionClaim === "exclusive",
  );
}

function windowPaneIdsForComposition(
  windows: ReturnType<typeof useWindowPort>,
  composition: WorkbenchViewComposition,
): string[] {
  const exactIds = new Set<string>();
  const contributionIds = new Set<string>();
  for (const rail of Object.values(composition.rails)) {
    if (!rail) continue;
    for (const pane of railPaneSeeds(rail.composition)) {
      exactIds.add(pane.paneId ?? pane.surfaceId);
      exactIds.add(pane.surfaceId);
      if (pane.contributionId) contributionIds.add(pane.contributionId);
    }
  }
  for (const surface of composition.surfaces) {
    if (surface.regionAffinity !== "left") continue;
    exactIds.add(surface.surfaceId);
    if (surface.contributionId) contributionIds.add(surface.contributionId);
  }
  return windows.slots.left
    .filter(
      (pane) =>
        exactIds.has(pane.id) ||
        (pane.surfaceId !== undefined && exactIds.has(pane.surfaceId)) ||
        contributionIds.has(paneContributionIdForPane(pane)),
    )
    .map((pane) => pane.id);
}

function railPaneSeeds(
  composition: NonNullable<
    WorkbenchViewComposition["rails"][RegionId]
  >["composition"],
) {
  if (composition.kind === "single") return [composition.pane];
  return composition.panes;
}

function surfaceMatchesSeed(
  surface: WorkbenchLayoutState["surfaces"][string],
  seed: SurfaceSeed,
): boolean {
  if (surface.id === seed.surfaceId) return true;
  if (
    seed.extensionId !== undefined &&
    seed.extensionSurfaceId !== undefined &&
    surface.extensionId === seed.extensionId &&
    surface.extensionSurfaceId === seed.extensionSurfaceId
  ) {
    return true;
  }
  return false;
}

function mainFallbackSurface(
  composition: WorkbenchViewComposition,
): SurfaceOpenInput {
  const tenant = composition.regions.main?.tenancy?.defaultTenant;
  if (tenant?.kind === "surface") return tenant.surface;
  return {
    kind: "chat",
    title: "New conversation",
    closePolicy: "locked",
    regionAffinity: "main",
  };
}

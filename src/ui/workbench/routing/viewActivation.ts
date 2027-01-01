import { useEffect, useRef } from "react";
import {
  deserializeLayout,
  getActiveViewSlotLocks,
  isSlotStateAllowed,
  serializeLayout,
  setActiveViewSlotLocks,
  useLayoutPort,
  type ViewSlotLocks,
} from "@/stores/workbench/layout";
import { uiDebug } from "@/lib/uiLog";
import {
  createPaneInputForContribution,
  getWorkbenchView,
  paneInputsForViewComposition,
  paneContributionIdForPane,
  surfaceOpenInputForViewSeed,
  viewCompositionForView,
  type WorkbenchLayoutState,
  type WorkbenchPane,
  type WorkbenchSlotId,
  type WorkbenchViewComposition,
  type SurfaceOpenInput,
  type OptionalRegionId,
  type RegionId,
  type SurfaceSeed,
  type WorkbenchSlots,
  viewSlotPoliciesForComposition,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";
import { surfaceOpenInputFromInstance, type SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import type { LayoutPort } from "@/ports";
import { regionHoldsExclusiveSurface } from "@/ui/workbench/protocol/layoutReducer";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import {
  currentWindowId,
  isPopoutWindowId,
  windowViewRestoreStorageKey,
} from "@/stores/workbench/windows/osWindows";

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

// ---------------------------------------------------------------------------
// Augment-mode activation — opens surfaces additively, records ONLY newly-
// created ids (so deactivation closes exactly those, never pre-existing ones).
// ---------------------------------------------------------------------------

type AugmentRecord = {
  /** Surface ids created fresh by this augment (not pre-existing) — closed on deactivation. */
  newlyCreatedIds: string[];
  /** Pre-augment snapshots of surfaces that were deduped onto (pre-existing and mutated by
   * refreshOpenedSurface) — RESTORED on deactivation to undo field mutations. */
  mutatedSurfaceSnapshots: Map<string, SurfaceInstance>;
  /** The slot-lock set in effect BEFORE this augment activated — restored on deactivation
   * so a coexisting takeover's locks are never clobbered or lost. */
  priorLocks: ViewSlotLocks;
};

// Per-viewId record of what this augment opened/mutated, so deactivation can reverse it exactly.
const augmentActivationRecord = new Map<string, AugmentRecord>();

/** A narrow view of LayoutPort so augment tests can supply a fake.
 * `restoreSurfaceSnapshot` writes a captured pre-augment SurfaceInstance back
 * into the layout, undoing any field mutations `refreshOpenedSurface` applied
 * when the augment deduped onto a pre-existing surface. */
export type AugmentLayout = Pick<
  LayoutPort,
  "state" | "openSurface" | "closeSurface" | "focusSurface"
> & {
  restoreSurfaceSnapshot: (id: string, snapshot: SurfaceInstance) => void;
};

/** Build an AugmentLayout adapter from a live LayoutPort.
 * `restoreSurfaceSnapshot` merges the captured snapshot back into the current
 * layout state without disturbing any other surfaces or regions — only the
 * single deduped surface's fields are reverted. */
function augmentLayoutFromPort(port: LayoutPort): AugmentLayout {
  return {
    get state() { return port.state; },
    openSurface: (input) => port.openSurface(input),
    closeSurface: (id) => port.closeSurface(id),
    focusSurface: (id) => port.focusSurface(id),
    restoreSurfaceSnapshot: (id, snapshot) => {
      port.restoreLayout({
        ...port.state,
        surfaces: { ...port.state.surfaces, [id]: snapshot },
      });
    },
  };
}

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

/** Open augment surfaces additively; record only newly-created ids by viewId.
 * For any surface that openSurface dedupes onto (pre-existing), capture its
 * pre-augment SurfaceInstance snapshot so deactivation can restore the fields
 * that refreshOpenedSurface overwrites (title, params, extensionId, etc.). */
export function applyAugmentActivation(
  layout: AugmentLayout,
  viewId: string,
  composition: WorkbenchViewComposition,
  priorLocks: ViewSlotLocks = {},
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

  // Snapshot of every pre-existing surface, captured BEFORE any openSurface
  // call so we hold the unmodified fields that refreshOpenedSurface may overwrite.
  const priorSurfaces = new Map<string, SurfaceInstance>(
    Object.entries(layout.state.surfaces) as Array<[string, SurfaceInstance]>,
  );
  const mutatedSurfaceSnapshots = new Map<string, SurfaceInstance>();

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
    const opened = layout.openSurface(surfaceOpenInputForNavDrivenViewSeed(seed));
    if (opened) openedBySeed.set(seed.surfaceId, opened);
  }

  const newIds = newlyCreatedSurfaceIds(before, [...openedBySeed.values()]);

  // For each returned id that was pre-existing (deduped onto), record its
  // pre-augment snapshot so deactivation can restore whatever refreshOpenedSurface
  // overwrote (title, params, extensionId, companionOf, etc.).
  for (const returnedId of openedBySeed.values()) {
    if (returnedId && before.has(returnedId)) {
      const snapshot = priorSurfaces.get(returnedId);
      if (snapshot) mutatedSurfaceSnapshots.set(returnedId, snapshot);
    }
  }

  augmentActivationRecord.set(viewId, {
    newlyCreatedIds: newIds,
    mutatedSurfaceSnapshots,
    priorLocks,
  });

  // Focus the ACTUAL returned id for the focus seed, not the seed id —
  // openSurface may dedupe/refocus and return a different id.
  if (composition.focusSurfaceId) {
    const focusId =
      openedBySeed.get(composition.focusSurfaceId) ?? composition.focusSurfaceId;
    layout.focusSurface(focusId);
  }
}

/** Close the newly-created surfaces for viewId and restore any surface fields
 * that were mutated when the augment deduped onto a pre-existing surface.
 * No-op if no activation record exists for this viewId. */
export function applyAugmentDeactivation(layout: AugmentLayout, viewId: string): void {
  const recorded = augmentActivationRecord.get(viewId);
  if (recorded === undefined) return; // no record → safe no-op
  augmentActivationRecord.delete(viewId);
  // Restore surfaces that were mutated by the dedup path (not closed — they pre-existed).
  for (const [id, snapshot] of recorded.mutatedSurfaceSnapshots) {
    layout.restoreSurfaceSnapshot(id, snapshot);
  }
  // Close only the surfaces that were freshly created (not the pre-existing ones).
  for (const id of recorded.newlyCreatedIds) layout.closeSurface(id);
}

function surfaceOpenInputForNavDrivenViewSeed(
  seed: Parameters<typeof surfaceOpenInputForViewSeed>[0],
) {
  const input = surfaceOpenInputForViewSeed(seed);
  return input.regionAffinity === "main"
    ? { ...input, navProvenance: markNavDriven("to") }
    : input;
}

/** Dependencies injected into the augment handler branch so effects are testable. */
export type AugmentActivationDeps = {
  layout: AugmentLayout;
  setSlotLocks: (locks: ReturnType<typeof viewSlotPoliciesForComposition>) => void;
  applyRegionPolicies: (composition: WorkbenchViewComposition) => void;
  /** Returns the current process-wide slot-lock set BEFORE this augment changes it,
   * so activation can capture it for restorative deactivation. */
  getSlotLocks: () => ViewSlotLocks;
};

/** Handler-branch wrapper for augment activation — applies region policies,
 * conditionally sets slot locks (only if the augment declares its own policy),
 * opens+records surfaces, writes NO restore snapshot.
 *
 * Lock handling is RESTORATIVE: captures the pre-augment lock set so
 * deactivation can restore it exactly. If the augment has no slot policy of its
 * own, the existing lock set is left untouched during activation. */
export function activateAugmentView(
  deps: AugmentActivationDeps,
  viewId: string,
  view: WorkbenchViewDefinition,
  composition: WorkbenchViewComposition,
): void {
  const priorLocks = deps.getSlotLocks();
  const augmentPolicy = viewSlotPoliciesForComposition(view, composition);
  // Only replace the active lock set when this augment actually declares slot
  // policies — an empty-policy augment must not clobber a takeover's locks.
  if (Object.keys(augmentPolicy).length > 0) {
    deps.setSlotLocks(augmentPolicy);
  }
  deps.applyRegionPolicies(composition);
  // Pass captured prior locks so deactivation can restore them.
  applyAugmentActivation(deps.layout, viewId, composition, priorLocks);
  // No writeRestoreSnapshot call — augment never persists a restore snapshot.
}

/** Handler-branch wrapper for augment deactivation — restores the pre-augment
 * slot-lock set (captured at activation) and closes/restores recorded surfaces.
 * Never blindly clears to {} — that would destroy a coexisting takeover's locks. */
export function deactivateAugmentView(
  deps: {
    layout: AugmentLayout;
    setSlotLocks: (locks: ViewSlotLocks) => void;
    getSlotLocks: () => ViewSlotLocks;
  },
  viewId: string,
): void {
  const record = augmentActivationRecord.get(viewId);
  // Restore the slot-lock set that was in effect before this augment activated.
  // Falls back to clearing (empty set) when there is no record (unknown prior state).
  const locksToRestore = record?.priorLocks ?? {};
  deps.setSlotLocks(locksToRestore);
  applyAugmentDeactivation(deps.layout, viewId);
}

/** The view id a reload would restore — i.e. the takeover active right now.
 * Null when no view takeover is up. */
export function activeWorkbenchViewIdFromSnapshot(windowId?: string): string | null {
  if (typeof window === "undefined") return null;
  const resolvedWindowId = windowId ?? currentWindowId();
  return readRestoreSnapshot(resolvedWindowId)?.viewId ?? null;
}

type ViewRestoreSnapshot = {
  viewId: string;
  layout: string;
  leftPaneContributions: string[];
};

export type WorkbenchViewActivationOptions = {
  params?: Record<string, unknown>;
};

// Session-local copy of each window's restore snapshot. localStorage only
// carries it across launches: a write can fail (quota, access denied) or a
// clear can leave an older takeover's snapshot behind, so once this session
// has recorded a value for a window it wins over whatever storage holds.
// Keying per window prevents pop-outs from reading or clearing another
// window's takeover snapshot.
const sessionRestoreSnapshots = new Map<string, ViewRestoreSnapshot | null>();

/** Tests only. */
export function resetViewRestoreSnapshotsForTests(): void {
  sessionRestoreSnapshots.clear();
}

function readRestoreSnapshot(windowId: string = currentWindowId()): ViewRestoreSnapshot | null {
  if (sessionRestoreSnapshots.has(windowId)) {
    return sessionRestoreSnapshots.get(windowId) ?? null;
  }
  try {
    const raw = window.localStorage.getItem(windowViewRestoreStorageKey(windowId));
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

function writeRestoreSnapshot(
  snapshot: ViewRestoreSnapshot | null,
  windowId: string = currentWindowId(),
): void {
  sessionRestoreSnapshots.set(windowId, snapshot);
  const key = windowViewRestoreStorageKey(windowId);
  try {
    if (snapshot === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(snapshot));
  } catch {
    // persistence is best-effort; in-session restore uses
    // sessionRestoreSnapshots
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
  const layout = useLayoutPort();
  // Port identity changes with every layout state update; the handlers read
  // through this ref so the window listeners register exactly once.
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // Reload guard. Locks live in memory and activation only happens on user
  // action, so a reload while a takeover view is up would otherwise leave
  // activeLocks empty — enforceViewSlotLocks runs vacuously and the
  // per-session layout restore can reopen a locked-closed panel. The restore
  // snapshot only exists while a view is active, so its presence at mount
  // means we reloaded mid-takeover: re-establish the view's locks/policies.
  useEffect(() => {
    const windowId = layout.windowId ?? currentWindowId();
    // Pop-outs never own full-workspace takeovers and must never clean up
    // markers, slot locks, or rail state belonging to another window.
    if (isPopoutWindowId(windowId)) return;
    const snapshot = readRestoreSnapshot(windowId);
    if (!snapshot) return;
    const view = getWorkbenchView(snapshot.viewId);
    if (!view) {
      writeRestoreSnapshot(null, windowId);
      // Settings was such a view before it became a tab: the tabs it had put aside come back.
      const aside = snapshot.viewId === "settings" ? deserializeLayout(snapshot.layout) : null;
      if (aside && Object.values(layout.state.surfaces).some((surface) => surface.kind === "settings" && surface.regionClaim === "exclusive")) {
        layout.restoreLayout(aside);
      }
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
      writeRestoreSnapshot(null, windowId);
      setActiveViewSlotLocks({});
      const leftPanes = layout.state.regions.left.leftPanes ?? [];
      if (leftPanes.length === 0) {
        const restoredInputs = (
          snapshot.leftPaneContributions.length
            ? snapshot.leftPaneContributions
            : ["projects"]
        )
          .map((contributionId) => createPaneInputForContribution(contributionId))
          .filter((input): input is NonNullable<typeof input> => input !== null)
          .map((input) => ({ ...input, focus: false, slot: "left" as const }));
        if (restoredInputs.length > 0) layout.openLeftRailPanes?.(restoredInputs, []);
      }
      window.dispatchEvent(
        new CustomEvent(WORKBENCH_VIEW_DEACTIVATED_EVENT, {
          detail: { viewId: snapshot.viewId },
        }),
      );
      return;
    }
    // Cache the verified boot snapshot in session memory so later storage
    // errors cannot lose it before the takeover exits.
    sessionRestoreSnapshots.set(windowId, snapshot);
    uiDebug(
      "view-activation",
      `reload with view "${snapshot.viewId}" active — restoring slot locks`,
    );
    setActiveViewSlotLocks(viewSlotPoliciesForComposition(view, composition));
    applyRegionPolicies(composition, layout);
    // Mount-only by design: the snapshot can only be present across a reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Something else was opened over the view, for example a chat from the search: that ends the view too. What it had
  // put aside comes back, and what was opened stands in front.
  const activating = useRef(false);
  useEffect(() => {
    if (activating.current) return;
    const windowId = layout.windowId ?? currentWindowId();
    if (isPopoutWindowId(windowId)) return;
    // Only a view that was up in this window since it started: a note left on disk may be older than the tabs of now.
    const snapshot = sessionRestoreSnapshots.get(windowId) ?? null;
    const view = snapshot && getWorkbenchView(snapshot.viewId);
    if (!snapshot || !view || viewMainSurfacePresent(viewCompositionForView(view), layout.state)) return;
    giveWorkspaceBack(layout, windowId, snapshot);
  }, [layout]);

  useEffect(() => {
    const handleActivateView = (event: Event) => {
      activating.current = true;
      try {
        activateView(event);
      } finally {
        activating.current = false;
      }
    };
    const activateView = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const layout = layoutRef.current;
      const readState = () => (layout.getState ? layout.getState() : layout.state);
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
            layout: augmentLayoutFromPort(layout),
            setSlotLocks: setActiveViewSlotLocks,
            applyRegionPolicies: (c) => applyRegionPolicies(c, layout),
            getSlotLocks: getActiveViewSlotLocks,
          },
          viewId,
          view,
          composition,
        );
        return; // skip snapshot write and rail teardown entirely
      }
      // Takeover path continues below.

      // Snapshot the workspace being displaced — once. Re-activating a view
      // that's already up must not overwrite the real workspace snapshot, while
      // switching directly between takeover views (e.g. Coding Mode -> Settings)
      // keeps the saved workspace and updates `viewId` to the active takeover view.
      const windowId = layout.windowId ?? currentWindowId();
      const currentState = readState();
      const currentLeftPanes = currentState.regions.left.leftPanes ?? [];
      const existingSnapshot = readRestoreSnapshot(windowId);
      if (existingSnapshot === null) {
        uiDebug("view-activation", "workspace snapshot saved");
        writeRestoreSnapshot(
          {
            viewId,
            layout: serializeLayout(currentState),
            leftPaneContributions: leftPaneContributionIdsForRestoreSnapshot(
              { left: currentLeftPanes },
              composition,
            ),
          },
          windowId,
        );
      } else if (existingSnapshot.viewId !== viewId) {
        uiDebug("view-activation", `switching takeover view "${existingSnapshot.viewId}" -> "${viewId}"`);
        writeRestoreSnapshot(
          {
            ...existingSnapshot,
            viewId,
          },
          windowId,
        );
      }

      const closeIds = new Set(view.closeContributionIds ?? []);
      const paneIdsToClose = currentLeftPanes
        .filter((pane) => closeIds.has(paneContributionIdForPane(pane)))
        .map((pane) => pane.id);
      // Locks go live BEFORE the policies run: from this point every layout
      // transition is held to the view's slot contract by the stores.
      setActiveViewSlotLocks(viewSlotPoliciesForComposition(view, composition));
      applyRegionPolicies(composition, layout);

      const openedSurfaceIds = new Map<string, string>();
      for (const surface of activationSurfaceSeeds(composition)) {
        const opened = layout.openSurface(
          surfaceOpenInputForNavDrivenViewSeed(surface),
        );
        if (opened) openedSurfaceIds.set(surface.surfaceId, opened);
      }
      const focusSurfaceId = composition.focusSurfaceId
        ? openedSurfaceIds.get(composition.focusSurfaceId) ??
          composition.focusSurfaceId
        : null;
      if (focusSurfaceId) layout.focusSurface(focusSurfaceId);

      const paneInputs = paneInputsForViewComposition(composition).filter(
        (input) => input.slot === "left",
      );
      // Tear down the left rail only when the view actually claims left
      // (its own left panes, or a locked-closed policy).
      const viewClaimsLeft = compositionClaimsRegion(composition, "left");
      const leftPaneIds = viewClaimsLeft
        ? (readState().regions.left.leftPanes ?? []).map((pane) => pane.id)
        : [];
      const paneIdsToCloseAll = [...paneIdsToClose, ...leftPaneIds];
      if (paneInputs.length > 0 || paneIdsToCloseAll.length > 0) {
        layout.openLeftRailPanes?.(paneInputs, paneIdsToCloseAll);
      }
    };

    const handleDeactivateView = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const layout = layoutRef.current;
      const readState = () => (layout.getState ? layout.getState() : layout.state);
      const viewId = stringValue(event.detail?.viewId);
      if (!viewId) return;
      const view = getWorkbenchView(viewId);
      if (!view) return;
      const composition = viewCompositionForView(view);

      // Augment mode: close only the recorded (newly-created) surfaces; never
      // touch the restore snapshot — augment never wrote one. Slot locks are
      // RESTORED to the pre-augment set (never cleared to {}).
      if (composition.mode === "augment") {
        deactivateAugmentView(
          {
            layout: augmentLayoutFromPort(layout),
            setSlotLocks: setActiveViewSlotLocks,
            getSlotLocks: getActiveViewSlotLocks,
          },
          viewId,
        );
        window.dispatchEvent(
          new CustomEvent(WORKBENCH_VIEW_DEACTIVATED_EVENT, { detail: { viewId } }),
        );
        return;
      }
      // Takeover deactivation continues below.
      const windowId = layout.windowId ?? currentWindowId();
      const snapshot = readRestoreSnapshot(windowId);
      uiDebug(
        "view-activation",
        `deactivating view "${viewId}" (snapshot ${snapshot ? "found" : "missing"})`,
      );
      writeRestoreSnapshot(null, windowId);
      setActiveViewSlotLocks({});

      const viewPanesToClose = leftPaneIdsForComposition(
        readState().regions.left.leftPanes ?? [],
        composition,
      );

      const deactivation = deactivationPlanForComposition(
        composition,
        snapshot?.layout,
      );
      if (deactivation.restoredLayout) {
        layout.restoreLayout(deactivation.restoredLayout);
        // Legacy pre-Step-5 restore snapshots carried leftPaneContributions
        // separately without regions.left.leftPanes: ensure the rail is populated.
        if ((deactivation.restoredLayout.regions.left.leftPanes ?? []).length === 0) {
          const restoredInputs = (
            snapshot?.leftPaneContributions.length
              ? snapshot.leftPaneContributions
              : ["projects"]
          )
            .map((contributionId) => createPaneInputForContribution(contributionId))
            .filter((input): input is NonNullable<typeof input> => input !== null)
            .map((input) => ({ ...input, focus: false, slot: "left" as const }));
          if (restoredInputs.length > 0) {
            layout.openLeftRailPanes?.(restoredInputs, viewPanesToClose);
          }
        }
      } else {
        const restoredInputs = (snapshot?.leftPaneContributions ?? [])
          .map((contributionId) => createPaneInputForContribution(contributionId))
          .filter((input): input is NonNullable<typeof input> => input !== null)
          .map((input) => ({ ...input, focus: false, slot: "left" as const }));
        if (restoredInputs.length > 0) {
          layout.openLeftRailPanes?.(restoredInputs, viewPanesToClose);
        } else {
          const projectsInput = createPaneInputForContribution("projects");
          if (projectsInput) {
            layout.openLeftRailPanes?.(
              [{ ...projectsInput, focus: false, slot: "left" }],
              viewPanesToClose,
            );
          } else {
            layout.closeLeftRailPanes?.(viewPanesToClose);
          }
        }
        const fallback = deactivation.fallback;
        layout.replaceRegionSurface("main", {
          ...fallback.mainSurface,
          navProvenance: markNavDriven("reconcile"),
        });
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

/** Brings back the tabs a view had put aside, with what is shown now in front of them. False when the note of them
 * cannot be read. */
function giveWorkspaceBack(layout: LayoutPort, windowId: string, snapshot: ViewRestoreSnapshot): boolean {
  const restored = deserializeLayout(snapshot.layout);
  if (!restored) return false;
  const shown = layout.state.surfaces[layout.state.regions.main.activeSurfaceId ?? ""];
  uiDebug("view-activation", `view "${snapshot.viewId}" was left by opening something else, workspace restored`);
  writeRestoreSnapshot(null, windowId);
  setActiveViewSlotLocks({});
  layout.restoreLayout(restored);
  // As a tab of its own: else it takes the place of the tab that was open before the view.
  if (shown) layout.openTab?.(surfaceOpenInputFromInstance(shown), { asTab: true });
  window.dispatchEvent(new CustomEvent(WORKBENCH_VIEW_DEACTIVATED_EVENT, { detail: { viewId: snapshot.viewId } }));
  return true;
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
  layout: ReturnType<typeof useLayoutPort>,
) {
  for (const [slot, region] of Object.entries(composition.regions) as Array<
    [WorkbenchSlotId, WorkbenchViewComposition["regions"][WorkbenchSlotId]]
  >) {
    if (!region?.mode || slot === "main") continue;
    if (!isSlotStateAllowed(slot, region.mode === "open")) continue;
    if (region.mode === "open") layout.restoreRegion(slot);
    if (region.mode === "closed") layout.closeRegion(slot);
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

function leftPaneIdsForComposition(
  leftPanes: readonly WorkbenchPane[],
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
  return leftPanes
    .filter(
      (pane) =>
        exactIds.has(pane.id) ||
        (pane.surfaceId !== undefined && exactIds.has(pane.surfaceId)) ||
        contributionIds.has(paneContributionIdForPane(pane)),
    )
    .map((pane) => pane.id);
}

export function leftPaneContributionIdsForRestoreSnapshot(
  slots: Pick<WorkbenchSlots, "left">,
  composition: WorkbenchViewComposition,
): string[] {
  const viewOwnedContributionIds =
    viewOwnedLeftPaneContributionIds(composition);
  return slots.left
    .map((pane) => paneContributionIdForPane(pane))
    .filter((contributionId) => !viewOwnedContributionIds.has(contributionId));
}

function viewOwnedLeftPaneContributionIds(
  composition: WorkbenchViewComposition,
): Set<string> {
  const ids = new Set<string>();
  for (const rail of Object.values(composition.rails)) {
    if (!rail) continue;
    for (const pane of railPaneSeeds(rail.composition)) {
      if (pane.contributionId) ids.add(pane.contributionId);
      if (pane.surfaceId) ids.add(pane.surfaceId);
      if (pane.paneId) ids.add(pane.paneId);
    }
  }
  for (const surface of composition.surfaces) {
    if (surface.regionAffinity !== "left") continue;
    if (surface.contributionId) ids.add(surface.contributionId);
    if (surface.surfaceId) ids.add(surface.surfaceId);
  }
  return ids;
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
    // Locked main chat is still detachable (mirrors into its own window).
    detachable: true,
  };
}

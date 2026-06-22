import type { WorkbenchPane, WorkbenchSlots } from "@/ui/workbench/protocol";

/** The owner a view-companion pane accompanies: an extension surface that, while
 * present in the main region, justifies the companion's place in a slot. */
export type CompanionOwner = {
  extensionId: string;
  ownerSurfaceId: string;
};

export type RailCompanionHealDeps = {
  /** The owner a pane declares via its surface's `companionOf`, or null when the
   * pane is not a view-companion (and is therefore always kept). */
  companionOwnerOf: (pane: WorkbenchPane) => CompanionOwner | null;
  /** Whether a companion's owner surface is present in the main region — the
   * sole condition under which the companion is a legitimate persisted pane. */
  ownerPresentInMain: (owner: CompanionOwner) => boolean;
};

/**
 * Window-store counterpart to the layout store's `enforceCompanionSurfaces`.
 *
 * A view-companion pane (its surface declares `companionOf`) is owned by the
 * view lifecycle: it is opened when its owner takes over the main region and is
 * meaningless without it. When one survives into window-store persistence with
 * its owner gone — a crash mid-takeover, a session switched out of a coding
 * view, a stale snapshot — it is STRANDED. A stranded companion in the left
 * slot evicts the Projects nav rail and traps the user with no way back.
 *
 * Drop every stranded companion (owner absent from main) from all slots; keep
 * free-standing panes and companions whose owner still holds main. Pure: the
 * registry and layout reads are injected via `deps`.
 */
export function dropStrandedRailCompanions(
  slots: WorkbenchSlots,
  deps: RailCompanionHealDeps,
): WorkbenchSlots {
  const keep = (pane: WorkbenchPane): boolean => {
    const owner = deps.companionOwnerOf(pane);
    if (!owner) return true;
    return deps.ownerPresentInMain(owner);
  };
  return {
    bottom: slots.bottom.filter(keep),
    left: slots.left.filter(keep),
    main: slots.main.filter(keep),
    right: slots.right.filter(keep),
  };
}

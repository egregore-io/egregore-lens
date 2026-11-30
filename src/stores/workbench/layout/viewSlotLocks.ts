import { useSyncExternalStore } from "react";
import {
  closeRegion as closeRegionOp,
  restoreRegion as restoreRegionOp,
  surfaceIdsInTree,
  type IdFactory,
  type OptionalRegionId,
  type TileNode,
  type WorkbenchLayoutState,
  type WorkbenchSlotId,
  type WorkbenchViewSlotPolicy,
} from "@/ui/workbench/protocol";
import { uiDebug, uiWarn } from "@/lib/uiLog";

// Active-view slot locks — the workspace-takeover contract (settings today).
// The state lives in the store layer so the layout stores can ENFORCE it:
// every tiled-layout transition passes through enforceViewSlotLocks, and the
// legacy boolean slot flags consult isSlotStateAllowed. No caller — header
// toggle, pane reveal, a surface opening with a right affinity, per-session
// layout restore, future code — can hold a locked-closed region open. Chrome
// additionally subscribes via useWorkbenchViewSlotLocks to hide the controls
// for locked slots; that part is cosmetic, the stores are the guarantee.

export type ViewSlotLocks = Partial<
  Record<WorkbenchSlotId, WorkbenchViewSlotPolicy>
>;

let activeLocks: ViewSlotLocks = {};
const listeners = new Set<() => void>();

export function setActiveViewSlotLocks(locks: ViewSlotLocks): void {
  activeLocks = locks;
  uiDebug(
    "slot-locks",
    Object.keys(locks).length > 0 ? "locks active" : "locks cleared",
    locks,
  );
  for (const listener of listeners) listener();
}

export function getActiveViewSlotLocks(): ViewSlotLocks {
  return activeLocks;
}

export function useWorkbenchViewSlotLocks(): ViewSlotLocks {
  return useSyncExternalStore(
    subscribe,
    () => activeLocks,
    () => activeLocks,
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const LOCKABLE_REGIONS: OptionalRegionId[] = ["left", "right", "bottom"];

/**
 * The invariant. Applied to every tiled-layout state transition: a region the
 * active view locked closed can never come back open, and a locked-open
 * region can never disappear — regardless of which operation produced the
 * state. Violations are corrected and logged with a warn so the offending
 * caller is identifiable from the preceding layout log line.
 */
export function enforceViewSlotLocks(
  state: WorkbenchLayoutState,
  ids: IdFactory,
): WorkbenchLayoutState {
  let next = state;
  for (const region of LOCKABLE_REGIONS) {
    const mode = activeLocks[region]?.mode;
    if (!mode || mode === "available") continue;
    const open = next.regions[region]?.mode === "open";
    if (mode === "locked-closed" && open) {
      uiWarn(
        "slot-locks",
        `region "${region}" came back open while locked-closed — forcing closed (see the preceding [lens:layout] line for the caller)`,
      );
      next = closeRegionOp(next, region);
    } else if (mode === "locked-open" && !open) {
      uiWarn(
        "slot-locks",
        `region "${region}" closed while locked-open — restoring`,
      );
      next = restoreRegionOp(next, region, ids);
    }
  }
  return next;
}

/** Guard for the legacy boolean slot flags and other imperative paths. */
export function isSlotStateAllowed(
  slot: WorkbenchSlotId,
  open: boolean,
): boolean {
  const mode = activeLocks[slot]?.mode;
  if (mode === "locked-closed" && open) {
    uiWarn(
      "slot-locks",
      `blocked opening slot "${slot}" — locked-closed by the active view`,
    );
    return false;
  }
  if (mode === "locked-open" && !open) {
    uiWarn(
      "slot-locks",
      `blocked closing slot "${slot}" — locked-open by the active view`,
    );
    return false;
  }
  return true;
}

/** True while an active view locks or exclusively claims the left rail (e.g. Settings, Coding Mode). */
export function isLeftRailToggleLocked(
  locks: ViewSlotLocks = activeLocks,
  layout?: {
    regions?: { left?: { tree?: TileNode | null } | null };
    surfaces?: Record<string, { regionClaim?: string } | undefined>;
  } | null,
): boolean {
  const mode = locks.left?.mode;
  if (mode === "locked-open" || mode === "locked-closed") return true;
  const leftTree = layout?.regions?.left?.tree;
  const surfaces = layout?.surfaces;
  if (!leftTree || !surfaces) return false;
  return surfaceIdsInTree(leftTree).some(
    (surfaceId) => surfaces[surfaceId]?.regionClaim === "exclusive",
  );
}

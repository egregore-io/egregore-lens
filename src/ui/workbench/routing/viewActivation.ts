import { useEffect, useSyncExternalStore } from "react";
import {
  deserializeLayout,
  serializeLayout,
  useLayoutMax,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { useWindowPort } from "@/stores/workbench/windows";
import {
  createPaneInputForContribution,
  createPaneInputForViewPane,
  findWorkbenchPaneByContributionId,
  getWorkbenchView,
  paneContributionIdForPane,
  type SurfaceKind,
  type WorkbenchSlotId,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";
import { SURFACE_TO_PANE_CONTRIBUTION } from "@/ui/workbench/surfaces/surfacePaneIds";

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
const VIEW_RESTORE_KEY = "lens.view-restore.v1";

type ViewRestoreSnapshot = {
  viewId: string;
  layout: string;
  leftPaneContributions: string[];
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

function surfaceKindForContribution(contributionId: string): SurfaceKind | null {
  for (const [kind, contribution] of Object.entries(
    SURFACE_TO_PANE_CONTRIBUTION,
  )) {
    if (contribution === contributionId) return kind as SurfaceKind;
  }
  return null;
}

export function requestWorkbenchViewActivation(viewId: string): void {
  window.dispatchEvent(
    new CustomEvent(ACTIVATE_VIEW_EVENT, { detail: { viewId } }),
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

  useEffect(() => {
    const handleActivateView = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const viewId = stringValue(event.detail?.viewId);
      if (!viewId) return;
      const view = getWorkbenchView(viewId);
      if (!view) return;

      // Snapshot the workspace being displaced — once. Re-activating a view
      // that's already up must not overwrite the real workspace snapshot.
      if (readRestoreSnapshot() === null) {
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
      applySlotPolicies(view, layoutMax, layout);
      setActiveViewSlotLocks(view.slots ?? {});

      // main/right/bottom are surface regions; route their pane requests
      // through the tiling layer.
      for (const request of view.panes) {
        if (request.slot !== "main") continue;
        const kind = surfaceKindForContribution(request.contributionId);
        if (!kind) continue;
        layout.replaceRegionSurface("main", {
          closePolicy: "close-leaf",
          kind,
          title: request.title ?? view.title,
        });
      }

      const paneInputs = view.panes
        .filter((request) => request.slot !== "main")
        .map(createPaneInputForViewPane)
        .filter((paneInput) => paneInput != null);
      const leftPaneIds = windows.slots.left.map((pane) => pane.id);
      windows.openPanes(paneInputs, [...paneIdsToClose, ...leftPaneIds]);
    };

    const handleDeactivateView = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const viewId = stringValue(event.detail?.viewId);
      if (!viewId) return;
      const view = getWorkbenchView(viewId);
      if (!view) return;

      const snapshot = readRestoreSnapshot();
      writeRestoreSnapshot(null);
      setActiveViewSlotLocks({});

      const viewPanesToClose = view.panes
        .map((request) =>
          findWorkbenchPaneByContributionId(windows, request.contributionId),
        )
        .filter((pane) => pane != null)
        .map((pane) => pane.id);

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

      const restoredLayout = snapshot ? deserializeLayout(snapshot.layout) : null;
      if (restoredLayout) {
        layout.restoreLayout(restoredLayout);
      } else {
        // No usable snapshot — fall back to a fresh chat rather than
        // leaving the view's surface up.
        layout.replaceRegionSurface("main", {
          kind: "chat",
          title: "New conversation",
        });
      }
    };

    window.addEventListener(ACTIVATE_VIEW_EVENT, handleActivateView);
    window.addEventListener(DEACTIVATE_VIEW_EVENT, handleDeactivateView);
    return () => {
      window.removeEventListener(ACTIVATE_VIEW_EVENT, handleActivateView);
      window.removeEventListener(DEACTIVATE_VIEW_EVENT, handleDeactivateView);
    };
  }, [layout, layoutMax, windows]);
}

function applySlotPolicies(
  view: WorkbenchViewDefinition,
  layoutMax: ReturnType<typeof useLayoutMax>,
  layout: ReturnType<typeof useLayoutPort>,
) {
  for (const [slot, policy] of Object.entries(view.slots ?? {}) as Array<
    [WorkbenchSlotId, NonNullable<WorkbenchViewDefinition["slots"]>[WorkbenchSlotId]]
  >) {
    if (!policy) continue;
    if (policy.mode === "locked-open") layoutMax.setSlotOpen(slot, true);
    if (policy.mode === "locked-closed") layoutMax.setSlotOpen(slot, false);
    // The legacy slot flags don't drive the tiled regions; close/restore
    // them too so a locked-closed panel actually disappears.
    if (slot === "right" || slot === "bottom") {
      if (policy.mode === "locked-closed") layout.closeRegion(slot);
      if (policy.mode === "locked-open") layout.restoreRegion(slot);
    }
  }
}

// ---------------------------------------------------------------------------
// Active-view slot locks. Chrome (the side toggle, side tabs, +) subscribes
// and hides/disables controls for slots the active view locks - otherwise a
// "locked-closed" panel is one header click away from violating the view.
// ---------------------------------------------------------------------------

type SlotLocks = NonNullable<WorkbenchViewDefinition["slots"]>;

let activeViewSlotLocks: SlotLocks = {};
const slotLockListeners = new Set<() => void>();

function setActiveViewSlotLocks(locks: SlotLocks): void {
  activeViewSlotLocks = locks;
  for (const listener of slotLockListeners) listener();
}

export function useWorkbenchViewSlotLocks(): SlotLocks {
  return useSyncExternalStore(
    (listener) => {
      slotLockListeners.add(listener);
      return () => slotLockListeners.delete(listener);
    },
    () => activeViewSlotLocks,
    () => activeViewSlotLocks,
  );
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

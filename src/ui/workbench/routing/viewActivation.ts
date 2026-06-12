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
  createPaneInputForViewPane,
  findWorkbenchPaneByContributionId,
  getWorkbenchView,
  paneContributionIdForPane,
  type WorkbenchSlotId,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";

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
    if (!view) return;
    uiDebug(
      "view-activation",
      `reload with view "${snapshot.viewId}" active — restoring slot locks`,
    );
    setActiveViewSlotLocks(view.slots ?? {});
    applySlotPolicies(view, layoutMax);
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
      uiDebug("view-activation", `activating view "${viewId}"`);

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
      setActiveViewSlotLocks(view.slots ?? {});
      applySlotPolicies(view, layoutMax);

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
      const { layout, windows } = portsRef.current;
      const viewId = stringValue(event.detail?.viewId);
      if (!viewId) return;
      const view = getWorkbenchView(viewId);
      if (!view) return;

      const snapshot = readRestoreSnapshot();
      uiDebug(
        "view-activation",
        `deactivating view "${viewId}" (snapshot ${snapshot ? "found" : "missing"})`,
      );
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
  }, []);
}

function applySlotPolicies(
  view: WorkbenchViewDefinition,
  layoutMax: ReturnType<typeof useLayoutMax>,
) {
  for (const [slot, policy] of Object.entries(view.slots ?? {}) as Array<
    [WorkbenchSlotId, NonNullable<WorkbenchViewDefinition["slots"]>[WorkbenchSlotId]]
  >) {
    if (!policy) continue;
    // setSlotOpen drives the tiled region and mirrors the legacy boolean.
    if (policy.mode === "locked-open") layoutMax.setSlotOpen(slot, true);
    if (policy.mode === "locked-closed") layoutMax.setSlotOpen(slot, false);
  }
}

// Active-view slot locks now live in the store layer (where the layout
// stores ENFORCE them on every transition — see viewSlotLocks.ts). Chrome
// keeps importing the hook from here to hide controls for locked slots.
export { useWorkbenchViewSlotLocks } from "@/stores/workbench/layout";

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

import { useEffect } from "react";
import { useLayoutMax } from "@/stores/workbench/layout";
import { useWindowPort } from "@/stores/workbench/windows";
import {
  createPaneInputForViewPane,
  findWorkbenchPaneByContributionId,
  getWorkbenchView,
  type WorkbenchSlotId,
  type WorkbenchViewDefinition,
} from "@/ui/workbench/protocol";

const ACTIVATE_VIEW_EVENT = "lens:activate-workbench-view";

export function requestWorkbenchViewActivation(viewId: string): void {
  window.dispatchEvent(
    new CustomEvent(ACTIVATE_VIEW_EVENT, { detail: { viewId } }),
  );
}

export function useWorkbenchViewActivationEvents(): void {
  const windows = useWindowPort();
  const layout = useLayoutMax();

  useEffect(() => {
    const handleActivateView = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const viewId = stringValue(event.detail?.viewId);
      if (!viewId) return;
      const view = getWorkbenchView(viewId);
      if (!view) return;

      const paneIdsToClose = (view.closeContributionIds ?? [])
        .map((contributionId) =>
          findWorkbenchPaneByContributionId(windows, contributionId),
        )
        .filter((pane) => pane != null)
        .map((pane) => pane.id);
      applySlotPolicies(view, layout);

      const paneInputs = view.panes
        .map(createPaneInputForViewPane)
        .filter((paneInput) => paneInput != null);
      windows.openPanes(paneInputs, paneIdsToClose);
    };

    window.addEventListener(ACTIVATE_VIEW_EVENT, handleActivateView);
    return () => {
      window.removeEventListener(ACTIVATE_VIEW_EVENT, handleActivateView);
    };
  }, [layout, windows]);
}

function applySlotPolicies(
  view: WorkbenchViewDefinition,
  layout: ReturnType<typeof useLayoutMax>,
) {
  for (const [slot, policy] of Object.entries(view.slots ?? {}) as Array<
    [WorkbenchSlotId, NonNullable<WorkbenchViewDefinition["slots"]>[WorkbenchSlotId]]
  >) {
    if (!policy) continue;
    if (policy.mode === "locked-open") layout.setSlotOpen(slot, true);
    if (policy.mode === "locked-closed") layout.setSlotOpen(slot, false);
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

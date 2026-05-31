import { useEffect } from "react";
import {
  createPaneInputFromContribution,
  getPaneContribution,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import { useLayoutMax } from "@/stores/workbench/layout";
import type { OpenPaneInput, WorkbenchPane, WorkbenchSlotId } from "@/ui/workbench/protocol";

const ACTIVATE_PANE_EVENT = "lens:activate-pane";

export type PaneActivationOptions = {
  fallback?: string;
  reveal?: boolean;
};

export function requestPaneActivation(
  paneId: string,
  options: PaneActivationOptions = {},
): void {
  window.dispatchEvent(
    new CustomEvent(ACTIVATE_PANE_EVENT, {
      detail: { paneId, ...options },
    }),
  );
}

export function usePaneActivationEvents(): void {
  const windows = useWindowPort();
  const layout = useLayoutMax();

  useEffect(() => {
    const handleActivatePane = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const paneId = stringValue(event.detail?.paneId);
      const fallback = stringValue(event.detail?.fallback);
      const targetId = paneId ?? fallback;
      if (!targetId) return;

      const pane =
        findPane(windows.slots, targetId) ??
        findPane(windows.slots, fallback ?? undefined) ??
        createPaneInput(targetId);
      if (!pane) return;

      const existingPaneId = "id" in pane ? pane.id : null;
      const activePaneId = existingPaneId ?? windows.openPane(pane);
      revealSlot(pane.slot, layout);
      windows.focusPane(activePaneId);
    };

    window.addEventListener(ACTIVATE_PANE_EVENT, handleActivatePane);
    return () => {
      window.removeEventListener(ACTIVATE_PANE_EVENT, handleActivatePane);
    };
  }, [layout, windows]);
}

function createPaneInput(paneId: string): OpenPaneInput | null {
  const contribution = getPaneContribution(paneId);
  if (!contribution) return null;
  return createPaneInputFromContribution(contribution);
}

function findPane(slots: Record<WorkbenchSlotId, WorkbenchPane[]>, paneId?: string) {
  if (!paneId) return null;
  return (
    Object.values(slots)
      .flat()
      .find(
        (pane) =>
          pane.id === paneId ||
          pane.componentId === paneId ||
          pane.surfaceId === paneId,
      ) ?? null
  );
}

function revealSlot(
  slot: WorkbenchSlotId,
  layout: ReturnType<typeof useLayoutMax>,
) {
  if (slot === "left" && !layout.railOpen) layout.toggleRail();
  if (slot === "right" && !layout.sideOpen) layout.toggleSide();
  if (slot === "bottom" && !layout.dockOpen) layout.toggleDock();
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

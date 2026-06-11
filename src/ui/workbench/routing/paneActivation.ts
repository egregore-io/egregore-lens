import { useEffect } from "react";
import {
  createPaneInputFromContribution,
  findWorkbenchPane,
  getPaneContribution,
  paneContributionIdForPane,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import { useLayoutMax } from "@/stores/workbench/layout";
import { uiDebug } from "@/lib/uiLog";
import type {
  OpenPaneInput,
  SlotChrome,
  WorkbenchPane,
  WorkbenchPaneState,
  WorkbenchSlotId,
  WindowBounds,
} from "@/ui/workbench/protocol";

const ACTIVATE_PANE_EVENT = "lens:activate-pane";

export type PaneActivationOptions = {
  fallback?: string;
  floating?: boolean;
  floatingBounds?: Partial<WindowBounds>;
  chrome?: SlotChrome;
  reveal?: boolean;
  slot?: WorkbenchSlotId;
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
        findPane(windows, targetId) ??
        findPane(windows, fallback ?? undefined) ??
        createPaneInput(targetId);
      if (!pane) return;

      const paneInput = applyActivationOptions(pane, event.detail);
      uiDebug(
        "pane-activation",
        `activate "${targetId}" slot=${paneInput.slot}${paneInput.floating ? " floating" : ""}`,
      );
      const existingPaneId = "id" in paneInput ? paneInput.id : null;
      if (existingPaneId && paneInput.floating) {
        windows.floatPane(existingPaneId, paneInput.floatingBounds);
        return;
      }
      const activePaneId = existingPaneId ?? windows.openPane(paneInput);
      if (!paneInput.floating) revealSlot(paneInput.slot, layout);
      windows.focusPane(activePaneId);
    };

    window.addEventListener(ACTIVATE_PANE_EVENT, handleActivatePane);
    return () => {
      window.removeEventListener(ACTIVATE_PANE_EVENT, handleActivatePane);
    };
  }, [layout, windows]);
}

function applyActivationOptions(
  pane: WorkbenchPane | OpenPaneInput,
  options: PaneActivationOptions,
): OpenPaneInput {
  return {
    ...pane,
    chrome: options.chrome ?? (options.floating ? "floating" : pane.chrome),
    floating: options.floating,
    floatingBounds: options.floatingBounds,
    slot: options.slot ?? pane.slot,
  };
}

function createPaneInput(paneId: string): OpenPaneInput | null {
  const contribution = getPaneContribution(paneId);
  if (!contribution) return null;
  return createPaneInputFromContribution(contribution);
}

function findPane(state: WorkbenchPaneState, paneId?: string) {
  if (!paneId) return null;
  return findWorkbenchPane(
    state,
    (pane) => pane.id === paneId || paneContributionIdForPane(pane) === paneId,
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

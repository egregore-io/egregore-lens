import { useEffect, useRef } from "react";
import {
  createPaneInputFromContribution,
  findWorkbenchPane,
  getPaneContribution,
  paneContributionIdForPane,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import { useLayoutMax, useLayoutPort } from "@/stores/workbench/layout";
import { uiDebug } from "@/lib/uiLog";
import type {
  OpenPaneInput,
  SlotChrome,
  SurfaceKind,
  WorkbenchPane,
  WorkbenchPaneState,
  WorkbenchSlotId,
  WindowBounds,
} from "@/ui/workbench/protocol";

const ACTIVATE_PANE_EVENT = "lens:activate-pane";
const SURFACE_PARAMS_UPDATE_EVENT = "lens:surface-params-update";

/** Merge params into a tiled surface from outside React (the surface->pane
 * bridge hands this to pane components as their `updateParams`). Handled by
 * usePaneActivationEvents, which routes it to the tiled layout store — the
 * single source of truth. */
export function requestSurfaceParamsUpdate(
  surfaceId: string,
  params: Record<string, unknown>,
): void {
  window.dispatchEvent(
    new CustomEvent(SURFACE_PARAMS_UPDATE_EVENT, {
      detail: { surfaceId, params },
    }),
  );
}

// Right/bottom render tiled SURFACES, not window panes — panes opened into
// windows.slots.right/bottom never appear. Contributions that have a surface
// counterpart route through the surface layer instead (openSurface reopens a
// closed region, dedupes by kind, and is slot-lock enforced). file_manager
// maps to the explorer surface: that's the component that consumes
// requestExplorerFileOpen and shows the touched file.
const CONTRIBUTION_SURFACE_ROUTES: Record<string, SurfaceKind> = {
  context_explorer: "context",
  explorer: "explorer",
  file_manager: "explorer",
  internal_notes: "events",
  aux_lane: "auxiliary",
  shell: "shell",
};

export function surfaceKindForActivatedPane(paneId: string): SurfaceKind | null {
  return CONTRIBUTION_SURFACE_ROUTES[paneId] ?? null;
}

export type PaneActivationOptions = {
  fallback?: string;
  floating?: boolean;
  floatingBounds?: Partial<WindowBounds>;
  chrome?: SlotChrome;
  /** Take over the target region instead of joining its tab stack. */
  exclusive?: boolean;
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
  const tiledLayout = useLayoutPort();
  // Port identities change with every layout state update; the handler reads
  // through this ref so the window listener registers exactly once.
  const portsRef = useRef({ layout, tiledLayout, windows });
  portsRef.current = { layout, tiledLayout, windows };

  useEffect(() => {
    const handleActivatePane = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const { layout, tiledLayout, windows } = portsRef.current;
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
      const surfaceKind = surfaceKindForActivatedPane(targetId);
      if (
        surfaceKind &&
        !paneInput.floating &&
        (paneInput.slot === "right" || paneInput.slot === "bottom")
      ) {
        const exclusive = Boolean(event.detail?.exclusive);
        uiDebug(
          "pane-activation",
          `activate "${targetId}" via surface ${surfaceKind} -> ${paneInput.slot}${exclusive ? " (exclusive)" : ""}`,
        );
        // `exclusive` rides the surface region-claim contract: the surface
        // owns the whole panel instead of joining the tab stack.
        tiledLayout.openSurface({
          kind: surfaceKind,
          placement: "tab",
          regionAffinity: paneInput.slot,
          ...(exclusive ? { regionClaim: "exclusive" as const } : {}),
          params:
            surfaceKind === "page" ? { contributionId: targetId } : undefined,
          title: paneInput.title,
        });
        return;
      }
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

    const handleSurfaceParamsUpdate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const { tiledLayout } = portsRef.current;
      const surfaceId = stringValue(event.detail?.surfaceId);
      const params = event.detail?.params;
      if (!surfaceId || !params || typeof params !== "object") return;
      tiledLayout.updateSurfaceParams(
        surfaceId,
        params as Record<string, unknown>,
      );
    };

    window.addEventListener(ACTIVATE_PANE_EVENT, handleActivatePane);
    window.addEventListener(SURFACE_PARAMS_UPDATE_EVENT, handleSurfaceParamsUpdate);
    return () => {
      window.removeEventListener(ACTIVATE_PANE_EVENT, handleActivatePane);
      window.removeEventListener(
        SURFACE_PARAMS_UPDATE_EVENT,
        handleSurfaceParamsUpdate,
      );
    };
  }, []);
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
  if (slot === "main") return;
  // Ensure-open (not toggle): setSlotOpen drives the tiled region, keeps the
  // boolean mirror fresh, and respects the active view's slot locks.
  layout.setSlotOpen(slot, true);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

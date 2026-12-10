import { useEffect, useRef } from "react";
import {
  createPaneInputFromContribution,
  getPaneContribution,
  paneContributionIdForPane,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol";
import { notifySurfaceOpenRequested, notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";
import { isSlotStateAllowed, useLayoutPort } from "@/stores/workbench/layout";
import { uiDebug } from "@/lib/uiLog";
import type {
  OpenPaneInput,
  SlotChrome,
  SurfaceKind,
  SurfaceUpdateOptions,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/ui/workbench/protocol";
import { FILES_SURFACE_ID, type WorkspaceFilesMode } from "@/ui/features/files/filesSurface";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import { MOCKUPS_SURFACE_ID } from "@/ui/features/mockups/mockupsSurface";
import { openWorkspaceFilesPane } from "./openWorkspaceFilesPane";
import { regionHasExclusiveOccupant } from "@/ui/workbench/protocol/surfaceCardinality";
import { findOpenTab } from "@/ui/workbench/protocol/layoutReducer";

const ACTIVATE_PANE_EVENT = "lens:activate-pane";
const SURFACE_PARAMS_UPDATE_EVENT = "lens:surface-params-update";

/** Merge params into a tiled surface from outside React (the surface->pane
 * bridge hands this to pane components as their `updateParams`). Handled by
 * usePaneActivationEvents, which routes it to the tiled layout store — the
 * single source of truth. */
export function requestSurfaceParamsUpdate(
  surfaceId: string,
  params: Record<string, unknown>,
  options?: SurfaceUpdateOptions,
): void {
  window.dispatchEvent(
    new CustomEvent(SURFACE_PARAMS_UPDATE_EVENT, {
      detail: { surfaceId, params, options },
    }),
  );
}

// Right/bottom render tiled SURFACES, not window panes — panes opened into
// windows.slots.right/bottom never appear. Contributions that have a surface
// counterpart route through the surface layer instead (openSurface reopens a
// closed region, dedupes by kind, and is slot-lock enforced). Files consumes
// requestExplorerFileOpen and shows the touched file.
const CONTRIBUTION_SURFACE_ROUTES: Record<string, SurfaceKind> = {
  context_explorer: "context",
  [FILES_SURFACE_ID]: "files",
  [BROWSER_SURFACE_ID]: "browser",
  [MOCKUPS_SURFACE_ID]: "mockups",
  internal_notes: "events",
  aux_lane: "auxiliary",
  shell: "shell",
};

export function surfaceKindForActivatedPane(paneId: string): SurfaceKind | null {
  return CONTRIBUTION_SURFACE_ROUTES[paneId] ?? null;
}

export type PaneActivationOptions = {
  fallback?: string;
  chrome?: SlotChrome;
  /** Take over the target region instead of joining its tab stack. */
  exclusive?: boolean;
  /** Focus an existing target-region surface without refreshing its bindings. */
  reveal?: boolean;
  /** Choose the Files pane's face, without replacing it or changing its bindings. */
  filesMode?: WorkspaceFilesMode;
  slot?: WorkbenchSlotId;
};

export function requestPaneActivation(
  paneId: string,
  options: PaneActivationOptions = {},
): string | undefined {
  const resolution: { surfaceId?: string } = {};
  window.dispatchEvent(
    new CustomEvent(ACTIVATE_PANE_EVENT, {
      detail: { paneId, ...options, __resolution: resolution },
    }),
  );
  return resolution.surfaceId;
}

export function usePaneActivationEvents(): void {
  const tiledLayout = useLayoutPort();
  // Port identity changes with every layout state update; the handler reads
  // through this ref so the window listener registers exactly once.
  const layoutRef = useRef(tiledLayout);
  layoutRef.current = tiledLayout;

  useEffect(() => {
    const handleActivatePane = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const tiledLayout = layoutRef.current;
      const paneId = stringValue(event.detail?.paneId);
      const fallback = stringValue(event.detail?.fallback);
      const targetId = paneId ?? fallback;
      if (!targetId) return;

      const leftPanes = tiledLayout.state.regions.left.leftPanes ?? [];
      const pane =
        findLeftPane(leftPanes, targetId) ??
        findLeftPane(leftPanes, fallback ?? undefined) ??
        createPaneInput(targetId);
      if (!pane) return;

      const resolveSurface = (id: string | undefined) => {
        if (
          id &&
          event.detail?.__resolution &&
          typeof event.detail.__resolution === "object"
        ) {
          (event.detail.__resolution as { surfaceId?: string }).surfaceId = id;
        }
      };

      const paneInput = applyActivationOptions(pane, event.detail);
      const surfaceKind = surfaceKindForActivatedPane(targetId);
      const explicitSlot =
        typeof event.detail?.slot === "string" && event.detail.slot.length > 0;
      const exclusive = Boolean(event.detail?.exclusive);
      if (surfaceKind === "files" && !exclusive) {
        const target = explicitSlot && (paneInput.slot === "right" || paneInput.slot === "bottom")
          ? paneInput.slot
          : undefined;
        const mode = event.detail?.filesMode;
        resolveSurface(openWorkspaceFilesPane(tiledLayout, {
          target,
          ...(mode === "browse" || mode === "edit" ? { mode } : {}),
          floatIfRightUnavailable: !explicitSlot,
        }));
        return;
      }
      // T-910: a browser with no seat asked for is a work-area tab: focused
      // where it already is, else opened in the bottom split (main-v3
      // placement, DEFAULT_PANE_TARGET.browser), created if absent.
      if (
        surfaceKind === "browser" &&
        !explicitSlot &&
        !exclusive &&
        tiledLayout.openTab &&
        !regionHasExclusiveOccupant(tiledLayout.state, "main")
      ) {
        if (tiledLayout.state.maximized) tiledLayout.restoreMaximizedSurface();
        // Revealing is visibility-only: the one Browser tab, wherever it is,
        // is focused without refreshing its bindings or pages.
        const existingBrowser =
          event.detail?.reveal === true
            ? findOpenTab(tiledLayout.state, { kind: "browser" })
            : null;
        if (existingBrowser) {
          if (existingBrowser.placement === "floating") {
            tiledLayout.focusFloatingSurface(existingBrowser.overlayId);
          } else {
            if (existingBrowser.regionId !== "main" && existingBrowser.regionId !== "left") {
              revealSlot(existingBrowser.regionId, tiledLayout);
            }
            tiledLayout.focusSurface(existingBrowser.surface.id);
          }
          notifySurfaceOpenRequested({ surfaceId: existingBrowser.surface.id });
          notifySurfaceRevealed(existingBrowser.surface.id);
          resolveSurface(existingBrowser.surface.id);
          return;
        }
        resolveSurface(
          tiledLayout.openTab({
            kind: "browser",
            ...(paneInput.title ? { title: paneInput.title } : {}),
          }) || undefined,
        );
        return;
      }
      if (
        surfaceKind &&
        (paneInput.slot === "right" || paneInput.slot === "bottom")
      ) {
        if (!isSlotStateAllowed(paneInput.slot, true)) {
          uiDebug(
            "pane-activation",
            `refused "${targetId}" into locked slot ${paneInput.slot}`,
          );
          return;
        }
        const targetRegion = tiledLayout.state.regions[paneInput.slot];
        uiDebug(
          "pane-activation",
          `activate "${targetId}" via surface ${surfaceKind} -> ${paneInput.slot}${exclusive ? " (exclusive)" : ""}`,
        );
        if (event.detail?.reveal === true && !exclusive) {
          const existingId = surfaceIdsInTree(
            targetRegion.tree ?? targetRegion.previousTree ?? null,
          ).find((id) => tiledLayout.state.surfaces[id]?.kind === surfaceKind);
          if (existingId) {
            // An admitted reveal must clear a conflicting maximized pane so the
            // target seat is actually visible, while leaving same-seat maximize intact.
            if (
              tiledLayout.state.maximized &&
              tiledLayout.state.maximized.surfaceId !== existingId
            ) {
              tiledLayout.restoreMaximizedSurface();
            }
            // Revealing is visibility-only: generic openSurface refreshes
            // per-open context bindings and can reset the Files tab state.
            revealSlot(paneInput.slot, tiledLayout);
            tiledLayout.focusSurface(existingId);
            notifySurfaceOpenRequested({ surfaceId: existingId });
            resolveSurface(existingId);
            return;
          }
        }
        // Admitted Files opens must not stay hidden behind a conflicting maximized pane.
        if (surfaceKind === "files" && tiledLayout.state.maximized) {
          tiledLayout.restoreMaximizedSurface();
        }
        // `exclusive` rides the surface region-claim contract: the surface
        // owns the whole panel instead of joining the tab stack.
        // Pin the surfaceId so the close-surface exit has a stable target.
        resolveSurface(
          tiledLayout.openSurface({
            kind: surfaceKind,
            placement: "tab",
            regionAffinity: paneInput.slot,
            ...(exclusive ? { regionClaim: "exclusive" as const } : {}),
            ...(exclusive
              ? {
                  surfaceId: targetId,
                  exit: { kind: "close-surface" as const, surfaceId: targetId },
                }
              : {}),
            params:
              surfaceKind === "page" ? { contributionId: targetId } : undefined,
            title: paneInput.title,
          }),
        );
        return;
      }
      uiDebug(
        "pane-activation",
        `activate "${targetId}" slot=${paneInput.slot}`,
      );
      revealSlot(paneInput.slot, tiledLayout);
      if (paneInput.slot === "left") {
        const existingLeft = findLeftPane(leftPanes, targetId);
        const activePaneId =
          existingLeft?.id ?? tiledLayout.openLeftRailPanes?.([paneInput])[0];
        if (activePaneId) tiledLayout.focusLeftRailPane?.(activePaneId);
      }
    };

    const handleSurfaceParamsUpdate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const tiledLayout = layoutRef.current;
      const surfaceId = stringValue(event.detail?.surfaceId);
      const params = event.detail?.params;
      const options = event.detail?.options;
      if (!surfaceId || !params || typeof params !== "object") return;
      tiledLayout.updateSurfaceParams(
        surfaceId,
        params as Record<string, unknown>,
        options && typeof options === "object"
          ? (options as SurfaceUpdateOptions)
          : undefined,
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
    chrome: options.chrome ?? pane.chrome,
    slot: options.slot ?? pane.slot,
  };
}

function createPaneInput(paneId: string): OpenPaneInput | null {
  const contribution = getPaneContribution(paneId);
  if (!contribution) return null;
  return createPaneInputFromContribution(contribution);
}

function findLeftPane(panes: readonly WorkbenchPane[], paneId?: string) {
  if (!paneId) return null;
  return (
    panes.find(
      (pane) => pane.id === paneId || paneContributionIdForPane(pane) === paneId,
    ) ?? null
  );
}

function revealSlot(
  slot: WorkbenchSlotId,
  tiledLayout: ReturnType<typeof useLayoutPort>,
) {
  if (slot === "main") return;
  if (!isSlotStateAllowed(slot, true)) return;
  tiledLayout.restoreRegion(slot);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

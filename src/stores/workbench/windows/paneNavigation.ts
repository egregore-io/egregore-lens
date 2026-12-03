import { useCallback, useMemo } from "react";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  getPaneContribution,
  paneContributionIdForPane,
  type OpenPaneInput,
  type PaneParams,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";
import { useLayoutPort } from "@/stores/workbench/layout";
import type { NavProvenance } from "@/ui/workbench/contracts/conformanceGate";

export type OpenPaneContributionOptions = {
  closable?: boolean;
  focus?: boolean;
  navProvenance?: NavProvenance;
  params?: PaneParams;
};

export type PaneNavigation = {
  activePane: WorkbenchPane | null;
  activePaneContributionId: string | null;
  closeActivePane: () => boolean;
  closeActivePaneIfContributionId: (
    contributionIds: readonly string[],
    fallbackContributionId?: string,
  ) => boolean;
  focusContributionPane: (contributionId: string) => void;
  openContributionPane: (
    contributionId: string,
    options?: OpenPaneContributionOptions,
  ) => string | null;
};

export function usePaneNavigation(): PaneNavigation {
  const layout = useLayoutPort();
  const leftPanes = layout.state.regions.left.leftPanes ?? [];
  const activeLeftPaneId = layout.state.regions.left.activeLeftPaneId ?? null;
  const activePane = useMemo(
    () =>
      leftPanes.find((pane) => pane.id === activeLeftPaneId) ??
      leftPanes[0] ??
      null,
    [activeLeftPaneId, leftPanes],
  );
  const activePaneContributionId = activePane
    ? paneContributionIdForPane(activePane)
    : null;

  const focusContributionPane = useCallback(
    (contributionId: string) => {
      layout.focusLeftRailPane?.(defaultPaneIdForContribution(contributionId));
    },
    [layout],
  );

  const closeActivePane = useCallback(() => {
    if (!activePane) return false;
    // Pinned panes (projects rail, explorer) are permanent chrome — ambient
    // evictions must never take them down.
    if (activePane.pinned) return false;
    layout.closeLeftRailPanes?.([activePane.id]);
    return true;
  }, [activePane, layout]);

  const closeActivePaneIfContributionId = useCallback(
    (contributionIds: readonly string[], fallbackContributionId?: string) => {
      if (
        activePane &&
        activePaneContributionId &&
        contributionIds.includes(activePaneContributionId)
      ) {
        layout.closeLeftRailPanes?.([activePane.id]);
        return true;
      }
      if (fallbackContributionId) focusContributionPane(fallbackContributionId);
      return false;
    },
    [activePane, activePaneContributionId, focusContributionPane, layout],
  );

  const openContributionPane = useCallback(
    (contributionId: string, options: OpenPaneContributionOptions = {}) => {
      const input = createPaneInputForContribution(contributionId);
      if (!input) return null;
      if (input.slot === "main") {
        const kind = surfaceKindForContribution(contributionId) ?? "page";
        const contrib = getPaneContribution(contributionId);
        const headerInset = contrib?.headerInset;
        const detachable = contrib?.detachable;
        layout.replaceRegionSurface("main", {
          closePolicy: "close-leaf",
          kind,
          ...(options.navProvenance !== undefined
            ? { navProvenance: options.navProvenance }
            : {}),
          title: input.title,
          ...(headerInset !== undefined ? { headerInset } : {}),
          ...(detachable !== undefined ? { detachable } : {}),
          ...(kind === "page"
            ? { params: { contributionId, ...options.params } }
            : {}),
        });
        return null;
      }
      const paneInput: OpenPaneInput = {
        ...input,
        closable: options.closable ?? input.closable,
        focus: options.focus ?? input.focus,
        params: {
          ...input.params,
          ...options.params,
        },
      };
      return layout.openLeftRailPanes?.([paneInput])[0] ?? null;
    },
    [layout],
  );

  return useMemo(
    () => ({
      activePane,
      activePaneContributionId,
      closeActivePane,
      closeActivePaneIfContributionId,
      focusContributionPane,
      openContributionPane,
    }),
    [
      activePane,
      activePaneContributionId,
      closeActivePane,
      closeActivePaneIfContributionId,
      focusContributionPane,
      openContributionPane,
    ],
  );
}

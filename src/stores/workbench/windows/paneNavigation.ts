import { useCallback, useMemo } from "react";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  findActiveWorkbenchPane,
  getPaneContribution,
  paneContributionIdForPane,
  type OpenPaneInput,
  type PaneParams,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useWindowPort } from "./windowStore";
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
  const windows = useWindowPort();
  const layout = useLayoutPort();
  const activePane = useMemo(
    () => findActiveWorkbenchPane(windows),
    [windows.activePaneId, windows.slots],
  );
  const activePaneContributionId = activePane
    ? paneContributionIdForPane(activePane)
    : null;

  const focusContributionPane = useCallback(
    (contributionId: string) => {
      windows.focusPane(defaultPaneIdForContribution(contributionId));
    },
    [windows],
  );

  const closeActivePane = useCallback(() => {
    if (!activePane) return false;
    // Pinned panes (projects rail, explorer) are permanent chrome — ambient
    // evictions (navigation's "close the active app-page pane") must never
    // take them down. Clicking a rail item makes the rail the ACTIVE pane, so
    // without this guard the very next navigation closed the projects rail.
    if (activePane.pinned) return false;
    windows.closePane(activePane.id);
    return true;
  }, [activePane, windows]);

  const closeActivePaneIfContributionId = useCallback(
    (contributionIds: readonly string[], fallbackContributionId?: string) => {
      if (
        activePane &&
        activePaneContributionId &&
        contributionIds.includes(activePaneContributionId)
      ) {
        windows.closePane(activePane.id);
        return true;
      }
      if (fallbackContributionId) focusContributionPane(fallbackContributionId);
      return false;
    },
    [activePane, activePaneContributionId, focusContributionPane, windows],
  );

  const openContributionPane = useCallback(
    (contributionId: string, options: OpenPaneContributionOptions = {}) => {
      const input = createPaneInputForContribution(contributionId);
      if (!input) return null;
      if (input.slot === "main") {
        // Main is a surface region — window panes there render nowhere.
        // Native-surface contributions open as their own kind; everything
        // else rides the generic "page" surface with its contribution id.
        const kind = surfaceKindForContribution(contributionId) ?? "page";
        // The contribution's declared header inset must ride the open so the
        // frame offsets the page below the header; without it every native app
        // page (settings, agents, profiles, scaffolds, extensions) renders
        // UNDER the header — the overlap the conformance gate exists to stop.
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
      return windows.openPane(paneInput);
    },
    [layout, windows],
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

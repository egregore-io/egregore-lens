import { useCallback, useMemo } from "react";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  findActiveWorkbenchPane,
  paneContributionIdForPane,
  type OpenPaneInput,
  type PaneParams,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "./windowStore";

export type OpenPaneContributionOptions = {
  closable?: boolean;
  focus?: boolean;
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
  const activePane = useMemo(
    () => findActiveWorkbenchPane(windows),
    [windows.activePaneId, windows.floatingPanes, windows.slots],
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
    [windows],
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

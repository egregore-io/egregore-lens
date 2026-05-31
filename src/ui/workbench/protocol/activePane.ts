import type { WorkbenchPane, WorkbenchSlots } from "./panes";
import { paneContributionIdForPane } from "./paneContributions";

export type WorkbenchPaneState = {
  activePaneId: string | null;
  floatingPanes: WorkbenchPane[];
  slots: WorkbenchSlots;
};

export function listWorkbenchPanes(state: WorkbenchPaneState): WorkbenchPane[] {
  return [...Object.values(state.slots).flat(), ...state.floatingPanes];
}

export function findWorkbenchPane(
  state: WorkbenchPaneState,
  predicate: (pane: WorkbenchPane) => boolean,
): WorkbenchPane | null {
  return listWorkbenchPanes(state).find(predicate) ?? null;
}

export function hasWorkbenchPane(
  state: WorkbenchPaneState,
  predicate: (pane: WorkbenchPane) => boolean,
): boolean {
  return listWorkbenchPanes(state).some(predicate);
}

export function findActiveWorkbenchPane(
  state: WorkbenchPaneState,
): WorkbenchPane | null {
  if (!state.activePaneId) return null;
  return findWorkbenchPane(state, (pane) => pane.id === state.activePaneId);
}

export function activePaneContributionIdForState(
  state: WorkbenchPaneState,
): string | null {
  const activePane = findActiveWorkbenchPane(state);
  return activePane ? paneContributionIdForPane(activePane) : null;
}

export function findWorkbenchPaneByContributionId(
  state: WorkbenchPaneState,
  contributionId: string,
): WorkbenchPane | null {
  return findWorkbenchPane(
    state,
    (pane) => paneContributionIdForPane(pane) === contributionId,
  );
}

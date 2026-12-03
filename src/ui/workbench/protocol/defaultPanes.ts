import {
  createPaneFromContribution,
  listPaneContributions,
  sortPaneContributionsByDefaultOrder,
} from "./paneContributions";
import { createEmptySlots, type WorkbenchPane, type WorkbenchSlots } from "./panes";

export function createDefaultWorkbenchSlots(): WorkbenchSlots {
  const slots = createEmptySlots();
  const contributions = listPaneContributions()
    .filter((contribution) => contribution.defaultPane?.open)
    .sort(sortPaneContributionsByDefaultOrder);

  for (const contribution of contributions) {
    const pane = createPaneFromContribution(contribution);
    if (pane) slots[pane.slot].push(pane);
  }

  return slots;
}

export function createDefaultLeftRailPanes(): WorkbenchPane[] {
  return createDefaultWorkbenchSlots().left;
}

export function isWorkbenchSlotsEmpty(slots: WorkbenchSlots): boolean {
  return (
    slots.left.length === 0 &&
    slots.main.length === 0 &&
    slots.right.length === 0 &&
    slots.bottom.length === 0
  );
}

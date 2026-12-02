// The board's columns (C37 "Columns") live in the core store, shared through
// the host with every surface that reads what a ticket's column means. These
// are the board's local names for them.
export {
  ACTION_COLUMN_COLOURS as COLUMN_COLOURS,
  ACTION_COLUMN_KIND_LABEL as COLUMN_KIND_LABEL,
  ACTION_COLUMN_KINDS as COLUMN_KINDS,
  actionColumnOf as columnOf,
  actionColumnsFor as columnsFor,
  countedActionItems,
  actionItemKind as itemKind,
  builtInActionColumns as builtInColumns,
  firstActionColumnOfKind as firstColumnOfKind,
  isActionItemDone as isDone,
  isActionItemDropped as isDropped,
  isActionItemOpen as isOpen,
  useActionColumns,
  useActionColumnsRevision,
  useActionColumnScopes,
  actionColumnsState as columnsState,
  knownActionItemKind as knownItemKind,
  __actionColumnsTest,
  actionColumnsVisit,
  BoardGestureRefused,
  NO_DONE_COLUMN,
  boardIntentCurrent,
  captureBoardIntent,
  dispatchBoardGesture,
  doneColumnOf,
  reportBoardGesture,
  type BoardIntent,
  type ActionColumn,
  type ActionColumnKind,
  type ActionColumnsAdmin,
  type ActionColumnsResult,
} from "@/ui/extensions/host";

import { countedActionItems as countedThroughStore } from "@/ui/extensions/host";

/**
 * The one counting rule for one ticket (rulings 3, C-114, C-116): false in
 * Ideas or in a column with "Count in metrics" off. It is the store's rule,
 * read through `countedActionItems`, the door every aggregate already uses.
 */
export function countsInMetrics(item: { id: string; parent_id?: string | null; status: string; egregoreProjectId?: string | null; idea?: boolean | null }): boolean {
  return countedThroughStore([{ ...item, parent_id: null }]).length === 1;
}

/** On the board (any view): everything not in Ideas. */
export function onBoard(item: { idea?: boolean | null }): boolean {
  return !item.idea;
}

export function itemScope(item: { egregoreProjectId?: string | null }): string {
  return item.egregoreProjectId || "";
}

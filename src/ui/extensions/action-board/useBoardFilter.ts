// The board's filtered tickets. Review and Done read each board's columns
// (C37): the boards these tickets are on are read, and the filter runs again
// when their columns land or change, so a cold filter never stays blank.
import { useMemo } from "react";
import { itemScope, useActionColumnScopes, useActionColumnsRevision } from "./actionBoardColumns";
import { filterActionItems, type ActionItem } from "./actionBoardModel";

type FilterOptions = Parameters<typeof filterActionItems>[1];

export function useFilteredActionItems(items: ActionItem[], options: FilterOptions): ActionItem[] {
  useActionColumnScopes(useMemo(() => [...new Set(items.map(itemScope))], [items]));
  const columnsRevision = useActionColumnsRevision();
  const { filter, routeProject, routeProjectId, search, track } = options;
  return useMemo(
    () => filterActionItems(items, { filter, routeProject, routeProjectId, search, track }),
    // The columns revision is a real input: filterActionItems reads kinds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, filter, routeProject, routeProjectId, search, track, columnsRevision],
  );
}

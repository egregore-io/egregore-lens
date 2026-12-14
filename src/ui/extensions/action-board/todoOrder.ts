import type { ActionItem } from "./actionBoardModel";

/** A rank is only comparable inside its project. On a mixed board, permute
 * that project's slots, leaving every other ticket where it was. */
export function orderTodos(rows: readonly ActionItem[]): ActionItem[] {
  const slots = new Map<string, number[]>();
  rows.forEach((row, index) => {
    if (row.status !== "todo" || row.idea || !row.egregoreProjectId) return;
    const group = slots.get(row.egregoreProjectId) ?? [];
    group.push(index);
    slots.set(row.egregoreProjectId, group);
  });
  const result = [...rows];
  for (const indexes of slots.values()) {
    const sorted = indexes.map(i => rows[i]!).sort((a, b) =>
      a.sortOrder == null ? (b.sortOrder == null ? 0 : 1) : b.sortOrder == null ? -1 : a.sortOrder - b.sortOrder);
    indexes.forEach((slot, i) => { result[slot] = sorted[i]!; });
  }
  return result;
}

export function projectTodos(rows: readonly ActionItem[], projectId: string) {
  return orderTodos(rows.filter(row => row.egregoreProjectId === projectId && row.status === "todo" && !row.idea));
}

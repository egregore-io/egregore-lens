import type { ReactNode } from "react";

/** The fields of a plain object one by one; everything else by itself. */
function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Object.getPrototypeOf(a) !== Object.prototype) return false;
  const [one, two] = [Object.entries(a), b as Record<string, unknown>];
  return one.length === Object.keys(two).length && one.every(([key, value]) => key in two && Object.is(value, two[key]));
}

/**
 * Remembers what was drawn for each page, and from what. A press on a tab or a rail tells the whole workbench;
 * a page for which nothing is new is given back as it is, and React leaves it alone.
 */
export function createDrawnPages() {
  const drawn = new Map<string, { from: readonly unknown[]; page: ReactNode }>();
  return {
    draw(id: string, from: readonly unknown[], make: () => ReactNode): ReactNode {
      const before = drawn.get(id);
      if (before && before.from.length === from.length && before.from.every((value, index) => same(value, from[index]))) return before.page;
      const page = make();
      drawn.set(id, { from, page });
      return page;
    },
    /** Pages that are closed are forgotten. */
    keepOnly(open: (id: string) => boolean) {
      for (const id of drawn.keys()) if (!open(id)) drawn.delete(id);
    },
  };
}

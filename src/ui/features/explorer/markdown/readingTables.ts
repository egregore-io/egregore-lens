import { createContext } from "react";
import { readTableWidths } from "@/stores/workbench/explorer";
import { tableNames } from "@/ui/features/editor/markdown/tableModel";

/** The widths the table on this line was pulled to while writing, or null. */
export type ReadingTables = (line: number) => readonly number[] | null;

/** Given by a pane whose tables look as they do when written in. */
export const ReadingTablesContext = createContext<ReadingTables | null>(null);

export function readingTables(path: string, text: string): ReadingTables {
  // Read when the first table is drawn, once for this text.
  let names: ReadonlyMap<number, string> | null = null;
  return (line) => {
    names ??= tableNames(text);
    const name = names.get(line);
    return name === undefined ? null : readTableWidths(path, name);
  };
}

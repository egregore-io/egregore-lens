import { useCallback, useMemo, useRef } from "react";
import { readTable, tableText, type DelimitedTable } from "./delimitedText";

/**
 * The table a text holds, or why it holds none. `text` is null for a file that is
 * no table. A text that came from a change here is not read again.
 */
export function useDelimitedTable(text: string | null, path: string) {
  const written = useRef<{ text: string; table: DelimitedTable } | null>(null);
  const read = useMemo(() => {
    if (text === null) return null;
    return written.current?.text === text ? written.current.table : readTable(text, path);
  }, [path, text]);
  /** The text of a changed table, for whoever keeps the text. */
  const change = useCallback((table: DelimitedTable) => {
    const next = tableText(table);
    written.current = { text: next, table };
    return next;
  }, []);
  return {
    table: read && !("problem" in read) ? read : null,
    problem: read && "problem" in read ? read.problem : null,
    change,
  };
}

import { useLayoutEffect, useRef } from "react";

type Rows = readonly { key: string }[];

/** A reconnect can first publish the retained rows, then an authoritative window.
 * An append (including a sliding tail), prepend or edit keeps its reading surface. */
export function useTranscriptPaintKey(
  id: string, source: string, connected: boolean, rows: Rows,
) {
  const committed = useRef({ id, source, rows, pending: false, revision: 0 });
  const last = committed.current;
  let revision = last.revision;
  let pending = last.pending || last.source !== source || !connected;
  if (last.id !== id || !rows.length) pending = false;
  else if (pending && connected && last.rows !== rows && last.rows.length) {
    const head = last.rows[0].key;
    const tail = last.rows[last.rows.length - 1].key;
    const start = rows[0].key;
    const end = rows[rows.length - 1].key;
    if (head !== start || tail !== end) {
      if (head !== start && tail !== end && !rows.some(row => row.key === tail || row.key === head)) {
        revision++;
      }
      pending = false;
    }
  }
  useLayoutEffect(() => {
    committed.current = { id, source, rows, pending, revision };
  });
  return id + "/" + revision;
}

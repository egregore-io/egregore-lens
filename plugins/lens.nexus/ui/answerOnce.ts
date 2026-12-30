// One answer is drawn once. The same words can come by several ways: from the record, from
// the live stream and again after a new connection, now and then under other ids. The ways
// are matched by their ids where they have them; this is for the moments they do not match.
import type { NexusConversationRow } from "./chatContract";

/** Shorter words can well be said twice in one turn. */
const LONG_ENOUGH = 80;
const words = (row: NexusConversationRow) =>
  !row.mine && !row.tool && !row.evidence && !row.channel && !row.systemLine ? row.body.trim() : "";
const saved = (row: NexusConversationRow) => row.rowSource === "pact";
const explicitOccurrence = (value: string | null | undefined) => {
  const occ = typeof value === "string" ? value.trim() : "";
  return occ && !occ.startsWith("nexus-occurrence:") ? occ : "";
};

/** Leaves out what is there already between two messages of the person: the same long words,
 * or their beginning while the rest is still coming. Two saved rows are two answers. */
export function answersOnce<Row extends NexusConversationRow>(rows: readonly Row[]): readonly Row[] {
  const out: Row[] = [];
  let since = 0;
  for (const row of rows) {
    if (row.mine) since = out.length + 1;
    const text = words(row);
    const at = text.length < LONG_ENOUGH ? -1 : out.findIndex((one, index) => {
      if (index < since || (saved(one) && saved(row))) return false;
      if (!saved(one) && !saved(row)) {
        const oneId = one.messageId?.trim() || "";
        const rowId = row.messageId?.trim() || "";
        if (oneId && rowId && oneId !== rowId) return false;
        const oneOcc = explicitOccurrence(one.occurrenceId);
        const rowOcc = explicitOccurrence(row.occurrenceId);
        if (oneOcc !== rowOcc) return false;
      }
      const other = words(one);
      return other.length >= LONG_ENOUGH && (other.startsWith(text) || text.startsWith(other));
    });
    if (at < 0) {
      out.push(row);
      continue;
    }
    const there = out[at]!;
    const [kept, left] = words(there).length > text.length || (words(there).length === text.length && !saved(row)) ? [there, row] : [row, there];
    out[at] = {
      ...kept,
      ...(kept.recordedTurnEnded || left.recordedTurnEnded ? { recordedTurnEnded: true } : {}),
      ...(kept.liveTurnEnded || left.liveTurnEnded ? { liveTurnEnded: true } : {}),
    };
  }
  return out.length === rows.length ? rows : out;
}

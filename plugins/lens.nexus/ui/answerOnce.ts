// One answer is drawn once. The same words can come by several ways: from the record, from
// the live stream and again after a new connection, now and then under other ids. The ways
// are matched by their ids where they have them; this is for the moments they do not match.
import { helperPartitionOf } from "./conversationOrder";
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

// A proxy recording can assign a fresh turn ID and omit the live item ID.
// Match only a unique pair of terminal replies with the same ordered Lens
// prompts. A bus notice can be present only on the live side.
function recordedShortReplies<Row extends NexusConversationRow>(rows: readonly Row[]): Set<Row> | undefined {
  if (!rows.some(r => r.liveTurnEnded && !saved(r) && r.body.length < LONG_ENOUGH)) return;
  const prompts = new Map<string, string[]>();
  const pairs = new Map<string, Row[]>();
  for (const row of rows) {
    const id = row.bridgeTurnId;
    if (!id || !row.sessionId) continue;
    if (!row.mine && !row.liveTurnEnded && !row.recordedTurnEnded) continue;
    const lane = [row.sessionId, row.bridgeAgentId, helperPartitionOf(row)];
    const turn = JSON.stringify([...lane, id]);
    if (row.mine && row.clientMessageId?.startsWith("lens:nexus:")) {
      const ids = prompts.get(turn) ?? [];
      ids.push(row.clientMessageId);
      prompts.set(turn, ids);
      continue;
    }
    if (saved(row)
      ? !id.startsWith("seen-turn-") || !row.recordedTurnEnded || !row.bridgeTurnComplete
      : row.rowSource !== "live" || !row.liveTurnEnded || !id.startsWith("turn_")) continue;
    // A finalized recording may omit a tool result before the reply. Keep
    // its gap marker and compare only the complete terminal text.
    if (row.bridgeTruncated || (!saved(row) && row.bridgeMissingPieceSeqs?.length) || row.turnFailed ||
        row.body.length >= LONG_ENOUGH || !words(row)) continue;
    const ids = prompts.get(turn);
    if (!ids || new Set(ids).size < 2) continue;
    const key = JSON.stringify([...lane, ids, row.body]);
    const group = pairs.get(key) ?? [];
    group.push(row);
    pairs.set(key, group);
  }
  const copies = new Set<Row>();
  for (const group of pairs.values()) {
    if (group.length === 2 && saved(group[0]!) !== saved(group[1]!)) {
      copies.add(saved(group[0]!) ? group[1]! : group[0]!);
    }
  }
  return copies;
}

/** Leaves out what is there already between two messages of the person: the same long words,
 * or their beginning while the rest is still coming. Two saved rows are two answers. */
export function answersOnce<Row extends NexusConversationRow>(rows: readonly Row[]): readonly Row[] {
  const out: Row[] = [];
  // The words of each row in `out`, so a long turn does not read them again for every row.
  const said: string[] = [];
  let since = 0;
  const copies = recordedShortReplies(rows);
  for (const row of rows) {
    if (copies?.has(row)) continue;
    if (row.mine) since = out.length + 1;
    const text = words(row);
    const same = (one: Row, other: string) => {
      if (other.length < LONG_ENOUGH || (saved(one) && saved(row))) return false;
      if (!saved(one) && !saved(row)) {
        const oneId = one.messageId?.trim() || "";
        const rowId = row.messageId?.trim() || "";
        if (oneId && rowId && oneId !== rowId) return false;
        const oneOcc = explicitOccurrence(one.occurrenceId);
        const rowOcc = explicitOccurrence(row.occurrenceId);
        if (oneOcc !== rowOcc) return false;
      }
      return other.startsWith(text) || text.startsWith(other);
    };
    let at = -1;
    if (text.length >= LONG_ENOUGH) {
      for (let index = since; index < out.length && at < 0; index += 1) {
        if (same(out[index]!, said[index]!)) at = index;
      }
    }
    if (at < 0) {
      out.push(row);
      said.push(text);
      continue;
    }
    const there = out[at]!;
    const thereSaid = said[at]!;
    const [kept, left] = thereSaid.length > text.length || (thereSaid.length === text.length && !saved(row)) ? [there, row] : [row, there];
    if (kept === row) said[at] = text;
    out[at] = {
      ...kept,
      ...(kept.recordedTurnEnded || left.recordedTurnEnded ? { recordedTurnEnded: true } : {}),
      ...(kept.liveTurnEnded || left.liveTurnEnded ? { liveTurnEnded: true } : {}),
    };
  }
  return out.length === rows.length ? rows : out;
}

const bare = new Map<string, string>();
function withoutSpaces(body: string): string {
  let text = bare.get(body);
  if (text === undefined) {
    if (bare.size > 2000) bare.clear();
    bare.set(body, text = body.replace(/\s+/g, ""));
  }
  return text;
}

/** An answer can be recorded twice: as the proxy saw it, and again from the program's own file, which
 * may join several texts into one. What the proxy has is drawn, and of the file only what it lacks.
 * Each text of the proxy stands for one copy, so words that were said twice stay twice. */
export function recordedOnce<Row extends NexusConversationRow>(rows: readonly Row[]): readonly Row[] {
  const copies = new Set<Row>();
  let seen = new Map<string, Row[]>();
  let filed = new Map<string, Row[]>();
  const compare = () => {
    for (const [lane, fromFile] of filed) {
      const starts = new Set<number>();
      let all = "";
      for (const row of seen.get(lane) ?? []) {
        starts.add(all.length);
        all += withoutSpaces(row.body);
      }
      if (!all) continue;
      starts.add(all.length);
      const taken: [number, number][] = [];
      for (const row of fromFile) {
        const text = withoutSpaces(row.body);
        for (let at = all.indexOf(text); at >= 0; at = all.indexOf(text, at + 1)) {
          const end = at + text.length;
          // A few words can stand inside another text by chance.
          if (text.length < LONG_ENOUGH && !(starts.has(at) && starts.has(end))) continue;
          if (taken.some(([from, to]) => at < to && end > from)) continue;
          taken.push([at, end]);
          copies.add(row);
          break;
        }
      }
    }
    seen = new Map();
    filed = new Map();
  };
  for (const row of rows) {
    if (row.mine) { compare(); continue; }
    const turn = row.bridgeTurnId;
    if (!turn || !saved(row) || !words(row)) continue;
    const side = turn.startsWith("seen-turn-") ? seen : turn.startsWith("turn_") ? filed : null;
    const lane = `${helperPartitionOf(row)} ${row.turnFailed ? "failed" : ""}`;
    side?.set(lane, [...(side.get(lane) ?? []), row]);
  }
  compare();
  return copies.size ? rows.filter((row) => !copies.has(row)) : rows;
}

// One lane can contain a live turn and a recorded turn with different IDs.
// Leave both turn tables intact. Only the input bubbles share an identity.
export function inputsOnce<Row extends NexusConversationRow>(rows: readonly Row[]): readonly Row[] {
  const owners = new Map<string, number>();
  const parent = new Map<number, number>();
  function root(index: number): number {
    let best = index;
    while (parent.has(best)) best = parent.get(best)!;
    if (best !== index) parent.set(index, best);
    return best;
  }
  const rank = (row: Row) => saved(row) || row.pactOrder || row.order?.kind === "pact" ? 3
    : row.rowSource === "live" ? 2 : row.outgoingStatus ? 0 : 1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (!row.mine || !row.sessionId || row.tool || row.channel || row.evidence || row.systemLine) continue;
    const pact = row.pactOrder ?? (row.order?.kind === "pact" ? row.order : undefined);
    const message = row.messageId?.trim();
    const client = row.clientMessageId?.trim() || (message?.startsWith("lens:nexus:") ? message : undefined);
    const bind = (kind: string, id: string) => {
      const key = JSON.stringify([row.sessionId, helperPartitionOf(row), kind, id]);
      const other = owners.get(key);
      if (other === undefined) { owners.set(key, i); return; }
      const a = root(other), b = root(i);
      if (a === b) return;
      if (rank(rows[a]!) >= rank(rows[b]!)) parent.set(b, a);
      else parent.set(a, b);
    };
    if (client) bind("client", client);
    if (message?.startsWith("pact_u_")) bind("record", message);
    if (pact?.fileIdentity) bind("position", JSON.stringify([pact.fileIdentity, pact.revision, pact.ordinal]));
  }
  if (!parent.size) return rows;
  // Preserve the client correlation even when only the live copy carried it.
  const clients = new Map<number, string>();
  for (const index of parent.keys()) {
    const client = rows[index]!.clientMessageId;
    if (client) clients.set(root(index), client);
  }
  const kept: Row[] = [];
  rows.forEach((row, index) => {
    if (parent.has(index)) return;
    const client = clients.get(index);
    kept.push(client && !row.clientMessageId ? { ...row, clientMessageId: client } : row);
  });
  return kept;
}

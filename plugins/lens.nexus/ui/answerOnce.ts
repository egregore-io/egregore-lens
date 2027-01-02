// One answer is drawn once. The same words can come by several ways: from the record, from
// the live stream and again after a new connection, now and then under other ids. The ways
// are matched by their ids where they have them; this is for the moments they do not match.
import { helperPartitionOf } from "./conversationOrder";
import type { NexusConversationRow } from "./chatContract";
import { unwrapPastedContent } from "./pastedContent";

/** Shorter words can well be said twice in one turn. */
export const LONG_ENOUGH = 80;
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

/** Leaves out what is there already after the same message of the person: the same long words,
 * or their beginning while the rest is still coming. Two saved rows are two answers.
 * A message that stands there twice is one message, so what follows each copy is compared. */
export function answersOnce<Row extends NexusConversationRow>(rows: readonly Row[]): readonly Row[] {
  const out: Row[] = [];
  // The words of each row in `out`, so a long turn does not read them again for every row.
  const said: string[] = [];
  // Where in `out` the long words after each message stand, by the place of that message.
  const after = new Map<number, number[]>();
  const inputs = copiedInputs(rows);
  let message = -1;
  const copies = recordedShortReplies(rows);
  for (const [index, row] of rows.entries()) {
    if (copies?.has(row)) continue;
    if (row.mine) message = inputs.get(index) ?? index;
    const text = words(row);
    const same = (one: Row, other: string) => {
      if (saved(one) && saved(row)) return false;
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
    const long = text.length >= LONG_ENOUGH;
    const at = (long ? after.get(message) : undefined)?.find((place) => same(out[place]!, said[place]!)) ?? -1;
    if (at < 0) {
      if (long) after.set(message, [...after.get(message) ?? [], out.length]);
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

/** Which texts of the program's file the proxy has too. Each text of the proxy stands for one copy. */
function copiesIn(filed: readonly string[], seen: readonly string[]): boolean[] {
  const plain = (body: string) => body.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "");
  const texts = seen.map(plain);
  /** Where a text of the proxy is used up already, as [from, to]. */
  const taken: [number, number][][] = texts.map(() => []);
  const isFree = (at: number, from: number, to: number) => taken[at]!.every(([a, b]) => to <= a || from >= b);

  /** The parts of the proxy's texts, from this place on, that make up exactly `text`. */
  const partsOf = (text: string, first: number, start: number): [number, number, number][] | null => {
    const parts: [number, number, number][] = [];
    let rest = text;
    for (let at = first, from = start; at < texts.length; at += 1, from = 0) {
      const tail = texts[at]!.slice(from);
      if (!tail) continue;
      const whole = rest.startsWith(tail);
      // It may end before the proxy's text does, at the end of a line.
      const ends = !whole && tail.startsWith(`${rest}\n`) && text.length >= LONG_ENOUGH;
      if (!whole && !ends) return null;
      const to = from + (whole ? tail.length : rest.length);
      if (!isFree(at, from, to)) return null;
      parts.push([at, from, to]);
      rest = whole ? rest.slice(tail.length) : "";
      if (!rest) return parts;
      // Where two texts of the proxy meet, the file may have a break or a space. What is indented stays so.
      const next = texts.slice(at + 1).find(Boolean);
      if (!next) return null;
      const gap = ["", " ", /^\n*/.exec(rest)![0]].find((one) =>
        rest.startsWith(one) && (rest.slice(one.length).startsWith(next) || next.startsWith(rest.slice(one.length))));
      if (gap === undefined) return null;
      rest = rest.slice(gap.length);
    }
    return null;
  };

  return filed.map((body) => {
    const text = plain(body);
    for (let at = 0; at < texts.length; at += 1) {
      const starts = [0];
      // It may begin later in the proxy's text, at the beginning of a line.
      if (text.length >= LONG_ENOUGH) {
        const line = text.slice(0, text.indexOf("\n") < 0 ? text.length : text.indexOf("\n"));
        for (let n = texts[at]!.indexOf(`\n${line}`); n >= 0; n = texts[at]!.indexOf(`\n${line}`, n + 1)) starts.push(n + 1);
      }
      for (const start of starts) {
        const parts = partsOf(text, at, start);
        if (!parts) continue;
        for (const [one, from, to] of parts) taken[one]!.push([from, to]);
        return true;
      }
    }
    return false;
  });
}

/** What was compared before. A chat is drawn many times while an answer comes, and its older answers stay as they are. */
const compared = new Map<string, Readonly<{ filed: readonly string[]; seen: readonly string[]; copies: readonly boolean[] }>>();

/** The proxy and the program's file may begin the same turn this far apart. */
const SAME_TURN_MS = 30_000;
/** The IDs Nexus gives a message it finds in the program's own file, when nothing ties it to the one that was sent. */
export const FOUND_IN_FILE = /^(?:claude|codex|agy)_user[:_]/;
/** The ID of a message of the person. Some copies carry the one of Lens only as their own. */
const clientIdOf = (row: NexusConversationRow) => {
  const message = row.messageId?.trim();
  return row.clientMessageId?.trim() || (message?.startsWith("lens:nexus:") ? message : "");
};
/** The same, but only when it was given at sending. */
const sendIdOf = (row: NexusConversationRow) => {
  const id = clientIdOf(row);
  return FOUND_IN_FILE.test(id) ? "" : id;
};
const sideOf = (row: NexusConversationRow) =>
  row.bridgeTurnId?.startsWith("seen-turn-") ? "seen" : row.bridgeTurnId?.startsWith("turn_") ? "filed" : null;

const sameTexts = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((text, at) => text === b[at]);

type SavedTurn = { id: string; lane: string; began: number; sent: string[]; asked: string[]; calls: string[]; said: string[] };

/** What was decided before about two turns, and from which contents. */
const decided = new Map<string, Readonly<{ from: readonly string[]; same: boolean }>>();

/** The proxy sees a question as it is, or on lines or between marks of its own in what the program wrapped around it. */
export function wraps(whole: string, question: string): boolean {
  for (let at = whole.indexOf(question); at >= 0; at = whole.indexOf(question, at + 1)) {
    const before = whole.slice(Math.max(0, at - 20), at).replace(/[ \t]+$/, "");
    const after = whole.slice(at + question.length, at + question.length + 20).replace(/^[ \t]+/, "");
    if ((at === 0 || /[>\n]$/.test(before)) && (!after || /^[<\n]/.test(after))) return true;
  }
  return false;
}

/** The messages a question brings from Nexus. Each copy writes what stands around them in its own way. */
export const broughtByNexus = (question: string) => [...question.matchAll(/<nexus (?:[^<>]*? )?id="([^"]+)"/g)].map((found) => found[1]!);

/** Whether two saved turns are one: the same question, or the same step or long answer. Two messages sent from Lens are two. */
function isSameTurn(filed: SavedTurn, seen: SavedTurn): boolean {
  const from = [filed, seen].flatMap((turn) => [turn.sent, turn.asked, turn.calls, turn.said].flatMap((part) => [String(part.length), ...part]));
  const key = `${filed.id} ${seen.id}`;
  const known = decided.get(key);
  if (known && sameTexts(known.from, from)) return known.same;
  const [asked, whole] = [filed, seen].map((turn) => turn.asked.join("\n").replace(/\r\n?/g, "\n").trim()) as [string, string];
  const long = (turn: SavedTurn) => turn.said.map((text) => text.trim()).filter((text) => text.length >= LONG_ENOUGH);
  const texts = new Set(long(seen));
  const otherSend = filed.sent.length > 0 && seen.sent.length > 0 && !filed.sent.some((id) => seen.sent.includes(id));
  const brought = new Set(broughtByNexus(whole));
  const same = !otherSend && ((asked !== "" && wraps(whole, asked)) || broughtByNexus(asked).some((id) => brought.has(id)) ||
    filed.calls.some((call) => seen.calls.includes(call)) || long(filed).some((text) => texts.has(text)));
  if (decided.size > 2000) decided.clear();
  decided.set(key, { from, same });
  return same;
}

/** Each saved turn of one side with its copy on the other, both ways. One turn has one copy, the nearest in time. */
function sameTurns(rows: readonly NexusConversationRow[]): Map<string, string> {
  const turns = { seen: new Map<string, SavedTurn>(), filed: new Map<string, SavedTurn>() };
  for (const row of rows) {
    const side = sideOf(row);
    if (!side || !saved(row)) continue;
    const id = row.bridgeTurnId!;
    let turn = turns[side].get(id);
    if (!turn) turns[side].set(id, turn = { id, lane: helperPartitionOf(row), began: row.when, sent: [], asked: [], calls: [], said: [] });
    turn.began = Math.min(turn.began, row.when);
    if (row.tool) turn.calls.push(row.tool.id);
    else if (!row.mine) turn.said.push(words(row));
    else {
      turn.asked.push(row.body);
      const sent = sendIdOf(row);
      if (sent) turn.sent.push(sent);
    }
  }
  const pairs = new Map<string, string>();
  const pair = (filed: SavedTurn, seen: SavedTurn) => pairs.set(filed.id, seen.id).set(seen.id, filed.id);
  const seenTurns = [...turns.seen.values()];
  // The ID of a sent message decides, however late its second copy comes.
  const bySend = new Map(seenTurns.flatMap((turn) => turn.sent.map((id) => [`${turn.lane} ${id}`, turn] as const)));
  for (const filed of turns.filed.values()) {
    const seen = filed.sent.map((id) => bySend.get(`${filed.lane} ${id}`)).find((turn) => turn && !pairs.has(turn.id));
    if (seen) pair(filed, seen);
  }
  for (const filed of turns.filed.values()) {
    if (pairs.has(filed.id)) continue;
    const away = (turn: SavedTurn) => Math.abs(turn.began - filed.began);
    const copy = seenTurns.filter((seen) => away(seen) <= SAME_TURN_MS && seen.lane === filed.lane && !pairs.has(seen.id))
      .sort((a, b) => away(a) - away(b)).find((seen) => isSameTurn(filed, seen));
    if (copy) pair(filed, copy);
  }
  return pairs;
}

/** An answer can be recorded twice: as the proxy saw it, and again from the program's own file, which
 * may join several texts into one. What the proxy has is drawn, and of the file only what it lacks.
 * Words that were said twice stay twice. A step is the same one when its call has the same ID.
 * The two copies of a turn are compared wherever they stand, all else between two messages of the person.
 * `all` are the rows with every copy of a question still there: a question tells which turns are one. */
export function recordedOnce<Row extends NexusConversationRow>(rows: readonly Row[], all: readonly Row[] = rows): readonly Row[] {
  const copies = new Set<Row>();
  type Group = { lanes: Map<string, { filed: Row[]; seen: Row[] }>; steps: Map<string, { filed?: Row; seen?: Row }> };
  const groups = new Map<string, Group>();
  const pairs = sameTurns(all);
  // A question the proxy saw in the paste envelope of the program, and that stands there without it as well.
  const plainQuestion = (row: Row) => unwrapPastedContent(row.body.includes("\r") ? row.body.replace(/\r\n?/g, "\n") : row.body).trim();
  const questions = new Map<string, { text: string; id: string }[]>();
  for (const row of rows) {
    if (!row.mine || !saved(row) || row.bridgeTruncated || sideOf(row) !== "filed" || !pairs.has(row.bridgeTurnId!)) continue;
    questions.set(row.bridgeTurnId!, [...questions.get(row.bridgeTurnId!) ?? [], { text: plainQuestion(row), id: sendIdOf(row) }]);
  }
  let stretch = 0;
  for (const row of rows) {
    if (row.mine) {
      stretch += 1;
      const filed = saved(row) && !row.bridgeTruncated && sideOf(row) === "seen" ? questions.get(pairs.get(row.bridgeTurnId!) ?? "") : undefined;
      const text = filed?.length ? plainQuestion(row) : "";
      const id = sendIdOf(row);
      const same = filed?.findIndex((one) => one.text === text && one.id === id) ?? -1;
      // Two messages that were sent are two, also with the same words.
      const at = same >= 0 ? same : filed?.findIndex((one) => one.text === text && !(one.id && id)) ?? -1;
      if (at >= 0 && text) {
        filed!.splice(at, 1);
        copies.add(row);
      }
      continue;
    }
    const side = sideOf(row);
    if (!side || !saved(row)) continue;
    const turn = row.bridgeTurnId!;
    const copy = pairs.get(turn);
    const name = copy ? (side === "filed" ? turn : copy) : `stretch ${stretch}`;
    let group = groups.get(name);
    if (!group) groups.set(name, group = { lanes: new Map(), steps: new Map() });
    if (row.tool) {
      const key = `${helperPartitionOf(row)} ${row.tool.id}`;
      group.steps.set(key, { ...group.steps.get(key), [side]: row });
      continue;
    }
    // Of a shortened row nobody knows the rest.
    const thought = row.channel === "reasoning" && row.body.trim();
    if (row.bridgeTruncated || !(thought || words(row))) continue;
    const key = `${helperPartitionOf(row)} ${row.channel ?? ""} ${row.turnFailed ? "failed" : ""}`;
    let lane = group.lanes.get(key);
    if (!lane) group.lanes.set(key, lane = { filed: [], seen: [] });
    lane[side].push(row);
  }
  for (const { lanes, steps } of groups.values()) {
    for (const { filed, seen } of steps.values()) {
      if (filed && seen) copies.add(filed.tool!.result && !seen.tool!.result ? seen : filed);
    }
    for (const lane of lanes.values()) {
      if (!lane.filed.length || !lane.seen.length) continue;
      const filed = lane.filed.map((row) => row.body);
      const seen = lane.seen.map((row) => row.body);
      let known = compared.get(filed[0]!);
      if (!known || !sameTexts(known.filed, filed) || !sameTexts(known.seen, seen)) {
        if (compared.size > 1000) compared.clear();
        compared.set(filed[0]!, known = { filed, seen, copies: copiesIn(filed, seen) });
      }
      lane.filed.forEach((row, at) => { if (known.copies[at]) copies.add(row); });
    }
  }
  return copies.size ? rows.filter((row) => !copies.has(row)) : rows;
}

/** The place of each copy of a message, with the place of the one that is drawn. */
function copiedInputs(rows: readonly NexusConversationRow[]): ReadonlyMap<number, number> {
  const owners = new Map<string, number>();
  const parent = new Map<number, number>();
  function root(index: number): number {
    let best = index;
    while (parent.has(best)) best = parent.get(best)!;
    if (best !== index) parent.set(index, best);
    return best;
  }
  const sent = new Map<string, number[]>();
  const found: number[] = [];
  const rank = (row: NexusConversationRow) => saved(row) || row.pactOrder || row.order?.kind === "pact" ? 3
    : row.rowSource === "live" ? 2 : row.outgoingStatus ? 0 : 1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (!row.mine || !row.sessionId || row.tool || row.channel || row.evidence || row.systemLine) continue;
    const pact = row.pactOrder ?? (row.order?.kind === "pact" ? row.order : undefined);
    const message = row.messageId?.trim();
    const client = clientIdOf(row);
    const bind = (kind: string, id: string) => {
      const key = JSON.stringify([row.sessionId, helperPartitionOf(row), kind, id]);
      const other = owners.get(key);
      if (other === undefined) { owners.set(key, i); return; }
      const a = root(other), b = root(i);
      if (a === b) return;
      if (rank(rows[a]!) >= rank(rows[b]!)) parent.set(b, a);
      else parent.set(a, b);
    };
    const words = JSON.stringify([row.sessionId, helperPartitionOf(row), row.body.trim()]);
    if (client && FOUND_IN_FILE.test(client)) found.push(i);
    else if (client?.startsWith("lens:nexus:")) sent.set(words, [...sent.get(words) ?? [], i]);
    if (client) bind("client", client);
    if (message?.startsWith("pact_u_")) bind("record", message);
    if (pact?.fileIdentity) bind("position", JSON.stringify([pact.fileIdentity, pact.revision, pact.ordinal]));
  }
  const copied = new Set<number>();
  for (const index of found) {
    const row = rows[index]!;
    if (parent.has(index) || !row.body.trim()) continue;
    const away = (other: number) => Math.abs(rows[other]!.when - row.when);
    const original = (sent.get(JSON.stringify([row.sessionId, helperPartitionOf(row), row.body.trim()])) ?? [])
      .map(root).filter((other) => other !== index && !copied.has(other) && away(other) <= SAME_TURN_MS).sort((a, b) => away(a) - away(b))[0];
    if (original === undefined) continue;
    copied.add(original);
    parent.set(index, original);
  }
  return new Map([...parent.keys()].map((index) => [index, root(index)]));
}

// One lane can contain a live turn and a recorded turn with different IDs.
// Leave both turn tables intact. Only the input bubbles share an identity.
export function inputsOnce<Row extends NexusConversationRow>(rows: readonly Row[]): readonly Row[] {
  const copied = copiedInputs(rows);
  if (!copied.size) return rows;
  // Preserve the client correlation even when only the live copy carried it.
  const clients = new Map<number, string>();
  for (const [index, drawn] of copied) {
    const client = rows[index]!.clientMessageId;
    if (client) clients.set(drawn, client);
  }
  const kept: Row[] = [];
  rows.forEach((row, index) => {
    if (copied.has(index)) return;
    const client = clients.get(index);
    kept.push(client && !row.clientMessageId ? { ...row, clientMessageId: client } : row);
  });
  return kept;
}

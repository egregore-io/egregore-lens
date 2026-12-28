// How a conversation is arranged for a version of the chat. Every row has one act:
// what it is to a reader, whichever program wrote it. A version decides from the acts
// which rows stand by themselves and which are told as one line of work.
import type { ChatMessage, ChatStreamRow } from "@/lib/types";
import { chatEventsOf, registeredRowAct } from "../rendering/chatRenderRegistry";
import type { CodexTurn, CodexTurnItem } from "../history/types";

export type RowAct = "typed" | "said" | "thought" | "did" | "event" | "noted" | "silent";

export function rowAct(row: ChatStreamRow): RowAct {
  if (row.kind === "tool_call_group") return "did";
  if (chatEventsOf(row)) return "event";
  if (row.kind !== "message") return "noted";
  const kind = row.renderKind;
  if (kind === "provider_reasoning" || kind === "provider_reasoning_opaque") return "thought";
  if (kind) {
    const registered = registeredRowAct(kind);
    if (registered) return registered;
  }
  return row.role === "user" ? "typed" : row.role === "system" ? "noted" : "said";
}

const itemAct = (item: CodexTurnItem) => (item.kind === "thinking" ? "thought" : rowAct(item.item));
const itemRow = (item: CodexTurnItem) => (item.kind === "thinking" ? null : item.item);
const itemEvents = (item: CodexTurnItem) => (item.kind === "thinking" ? null : chatEventsOf(item.item));

/** What the program said about the turns: that one ended with a row, or that a row follows
 * something from outside that is not drawn. */
function tells(item: CodexTurnItem, what: "turnEnded" | "startsTurn"): boolean {
  const row = itemRow(item);
  return row?.kind === "message" ? row.metadata?.[what] === true : row?.kind === "tool_call_group" && row[what] === true;
}

/** A person's message begins an exchange. So does whatever follows the end of a turn, what
 * came by itself after an answer, and a message from somebody else. */
function begins(item: CodexTurnItem, before: readonly CodexTurnItem[]): boolean {
  const act = itemAct(item);
  if (act === "typed" || tells(item, "startsTurn")) return true;
  if (act !== "silent" && before.some((one) => tells(one, "turnEnded"))) return true;
  const first = act === "event" ? itemEvents(item)![0]! : null;
  if (!first?.starts) return false;
  const last = before.findLast((one) => itemAct(one) !== "silent");
  return first.kind === "message" || first.kind === "comment" || (last !== undefined && itemAct(last) === "said");
}

/** The kind that all events of an item share, when one line can tell them with others.
 * What always has a line of its own is never only counted. */
function eventKind(item: CodexTurnItem | undefined): string | null {
  const events = item && itemEvents(item);
  return events && events.every((event) => event.kind === events[0]!.kind && !event.own) ? events[0]!.kind : null;
}

/** Events of one kind that follow each other are one line. */
function joinEvents(turns: readonly CodexTurn[]): CodexTurn[] {
  const out: CodexTurn[] = [];
  for (const turn of turns) {
    if (turn.kind !== "turn" || turn.work || itemAct(turn.items[0]!) !== "event") {
      out.push(turn);
      continue;
    }
    const last = out.at(-1);
    if (last?.kind === "turn" && last.events && !last.made && last.items.every((item) => eventKind(item) !== null && eventKind(item) === eventKind(turn.items[0]))) {
      out[out.length - 1] = { ...turn, key: last.key, events: true, items: [...last.items, ...turn.items] };
    } else {
      out.push({ ...turn, events: true });
    }
  }
  return out;
}

type Exchange = { items: CodexTurnItem[]; turns: CodexTurn[] };
type Known = { rows: unknown[]; flags: string; out: CodexTurn[] };

function sameRow(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  // Thoughts that follow each other are joined anew each time; their words tell.
  const x = a as ChatMessage | null;
  const y = b as ChatMessage | null;
  return x?.renderKind === "provider_reasoning" && y?.renderKind === "provider_reasoning" &&
    x.id === y.id && x.content === y.content && x.metadata === y.metadata;
}

/** Arranges turns again and again. An exchange whose rows are the same keeps its very turns,
 * so an answer that streams costs only the exchange it belongs to. */
export function createArranger() {
  let known = new Map<string, Known>();
  let given: CodexTurn[] = [];
  return function arrange(
    turns: readonly CodexTurn[],
    { folded, inFlight }: { folded: boolean; inFlight: boolean },
  ): CodexTurn[] {
    const next = new Map<string, Known>();
    const out: CodexTurn[] = [];
    let exchange: Exchange = { items: [], turns: [] };
    const flush = (isLast: boolean) => {
      if (!exchange.items.length) return;
      const rows = exchange.items.map(itemRow);
      const streaming = exchange.items.findIndex((item) => item.kind === "message" && item.streaming);
      // Loading older history counts the messages anew.
      const ordinal = exchange.items.find((item) => item.kind === "message")?.messageOrdinal;
      const flags = `${folded ? 1 : 0}:${isLast && inFlight ? 1 : 0}:${streaming}:${ordinal ?? -1}`;
      const key = exchange.items[0]!.key;
      const before = known.get(key);
      const same = before && before.flags === flags && before.rows.length === rows.length &&
        rows.every((row, index) => sameRow(row, before.rows[index]));
      const made = same ? before.out : arrangeExchange(exchange, folded, isLast && inFlight);
      next.set(key, { rows, flags, out: made });
      for (const turn of made) out.push(turn);
      exchange = { items: [], turns: [] };
    };
    const end = turns.findLastIndex((turn) => turn.kind === "turn");
    turns.forEach((turn, index) => {
      if (turn.kind !== "turn") {
        // Words that grow belong to the exchange above them, also when a message came after they began.
        flush(index > end || turn.kind === "preview");
        out.push(turn);
        return;
      }
      for (const item of turn.items) {
        if (exchange.items.length && begins(item, exchange.items)) flush(false);
        exchange.items.push(item);
      }
      exchange.turns.push(turn);
    });
    flush(true);
    known = next;
    // The same turns are the same list: who depends on the list must not run again with every drawing.
    if (out.length !== given.length || out.some((turn, index) => turn !== given[index])) given = out;
    return given;
  };
}

function arrangeExchange({ items, turns }: Exchange, folded: boolean, running: boolean): CodexTurn[] {
  const acts = items.map(itemAct);
  const calls = items.flatMap((item) => (item.kind === "tool-call-group" ? item.item.calls : []));
  // What came by itself while the agent was at it belongs to the work. What came before
  // anything else, one or several together, is what began the turn.
  const begun = acts.findIndex((act) => act !== "event" && act !== "silent");
  const inWork = acts.map((act, index) => act === "event" && begun >= 0 && index > begun && !itemEvents(items[index]!)!.some((event) => event.own));
  const lastWork = Math.max(acts.lastIndexOf("did"), acts.lastIndexOf("thought"), inWork.lastIndexOf(true));
  // Shown when the turn is done. While the answer streams it keeps its room, so the end moves nothing.
  const answering = running && acts.lastIndexOf("said") > lastWork;
  const made = calls.length && (!running || answering) ? calls : undefined;
  // The failure is the result, where nothing was said after it.
  const last = calls.at(-1);
  const failed = !running && last?.status === "error" && acts.lastIndexOf("said") < acts.lastIndexOf("did") ? last : undefined;
  if (!folded) {
    const says = (turn: CodexTurn) => turn.kind === "turn" && turn.items.some((item) => itemAct(item) === "said");
    const at = turns.findLastIndex(says);
    const work = turns.findLastIndex((turn) => turn.kind === "turn" && turn.items.some((item) => ["did", "thought"].includes(itemAct(item))));
    const end = turns.at(-1);
    // The dots stand under a running step too, so they do not come and go between two steps.
    const waits = running && end?.kind === "turn" && end.items.at(-1)?.kind === "tool-call-group";
    const shown: readonly CodexTurn[] = waits
      ? [...turns.slice(0, -1), { ...end, items: [...end.items, { key: "thinking", kind: "thinking" }] }]
      : turns;
    return joinEvents(shown.map((turn, index) => {
      if (turn.kind !== "turn") return turn;
      if (failed && turn.items.some((item) => item.kind === "tool-call-group" && item.item.calls.includes(failed))) {
        return { ...turn, failed, ...(index === at ? { made } : { between: says(turn) }) };
      }
      if (!says(turn)) return turn;
      if (index === at && (index > work || !running)) return made ? { ...turn, made, making: running } : turn;
      return index <= work ? { ...turn, between: true } : turn;
    }));
  }

  const out: CodexTurn[] = [];
  const lastSaid = acts.lastIndexOf("said");
  let said = "";
  let work: CodexTurnItem[] = [];
  let lines = 0;
  const alone = (item: CodexTurnItem): Extract<CodexTurn, { kind: "turn" }> => ({ key: `row:${item.key}`, kind: "turn", items: [item] });
  const line = (next: CodexTurnItem | null) => {
    if (work.length) {
      const times = work.flatMap((item) => (item.kind === "tool-call-group"
        ? item.item.calls.flatMap((call) => [call.timestamp, call.endedAtMs ?? call.timestamp])
        : item.kind === "message" ? [item.item.timestamp] : [])).filter((time) => time > 0);
      const after = next?.kind === "message" ? next.item.timestamp : 0;
      const id = `work:${items[0]!.key}:${lines}`;
      lines += 1;
      out.push({
        key: id, kind: "turn", items: work,
        work: {
          id, live: running && !next,
          startedAt: times.length ? Math.min(...times) : null,
          endedAt: times.length ? Math.max(after, ...times) : null,
        },
      });
    }
    work = [];
  };
  items.forEach((item, index) => {
    const act = acts[index]!;
    if (act === "silent") return;
    if (act === "did" || act === "thought" || inWork[index]) {
      work.push(item);
      return;
    }
    line(item);
    const turn = alone(item);
    if (act === "said") said = turn.key;
    // What an agent says always stands by itself. Before more work it only keeps no room for its buttons.
    out.push(act === "said" && index < lastWork && (running || index !== lastSaid) ? { ...turn, between: true } : turn);
  });
  line(null);

  if (made) {
    const at = out.findLastIndex((turn) => turn.kind === "turn" && turn.work);
    const turn = out[at];
    if (failed && turn?.kind === "turn") out[at] = { ...turn, failed };
    const end = said ? out.findLastIndex((turn) => turn.key === said) : at;
    const target = out[end];
    if (target?.kind === "turn") out[end] = { ...target, made, making: running };
  }
  return joinEvents(out);
}

import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatStreamRow, ToolCallChip } from "@/lib/types";
import { chatRowsToRenderableTurns } from "../lens-copilot/adapters/chatRowsToRenderableTurns";
import type { ChatEvent } from "../rendering/chatEvents";
import { registerChatRowRenderer } from "../rendering/chatRenderRegistry";
import type { CodexTurn } from "../history/types";
import { createArranger } from "./turns";

let clock = 0;
const message = (id: string, role: string, extra: Partial<ChatMessage> = {}) =>
  ({ id, kind: "message", role, content: `${id} words`, timestamp: (clock += 1000), metadata: {}, ...extra }) as ChatStreamRow;
const me = (id: string) => message(id, "user");
const say = (id: string, extra?: Partial<ChatMessage>) => message(id, "assistant", extra);
const think = (id: string) => say(id, { renderKind: "provider_reasoning" });
const did = (id: string, status: ToolCallChip["status"] = "done") =>
  ({ id: `tools-${id}`, kind: "tool_call_group", calls: [{ id, kind: "tool_call", name: "Read", params: { path: `/${id}` }, status, timestamp: (clock += 1000) }] }) as ChatStreamRow;
const eventRows = () => registerChatRowRenderer("test-event", () => null, "noted", ({ metadata }) => [{ kind: "task", name: "Task", ...(metadata?.event as object) }]);
const came = (id: string, event: Partial<ChatEvent> = {}) => message(id, "user", { renderKind: "test-event", metadata: { event } });

const shape = (turns: readonly CodexTurn[]) => turns.map((turn) => {
  if (turn.kind !== "turn") return turn.kind;
  const names = turn.items.map((item) => (item.kind === "thinking" ? "…" : item.item.id.replace("tools-", "")));
  return turn.work ? `[${names.join(" ")}]${turn.work.live ? " live" : ""}${turn.failed ? " failed" : ""}` : names.join(" ");
});
/** As a program tells it: the last row before a person's message, and the last of all, ended a turn. */
const told = (rows: ChatStreamRow[]) => rows.map((row, index) => {
  const next = rows[index + 1];
  if (next && !(next.kind === "message" && next.role === "user" && !next.renderKind)) return row;
  return row.kind === "message" ? { ...row, metadata: { ...row.metadata, turnEnded: true } } : { ...row, turnEnded: true } as ChatStreamRow;
});
function sleek(given: ChatStreamRow[], { inFlight = false, arrange = createArranger() } = {}) {
  const turns = chatRowsToRenderableTurns({ bootError: null, inFlight, ready: true, rows: inFlight ? given : told(given) });
  return arrange(turns, { folded: true, inFlight });
}
const drawn = (rows: ChatStreamRow[], options?: Parameters<typeof sleek>[1]) => shape(sleek(rows, options));

describe("Sleek", () => {
  it("tells the work before an answer as one line", () => {
    expect(drawn([me("q"), say("first"), did("a"), think("t"), did("b"), say("answer"), me("q2"), did("c"), say("answer2")]))
      .toEqual(["q", "first", "[a t b]", "answer", "q2", "[c]", "answer2"]);
  });
  it("never ends a turn with only a line, unless the agent said nothing", () => {
    expect(drawn([me("q"), did("a"), say("last"), did("b")])).toEqual(["q", "[a]", "last", "[b]"]);
    expect(drawn([me("q"), say("last"), think("t")])).toEqual(["q", "last", "[t]"]);
    expect(drawn([me("q"), did("a")])).toEqual(["q", "[a]"]);
  });
  it("shows what is going on while the agent works", () => {
    expect(drawn([me("q")], { inFlight: true })).toEqual(["q", "[…] live"]);
    expect(drawn([me("q"), say("first"), did("a", "running")], { inFlight: true })).toEqual(["q", "first", "[a] live"]);
    expect(drawn([me("q"), did("a"), say("answer")], { inFlight: true })).toEqual(["q", "[a]", "answer"]);
  });
  it("lets the failure stand where it is the result", () => {
    expect(drawn([me("q"), say("first"), did("a", "error")])).toEqual(["q", "first", "[a] failed"]);
    expect(drawn([me("q"), did("a", "error"), say("answer")])).toEqual(["q", "[a]", "answer"]);
    expect(drawn([me("q"), did("a", "error"), did("b")])).toEqual(["q", "[a b]"]);
    expect(drawn([me("q"), did("a", "error")], { inFlight: true })).toEqual(["q", "[a …] live"]);
  });
  it("never folds a question, a notice, an unsent message or words that broke off", () => {
    const forget = [registerChatRowRenderer("test-question", () => null), registerChatRowRenderer("test-nothing", () => null, "silent")];
    try {
      expect(drawn([me("q"), did("a"), say("ask", { renderKind: "test-question" }), did("b"), say("quiet", { renderKind: "test-nothing" }), did("c"),
        say("broken", { metadata: { live_terminal_status: "error" } }), did("d"), message("system", "system"), did("e"), say("answer")]))
        .toEqual(["q", "[a]", "ask", "[b c]", "broken", "[d]", "system", "[e]", "answer"]);
    } finally {
      forget.forEach((run) => run());
    }
  });
  it("puts what ends in the course of the work into its line", () => {
    const forget = eventRows();
    try {
      expect(drawn([me("q"), did("a"), came("task"), did("b"), say("answer")])).toEqual(["q", "[a task b]", "answer"]);
      expect(drawn([me("q"), did("a"), came("own", { own: true }), did("b"), say("answer")])).toEqual(["q", "[a]", "own", "[b]", "answer"]);
    } finally {
      forget();
    }
  });
  it("lets the answer stand when something ends after it, and shows what began the next turn", () => {
    const forget = eventRows();
    try {
      expect(drawn([me("q"), say("answer"), came("task", { starts: true }), did("a"), say("more")])).toEqual(["q", "answer", "task", "[a]", "more"]);
      expect(drawn([me("q"), did("a"), came("report", { kind: "message", starts: true }), did("b"), say("answer")])).toEqual(["q", "[a report b]", "answer"]);
    } finally {
      forget();
    }
  });
  it("joins neighbours of one kind, and only those", () => {
    const forget = eventRows();
    try {
      const rows = [me("q"), say("answer"), came("one", { starts: true }), came("two", { starts: true }), came("other", { kind: "command", starts: true })];
      expect(drawn(rows)).toEqual(["q", "answer", "one two", "other"]);
      expect(shape(createArranger()(chatRowsToRenderableTurns({ bootError: null, inFlight: false, ready: true, rows }), { folded: false, inFlight: false })))
        .toEqual(["q", "answer", "one two", "other"]);
    } finally {
      forget();
    }
  });
  it("never folds what the agent says, also in the middle of its work", () => {
    const rows = [me("q"), did("a"), say("one"), did("b"), think("t"), say("two"), did("c")];
    expect(drawn(rows, { inFlight: true })).toEqual(["q", "[a]", "one", "[b t]", "two", "[c …] live"]);
    expect(drawn([...rows, say("answer")])).toEqual(["q", "[a]", "one", "[b t]", "two", "[c]", "answer"]);
    // Only its buttons take no room there; those of the last words do.
    const quiet = (turns: readonly CodexTurn[]) => turns.flatMap((turn) => (turn.kind === "turn" && turn.between ? shape([turn]) : []));
    expect(quiet(sleek([...rows, say("answer")]))).toEqual(["one", "two"]);
    expect(quiet(sleek(rows))).toEqual(["one"]);
  });
  it("keeps the line's key while it grows and after it is done", () => {
    const key = (rows: ChatStreamRow[], inFlight: boolean) => sleek(rows, { inFlight }).find((turn) => turn.kind === "turn" && turn.work)?.key;
    const rows = [me("q"), say("first"), did("a"), did("b"), say("answer")];
    const keys = [2, 3, 4, 5].map((length) => key(rows.slice(0, length), length < 5)).slice(1);
    expect(new Set(keys).size).toBe(1);
  });
  it("arranges only the exchange that changed", () => {
    const arrange = createArranger();
    const rows = [me("q"), did("a"), say("answer"), me("q2"), did("b"), say("live")];
    const before = sleek(rows, { inFlight: true, arrange });
    const after = sleek([...rows.slice(0, -1), { ...rows.at(-1)!, content: "more" } as ChatStreamRow], { inFlight: true, arrange });
    expect(after.slice(0, 3).every((turn, index) => turn === before[index])).toBe(true);
    expect(after.at(-1)).not.toBe(before.at(-1));
  });
  it("counts the messages again when older ones were loaded before them", () => {
    const arrange = createArranger();
    const rows = [me("q"), say("answer")];
    sleek(rows, { arrange });
    const answer = sleek([me("old"), say("older"), ...rows], { arrange }).at(-1)!;
    expect(answer.kind === "turn" && answer.items[0]).toMatchObject({ messageOrdinal: 4 });
  });
  it("says under the answer what came of the work, once it is done", () => {
    const rows = [me("q"), did("a"), say("answer")];
    const made = (inFlight: boolean, course = rows) => {
      const last = sleek(course, { inFlight }).at(-1)!;
      return last.kind === "turn" && [last.made?.map((call) => call.id), last.making ?? false];
    };
    expect(made(false)).toEqual([["a"], false]);
    // Its room is there while the answer streams, so the end moves nothing.
    expect(made(true)).toEqual([["a"], true]);
    expect(made(true, rows.slice(0, 2))).toEqual([undefined, false]);
  });
});

describe("Detailed", () => {
  it("keeps the answer separate from the work and adds its result", () => {
    const turns = chatRowsToRenderableTurns({ bootError: null, inFlight: false, ready: true, rows: told([me("q"), say("first"), did("a"), say("answer")]) });
    const arranged = createArranger()(turns, { folded: false, inFlight: false });
    expect(shape(arranged)).toEqual(["q", "first", "[a]", "answer"]);
    expect(arranged.map((turn) => turn.kind === "turn" && Boolean(turn.made))).toEqual([false, false, false, true]);
    expect(arranged.map((turn) => turn.kind === "turn" && Boolean(turn.between))).toEqual([false, true, false, false]);
    expect(arranged[0]).toMatchObject({ items: turns[0]!.kind === "turn" ? turns[0]!.items : [] });
  });
  it("marks a failure that the turn ends on", () => {
    const turns = (rows: ChatStreamRow[]) => createArranger()(chatRowsToRenderableTurns({ bootError: null, inFlight: false, ready: true, rows: told(rows) }), { folded: false, inFlight: false })
      .map((turn) => turn.kind === "turn" && turn.failed?.id);
    expect(turns([me("q"), say("first"), did("a", "error")])).toEqual([undefined, undefined, "a"]);
    expect(turns([me("q"), did("a", "error"), say("answer")])).toEqual([undefined, undefined, undefined]);
  });
  it("keeps a single live fold while a step runs", () => {
    const course = (status: ToolCallChip["status"]) => {
      const turns = chatRowsToRenderableTurns({ bootError: null, inFlight: true, ready: true, rows: [me("q"), say("first"), did("a", status)] });
      return shape(createArranger()(turns, { folded: false, inFlight: true }));
    };
    expect(course("running")).toEqual(["q", "first", "[a] live"]);
    expect(course("done")).toEqual(["q", "first", "[a …] live"]);
  });
});

describe("an answer", () => {
  const end = (row: ChatStreamRow) => told([row])[0]!;
  const raw = (rows: ChatStreamRow[], inFlight = false) =>
    shape(createArranger()(chatRowsToRenderableTurns({ bootError: null, inFlight, ready: true, rows }), { folded: true, inFlight }));

  it("stands when its turn ended, whatever comes next and though nothing shows it", () => {
    for (const inFlight of [true, false]) {
      expect(raw([me("q"), did("a"), end(say("answer")), did("b"), end(say("more"))], inFlight)).toEqual(["q", "[a]", "answer", "[b]", "more"]);
    }
  });
  it("stands when something from outside that is not drawn came after it", () => {
    const next = { ...did("b"), startsTurn: true } as ChatStreamRow;
    expect(raw([me("q"), did("a"), say("answer"), next, say("more")])).toEqual(["q", "[a]", "answer", "[b]", "more"]);
  });
});

describe("the order of a conversation", () => {
  const from = (id: string) => me(id);
  const cases: [string, ChatStreamRow[]][] = [
    ["a message while the agent works", [me("q"), did("a"), say("first"), did("b"), me("between"), did("c"), say("answer")]],
    ["two messages in a row", [me("q"), did("a"), me("one"), me("two"), think("t"), did("b"), say("answer")]],
    ["a message just as the answer ends", [me("q"), did("a"), say("answer"), me("late")]],
    ["a queued message that is taken", [me("q"), did("a"), me("queued"), say("answer"), did("b")]],
    ["a message from another agent in the middle", [me("q"), did("a"), say("first"), from("other"), did("b"), say("answer"), did("c")]],
    ["words after the last step, then more steps", [me("q"), say("first"), did("a"), say("second"), think("t"), did("b"), say("third"), did("c")]],
  ];
  it.each(cases)("is that of its rows: %s", (_name, rows) => {
    // The one arranger sees every step of it, as a chat that grows.
    for (const folded of [true, false]) {
      const arrange = createArranger();
      for (let length = 1; length <= rows.length; length += 1) for (const inFlight of [true, false]) {
        const part = rows.slice(0, length);
        const turns = arrange(chatRowsToRenderableTurns({ bootError: null, inFlight, ready: true, rows: part }), { folded, inFlight });
        const drawnRows = turns.flatMap((turn) => (turn.kind === "turn" ? turn.items.flatMap((item) => (item.kind === "thinking" ? [] : [item.item.id])) : []));
        expect(drawnRows).toEqual(part.map((row) => row.id));
      }
    }
  });
});

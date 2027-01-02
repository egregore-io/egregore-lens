// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { answersOnce, inputsOnce, recordedOnce } from "./answerOnce";
import type { NexusConversationRow } from "./chatContract";
import { LiveTextPreviews } from "./liveTextPreview";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { NexusSessionStreamStore } from "./sessionStreamStore";

const authority = { agentId: "a_1", sessionId: "s_1" };
const gateway = "http://127.0.0.1:4100";
const ANSWER = `Here is the whole answer.\n\n${"It has many words. ".repeat(20)}\n\n- one\n- two`;
const open: NexusUi[] = [];
afterEach(() => open.splice(0).forEach((ui) => ui.dispose()));

function record(revision: number, kind: string, data: object) {
  const id = `nexus-hook:v1:${revision}`;
  const binding = { gateway, ...authority };
  return {
    id, occurrenceId: id, messageId: null, role: "evidence", when: revision * 10, text: "Saved", tool: null,
    evidence: {
      binding, recordingId: "rec", nativeVersion: { fileIdentity: "file", branchId: "main", revision: 9 }, kind, label: "hook",
      entry: { revision, ordinal: 0, branch_id: "main", record: { schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: `h${revision}`,
        payload: { version: 1, binding, event: { document: { kind, data } } } } },
    },
  };
}
async function drawn(ids: object, live: object[]) {
  const answers: Record<string, unknown> = {
    status: { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" },
    members: { members: [{ name: "planner", ...authority, agent: "claude", presence: "online" }] }, threads: { threads: [] },
  };
  const ui = new NexusUi({
    backend: { invoke: vi.fn(async (verb: string) => answers[verb] ?? {}) }, events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn(),
  } as unknown as PluginContext);
  open.push(ui);
  await ui.store.refresh();
  const saved = [record(1, "user_input", { messageId: "u1", text: "Do it" }), record(2, "text", { ...ids, text: ANSWER }), record(3, "turn_end", { reason: "completed" })];
  const rows = live.map((one, index) => ({ id: `live-${index}`, role: "agent", when: 20 + index, text: ANSWER, sourceSeq: 20 + index, ...one }));
  ui.sessionStream.seed(ui.sessionLaneKey("planner", authority), [...saved, ...rows] as never, false, 0, {
    canonicalRowIds: saved.map((row) => row.id), canonicalContent: saved as never, liveRowIds: rows.map((row) => row.id),
    hasBefore: false, hasAfter: false, beforeCursor: null, headRootId: "file", headRevision: 3,
  });
  return ui.sessionConversationRows("planner", "me", authority).filter((row) => row.body.startsWith("Here is"));
}

const STATES: [string, object][] = [["finished", { settled: true, turnEnded: true }], ["still open", { settled: false }], ["half there", { settled: false, text: ANSWER.slice(0, 200) }], ["not said", {}]];
const LIVE: [string, object][] = [["the same id", { messageId: "m1" }], ["another occurrence", { messageId: "m1", occurrenceId: "nexus-occurrence:v1:7" }],
  ["a later block", { messageId: "m1#2" }], ["another id", { messageId: "m9" }], ["no id", {}]];

describe.each([["with its id", { itemId: "m1" }], ["with an occurrence", { itemId: "m1", occurrenceId: "o1" }], ["without an id", {}]])("a saved answer %s", (_saved, ids) => {
  it.each(LIVE.flatMap(([name, id]) => STATES.map(([state, more]) => [name, state, { ...id, ...more }] as const)))("is drawn once when it also comes live with %s, %s", async (_name, _state, live) => {
    for (const twice of [[live], [live, { ...live, occurrenceId: "nexus-occurrence:v1:9" }]]) {
      const rows = await drawn(ids, twice);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.body).toBe(ANSWER);
    }
  });
});

describe("what was really said twice", () => {
  const row = (key: string, more: Partial<NexusConversationRow> = {}) =>
    ({ key, author: "a", authorKind: "claude", sessionId: "s", mine: false, when: 1, body: ANSWER, rowSource: "pact", ...more }) as NexusConversationRow;
  it("keeps one short terminal answer for a proxy recording of the same two prompts", () => {
    const turn = (id: string, second: string, pact: boolean) => {
      const base = { bridgeTurnId: id, rowSource: pact ? "pact" : "live", bridgeTurnComplete: pact } as const;
      return [
        ...["lens:nexus:first", second, ...(pact ? [] : ["bus:notice"])].map(clientMessageId =>
          row(id + clientMessageId, { ...base, mine: true, clientMessageId })),
        row(id, { ...base, body: "Answer", recordedTurnEnded: pact, liveTurnEnded: !pact,
          ...(pact ? { bridgePieceSeq: 5, bridgeMissingPieceSeqs: [3] } : {}) }),
      ];
    };
    const stored = turn("seen-turn-record", "lens:nexus:second", true);
    const live = turn("turn_live", "lens:nexus:second", false);
    const other = turn("turn_other", "lens:nexus:different", false);
    for (const rows of [[...live, ...stored], [...stored, ...live]]) {
      expect(answersOnce([...rows, ...other])).toEqual([...rows.filter(r => r !== live.at(-1)), ...other]);
    }
    const ambiguous = [...stored, ...live, ...turn("turn_repeat", "lens:nexus:second", false)];
    expect(answersOnce(ambiguous)).toBe(ambiguous);
  });
  it("stays after another message, also when both messages come again with the live turn", () => {
    const asked = (key: string, more: Partial<NexusConversationRow> = {}) => row(key, { mine: true, body: key, clientMessageId: `bus:${key}`, ...more });
    const live = { rowSource: "live" } as const;
    const rows = [asked("first"), row("a"), asked("second"), row("b"), asked("first", live), row("c", live), asked("second", live), row("d", live)];
    expect(answersOnce(rows).filter((one) => !one.mine).map((one) => one.key)).toEqual(["a", "b"]);
    const unsaved = rows.filter((one) => one.key !== "b");
    expect(answersOnce(unsaved).filter((one) => !one.mine).map((one) => one.key)).toEqual(["a", "d"]);
  });
  it("stays: in two turns, in the record, and short words", () => {
    for (const rows of [[row("a"), row("q", { mine: true, body: "Again" }), row("b", { rowSource: "live" })], [row("a"), row("b")], [row("a", { body: "Done." }), row("b", { body: "Done.", rowSource: "live" })]]) {
      expect(answersOnce(rows)).toBe(rows);
    }
  });
  it("stays: two live rows with distinct messageIds", () => {
    const rows = [row("a", { rowSource: "live", messageId: "msg_1" }), row("b", { rowSource: "live", messageId: "msg_2" })];
    expect(answersOnce(rows)).toBe(rows);
  });
  it("stays: two live rows sharing messageId with distinct explicit occurrenceIds", () => {
    const rows = [
      row("a", { rowSource: "live", messageId: "msg_1", occurrenceId: "occ-1" }),
      row("b", { rowSource: "live", messageId: "msg_1", occurrenceId: "occ-2" }),
    ];
    expect(answersOnce(rows)).toBe(rows);
    const nullVsExplicit = [
      row("a", { rowSource: "live", messageId: "msg_1", occurrenceId: null }),
      row("b", { rowSource: "live", messageId: "msg_1", occurrenceId: "occ-2" }),
    ];
    expect(answersOnce(nullVsExplicit)).toBe(nullVsExplicit);
    const synthetic = [
      row("a", { rowSource: "live", messageId: "msg_1", occurrenceId: "nexus-occurrence:v1:1" }),
      row("b", { rowSource: "live", messageId: "msg_1", occurrenceId: "nexus-occurrence:v1:2" }),
    ];
    expect(answersOnce(synthetic)).toHaveLength(1);
  });
});

describe("words that grow", () => {
  function chat() {
    const stream = new NexusSessionStreamStore();
    const previews = new LiveTextPreviews();
    previews.subscribe("chat", () => {});
    return {
      send: (delta: string, offset: number) => previews.receive("chat", { id: "p", delta, offset }, stream),
      answer: (text: string) => stream.applyBatch([{ op: "upsert", session: "chat", row: { id: "saved", role: "agent", text, when: 1 } }]),
      read: () => previews.get("chat")?.text,
    };
  }
  it("are not drawn when their answer is there already", () => {
    const { send, answer, read } = chat();
    answer(ANSWER);
    send(ANSWER.slice(0, 40), 0);
    expect(read()).toBeUndefined();
    send(ANSWER.slice(40), 40);
    expect(read()).toBeUndefined();
  });
  it("are drawn when only their beginning is like an older answer", () => {
    const { send, answer, read } = chat();
    answer("Here is the first answer.");
    send("Here is the ", 0);
    expect(read()).toBeUndefined();
    send("second one.", 12);
    expect(read()).toBe("Here is the second one.");
  });
});

it("draws an answer once in its turn and again after the next question", () => {
  const long = "These are the words of one long answer. ".repeat(4);
  const row = (key: string, props: Partial<NexusConversationRow>) => ({
    key, author: "planner", authorKind: "claude", sessionId: "s_1", mine: false, when: 1, body: long, rowSource: "live", ...props,
  }) as NexusConversationRow;
  const ask = (key: string) => row(key, { mine: true, body: "Again?" });
  const rows = [
    ask("q1"), row("begun", { body: long.slice(0, 100) }), row("tool", { tool: { id: "t", name: "Read", args: "{}", status: "done", result: long } }),
    row("saved", { rowSource: "pact" }), row("late", { liveTurnEnded: true }),
    ask("q2"), row("other", { body: `Another start. ${long}` }), row("repeated", {}), row("saved-again", { rowSource: "pact" }),
  ];
  expect(answersOnce(rows).map(({ key, liveTurnEnded }) => [key, liveTurnEnded === true])).toEqual([
    ["q1", false], ["saved", true], ["tool", false], ["q2", false], ["other", false], ["saved-again", false],
  ]);
});

it("draws an answer once when the proxy and the program's file both recorded it", () => {
  const row = (key: string, turn: string, body: string, props: Partial<NexusConversationRow> = {}) => ({
    key, author: "planner", authorKind: "claude", sessionId: "s_1", mine: false, when: 1, body, rowSource: "pact", bridgeTurnId: turn, ...props,
  }) as NexusConversationRow;
  const ask = (key: string) => row(key, "seen-turn-c4c63ada", "Go on", { mine: true });
  const tool = row("tool", "seen-turn-c4c63ada", "", { tool: { id: "t", name: "Read", args: "{}", status: "done", result: "x" } });
  // The sizes of a real chat: three texts of the proxy, one joined text in the file.
  const texts = [["First I look. ", 201], ["Then I read it. ", 194], ["And this is what came out. ", 798]].map(([words, size]) =>
    String(words).repeat(70).slice(0, Number(size)));
  const proxy = texts.map((text, index) => row(`seen-${index}`, "seen-turn-c4c63ada", text));
  const joined = row("file", "turn_fbe620f5", texts.join("\n\n"));
  const short = [row("seen-short", "seen-turn-ef4e6ad7", "peach"), row("file-short", "turn_8eb181bb", "peach\n")];
  expect(recordedOnce([ask("q1"), proxy[0]!, tool, proxy[1]!, proxy[2]!, joined, ask("q2"), ...short]).map(({ key }) => key))
    .toEqual(["q1", "seen-0", "tool", "seen-1", "seen-2", "q2", "seen-short"]);

  const more = row("more", "turn_fbe620f5", `${texts[0]} And one thing the proxy never saw.`);
  const part = row("part", "turn_fbe620f5", "look.");
  const twice = [row("one", "seen-turn-ef4e6ad7", "Done."), row("two", "seen-turn-ef4e6ad7", "Done.")];
  const read = (id: string, turn: string, call: string, result = "ok") =>
    row(id, turn, "", { tool: { id: call, name: "Read", status: "done", args: "", result } });
  const fast = [ask("read it"), row("thought", "seen-turn-ef4e6ad7", "I look.", { channel: "reasoning" }), read("step", "seen-turn-ef4e6ad7", "call-1"),
    row("red", "seen-turn-ef4e6ad7", "Red receipt")];
  expect(recordedOnce([...fast, row("thought-2", "turn_8eb181bb", "I look.", { channel: "reasoning" }), read("step-2", "turn_8eb181bb", "call-1"),
    read("another", "turn_8eb181bb", "call-2"), row("red-2", "turn_8eb181bb", "Red receipt")]).map((one) => one.key))
    .toEqual([...fast.map((one) => one.key), "another"]);
  // Both copies bring the question, the proxy's with the wrapping of the program. The same question and answer a minute later stay.
  const asked = (key: string, turn: string, body: string, when: number) => row(key, turn, body, { mine: true, when });
  const pair = (at: number, when: number) => [
    asked(`sent-${at}`, `turn_${at}`, "Ready?", when), row(`reply-${at}`, `turn_${at}`, "Yes.", { when: when + 12_000 }),
    asked(`wrapped-${at}`, `seen-turn-${at}`, "<request> Ready? </request>", when + 10_000), row(`seen-reply-${at}`, `seen-turn-${at}`, "Yes.", { when: when + 12_000 }),
  ];
  expect(recordedOnce([...pair(1, 1_000), ...pair(2, 61_000)]).map((one) => one.key))
    .toEqual(["sent-1", "wrapped-1", "seen-reply-1", "sent-2", "wrapped-2", "seen-reply-2"]);
  // A quoting message comes wrapped as a paste from the proxy: it stands once, as it was sent. One with more in it stays.
  const quoting = (wrapped: string) => [
    asked("quote", "turn_7", "> Yesterday\n\nWhy?", 1_000), asked("quote-2", "seen-turn-7", wrapped, 5_000), row("because", "seen-turn-7", "Because.", { when: 6_000 }),
  ];
  const paste = '<pasted_content id="x1">\n> Yesterday\n\nWhy?\n</pasted_content id="x1">';
  expect(recordedOnce(quoting(paste)).map((one) => one.key)).toEqual(["quote", "because"]);
  expect(recordedOnce(quoting(`${paste}\nAnd when?`))).toHaveLength(3);
  const ownSends = [
    { ...asked("next", "turn_8", "Next", 1_000), clientMessageId: "lens:nexus:x:1" }, { ...asked("second", "turn_8", "> Yesterday\n\nWhy?", 2_000), clientMessageId: "lens:nexus:x:2" },
    { ...asked("next-2", "seen-turn-8", "Next", 1_500), clientMessageId: "lens:nexus:x:1" }, { ...asked("third", "seen-turn-8", paste, 3_000), clientMessageId: "lens:nexus:x:3" },
  ];
  for (const rows of [ownSends, [...ownSends].reverse()]) {
    expect(recordedOnce(inputsOnce(rows), rows).map((one) => one.clientMessageId).sort()).toEqual(["lens:nexus:x:1", "lens:nexus:x:2", "lens:nexus:x:3"]);
  }
  // Some copies carry the ID of the sent message only as their own.
  const ownIds = [ownSends[1]!, ownSends[3]!].map(({ clientMessageId, ...one }) => ({ ...one, messageId: clientMessageId }));
  for (const rows of [ownIds, [...ownIds].reverse()]) expect(recordedOnce(inputsOnce(rows), rows)).toHaveLength(2);
  // The file brings its copies late, one after the other: each still belongs to its own message.
  const late = (["a", "b"] as const).flatMap((name, at) => [["seen-turn-", 1_000 + at * 8_000], ["turn_", 16_000 + at * 8_000]].map(([side, when]) => [
    row(`${side}${name}-q`, `${side}${name}`, `Go ${name}`, { mine: true, when: Number(when), clientMessageId: `lens:nexus:x:${name}` }),
    row(`${side}${name}`, `${side}${name}`, "Yes.", { when: Number(when) + 1_000 }),
  ])).sort((a, b) => a[0]!.when - b[0]!.when).flat();
  expect(recordedOnce(inputsOnce(late), late).map((one) => one.key)).toEqual(["seen-turn-a-q", "seen-turn-a", "seen-turn-b-q", "seen-turn-b"]);
  const [sent, reply] = pair(3, 1_000);
  const other = [sent!, reply!, asked("else", "seen-turn-4", "Done?", 11_000), row("else-reply", "seen-turn-4", "Yes.", { when: 12_000 })];
  const brought = (key: string, turn: string, when: number, head: string) =>
    row(key, turn, `<nexus-batch${head}><nexus id="m_1" from="reviewer">Look</nexus></nexus-batch>`, { mine: true, when });
  expect(recordedOnce([brought("batch", "turn_6", 1_000, ' n="1"'), row("ok", "turn_6", "Fine.", { when: 9_000 }),
    brought("batch-2", "seen-turn-6", 8_000, ""), row("seen-ok", "seen-turn-6", "Fine.", { when: 9_000 })]).map((one) => one.key))
    .toEqual(["batch", "batch-2", "seen-ok"]);
  // Two short questions sent one after the other, each recorded on one side only.
  const twoSends = (second: string, ids: readonly (string | undefined)[]) => [
    row("go", "seen-turn-5", "Go", { mine: true, when: 1_000, clientMessageId: ids[0] }), row("yes", "seen-turn-5", "Yes.", { when: 2_000 }),
    row("go-2", "turn_5", second, { mine: true, when: 9_000, clientMessageId: ids[1] }), row("yes-2", "turn_5", "Yes.", { when: 10_000 }),
  ];
  const sends = [["Go", ["lens:nexus:x:a", "lens:nexus:x:b"]], ["Go ahead", ["lens:nexus:x:a", "lens:nexus:x:b"]], ["Go ahead", []], ["G", []]] as const;
  const filedTwice = [row("three", "turn_8eb181bb", "Done."), row("four", "turn_8eb181bb", "Done.")];
  const otherWords = [row("nowhere", "seen-turn-ef4e6ad7", "nowhere"), row("now-here", "turn_8eb181bb", "now here")];
  const shortened = [proxy[2]!, row("shortened", "turn_fbe620f5", texts[2]!, { bridgeTruncated: true })];
  const approved = `approved for distribution ${"to everybody here ".repeat(6)}`;
  const opposite = [row("no", "seen-turn-ef4e6ad7", `un${approved}`), row("yes", "turn_8eb181bb", approved)];
  const code = ["if done:\n    write()\nclose()", "if done:\n    write()\n    close()"].map((end) => `${approved}\n${end}`);
  const indented = [row("outside", "seen-turn-ef4e6ad7", code[0]!), row("inside", "turn_8eb181bb", code[1]!)];
  const branched = [row("if", "seen-turn-ef4e6ad7", "if ready:\n    send()"), row("after", "seen-turn-ef4e6ad7", "close()"),
    row("within", "turn_8eb181bb", "if ready:\n    send()\n    close()")];
  for (const rows of [[proxy[0]!, more, part], twice, filedTwice, [short[0]!, ask("q"), short[1]!], otherWords, shortened, opposite, indented, branched, other, ...sends.map(([second, ids]) => twoSends(second, ids))]) {
    expect(recordedOnce(rows)).toBe(rows);
  }
  expect(recordedOnce([...twice, ...filedTwice])).toEqual(twice);
});

it("draws a sent message once when the program's file brings it again under its own ID", () => {
  const input = (key: string, clientMessageId: string, when: number, more: Partial<NexusConversationRow> = {}) => ({
    key, author: "operator", authorKind: "operator", sessionId: "s_1", mine: true, when, body: "Look at this", clientMessageId, rowSource: "pact", ...more,
  }) as NexusConversationRow;
  const answer = input("answer", "", 11_000, { mine: false, body: "Done." });
  const keys = (rows: NexusConversationRow[]) => inputsOnce(rows).map((one) => one.key);
  const outgoing = input("outgoing", "lens:nexus:planner:a", 1_000, { rowSource: undefined, outgoingStatus: "sent" });
  expect(keys([outgoing, answer, input("file", "agy_user:1", 16_000, { rowSource: "live" })])).toEqual(["outgoing", "answer"]);
  // Sent twice and found twice: two. Typed in the program itself, once more or much later: it stays.
  expect(keys([input("one", "lens:nexus:planner:a", 1_000), input("file", "claude_user:1", 2_000), input("two", "lens:nexus:planner:b", 20_000),
    input("file-2", "claude_user:2", 21_000), input("typed", "claude_user:3", 22_000), input("later", "claude_user:4", 90_000)])).toEqual(["one", "two", "typed", "later"]);
});

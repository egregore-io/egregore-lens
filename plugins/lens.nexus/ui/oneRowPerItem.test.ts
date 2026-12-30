// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { oneRowPerItem } from "./oneRowPerItem";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import type { NexusStreamRow } from "./sessionStreamStore";

const authority = { agentId: "a_1", sessionId: "s_1" };
const gateway = "http://127.0.0.1:4100";
const START = 1_798_129_460_000;
const ANSWER = "Partly, but I measure it before I say more: backgrounds, buttons, lines and text against the picture that was agreed on.";
const open: NexusUi[] = [];
afterEach(() => open.splice(0).forEach((ui) => ui.dispose()));

function record(revision: number, kind: string, data: object) {
  const id = `nexus-hook:v1:${revision}`, binding = { gateway, ...authority };
  return {
    id, occurrenceId: id, messageId: null, role: "evidence", when: START + revision * 1_000, text: "Saved", tool: null,
    evidence: { binding, recordingId: "rec", nativeVersion: { fileIdentity: "file", branchId: "main", revision: 99 }, kind, label: "hook",
      entry: { revision, ordinal: 0, branch_id: "main", record: { schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: `h${revision}`,
        payload: { version: 1, binding, event: { document: { kind, data } } } } } },
  } as unknown as NexusStreamRow;
}
function heard(at: number, more: Partial<NexusStreamRow>) {
  const id = `nexus-occurrence:v1:${at}`;
  return { id, occurrenceId: id, messageId: null, role: "agent", from: null, tool: null, when: START + at * 1_000, sourceSeq: String(100 + at), text: "", settled: true, ...more } as NexusStreamRow;
}
const step = (id: string, status: string, result = "") => ({ role: "tool", tool: { id, name: "Bash", status, args: "{}", result } }) as Partial<NexusStreamRow>;

/** What the chat draws: the words of each message, and of each step whether its result is there. */
async function drawn(rows: NexusStreamRow[]) {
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
  const saved = rows.filter((row) => row.evidence), live = rows.filter((row) => !row.evidence);
  ui.sessionStream.seed(ui.sessionLaneKey("planner", authority), [...saved, ...live] as never, true, 0, saved.length ? {
    canonicalRowIds: saved.map((row) => row.id!), canonicalContent: saved as never, liveRowIds: live.map((row) => row.id!),
    hasBefore: false, hasAfter: false, beforeCursor: null, headRootId: "file", headRevision: 99,
  } : undefined);
  return ui.sessionConversationRows("planner", "me", authority).filter((row) => !row.evidence && row.authorKind !== "evidence")
    .map((row) => row.tool ? `${row.tool.id}:${row.tool.result || "-"}` : row.body);
}

const sent = record(1, "user_input", { text: "Is it?", clientMessageId: "lens:1" });
const first = record(3, "text", { text: ANSWER, itemId: "msg_1" });
const work = record(4, "tool_call", { id: "toolu_1", tool: "Bash", input: {}, status: "completed", content: "seen" });
const between = record(5, "user_input", { text: "And this?", clientMessageId: "lens:2" });

describe("an answer that comes a second time from another source", () => {
  it("is one row, at its place, when the late copy is only heard", async () => {
    const late = heard(6, { messageId: "msg_1", aliases: ["shown-1"], text: ANSWER });
    expect(await drawn([sent, first, work, between, late])).toEqual(["Is it?", ANSWER, "toolu_1:seen", "And this?"]);
    expect(await drawn([heard(1, { role: "operator", messageId: "lens:1", text: "Is it?" }), heard(3, { messageId: "msg_1", text: ANSWER }), heard(5, { role: "operator", messageId: "lens:2", text: "And this?" }), late]))
      .toEqual(["Is it?", ANSWER, "And this?"]);
  });

  it("is one row, at its place, when the late copy is only saved, whole or in pieces", async () => {
    const pieces = [ANSWER.slice(0, 30), ANSWER.slice(30)].map((text, n) => record(6 + n, "text", { text, itemId: "msg_1", aliases: ["shown-1"] }));
    for (const late of [[record(6, "text", { text: ANSWER, itemId: "msg_1", aliases: ["shown-1"] })], pieces]) {
      expect(await drawn([sent, first, work, between, ...late])).toEqual(["Is it?", ANSWER, "toolu_1:seen", "And this?"]);
      expect(await drawn([sent, first, work, between, ...late, heard(3, { messageId: "msg_1", text: ANSWER })])).toEqual(["Is it?", ANSWER, "toolu_1:seen", "And this?"]);
    }
  });

  it("takes in a row that is there already under the other id", async () => {
    const other = { itemId: "shown-1", text: ANSWER };
    // Saved before it, heard before it, and heard while its record is there.
    expect(await drawn([sent, record(3, "text", other), work, between, record(6, "text", { text: ANSWER, itemId: "msg_1", aliases: ["shown-1"] })])).toEqual(["Is it?", ANSWER, "toolu_1:seen", "And this?"]);
    expect(await drawn([heard(3, { messageId: "shown-1", text: ANSWER }), heard(5, { role: "operator", messageId: "lens:2", text: "And this?" }), heard(6, { messageId: "msg_1", aliases: ["shown-1"], text: ANSWER })])).toEqual([ANSWER, "And this?"]);
    expect(await drawn([sent, record(3, "text", { text: ANSWER, itemId: "msg_1", aliases: ["shown-1"] }), between, heard(6, { messageId: "shown-1", text: ANSWER })])).toEqual(["Is it?", ANSWER, "And this?"]);
  });

  it("is one row when each source also counts its own occurrences", async () => {
    const saved = (at: number, more: object) => record(at, "text", { text: ANSWER, itemId: "msg_1", occurrenceId: `nexus-occurrence:v1:saved-${at}`, ...more });
    expect(await drawn([sent, saved(3, {}), between, saved(6, { aliases: ["shown-1"] }), heard(3, { messageId: "msg_1", text: ANSWER }), heard(6, { messageId: "msg_1", aliases: ["shown-1"], text: ANSWER })])).toEqual(["Is it?", ANSWER, "And this?"]);
  });

  it("shows the copy that knows more", async () => {
    const half = ANSWER.slice(0, 40);
    expect(await drawn([sent, record(3, "text", { text: half, itemId: "msg_1" }), between, record(6, "text", { text: ANSWER, itemId: "msg_1", aliases: ["shown-1"] })])).toEqual(["Is it?", ANSWER, "And this?"]);
    expect(await drawn([sent, first, between, heard(6, { messageId: "msg_1", aliases: ["shown-1"], text: half })])).toEqual(["Is it?", ANSWER, "And this?"]);
    expect(await drawn([sent, record(3, "text", { text: half, itemId: "msg_1" }), between, heard(6, { messageId: "msg_1", aliases: ["shown-1"], text: ANSWER })])).toEqual(["Is it?", ANSWER, "And this?"]);
  });
});

it("shows a step with its result, whichever copy has it", async () => {
  const bare = (id: string, more = {}) => record(4, "tool_call", { id, tool: "Bash", input: {}, status: "completed", ...more });
  expect(await drawn([sent, bare("toolu_1"), between, heard(6, { ...step("toolu_1", "done", "seen"), aliases: ["call-1"] })])).toEqual(["Is it?", "toolu_1:seen", "And this?"]);
  expect(await drawn([sent, bare("call-1"), between, heard(6, { ...step("toolu_1", "done", "seen"), aliases: ["call-1"] })])).toEqual(["Is it?", "toolu_1:seen", "And this?"]);
  expect(await drawn([sent, work, between, record(6, "tool_call", { id: "toolu_1", aliases: ["call-1"], tool: "Bash", status: "in_progress" })])).toEqual(["Is it?", "toolu_1:seen", "And this?"]);
  expect(await drawn([heard(4, step("toolu_1", "done", "seen")), heard(6, { ...step("toolu_1", "unknown"), aliases: ["call-1"] })])).toEqual(["toolu_1:seen"]);
});

it("shows a person's message once under the number it was sent with", async () => {
  const own = { text: "Is it?", clientMessageId: "lens:1", aliases: ["claude_user:p:99"] };
  expect(await drawn([sent, record(2, "user_input", own), first])).toEqual(["Is it?", ANSWER]);
  expect(await drawn([record(1, "user_input", { text: "Is it?", clientMessageId: "claude_user:p:99" }), record(2, "user_input", own), first])).toEqual(["Is it?", ANSWER]);
  expect(await drawn([heard(1, { role: "operator", messageId: "claude_user:p:99", text: "Is it?" }), heard(2, { role: "operator", messageId: "lens:1", aliases: ["claude_user:p:99"], text: "Is it?" })])).toEqual(["Is it?"]);
});

describe("what was really said twice", () => {
  it("stays twice: other ids are other messages, also beside one that has aliases", async () => {
    const again = record(7, "user_input", { text: "Is it?", clientMessageId: "lens:3", aliases: ["claude_user:p:200"] });
    expect(await drawn([sent, first, between, again, record(8, "text", { text: ANSWER, itemId: "msg_2", aliases: ["shown-2"] })])).toEqual(["Is it?", ANSWER, "And this?", "Is it?", ANSWER]);
  });

  it("stays twice when a program counts its ids anew, and a copy of the second joins the second", async () => {
    const rows = [heard(1, { messageId: "item_1", text: "One" }), heard(2, { role: "operator", messageId: "lens:2", text: "And?" }), heard(3, { messageId: "item_1", text: "Two" }), heard(4, { messageId: "item_1", aliases: ["shown-1"], text: "Two" })];
    expect(await drawn(rows)).toEqual(["One", "And?", "Two"]);
  });
});

it("leaves everything as it is when nothing names another id", () => {
  const rows = [sent, first, work, between, heard(3, { messageId: "msg_1", text: ANSWER }), heard(6, { messageId: "shown-1", text: ANSWER }), heard(7, { messageId: "msg_9", aliases: [], text: "x" })];
  expect(oneRowPerItem(rows, () => false)).toBe(rows);
});

describe("duplicate live rows without aliases", () => {
  it("collapses two live rows sharing the exact same non-empty messageId and empty aliases", async () => {
    const firstCopy = heard(3, { messageId: "msg_1", aliases: [], text: ANSWER });
    const secondCopy = heard(4, { messageId: "msg_1", aliases: [], text: ANSWER });
    expect(await drawn([sent, firstCopy, secondCopy])).toEqual(["Is it?", ANSWER]);
    expect(oneRowPerItem([firstCopy, secondCopy], () => false)).toHaveLength(1);
  });

  it("collapses a replayed live duplicate sharing messageId even across an operator turn", async () => {
    const rows = [
      heard(1, { role: "operator", messageId: "lens:1", text: "Is it?" }),
      heard(2, { messageId: "msg_1", aliases: [], text: ANSWER }),
      heard(3, { role: "operator", messageId: "lens:2", text: "And this?" }),
      heard(4, { messageId: "msg_1", aliases: [], text: ANSWER }),
    ];
    expect(await drawn(rows)).toEqual(["Is it?", ANSWER, "And this?"]);
  });

  it("collapses adjacent partial or incomplete live copies with the same messageId and keeps the fuller text", async () => {
    const half = ANSWER.slice(0, 30);
    expect(await drawn([
      heard(2, { messageId: "msg_1", aliases: [], text: half, settled: false }),
      heard(3, { messageId: "msg_1", aliases: [], text: ANSWER, settled: true }),
    ])).toEqual([ANSWER]);
  });

  it("collapses duplicate live rows with empty aliases and reconciles with a saved aliased copy", async () => {
    const savedAliased = record(6, "text", { text: ANSWER, itemId: "msg_1", aliases: ["shown-1"] });
    const rows = [
      sent,
      savedAliased,
      heard(3, { messageId: "msg_1", aliases: [], text: ANSWER }),
      heard(4, { messageId: "msg_1", aliases: [], text: ANSWER }),
    ];
    expect(await drawn(rows)).toEqual(["Is it?", ANSWER]);
  });

  it("never collapses distinct messageIds by identical text alone", async () => {
    const rows = [
      heard(1, { messageId: "msg_1", aliases: [], text: ANSWER }),
      heard(2, { messageId: "msg_2", aliases: [], text: ANSWER }),
    ];
    expect(oneRowPerItem(rows, () => false)).toBe(rows);
    expect(await drawn(rows)).toEqual([ANSWER, ANSWER]);
  });

  it("keeps distinct explicit turns separate even when messageId and text match", async () => {
    const rows = [
      heard(1, { messageId: "item_1", turnId: "turn_1", aliases: [], text: "OK" }),
      heard(2, { role: "operator", messageId: "lens:2", text: "Again?" }),
      heard(3, { messageId: "item_1", turnId: "turn_2", aliases: [], text: "OK" }),
    ];
    expect(await drawn(rows)).toEqual(["OK", "Again?", "OK"]);
  });

  it("treats an operator row without a messageId as a turn boundary", async () => {
    const rows = [
      heard(1, { messageId: "item_1", aliases: [], text: "Done" }),
      heard(2, { role: "operator", messageId: null, text: "Now do step 2" }),
      heard(3, { messageId: "item_1", aliases: [], text: "Done. Step 2 complete." }),
    ];
    expect(await drawn(rows)).toEqual(["Done", "Now do step 2", "Done. Step 2 complete."]);
  });

  it("prefers the settled copy over an equal-length incomplete first copy", () => {
    const openCopy = heard(1, { messageId: "msg_1", aliases: [], text: "OK", settled: false });
    const settledCopy = heard(2, { messageId: "msg_1", aliases: [], text: "OK", settled: true });
    const result = oneRowPerItem([openCopy, settledCopy], (row) => row.settled === false);
    expect(result).toHaveLength(1);
    expect(result[0]?.settled).toBe(true);
    expect(result[0]?.id).toBe(settledCopy.id);
    expect(result[0]?.when).toBe(openCopy.when);
  });

  it("keeps live rows with distinct explicit occurrenceIds separate even with the same messageId and text", () => {
    const firstCopy = heard(1, { occurrenceId: "occ-1", messageId: "msg_1", aliases: [], text: ANSWER });
    const secondCopy = heard(2, { occurrenceId: "occ-2", messageId: "msg_1", aliases: [], text: ANSWER });
    expect(oneRowPerItem([firstCopy, secondCopy], () => false)).toHaveLength(2);
    const nullOcc = heard(3, { occurrenceId: null, messageId: "msg_1", aliases: [], text: ANSWER });
    expect(oneRowPerItem([nullOcc, secondCopy], () => false)).toHaveLength(2);
  });

  it("keeps non-prefix divergent live text separate even when one copy is incomplete", () => {
    const firstCopy = heard(1, { messageId: "msg_1", aliases: [], text: "first chunk", settled: true });
    const secondCopy = heard(2, { messageId: "msg_1", aliases: [], text: "different", settled: false });
    expect(oneRowPerItem([firstCopy, secondCopy], (row) => row.settled === false)).toHaveLength(2);
  });

  it("preserves saved occurrenceId when only duplicate unaliased live rows share the messageId", () => {
    const savedRow = record(1, "text", { itemId: "msg_1", occurrenceId: "occ-saved", text: ANSWER });
    const liveA = heard(2, { occurrenceId: null, messageId: "msg_1", aliases: [], text: ANSWER });
    const liveB = heard(3, { occurrenceId: "occ-live", messageId: "msg_1", aliases: [], text: ANSWER });
    const result = oneRowPerItem([savedRow, liveA, liveB], () => false);
    const savedOut = result.find((row) => row.evidence);
    const data = (savedOut?.evidence?.entry.record.payload as { event: { document: { data: Record<string, unknown> } } }).event.document.data;
    expect(data.occurrenceId).toBe("occ-saved");
    expect(result).toHaveLength(3);
  });

  it("keeps distinct explicit live occurrences separate in final projection for long identical text", async () => {
    const longText = "x".repeat(90);
    const firstCopy = heard(1, { occurrenceId: "occ-1", messageId: "msg_1", aliases: [], text: longText });
    const secondCopy = heard(2, { occurrenceId: "occ-2", messageId: "msg_1", aliases: [], text: longText });
    expect(await drawn([firstCopy, secondCopy])).toEqual([longText, longText]);
  });

  it("does not overwrite an unaliased saved occurrence with duplicate live rows of a different occurrence", () => {
    const savedRow = record(1, "text", { itemId: "msg_1", occurrenceId: "occ-saved", text: "short" });
    const liveText = "y".repeat(90);
    const liveA = heard(2, { occurrenceId: "occ-live", messageId: "msg_1", aliases: [], text: liveText });
    const liveB = heard(3, { occurrenceId: "occ-live", messageId: "msg_1", aliases: [], text: liveText });
    const result = oneRowPerItem([savedRow, liveA, liveB], () => false);
    const savedOut = result.find((row) => row.evidence);
    const data = (savedOut?.evidence?.entry.record.payload as { event: { document: { data: Record<string, unknown> } } }).event.document.data;
    expect(data.occurrenceId).toBe("occ-saved");
    expect(data.text).toBe("short");
  });
});

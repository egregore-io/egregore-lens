import { describe, expect, it } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { chatRowsToRenderableTurns } from "@/ui/features/chat/lens-copilot/adapters/chatRowsToRenderableTurns";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { createArranger } from "@/ui/features/chat/versions/turns";
import { sanitizeRowForLocalCache } from "./chatCacheProjection";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { describeHarnessNotice, describeSystemNotice, makeDescribeSignal } from "./chatRowEvents";
import { NEXUS_HARNESS_NOTICE_KIND } from "./harnessNotice";
import { taskNotification } from "./harnessNoticeFixtures";
import { NEXUS_SYSTEM_NOTICE_KIND } from "./injectedSystemNotice";
import { NEXUS_SIGNAL_KIND } from "./signalTile";

const no = () => {};
const nothing = () => null;
registerChatRowRenderer(NEXUS_HARNESS_NOTICE_KIND, nothing, "noted", describeHarnessNotice);
registerChatRowRenderer(NEXUS_SYSTEM_NOTICE_KIND, nothing, "noted", describeSystemNotice);
registerChatRowRenderer(NEXUS_SIGNAL_KIND, nothing, "noted", makeDescribeSignal({ chat: no, task: no, decision: no, file: no }));

const row = (key: string, more: Partial<NexusConversationRow> = {}) =>
  ({ key, author: "builder", authorKind: "claude", sessionId: "s", mine: false, when: 1, body: `${key} words`, markdownSettled: true, ...more }) as NexusConversationRow;
const mine = (key: string, body: string, more = {}) => row(key, { mine: true, author: "me", authorKind: "human", body, ...more });
const ran = (key: string) => row(key, { body: "", tool: { id: key, name: "Bash", status: "done", args: "{}", result: "ok" } as never });

const OUTSIDE: [string, NexusConversationRow][] = [
  ["a message from another agent, which is not drawn", mine("outside", '<nexus from="Reviewer" kind="dm" id="m_0123456789abcdef0123">\nPlease look at this.\n</nexus>')],
  ["a notification", mine("outside", "[stuck-watch] nothing was said for 20 minutes")],
  ["a finished background task", mine("outside", taskNotification("t1", 'Agent "Check it" finished', "completed", "All good."))],
  ["a comment", mine("outside", JSON.stringify({ type: "message-thread", source: "action-board", payload: { id: "T-12/TH-1", type: "task", seq: 1, content: "And this?" } }))],
  ["the person", mine("outside", "Go on", { clientMessageId: "c2" })],
];
// How the end of a turn is known: told while it runs, read from the record, kept for the first picture after a reload, or not at all.
const ENDS: [string, (row: NexusConversationRow) => NexusConversationRow][] = [
  ["live", (one) => ({ ...one, liveTurnEnded: true })],
  ["after a reload", (one) => ({ ...one, recordedTurnEnded: true })],
  ["from the cache", (one) => sanitizeRowForLocalCache({ ...one, liveTurnEnded: true })!],
  ["when nobody says it", (one) => one],
];

function turns(rows: NexusConversationRow[], form: "today" | "sleek" | "detailed", inFlight = false) {
  const contract = buildNexusChatContract({ chatPlane: createChatPlaneContract(), mode: "session", target: "builder", operatorName: "me", rows, inFlight, onSubmit: async () => {} } as never);
  const built = chatRowsToRenderableTurns({ bootError: null, inFlight, ready: true, rows: contract.core.transcript.rows as never });
  return form === "today" ? built : createArranger()(built, { folded: form === "sleek", inFlight });
}
/** The words that stand by themselves, outside of any line of work. */
const standing = (...args: Parameters<typeof turns>) => turns(...args).flatMap((turn) =>
  turn.kind === "turn" && !turn.work ? turn.items.flatMap((item) => (item.kind === "message" ? [item.item.id] : [])) : []);

describe.each(OUTSIDE)("an answer before %s", (_what, outside) => {
  it.each(ENDS)("is never folded, %s", (_when, end) => {
    const rows = [mine("question", "Do it", { clientMessageId: "c1" }), ran("a"), end(row("answer")), outside, ran("b"), end(row("second"))];
    for (const form of ["today", "sleek", "detailed"] as const) for (const inFlight of [false, true]) {
      expect(standing(rows, form, inFlight)).toEqual(expect.arrayContaining(["question", "answer", "second"]));
      // Also before the second answer is there.
      expect(standing(rows.slice(0, -1), form, inFlight)).toContain("answer");
    }
  });
});

it("knows a message that is not drawn only by the row after it", () => {
  const rows = [row("answer"), OUTSIDE[0]![1], row("next")];
  const drawn = turns(rows, "today").flatMap((turn) => (turn.kind === "turn" ? turn.items.flatMap((item) => (item.kind === "message" ? [item.item] : [])) : []));
  expect(drawn.map((one) => [one.id, one.metadata?.startsTurn])).toEqual([["answer", undefined], ["next", true]]);
});

it("leaves words between two steps of one turn standing too", () => {
  const rows = [mine("question", "Do it", { clientMessageId: "c1" }), row("way"), ran("a"), row("answer", { recordedTurnEnded: true })];
  expect(standing(rows, "sleek")).toEqual(["question", "way", "answer"]);
  expect(standing(rows, "detailed")).toEqual(["question", "way", "answer"]);
});

it("keeps incoming messages and background completions inside one run until the person writes", () => {
  const envelope = (i: number) => `<nexus from="reviewer" kind="agent" scope="dm" id="m_${i}">Update ${i}</nexus>`;
  for (const form of ["sleek", "detailed"] as const) for (const live of [true, false]) {
    const rows = [mine("prompt", "Check it")];
    for (let i = 0; i < 10; i++) {
      rows.push({ ...ran(`command-${i}`), ...(live ? { liveTurnEnded: true } : { recordedTurnEnded: true }) });
      if (i === 1) rows.push(mine("in-first", envelope(0)), mine("in-second", envelope(1)));
      if (i === 2 || i === 3) rows.push(mine(`in-${i}`, envelope(i)));
      if (i === 6) rows.push(mine("wake", "Check progress", { isMeta: true, wakeupSource: "scheduled" }));
      if (i === 4 || i === 7) rows.push(mine(`task-${i}`, taskNotification(String(i), "Background command finished", "completed")));
    }
    const course = turns(rows, form, live);
    const work = course.flatMap(turn => turn.kind === "turn" && turn.work ? [turn.items] : []);
    expect(work).toHaveLength(1);
    expect(work[0]!.flatMap(item => item.kind === "tool-call-group" ? item.item.calls : [])).toHaveLength(10);
    expect(work[0]!.flatMap(item => item.kind === "message" ? [item.item.metadata?.incomingSender] : []))
      .toEqual(["reviewer", "reviewer", "reviewer", undefined, undefined, undefined]);
    const first = work[0]!.find(item => item.kind === "message");
    expect(first?.item).toMatchObject({ role: "system", content: "Update 0\n\nUpdate 1", metadata: { incomingCount: 2 } });
    rows.splice(11, 0, mine("person", envelope(4), { clientMessageId: "lens:nexus:operator:input" }));
    const interrupted = turns(rows, form, live);
    expect(interrupted.flatMap(turn => turn.kind === "turn" ? [turn.work ? "work" : turn.items[0]!.key] : []))
      .toEqual(["prompt", "work", "person", "work"]);
  }
});

it("keeps a program wrapper among steps while a literal paste breaks the fold", () => {
  const body = "<internal_request>Check <inner>status</inner>";
  const rows = [ran("start"), mine("program", body, { isMeta: true }), ran("middle"),
    mine("paste", body, { turnOrigin: "prompt" }), ran("end")];
  for (const form of ["sleek", "detailed"] as const) {
    const course = turns(rows, form);
    expect(course.flatMap(turn => turn.kind === "turn" ? [turn.work ? "work" : turn.items[0]!.key] : []))
      .toEqual(["work", "paste", "work"]);
    expect(standing(rows, form)).toEqual(["paste"]);
  }
});

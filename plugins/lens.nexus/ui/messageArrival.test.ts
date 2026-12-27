// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const GATEWAY = "http://127.0.0.1:4100";
const LANE = { agentId: "agent", sessionId: "session" };
/** Nexus gives another one to everybody after it was started again. */
let generation = "g";
const made: NexusUi[] = [];
afterEach(() => {
  generation = "g";
  made.splice(0).forEach(ui => ui.dispose());
  vi.useRealTimers();
});

type Answer = "taken" | "lost" | Record<string, unknown>;

async function chat({ submissions, recovery }: { submissions?: () => object; recovery?: (args: Record<string, unknown>) => unknown } = {}) {
  vi.useFakeTimers();
  let connected = true;
  let parked: object | null = null;
  let answer: Answer = "taken";
  let beforeReply: (() => void) | null = null;
  const listeners = new Map<string, (payload: unknown) => void>();
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    switch (verb) {
      case "status": return { configured: true, connected, gatewayUrl: GATEWAY, recordingMode: "gateway" };
      case "members": return { members: [{ name: "one", ...LANE, agent: "claude", presence: "online" }] };
      case "threads": return { threads: [] };
      case "queue_snapshot": return { sessionId: LANE.sessionId, commands: [], sourceGeneration: generation, seq: 1, revision: 1 };
      case "observe_tail": return { events: [], turnActive: false, live: true, activityLive: true, sourceGeneration: generation, streamError: parked, ...(args.withSubmissions ? { submissions: submissions?.() ?? { open: 0, dismissed: [] } } : {}) };
      case "session_transcript": return { events: [], head: null, cursors: {}, has_before: false, has_after: false };
      case "submission_recovery": return recovery?.(args) ?? { sessionId: LANE.sessionId, sourceGeneration: generation, entries: [], dismissed: [] };
      case "prompt": case "steer": {
        beforeReply?.();
        if (answer === "lost") throw new Error("the reply was lost");
        return { sessionId: LANE.sessionId, clientMessageId: args.clientMessageId, sourceGeneration: generation, accepted: true, delivery: "native",
          ...(verb === "prompt" && { disposition: "acknowledged" }), ...(typeof answer === "object" && answer) };
      }
      default: return {};
    }
  });
  const ui = new NexusUi({
    backend: { invoke }, storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn(),
    events: { on: (stream: string, listener: (payload: unknown) => void) => { listeners.set(stream, listener); return () => listeners.delete(stream); } },
  } as unknown as PluginContext);
  made.push(ui);
  const later = (ms = 20) => vi.advanceTimersByTimeAsync(ms);
  await ui.store.refresh();
  ui.retainSessionObserver("one", LANE.sessionId, LANE);
  await ui.bootstrapSession("one", LANE.sessionId, true, LANE);
  await later();
  let seq = 10;
  return {
    ui, invoke, later, whileSending: (what: (() => void) | null) => { beforeReply = what; },
    asked: () => invoke.mock.calls.filter(([verb]) => verb === "submission_recovery").map(([, args]) => args!),
    sent: () => invoke.mock.calls.filter(([verb]) => verb === "prompt" || verb === "steer").map(([, args]) => args!.clientMessageId),
    say: async (id: string, how: Answer = "taken", steer = false) => {
      answer = how;
      await (steer ? ui.steerSession("one", `Text ${id}`, id, LANE) : ui.send("session", "one", `Text ${id}`, { clientMessageId: id, sessionAuthority: LANE }));
      await later();
    },
    /** Nexus's own word on a message, as its events bring it. */
    emit: async (payload: object) => {
      listeners.get("session-stream")!({ session: "one", gateway: GATEWAY, agentId: LANE.agentId, runtimeSessionId: LANE.sessionId, sourceGeneration: generation, ...payload });
      await later();
    },
    news: (id: string, state = "completed") => {
      listeners.get("session-stream")!({ session: "one", gateway: GATEWAY, agentId: LANE.agentId, runtimeSessionId: LANE.sessionId, sourceGeneration: generation,
        op: "queue_transition", queueSequence: ++seq, command: { commandId: `cmd-${id}`, clientMessageId: id, sessionId: LANE.sessionId, text: `Text ${id}`,
          state, sequence: seq, revision: 2, createdAt: 1, correlationOwned: true } });
    },
    connection: async (up: boolean) => { connected = up; await ui.store.refresh(); await later(); },
    /** Opens the chat anew while its stream is parked on an error, which the read says and no event. */
    reopen: async (error: object | null = null) => { parked = error; await ui.bootstrapSession("one", LANE.sessionId, true, LANE); await later(); },
    shown: (id: string) => ui.sessionOutgoing.project(ui.sessionLaneKey("one", LANE), ui.sessionConversationRows("one", "me", LANE), "me")
      .filter(row => row.mine && row.body === `Text ${id}`)
      .map(row => [row.outgoingStatus ?? null, Boolean(row.outgoingRetryable)]),
    evidence: (id: string) => [...ui.sessionStream.getSnapshot(ui.sessionLaneKey("one", LANE)).queueCommands]
      .filter(([key, command]) => command.clientMessageId === id && !ui.sessionStream.isQueueCommandDismissed(ui.sessionLaneKey("one", LANE), key)).map(([, command]) => command).map(command => command.deliveryEvidence ?? command.state),
  };
}

const nowhere = (...ids: string[]) => () => ({ sessionId: LANE.sessionId, sourceGeneration: generation, dismissed: [],
  entries: ids.map(id => ({ clientMessageId: id, text: `Text ${id}`, createdAt: 1, operation: "prompt", status: "searching", command: null })) });

it("asks nothing about twenty messages over a connection that holds, nor after it was lost", async () => {
  const f = await chat();
  for (let index = 0; index < 20; index++) {
    await f.say(`m${index}`, "taken", index % 5 === 4);
    f.news(`m${index}`, "started");
    await f.later(400);
    f.news(`m${index}`);
  }
  await f.later(120_000);
  expect(f.asked()).toHaveLength(0);
  await f.connection(false);
  await f.connection(true);
  await f.later(120_000);
  expect(f.asked()).toHaveLength(0);
});

it("asks once for a lost reply, once more after a lost connection, and never once the message is known", async () => {
  let open = 0;
  const f = await chat({ submissions: () => ({ open, dismissed: [] }), recovery: nowhere("lost") });
  await f.say("known");
  await f.say("heard", "lost");
  open = 1;
  f.news("heard");
  await f.later(120_000);
  expect(f.asked()).toHaveLength(1);
  await f.say("lost", "lost");
  await f.later(120_000);
  expect(f.asked()).toHaveLength(2);
  expect(f.evidence("lost")).toEqual(["ack_pending_uncertain"]);
  await f.connection(false);
  await f.later(120_000);
  expect(f.asked()).toHaveLength(2);
  await f.connection(true);
  // The chat reads itself anew, and is told that a message was left open.
  await f.ui.bootstrapSession("one", LANE.sessionId, true, LANE);
  await f.later(120_000);
  expect(f.asked()).toHaveLength(3);
  // What is known goes along, so that nobody looks for it.
  expect(f.asked().at(-1)!.reconciled).toEqual([{ clientMessageId: "heard", commandId: "cmd-heard" }]);
  f.news("lost");
  await f.later();
  await f.connection(false);
  await f.connection(true);
  await f.later(120_000);
  expect(f.asked()).toHaveLength(3);
  expect(f.sent()).toEqual(["known", "heard", "lost"]);
});

it("does not take a redirect for known before Nexus speaks of it, but asks only after a lost connection", async () => {
  const f = await chat({ recovery: nowhere("turn") });
  await f.say("turn", "taken", true);
  await f.later(120_000);
  expect(f.asked()).toHaveLength(0);
  await f.connection(false);
  await f.connection(true);
  await f.later(120_000);
  expect(f.asked()).toHaveLength(1);
  expect(f.evidence("turn")).toEqual(["ack_pending_uncertain"]);
});

it("leaves nothing open when Nexus speaks of a message before its reply comes", async () => {
  const f = await chat();
  for (const [id, steer] of [["prompt", false], ["redirect", true]] as const) {
    f.whileSending(() => f.news(id, "started"));
    const said = f.say(id, "taken", steer);
    await f.later(100);
    await said;
    f.whileSending(null);
    f.news(id);
    await f.later(1000);
    expect(f.evidence(id).filter(word => word === "reconciling" || word === "ack_pending_uncertain"), id).toEqual([]);
  }
  await f.connection(false);
  await f.connection(true);
  await f.later(120_000);
  expect(f.asked()).toHaveLength(0);
});

it("shows with one question that Nexus refused a redirect, whether its record is ready at once or its event comes later", async () => {
  for (const ready of [true, false]) {
    const record = (state: string) => ({ commandId: "cmd-turn", clientMessageId: "turn", sessionId: LANE.sessionId, text: "Text turn", mode: "redirect",
      state, seq: 30, sequence: 30, revision: 2, correlationOwned: true, ...(state === "failed" && { error: "no active turn to steer", errorCode: -32006 }) });
    const f = await chat({ recovery: () => ({ sessionId: LANE.sessionId, sourceGeneration: "g", dismissed: [], entries: [{ clientMessageId: "turn", text: "Text turn",
      createdAt: 1, operation: "steer", status: "accepted", lookupSequence: 30, lookupRevision: 30, command: record(ready ? "failed" : "started") }] }) });
    await f.say("turn", { accepted: undefined, disposition: "ack_pending_uncertain" }, true);
    await f.later(2_000);
    if (!ready) await f.emit({ op: "queue_transition", queueSequence: 31, command: { ...record("failed"), seq: 31, sequence: 31, revision: 3 } });
    await f.later(120_000);
    expect(f.asked()).toHaveLength(1);
    const rows = [...f.ui.sessionStream.getSnapshot(f.ui.sessionLaneKey("one", LANE)).queueCommands.values()];
    expect(rows.map(row => [row.commandId, row.state, row.error, row.deliveryEvidence])).toEqual([["cmd-turn", "failed", "no active turn to steer", undefined]]);
    expect(f.sent()).toEqual(["turn"]);
    expect(f.ui.awaitedAnswers.get(f.ui.sessionLaneKey("one", LANE))).toBeUndefined();
  }
});

it("asks again only while the question itself gets no answer", async () => {
  let fails = 2;
  const f = await chat({ recovery: () => { if (fails-- > 0) throw new Error("unavailable"); return nowhere("lost")(); } });
  await f.say("lost", "lost");
  await f.later(120_000);
  expect(f.asked()).toHaveLength(3);
  expect(f.evidence("lost")).toEqual(["ack_pending_uncertain"]);
});

it("asks once after a restart, and only when a message was left open", async () => {
  const open = await chat({ submissions: () => ({ open: 1, dismissed: [] }), recovery: nowhere("before") });
  await open.later(120_000);
  expect(open.asked()).toHaveLength(1);
  expect(open.evidence("before")).toEqual(["ack_pending_uncertain"]);
  expect(open.sent()).toEqual([]);
});

it("keeps a dismissed row away after a restart without asking about any message", async () => {
  const f = await chat({ submissions: () => ({ open: 0, dismissed: [{ commandId: "cmd-gone", clientMessageId: "gone", evidence: "other" }] }) });
  f.news("gone", "failed");
  f.news("here", "failed");
  await f.later(120_000);
  expect(f.ui.queueProjection("one", LANE).messages.map(row => row.commandId)).toEqual(["cmd-here"]);
  expect(f.asked()).toHaveLength(0);
});

it("asks about a message that Nexus has only while the live stream of the chat is down, until it is done", async () => {
  let state = "started";
  const f = await chat({ recovery: args => ({ sessionId: LANE.sessionId, sourceGeneration: generation, dismissed: [],
    entries: (args.named as string[] ?? []).map(id => ({ clientMessageId: id, text: "Text", createdAt: 1, operation: "prompt", status: "accepted", lookupSequence: 40, lookupRevision: 40,
      command: { commandId: `cmd-${id}`, clientMessageId: id, sessionId: LANE.sessionId, text: "Text", state, mode: "queue", seq: state === "started" ? 30 : 40, revision: 3, correlationOwned: true } })) }) });
  await f.say("running", "lost");
  f.news("running", "started");
  await f.later(120_000);
  const before = f.asked().length;
  await f.emit({ op: "stream_error", active: true, closeCode: 1011, closeReason: "boom", count: 3 });
  await f.later(1_500);
  expect(f.asked().slice(before).map(args => args.named)).toEqual([["running"], ["running"]]);
  state = "completed";
  await f.later(120_000);
  expect(f.asked()).toHaveLength(before + 3);
  await f.emit({ op: "stream_error", active: true, closeCode: 1011, closeReason: "boom", count: 4 });
  await f.later(120_000);
  expect(f.asked()).toHaveLength(before + 3);
});

const accepted = (id: string, state = "completed", more: object = {}) => ({ clientMessageId: id, text: `Text ${id}`, createdAt: 1, operation: "prompt", status: "accepted",
  lookupSequence: 40, lookupRevision: 40, command: { commandId: `cmd-${id}`, clientMessageId: id, sessionId: LANE.sessionId, text: `Text ${id}`, mode: "queue", state,
    seq: 40, revision: 3, correlationOwned: true, ...more } });

it("names a message it is unsure of, also when only the reply to the window was lost, and settles it after the connection is back", async () => {
  for (const next of ["g", "h"]) {
    generation = "g";
    let up = true;
    // Lens's own record says that it has arrived. So nobody looks for it, unless the chat names it.
    const f = await chat({ recovery: args => {
      if (!up) throw new Error("gone");
      return { sessionId: LANE.sessionId, sourceGeneration: generation, dismissed: [], entries: (args.named as string[] ?? []).map(id => accepted(id)) };
    } });
    up = false;
    await f.say("quiet", "lost");
    await f.connection(false);
    generation = next;
    up = true;
    await f.connection(true);
    await f.reopen();
    await f.later(120_000);
    expect(f.evidence("quiet"), next).toEqual(["completed"]);
    expect(f.asked().at(-1)!.named).toEqual(["quiet"]);
    expect(f.sent()).toEqual(["quiet"]);
  }
});

it("lets nobody send an unconfirmed message again until Nexus says that it did not go out", async () => {
  let entries: object[] = [];
  const f = await chat({ recovery: () => ({ sessionId: LANE.sessionId, sourceGeneration: "g", dismissed: [], entries }) });
  entries = (nowhere("early")() as { entries: object[] }).entries;
  await f.say("early", "lost");
  await f.later(120_000);
  expect(f.shown("early")).toEqual([["unconfirmed", false]]);
  for (const { key } of f.ui.sessionOutgoing.project(f.ui.sessionLaneKey("one", LANE), [], "me")) {
    await expect(f.ui.retrySessionOutgoing("one", key, LANE)).rejects.toThrow("no longer be retried");
  }
  await expect(f.ui.retryQueuedMessage("one", "early", LANE)).resolves.toBeUndefined();
  expect(f.sent()).toEqual(["early"]);
  entries = [accepted("early", "failed", { error: "refused", errorCode: -32001 })];
  await f.connection(false);
  await f.connection(true);
  await f.later(1_000);
  // Nexus's own record says so. Now it may go once more, as the same message.
  expect(f.ui.queueProjection("one", LANE).messages.map(row => [row.commandId, row.state, row.deliveryEvidence])).toEqual([["cmd-early", "failed", undefined]]);
  expect(f.sent()).toEqual(["early"]);
  await f.ui.retryQueuedMessage("one", "cmd-early", LANE).catch(() => {});
  expect(f.sent()).toEqual(["early", "early"]);
});

it("follows an unfinished message also when the read that opens the chat says that its stream is down", async () => {
  let state = "started";
  const f = await chat({ recovery: args => ({ sessionId: LANE.sessionId, sourceGeneration: "g", dismissed: [],
    entries: (args.named as string[] ?? []).map(id => accepted(id, state, state === "started" ? { seq: 30 } : {})) }) });
  await f.say("running");
  await f.say("other", "lost");
  f.news("other", "started");
  await f.later(120_000);
  const before = f.asked().length;
  await f.reopen({ closeCode: 1011, closeReason: "boom", count: 3 });
  expect(f.asked().slice(before).map(args => args.named)).toEqual([["other"]]);
  state = "completed";
  await f.later(120_000);
  expect(f.evidence("other")).toEqual(["completed"]);
  expect(f.asked()).toHaveLength(before + 2);
});

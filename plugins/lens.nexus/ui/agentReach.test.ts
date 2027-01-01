import { afterEach, expect, it, vi } from "vitest";
import type { ReachableAgent } from "@/stores/workbench/agentReach";
import { createAgentReach, writtenToLast } from "./agentReach";
import { AwaitedAnswers } from "./awaitedAnswers";
import { questionRow } from "./questionPlace";
import type { NexusUi, WrittenMessage } from "./runtime";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import { forgetWrittenToForTest, readWrittenTo } from "./writtenTo";

afterEach(forgetWrittenToForTest);
const agent = (name: string) => ({ key: `a_${name}`, name }) as ReachableAgent;

it("puts those written to from here before those who only spoke", () => {
  const spoken = new Map([["mason", 90], ["tiler", 80], ["scout", 70]]);
  expect(writtenToLast(["mason", "tiler", "scout", "roofer"].map(agent), { a_scout: 10, a_tiler: 20 }, spoken)).toEqual(["a_tiler", "a_scout", "a_mason"]);
});

it("tells of the answer to what was written, also with the chat closed, and stops listening then", () => {
  const member = { name: "mason", agentId: "a_mason", sessionId: "s_mason", presence: "online", agent: "claude", kind: "agent" };
  const stream = { turnEndRevision: 1, turnFailure: null, deliveryEvents: new Map(), queueCommands: new Map(), rows: new Map() };
  const answersElsewhere = new AwaitedAnswers();
  const release = vi.fn();
  let written!: (message: WrittenMessage) => void;
  const ui = {
    answersElsewhere,
    onWritten: (listener: typeof written) => { written = listener; return () => {}; },
    store: { getSnapshot: () => ({ status: { connected: true, gatewayUrl: "http://here/" }, avatars: new Map(), members: [member] }) },
    memberForAgent: () => member, identityName: () => "host",
    retainSessionObserver: vi.fn(() => release),
    sessionConversationRows: () => [
      { key: "0", mine: true, messageId: "m", body: "Build it" },
      { key: "1", mine: false, body: "**Built.** Have a look\nand more" },
      { key: "2", mine: true, body: "Thanks" },
    ],
  } as unknown as NexusUi;
  const reach = createAgentReach(ui);
  const write = () => {
    answersElsewhere.begin("lane", "m", stream.turnEndRevision, false);
    written({ lane: "lane", target: "mason" });
  };
  write();
  expect(readWrittenTo("http://here")).toHaveProperty("a_mason");
  const look = () => answersElsewhere.observe({ getSnapshot: () => stream } as never);
  look();
  expect(reach.notices.getSnapshot()).toEqual([]);
  stream.turnEndRevision = 2;
  look();
  expect(reach.notices.getSnapshot()).toMatchObject([{ kind: "answer", name: "mason", text: "Built. Have a look" }]);
  expect(release).toHaveBeenCalledOnce();
  write();
  Object.assign(stream, { turnActive: true });
  look();
  Object.assign(stream, { turnActive: false, turnFailure: { reason: "gone", ts: Date.now() + 1 } });
  look();
  expect(reach.notices.getSnapshot()).toMatchObject([{ kind: "failed", name: "mason" }]);
  reach.notices.dismiss(reach.notices.getSnapshot().map(({ key }) => key));
  expect(reach.notices.getSnapshot()).toEqual([]);
  reach.dispose();
});

it("finds where a question came up, and says when it knows only the time", () => {
  const row = (key: string, when: number, body: string, mine = false) => ({ key, when, body, mine, messageId: `m_${key}` });
  const minute = 60_000;
  const rows = [row("early", 10 * minute, "Good morning"), row("asked", 40 * minute, "I asked you D-12: which name?"), row("mine", 41 * minute, "D-12 again", true), row("late", 200 * minute, "D-12 is still open")];
  expect(questionRow(rows, { key: "q", messageId: "m_late" })).toEqual({ key: "late", sure: true });
  expect(questionRow(rows, { key: "q", ref: "D-12", askedAt: 42 * minute })).toEqual({ key: "asked", sure: true });
  expect(questionRow(rows, { key: "q", ref: "D-1", askedAt: 42 * minute })).toEqual({ key: "asked", sure: false });
  expect(questionRow(rows, { key: "q", title: "**Which name**, please?", askedAt: 42 * minute })).toEqual({ key: "asked", sure: false });
  expect(questionRow([...rows, row("words", 43 * minute, "So: *which name*, please?")], { key: "q", title: "Which name, please?", askedAt: 42 * minute })).toEqual({ key: "words", sure: true });
  expect(questionRow(rows, { key: "q", askedAt: minute })).toBeNull();
});

it("moves a current local or remote chat to the rail and refuses stale rosters", () => {
  const member = { name: "mason", agentId: "a_mason", sessionId: "s_mason", presence: "online", agent: "claude", kind: "agent" };
  let shown: Record<string, unknown> = member;
  let roster: Record<string, unknown> = { gatewayOffline: false, sourceEpoch: 2, rosterEpoch: null };
  const openAgentSessionInRail = vi.fn();
  const ui = {
    answersElsewhere: new AwaitedAnswers(), onWritten: () => () => {}, openAgentSession: vi.fn(), openAgentSessionInRail,
    store: { getSnapshot: () => ({ status: { connected: true, gatewayUrl: "http://here" }, errors: {}, avatars: new Map(), members: [shown], ...roster }) },
  } as unknown as NexusUi;
  const reach = createAgentReach(ui);
  expect(reach.dockChat("a_nobody")).toBe(false);
  // The list of agents is still that of before a reconnect: nothing opens, and nothing typed is lost.
  expect(reach.dockChat("a_mason")).toBe(false);
  expect(openAgentSessionInRail).not.toHaveBeenCalled();
  roster = { gatewayOffline: false, sourceEpoch: 2, rosterEpoch: 2 };
  expect(reach.dockChat("a_mason")).toBe(true);
  expect(openAgentSessionInRail).toHaveBeenCalledWith("mason", expect.objectContaining({ agentId: "a_mason", sessionId: "s_mason" }));
  shown = { ...member, node: "elsewhere", remote: true };
  expect(reach.dockChat("a_mason@elsewhere")).toBe(true);
  reach.dispose();
});

it("notifies right when a message sent behind a running turn is answered, dismisses on next write, and never re-notifies the old answer", () => {
  const member = { name: "mason", agentId: "a_mason", sessionId: "s_mason", presence: "online", agent: "claude", kind: "agent" };
  const stream = new NexusSessionStreamStore();
  stream.bindRuntimeSession("lane", "s_mason");
  const answersElsewhere = new AwaitedAnswers();
  stream.subscribe(() => answersElsewhere.observe(stream));
  const release = vi.fn();
  let written!: (message: WrittenMessage) => void;
  let conversationRows: Array<{ key: string; mine: boolean; messageId?: string; clientMessageId?: string; body: string }> = [
    { key: "r0", mine: false, body: "Working on earlier task." },
  ];
  const ui = {
    answersElsewhere,
    onWritten: (listener: typeof written) => { written = listener; return () => {}; },
    store: { getSnapshot: () => ({ status: { connected: true, gatewayUrl: "http://here/" }, avatars: new Map(), members: [member] }) },
    memberForAgent: () => member,
    identityName: () => "host",
    retainSessionObserver: vi.fn(() => release),
    sessionConversationRows: () => conversationRows,
  } as unknown as NexusUi;
  const reach = createAgentReach(ui);
  const write = (id: string, running: boolean) => {
    answersElsewhere.begin("lane", id, stream.getSnapshot("lane").turnEndRevision, running);
    written({ lane: "lane", target: "mason", clientMessageId: id });
  };

  // Earlier turn is running; operator writes message 1 behind it.
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "queue_snapshot",
    observation: { sessionId: "s_mason", state: "nativeOpen", owner: "boot", revision: 1, steerCapability: "none" },
  });
  write("msg-1", true);

  // Earlier turn ends while message 1 is still queued.
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "queue_snapshot",
    queueSequence: 1,
    observation: { sessionId: "s_mason", state: "verifiedIdle", owner: "boot", revision: 2, steerCapability: "none" },
    commands: [{
      commandId: "cmd-1",
      clientMessageId: "msg-1",
      sessionId: "s_mason",
      text: "First",
      state: "queued",
      sequence: 1,
      revision: 1,
      createdAt: Date.now(),
      correlationOwned: true,
    }],
  });
  expect(reach.notices.getSnapshot()).toEqual([]);

  // Message 1 leaves the queue, runs, and finishes.
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "queue_snapshot",
    queueSequence: 2,
    observation: { sessionId: "s_mason", state: "nativeOpen", owner: "boot", revision: 3, steerCapability: "none" },
    commands: [],
  });
  conversationRows = [
    { key: "r0", mine: false, body: "Working on earlier task." },
    { key: "op-1", mine: true, messageId: "msg-1", clientMessageId: "msg-1", body: "First" },
    { key: "ans-1", mine: false, body: "First answer ready." },
  ];
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "upsert",
    row: { id: "op-1", messageId: "msg-1", role: "operator", text: "First", when: Date.now() },
  });
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "queue_snapshot",
    observation: { sessionId: "s_mason", state: "verifiedIdle", owner: "boot", revision: 4, steerCapability: "none" },
  });
  expect(reach.notices.getSnapshot()).toMatchObject([{ kind: "answer", name: "mason", text: "First answer ready." }]);
  expect(release).toHaveBeenCalledTimes(1);

  // Operator writes message 2: waiting notice is dismissed immediately.
  conversationRows = [
    ...conversationRows,
    { key: "op-2", mine: true, messageId: "msg-2", clientMessageId: "msg-2", body: "Second" },
  ];
  write("msg-2", false);
  expect(reach.notices.getSnapshot()).toEqual([]);

  // Still-idle poll right after write with a newer observation revision must NOT notify the old answer.
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "queue_snapshot",
    queueSequence: 3,
    observation: { sessionId: "s_mason", state: "verifiedIdle", owner: "boot", revision: 5, steerCapability: "none" },
    commands: [{
      commandId: "cmd-2",
      clientMessageId: "msg-2",
      sessionId: "s_mason",
      text: "Second",
      state: "started",
      sequence: 3,
      revision: 1,
      createdAt: Date.now(),
      correlationOwned: true,
    }],
  });
  expect(reach.notices.getSnapshot()).toEqual([]);

  // Message 2 gets answered by its own ID BEFORE msg-2's operator row appears: must NOT preview msg-1's answer.
  conversationRows = [
    { key: "r0", mine: false, body: "Working on earlier task." },
    { key: "op-1", mine: true, messageId: "msg-1", clientMessageId: "msg-1", body: "First" },
    { key: "ans-1", mine: false, body: "First answer ready." },
  ];
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "delivery_status",
    delivery: {
      clientMessageId: "msg-2",
      clientMessageIds: ["msg-2"],
      stage: "answered" as never,
      ts: Date.now(),
    },
  });
  expect(reach.notices.getSnapshot()).toMatchObject([{ kind: "answer", name: "mason", text: "answered you" }]);

  // Unique prompt anchor stops at the next prompt so a later turn's reply is never previewed for an earlier message.
  write("msg-3", false);
  conversationRows = [
    { key: "op-3", mine: true, messageId: "msg-3", clientMessageId: "msg-3", body: "Third" },
    { key: "ans-3", mine: false, body: "Third answer only." },
    { key: "op-4", mine: true, messageId: "msg-4", clientMessageId: "msg-4", body: "Fourth" },
    { key: "ans-4", mine: false, body: "Fourth answer must not leak." },
  ];
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "delivery_status",
    delivery: {
      clientMessageId: "msg-3",
      clientMessageIds: ["msg-3"],
      stage: "answered" as never,
      ts: Date.now(),
    },
  });
  expect(reach.notices.getSnapshot()).toMatchObject([{ kind: "answer", name: "mason", text: "Third answer only." }]);

  // Non-unique prompt anchor falls back to generic wording rather than guessing.
  write("msg-dup", false);
  conversationRows = [
    { key: "dup-1", mine: true, messageId: "msg-dup", body: "Dup" },
    { key: "dup-ans-1", mine: false, body: "First dup reply" },
    { key: "dup-2", mine: true, messageId: "msg-dup", body: "Dup" },
    { key: "dup-ans-2", mine: false, body: "Second dup reply" },
  ];
  stream.apply({
    session: "lane",
    runtimeSessionId: "s_mason",
    op: "delivery_status",
    delivery: {
      clientMessageId: "msg-dup",
      clientMessageIds: ["msg-dup"],
      stage: "answered" as never,
      ts: Date.now(),
    },
  });
  expect(reach.notices.getSnapshot()).toMatchObject([{ kind: "answer", name: "mason", text: "answered you" }]);
  reach.dispose();
});

it("opens the chat from an entry that names this computer by another address, and nothing for another Gateway", () => {
  const member = { name: "mason", agentId: "a_mason", sessionId: "s_mason", presence: "online", agent: "claude", kind: "agent" };
  let here = "bridge://local";
  const openAgentSession = vi.fn();
  const reach = createAgentReach({
    answersElsewhere: new AwaitedAnswers(), onWritten: () => () => {}, openAgentSession,
    store: { getSnapshot: () => ({ status: { connected: true, gatewayUrl: here }, errors: {}, avatars: new Map(), members: [member], gatewayOffline: false, sourceEpoch: 2, rosterEpoch: 2 }) },
  } as unknown as NexusUi);
  expect(reach.openChat("a_mason", "http://127.0.0.1:4100")).toBe(true);
  expect(openAgentSession).toHaveBeenCalledWith("mason", expect.objectContaining({ sessionId: "s_mason" }));
  here = "http://127.0.0.1:4100";
  expect(reach.openChat("a_mason", "bridge://local")).toBe(true);
  expect(reach.openChat("a_mason", "http://127.0.0.1:4200")).toBe(false);
  here = "bridge://local";
  expect(reach.openChat("a_mason", "https://elsewhere.example")).toBe(false);
  reach.dispose();
});

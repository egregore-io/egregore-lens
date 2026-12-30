import { afterEach, expect, it, vi } from "vitest";
import { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import type { ReachableAgent } from "@/stores/workbench/agentReach";
import { createAgentReach, writtenToLast } from "./agentReach";
import { AwaitedAnswers } from "./awaitedAnswers";
import { questionRow } from "./questionPlace";
import type { NexusUi, WrittenMessage } from "./runtime";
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
    sessionConversationRows: () => [{ key: "1", mine: false, body: "**Built.** Have a look\nand more" }, { key: "2", mine: true, body: "Thanks" }],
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
  Object.assign(stream, { turnFailure: { reason: "gone", ts: Date.now() + 1 } });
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

it("docks a chat in the right rail and hands over what was not sent, but not to an agent of somebody else", () => {
  const member = { name: "mason", agentId: "a_mason", sessionId: "s_mason", presence: "online", agent: "claude", kind: "agent" };
  let shown: Record<string, unknown> = member;
  let roster: Record<string, unknown> = { gatewayOffline: false, sourceEpoch: 2, rosterEpoch: null };
  const openAgentSessionInRail = vi.fn();
  const ui = {
    answersElsewhere: new AwaitedAnswers(), onWritten: () => () => {}, openAgentSession: vi.fn(), openAgentSessionInRail,
    store: { getSnapshot: () => ({ status: { connected: true, gatewayUrl: "http://here" }, errors: {}, avatars: new Map(), members: [shown], ...roster }) },
  } as unknown as NexusUi;
  const reach = createAgentReach(ui);
  const files = new ComposerDraft();
  files.restoreAttachments([{ id: "plan" } as never]);
  const clear = vi.fn();
  expect(reach.dockChat("a_nobody", { text: "Higher", files, clear })).toBe(false);
  // The list of agents is still that of before a reconnect: nothing opens, and nothing typed is lost.
  expect(reach.dockChat("a_mason", { text: "Higher", files, clear })).toBe(false);
  expect(openAgentSessionInRail).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(files.getSnapshot().attachments).toHaveLength(1);
  roster = { gatewayOffline: false, sourceEpoch: 2, rosterEpoch: 2 };
  expect(reach.dockChat("a_mason", { text: "Higher", files, clear })).toBe(true);
  expect(openAgentSessionInRail).toHaveBeenCalledWith("mason", expect.objectContaining({ agentId: "a_mason", sessionId: "s_mason" }));
  expect(clear).toHaveBeenCalledOnce();
  expect(files.getSnapshot().attachments).toEqual([]);
  shown = { ...member, node: "elsewhere", remote: true };
  expect(reach.dockChat("a_mason@elsewhere", { text: "Higher", files, clear })).toBe(true);
  expect(clear).toHaveBeenCalledOnce();
  reach.dispose();
});

it("exposes renderDockedChat for mounting the real Conversation component", () => {
  const member = { name: "mason", agentId: "a_mason", sessionId: "s_mason", presence: "online", agent: "claude", kind: "agent" };
  const ui = {
    answersElsewhere: new AwaitedAnswers(), onWritten: () => () => {},
    store: { getSnapshot: () => ({ status: { connected: true, gatewayUrl: "http://here" }, avatars: new Map(), members: [member] }), subscribe: () => () => {} },
  } as unknown as NexusUi;
  const reach = createAgentReach(ui);
  const element = reach.renderDockedChat?.({
    agentKey: "a_mason",
    fallbackName: "mason",
    fallbackAgentId: "a_mason",
    fallbackSessionId: "s_mason",
    active: true,
    lookedAt: { words: "this mock-up", title: "garden-wall", link: "/work/garden-wall.html" },
  });
  expect(element).toBeTruthy();
  reach.dispose();
});

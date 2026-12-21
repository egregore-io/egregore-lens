// Unread marks for the project rail (/25: "so that I can see
// if there are new messages on channels" ... "read receipts on the left
// rail"). The tracker asks the backend for the linked conversations it is
// told to track, shows only what the backend proved (a count, or a dot), and
// records what the operator was shown. Unknown is never a mark and never a
// read; a late answer for another Gateway, operator or a conversation seen
// meanwhile is dropped.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "./store";
import type { NexusMember, NexusThread } from "./model";
import { RailUnreadTracker, type RailConversation } from "./railUnread";

const A = "http://127.0.0.1:4100";
const B = "http://127.0.0.1:4200";
const NEXUS: RailConversation = { kind: "thread", name: "Nexus" };
const TEAM: RailConversation = { kind: "thread", name: "nexus-team" };
const AGENT_CONVERSATION: RailConversation = { kind: "agent", agentId: "a_planner", sessionId: "s_1" };

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function snapshot(patch: Partial<NexusSnapshot> & { operator?: string | null; gateway?: string } = {}): NexusSnapshot {
  const { operator = "Human Supervisor", gateway = A, ...rest } = patch;
  return {
    status: {
      configured: true, connected: true, gatewayUrl: gateway, writeAuthenticated: true,
      localOperatorName: operator, localOperatorProject: operator ? "default" : null,
    },
    threads: [
      { name: "Nexus", members: ["Human Supervisor", "planner"], lastAt: 10 },
      { name: "nexus-team", members: ["Human Supervisor"], lastAt: 20 },
    ] as NexusThread[],
    members: [{ name: "planner", agentId: "a_planner", sessionId: "s_1", presence: "online" }] as NexusMember[],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
    ...rest,
  };
}

function harness(options: { attended?: boolean } = {}) {
  let current = snapshot();
  const listeners = new Set<() => void>();
  const store = {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const setSnapshot = (next: NexusSnapshot) => {
    current = next;
    for (const listener of listeners) listener();
  };
  const answers: Deferred<unknown>[] = [];
  const invoke = vi.fn((command: string, _args?: Record<string, unknown>) => {
    if (command === "rail_seen") return Promise.resolve({ recorded: true });
    const answer = deferred<unknown>();
    answers.push(answer);
    return answer.promise;
  });
  let attended = options.attended ?? false;
  const tracker = new RailUnreadTracker({
    invoke: invoke as never,
    store,
    attended: () => attended,
  });
  const changes = vi.fn();
  tracker.subscribe(changes);
  return {
    tracker, invoke, answers, changes, setSnapshot, get snapshot() { return current; },
    setAttended(value: boolean) { attended = value; },
  };
}

function unreadCalls(invoke: ReturnType<typeof vi.fn>) {
  return invoke.mock.calls.filter(([command]) => command === "rail_unread").map(([, args]) => args);
}

function seenCalls(invoke: ReturnType<typeof vi.fn>) {
  return invoke.mock.calls.filter(([command]) => command === "rail_seen").map(([, args]) => args);
}

async function settle() {
  await vi.advanceTimersByTimeAsync(400);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("rail unread marks", () => {
  it("asks once for the tracked conversations on their Gateway and shows only what was proved", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS, TEAM, AGENT_CONVERSATION]);
    await settle();
    expect(unreadCalls(h.invoke)).toEqual([{
      expectedGatewayUrl: A, threads: ["Nexus", "nexus-team"],
      agents: [{ agentId: "a_planner", sessionId: "s_1" }],
    }]);
    h.answers[0]!.resolve({
      gatewayUrl: A,
      marks: [
        { kind: "thread", name: "Nexus", state: "unread", count: 3 },
        { kind: "thread", name: "nexus-team", state: "unread", count: null, atLeast: 50 },
        { kind: "agent", agentId: "a_planner", sessionId: "s_1", state: "unread", count: null },
      ],
    });
    await settle();
    expect(h.tracker.mark(A, NEXUS)).toEqual({ kind: "count", count: 3 });
    expect(h.tracker.mark(A, TEAM)).toEqual({ kind: "dot", atLeast: 50 });
    expect(h.tracker.mark(A, AGENT_CONVERSATION)).toEqual({ kind: "dot", atLeast: null });
    // Another Gateway's channel of the same name shares nothing.
    expect(h.tracker.mark(B, NEXUS)).toBeNull();
    expect(h.changes).toHaveBeenCalled();
  });

  it("shows no mark for read, unknown, a zero or a malformed answer", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS, TEAM, AGENT_CONVERSATION]);
    await settle();
    h.answers[0]!.resolve({
      gatewayUrl: A,
      marks: [
        { kind: "thread", name: "Nexus", state: "unknown", reason: "not opened in Lens yet" },
        { kind: "thread", name: "nexus-team", state: "unread", count: 0 },
        { kind: "agent", agentId: "a_planner", sessionId: "s_1", state: "read" },
      ],
    });
    await settle();
    expect([NEXUS, TEAM, AGENT_CONVERSATION].map((c) => h.tracker.mark(A, c))).toEqual([null, null, null]);
    h.tracker.track(A, [{ kind: "thread", name: "other" }]);
    await settle();
    h.answers[1]!.resolve({ gatewayUrl: B, marks: [{ kind: "thread", name: "other", state: "unread", count: 2 }] });
    await settle();
    expect(h.tracker.mark(A, { kind: "thread", name: "other" })).toBeNull();
  });

  it("drops a late answer after the Gateway or the operator changed", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS]);
    await settle();
    h.setSnapshot(snapshot({ operator: "Linker" }));
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [{ kind: "thread", name: "Nexus", state: "unread", count: 3 }] });
    await settle();
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
  });

  it("clears every mark when the source changes and asks again under the new one", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [{ kind: "thread", name: "Nexus", state: "unread", count: 3 }] });
    await settle();
    expect(h.tracker.mark(A, NEXUS)).toEqual({ kind: "count", count: 3 });
    h.setSnapshot(snapshot({ gateway: B, sourceEpoch: 2 }));
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
    expect(h.tracker.mark(B, NEXUS)).toBeNull();
  });

  it("asks nothing and records nothing while the operator is not proved", async () => {
    const h = harness({ attended: true });
    h.setSnapshot(snapshot({ operator: null }));
    h.tracker.track(A, [NEXUS]);
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_1", when: 5 });
    await settle();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("drops an answer for a conversation that was seen while it was in flight", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS, TEAM]);
    await settle();
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_9", when: 90 });
    h.answers[0]!.resolve({
      gatewayUrl: A,
      marks: [
        { kind: "thread", name: "Nexus", state: "unread", count: 3 },
        { kind: "thread", name: "nexus-team", state: "unread", count: 1 },
      ],
    });
    await settle();
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
    expect(h.tracker.mark(A, TEAM)).toEqual({ kind: "count", count: 1 });
  });

  it("records the newest shown message once, on its own Gateway only", async () => {
    const h = harness();
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_8", when: 80 });
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_9", when: 90 });
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_7", when: 70 });
    h.tracker.seen(B, { kind: "thread", name: "Nexus", messageId: "m_1", when: 10 });
    h.tracker.seen(A, { kind: "agent", agentId: "a_planner", sessionId: "s_1", rootId: "root", revision: 4 });
    await settle();
    expect(seenCalls(h.invoke)).toEqual([
      { expectedGatewayUrl: A, kind: "thread", name: "Nexus", messageId: "m_9", when: 90 },
      { expectedGatewayUrl: A, kind: "agent", agentId: "a_planner", sessionId: "s_1", rootId: "root", revision: 4 },
    ]);
  });

  it("records the saved-history head when the operator leaves an agent chat, on its own Gateway", async () => {
    const h = harness();
    h.tracker.seen(A, { kind: "agent", agentId: "a_planner", sessionId: "s_1", rootId: "root", revision: 4 });
    h.tracker.seenAtHead(A, AGENT_CONVERSATION);
    h.tracker.seenAtHead(B, AGENT_CONVERSATION);
    h.tracker.seenAtHead(A, NEXUS);
    await settle();
    expect(seenCalls(h.invoke)).toEqual([
      { expectedGatewayUrl: A, kind: "agent", agentId: "a_planner", sessionId: "s_1", atHead: true },
    ]);
  });

  // Review M1: a same-millisecond tie goes to the later shown message, never the larger id.
  it("records the later of two messages shown in the same millisecond", async () => {
    const h = harness();
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_ffff1111", when: 1_000 });
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_00012222", when: 1_000 });
    await settle();
    expect(seenCalls(h.invoke)).toEqual([
      { expectedGatewayUrl: A, kind: "thread", name: "Nexus", messageId: "m_00012222", when: 1_000 },
    ]);
  });

  // Review M4: looking at #Nexus on one Gateway never hides #Nexus on another.
  it("does not let a conversation on screen for one Gateway hide the same name on another", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [] });
    await settle();
    const releaseA = h.tracker.looking(A, NEXUS);
    h.setSnapshot(snapshot({ gateway: B, sourceEpoch: 2 }));
    h.tracker.track(B, [NEXUS]);
    await settle();
    const asked = unreadCalls(h.invoke).length;
    expect(unreadCalls(h.invoke)[asked - 1]).toEqual({ expectedGatewayUrl: B, threads: ["Nexus"], agents: [] });
    h.answers[asked - 1]!.resolve({ gatewayUrl: B, marks: [{ kind: "thread", name: "Nexus", state: "unread", count: 2 }] });
    await settle();
    expect(h.tracker.mark(B, NEXUS)).toEqual({ kind: "count", count: 2 });
    // The old Gateway's release changes nothing on the new one.
    releaseA();
    expect(h.tracker.mark(B, NEXUS)).toEqual({ kind: "count", count: 2 });
    const releaseB = h.tracker.looking(B, NEXUS);
    expect(h.tracker.mark(B, NEXUS)).toBeNull();
    releaseB();
  });

  it("does not record a mark captured before the source changed", async () => {
    const h = harness();
    h.tracker.seen(A, { kind: "thread", name: "Nexus", messageId: "m_9", when: 90 });
    h.setSnapshot(snapshot({ operator: "Linker", sourceEpoch: 2 }));
    await settle();
    expect(seenCalls(h.invoke)).toEqual([]);
  });

  it("shows no mark and accumulates none while the conversation is being looked at", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [{ kind: "thread", name: "Nexus", state: "unread", count: 3 }] });
    await settle();
    const release = h.tracker.looking(A, NEXUS);
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
    h.setSnapshot({ ...h.snapshot, conversationRevisions: { "thread:Nexus": 1 } });
    await settle();
    // A check that answers while it is on screen does not bring the mark back.
    for (const answer of h.answers.slice(1)) {
      answer.resolve({ gatewayUrl: A, marks: [{ kind: "thread", name: "Nexus", state: "unread", count: 4 }] });
    }
    await settle();
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
    release();
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
  });

  it("asks again when the list's latest time changes or a message event arrives, not otherwise", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS, TEAM]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [] });
    await settle();
    h.setSnapshot({ ...h.snapshot, loading: true });
    await settle();
    expect(unreadCalls(h.invoke)).toHaveLength(1);
    h.setSnapshot({
      ...h.snapshot,
      threads: [{ name: "Nexus", members: [], lastAt: 11 }, { name: "nexus-team", members: [], lastAt: 20 }],
    });
    await settle();
    expect(unreadCalls(h.invoke)[1]).toEqual({ expectedGatewayUrl: A, threads: ["Nexus"], agents: [] });
    h.answers[1]!.resolve({ gatewayUrl: A, marks: [] });
    await settle();
    h.setSnapshot({ ...h.snapshot, conversationRevisions: { "thread:nexus-team": 1 } });
    await settle();
    expect(unreadCalls(h.invoke)[2]).toEqual({ expectedGatewayUrl: A, threads: ["nexus-team"], agents: [] });
  });

  it("asks about an agent's chat when its turn settles, after a pause", async () => {
    const h = harness();
    h.tracker.track(A, [AGENT_CONVERSATION]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [] });
    await settle();
    h.setSnapshot({ ...h.snapshot, members: [{ name: "planner", agentId: "a_planner", sessionId: "s_1", presence: "busy" }] as NexusMember[] });
    await settle();
    expect(unreadCalls(h.invoke)).toHaveLength(1);
    h.setSnapshot({ ...h.snapshot, members: [{ name: "planner", agentId: "a_planner", sessionId: "s_1", presence: "online" }] as NexusMember[] });
    await settle();
    expect(unreadCalls(h.invoke)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(unreadCalls(h.invoke)[1]).toEqual({
      expectedGatewayUrl: A, threads: [], agents: [{ agentId: "a_planner", sessionId: "s_1" }],
    });
  });

  it("uses pushed channel events with zero background polling and forgets what is no longer tracked", async () => {
    const h = harness({ attended: true });
    const untrack = h.tracker.track(A, [NEXUS, AGENT_CONVERSATION]);
    await settle();
    h.answers[0]!.resolve({
      gatewayUrl: A,
      marks: [
        { kind: "thread", name: "Nexus", state: "unread", count: 2 },
        { kind: "agent", agentId: "a_planner", sessionId: "s_1", state: "unread", count: null },
      ],
    });
    await settle();
    // No 30 s background polling even when attended.
    await vi.advanceTimersByTimeAsync(65_000);
    expect(unreadCalls(h.invoke)).toHaveLength(1);
    // Pushed sys.message.thread.<name> event triggers an immediate check.
    h.setSnapshot({ ...h.snapshot, conversationRevisions: { "thread:Nexus": 1 } });
    await settle();
    expect(unreadCalls(h.invoke)[1]).toEqual({ expectedGatewayUrl: A, threads: ["Nexus"], agents: [] });
    h.answers[1]!.resolve({ gatewayUrl: A, marks: [] });
    await settle();
    untrack();
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
    expect(h.tracker.mark(A, AGENT_CONVERSATION)).toBeNull();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(unreadCalls(h.invoke)).toHaveLength(2);
  });

  it("a failed check is unknown: the mark it had is not kept", async () => {
    const h = harness();
    h.tracker.track(A, [NEXUS]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [{ kind: "thread", name: "Nexus", state: "unread", count: 2 }] });
    await settle();
    h.setSnapshot({ ...h.snapshot, threads: [{ name: "Nexus", members: [], lastAt: 12 }] as NexusThread[] });
    await settle();
    h.answers[1]!.reject(new Error("Gateway down"));
    await settle();
    expect(h.tracker.mark(A, NEXUS)).toBeNull();
  });
});

// flicker report: the conversation on screen never shows a
// mark, so it is not asked about (each ask re-read the channel list and its
// newest page on every message), and a rail view re-tracking the same
// conversations in one commit keeps their marks instead of dropping them.
describe("rail unread marks without redraws", () => {
  it("does not ask about the conversation that is on screen", async () => {
    const h = harness({ attended: true });
    h.tracker.track(A, [NEXUS, TEAM]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [] });
    await settle();
    const release = h.tracker.looking(A, NEXUS);
    h.setSnapshot({ ...h.snapshot, conversationRevisions: { "thread:Nexus": 1 } });
    await settle();
    h.setSnapshot({
      ...h.snapshot,
      threads: [{ name: "Nexus", members: [], lastAt: 11 }, { name: "nexus-team", members: [], lastAt: 20 }] as NexusThread[],
    });
    await settle();
    expect(unreadCalls(h.invoke)).toHaveLength(1);
    // Other conversations are still asked about as before.
    h.setSnapshot({ ...h.snapshot, conversationRevisions: { "thread:Nexus": 1, "thread:nexus-team": 1 } });
    await settle();
    expect(unreadCalls(h.invoke)[1]).toEqual({ expectedGatewayUrl: A, threads: ["nexus-team"], agents: [] });
    release();
  });

  it("keeps marks when a rail view re-tracks the same conversations in one commit", async () => {
    const h = harness();
    const untrack = h.tracker.track(A, [NEXUS, TEAM]);
    await settle();
    h.answers[0]!.resolve({ gatewayUrl: A, marks: [{ kind: "thread", name: "Nexus", state: "unread", count: 3 }] });
    await settle();
    h.changes.mockClear();
    // React runs the old effect's cleanup and the new effect back to back.
    untrack();
    h.tracker.track(A, [NEXUS, TEAM, AGENT_CONVERSATION]);
    expect(h.tracker.mark(A, NEXUS)).toEqual({ kind: "count", count: 3 });
    await settle();
    expect(h.tracker.mark(A, NEXUS)).toEqual({ kind: "count", count: 3 });
    // Only the newly tracked conversation is asked about.
    expect(unreadCalls(h.invoke)[1]).toEqual({
      expectedGatewayUrl: A, threads: [], agents: [{ agentId: "a_planner", sessionId: "s_1" }],
    });
  });

  it("window focus re-checks channels without rescanning already-checked idle agents", async () => {
    const focusListeners = new Set<() => void>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      addEventListener: (name: string, fn: () => void) => {
        if (name === "focus") focusListeners.add(fn);
      },
      removeEventListener: (name: string, fn: () => void) => {
        if (name === "focus") focusListeners.delete(fn);
      },
    };
    try {
      const h = harness({ attended: true });
      h.tracker.track(A, [NEXUS, AGENT_CONVERSATION]);
      await settle();
      expect(unreadCalls(h.invoke)).toHaveLength(1);
      h.answers[0]!.resolve({
        gatewayUrl: A,
        marks: [
          { kind: "thread", name: "Nexus", state: "read" },
          { kind: "agent", agentId: "a_planner", sessionId: "s_1", state: "read" },
        ],
      });
      await settle();

      // Alt-tabbing back to Lens re-checks channels (cached server-side) only,
      // not already-checked idle agents.
      for (const listener of focusListeners) listener();
      await settle();
      expect(unreadCalls(h.invoke)).toHaveLength(2);
      expect(unreadCalls(h.invoke)[1]).toEqual({
        expectedGatewayUrl: A, threads: ["Nexus"], agents: [],
      });
      h.tracker.dispose();
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});

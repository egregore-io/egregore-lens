// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RailUnreadTracker, type RailConversation } from "./railUnread";
import { newestPhoneOutput, watchPhoneRailVisibility } from "./phoneRailUnread";
import type { NexusSnapshot } from "./store";
import type { NexusMember } from "./model";

const cache = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  active: true,
  resets: new Set<() => void>(),
}));
vi.mock("@/lib/phoneCache", () => ({
  phoneRead: async (key: string) => structuredClone(cache.values.get(key)),
  phoneWrite: async (key: string, value: unknown) => { cache.values.set(key, structuredClone(value)); },
  phoneCacheActive: () => cache.active,
  subscribePhoneCacheReset: (fn: () => void) => { cache.resets.add(fn); return () => cache.resets.delete(fn); },
}));

const gateway = "https://node.test";
const thread = { kind: "thread", name: "Team" } as const;
const agent = { kind: "agent", agentId: "a_1", sessionId: "s_1" } as const;
const pushed = { kind: "message", gatewayUrl: gateway, thread: "Team", from: "other", ts: 20, messageId: "msg2" };
const output = {
  op: "upsert", session: "bot", agentId: "a_1", runtimeSessionId: "s_1", gateway,
  row: { role: "agent", id: "row1", when: 22, text: "do not persist this" },
} as const;
const trackers: RailUnreadTracker[] = [];
const settle = () => vi.advanceTimersByTimeAsync(1000);

function phone(operator = "owner", lastAt = 10, cold = false) {
  let snapshot: NexusSnapshot = {
    status: { configured: true, connected: true, gatewayUrl: gateway, localOperatorName: operator, localOperatorProject: "project" },
    threads: [{ name: thread.name, threadId: "t1", lastAt, members: [] }],
    members: [{ agentId: agent.agentId, sessionId: agent.sessionId, name: "bot", presence: "online" } as NexusMember],
    runtimes: [], avatars: new Map(), errors: {}, loading: false, conversationRevisions: {}, sourceEpoch: 1, rosterEpoch: 1,
  };
  const live = { ...snapshot, hydratedFromCache: false };
  if (cold) snapshot = { ...snapshot, status: null, rosterEpoch: null, hydratedFromCache: true, members: [] };
  const invoke = vi.fn(async () => { throw Error("phone unread must not call Lens"); });
  const listeners = new Set<() => void>();
  const tracker = new RailUnreadTracker({
    invoke, attended: () => true,
    store: { get cacheStatus() { return snapshot.status ?? live.status; }, getSnapshot: () => snapshot,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
  });
  trackers.push(tracker);
  tracker.track(gateway, [thread, agent]);
  return {
    tracker, invoke, live,
    mark: (conversation: RailConversation) => tracker.mark(gateway, conversation),
    update(patch: Partial<NexusSnapshot>) { snapshot = { ...snapshot, ...patch }; for (const fn of listeners) fn(); },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  document.documentElement.setAttribute("data-lens-mobile", "true");
  cache.active = true;
});
afterEach(() => {
  trackers.splice(0).forEach((t) => t.dispose());
  cache.values.clear();
  document.documentElement.removeAttribute("data-lens-mobile");
  vi.useRealTimers();
});

describe("phone rail unread", () => {
  it("never asks for rail_unread, rail_seen or history, even without storage", async () => {
    cache.active = false;
    const h = phone();
    await settle();
    h.tracker.seen(gateway, { ...thread, messageId: "msg1", when: 10 });
    h.tracker.seenAtHead(gateway, agent);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(cache.values.size).toBe(0);
  });

  it("persists only metadata and uses exact viewer, thread and agent session identities", async () => {
    const first = phone();
    await settle();
    first.tracker.pushMessage(pushed);
    first.tracker.pushSession(output);
    await settle();
    expect(first.mark(thread)?.kind).toBe("dot");
    expect(first.mark(agent)?.kind).toBe("dot");
    expect(JSON.stringify([...cache.values])).not.toContain(output.row.text);
    first.tracker.dispose();
    const second = phone("owner", 20);
    const other = phone("other", 20);
    await settle();
    expect(second.mark(thread)?.kind).toBe("dot");
    expect(second.mark(agent)?.kind).toBe("dot");
    expect(other.mark(thread)).toBeNull();
    expect(other.mark(agent)).toBeNull();
    second.tracker.seen(gateway, { ...thread, messageId: "msg2", when: 20 });
    second.tracker.seenAtHead(gateway, agent);
    await settle();
    second.tracker.dispose();
    const third = phone("owner", 20);
    await settle();
    third.tracker.pushMessage(pushed);
    third.tracker.pushSession(output);
    expect(third.mark(thread)).toBeNull();
    expect(third.mark(agent)).toBeNull();
    third.update({ threads: [{ name: thread.name, threadId: "t1", lastAt: 30, members: [] }] });
    expect(third.mark(thread)).toBeNull(); // lastAt alone could be our own message
    third.tracker.pushMessage({ ...pushed, ts: 30, messageId: "msg3" });
    expect(third.mark(thread)?.kind).toBe("dot");
    third.update({ threads: [{ name: thread.name, threadId: "t2", lastAt: 31, members: [] }] });
    expect(third.mark(thread)).toBeNull();
    expect(third.invoke).not.toHaveBeenCalled();
  });

  it("holds only message evidence under live status until the first matching roster, including untracked lanes", async () => {
    const h = phone("owner", 10, true);
    const unopened = { ...agent, agentId: "a_2", sessionId: "s_2" };
    h.tracker.pushMessage(pushed);
    h.tracker.pushSession({ ...output, agentId: unopened.agentId, runtimeSessionId: unopened.sessionId });
    h.tracker.pushSession({ ...output, op: "transcript_updated", row: undefined, latestSeq: 19 });
    expect(h.mark(thread)).toBeNull();
    expect(h.mark(agent)).toBeNull();
    await settle();
    h.update({ ...h.live, members: [...h.live.members,
      { ...h.live.members[0], agentId: unopened.agentId, sessionId: unopened.sessionId }] });
    h.tracker.track(gateway, [unopened]);
    expect(h.mark(thread)?.kind).toBe("dot");
    expect(h.mark(unopened)?.kind).toBe("dot");
    expect(h.mark(agent)).toBeNull();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("discards early notices on source retirement or mismatched channel identity", async () => {
    const h = phone("owner", 10, true);
    h.tracker.pushMessage(pushed);
    h.tracker.pushSession(output);
    h.update({ ...h.live, sourceEpoch: 2, rosterEpoch: 2 });
    await settle();
    expect(h.mark(thread)).toBeNull();
    expect(h.mark(agent)).toBeNull();
    const replacement = phone("owner", 10, true);
    replacement.tracker.pushMessage(pushed);
    replacement.update({ ...replacement.live, threads: [{ ...replacement.live.threads[0], threadId: "replacement" }] });
    expect(replacement.mark(thread)).toBeNull();
  });

  it("never clears newer output with an older visible history window", async () => {
    const h = phone();
    await settle();
    h.tracker.pushSession(output);
    const earlier = newestPhoneOutput([
      { ...output.row, id: "older", when: 10 },
      { ...output.row, id: "thinking", when: 30, channel: "reasoning" },
      { ...output.row, id: "tool", when: 32, tool: { id: "t", name: "task", status: "done", args: "", result: "" } },
      { ...output.row, id: "operator", when: 35, role: "operator" },
      { ...output.row, id: "empty", when: 40, text: "" },
    ]);
    expect(earlier).toEqual({ id: "older", when: 10 });
    h.tracker.seenAtHead(gateway, agent, earlier!);
    expect(h.mark(agent)?.kind).toBe("dot");
    h.tracker.seenAtHead(gateway, agent, newestPhoneOutput([output.row])!);
    expect(h.mark(agent)).toBeNull();
  });

  it("releases attendance when a still-mounted phone pane is hidden, inert or covered by navigation", async () => {
    const root = document.createElement("div");
    const main = document.createElement("div");
    const pane = document.createElement("div");
    const rail = document.createElement("div");
    rail.dataset.region = "left";
    root.append(rail, main);
    main.append(pane);
    document.body.append(root);
    const rectSpy = vi.spyOn(pane, "getClientRects").mockReturnValue([new DOMRect(0, 0, 390, 800)] as unknown as DOMRectList);
    const visible = vi.fn();
    const stop = watchPhoneRailVisibility(pane, visible);
    try {
      expect(visible).toHaveBeenLastCalledWith(true);
      for (const [target, attr] of [[main, "hidden"], [main, "inert"], [rail, "data-narrow-overlay"]] as const) {
        const beforeRectCalls = rectSpy.mock.calls.length;
        target.setAttribute(attr, "true");
        await Promise.resolve();
        expect(visible).toHaveBeenLastCalledWith(false);
        expect(rectSpy.mock.calls.length).toBe(beforeRectCalls);
        target.removeAttribute(attr);
        await Promise.resolve();
        expect(visible).toHaveBeenLastCalledWith(true);
        // Never force synchronous getClientRects() reflows inside the MutationObserver
        // microtask when uncovering a previously drawn pane (T-1909).
        expect(rectSpy.mock.calls.length).toBe(beforeRectCalls);
      }
    } finally {
      stop();
      root.remove();
    }
  });

  it("ignores other sources, own messages and non-output; reset clears prior state", async () => {
    const h = phone();
    await settle();
    h.tracker.pushMessage({ ...pushed, gatewayUrl: "https://foreign.test" });
    h.tracker.pushMessage({ ...pushed, from: "owner" });
    h.update({ threads: [{ name: thread.name, threadId: "t1", lastAt: 20, members: [] }] });
    h.tracker.pushSession({ ...output, runtimeSessionId: "s_2" });
    h.tracker.pushSession({ ...output, node: "peer" });
    h.tracker.pushSession({ ...output, row: { ...output.row, role: "operator" } });
    expect(h.mark(agent)).toBeNull();
    expect(h.mark(thread)).toBeNull();
    h.tracker.pushSession(output);
    expect(h.mark(agent)?.kind).toBe("dot");
    cache.active = false;
    for (const fn of cache.resets) fn();
    expect(h.mark(agent)).toBeNull();
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("records the first agent text delta, not a tool, empty stream start or roster status", async () => {
    const h = phone();
    await settle();
    const start = { ...output, row: { ...output.row, text: "" } };
    const delta = { ...output, row: undefined, op: "append_text", rowId: "row1", delta: "new" } as const;
    h.tracker.pushSession(delta);
    h.tracker.pushSession(start);
    expect(h.mark(agent)).toBeNull();
    h.tracker.pushSession(delta);
    expect(h.mark(agent)?.kind).toBe("dot");
    const leave = h.tracker.looking(gateway, agent);
    h.tracker.seenAtHead(gateway, agent);
    h.tracker.pushSession({ ...output, row: { ...output.row, id: "row2", when: 30 } });
    leave();
    expect(h.mark(agent)).toBeNull();
  });

  it("does not resurrect a cached unread when already seen during hydration", async () => {
    const first = phone();
    await settle();
    first.tracker.pushMessage(pushed);
    first.tracker.pushSession(output);
    first.tracker.dispose();
    const h = phone();
    h.tracker.seen(gateway, { ...thread, messageId: "msg2", when: 20 });
    h.tracker.seenAtHead(gateway, agent);
    await settle();
    expect(h.mark(thread)).toBeNull();
    expect(h.mark(agent)).toBeNull();
    h.tracker.pushSession(output);
    expect(h.mark(agent)).toBeNull();
  });
});

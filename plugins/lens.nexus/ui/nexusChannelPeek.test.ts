import { describe, expect, it, vi } from "vitest";
import { createNexusReferenceOwners, NexusLoadedMessages } from "./nexusReferences";
import type { PluginContext } from "./plugin-api";
import { NexusStore } from "./store";
import { channelPeekRuntime } from "./nexusChannelPeek";
import type { NexusUi } from "./runtime";

const GATEWAY = "http://gateway-a";
const SCOPE = { gateway: GATEWAY };

async function fixture() {
  let status: {
    connected: boolean;
    writeAuthenticated?: boolean;
    gatewayUrl: string;
    localOperatorName: string;
  } = {
    connected: true,
    writeAuthenticated: true,
    gatewayUrl: GATEWAY,
    localOperatorName: "principal",
  };
  let threadList = [{ name: "Nexus", members: ["principal", "coordinator"], lastAt: 10 }];
  const historyRows = vi.fn<() => Promise<unknown>>().mockResolvedValue({
    entries: [
      { from: "Principal One", when: 1000, body: "there should be no detach key though", summary: null },
      { from: "coordinator", when: 2000, body: "Noted: no detach key.", summary: null },
    ],
  });
  const send = vi.fn(async () => undefined);
  const openSideChat = vi.fn();
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") return status;
    if (verb === "threads") return { threads: threadList };
    if (verb === "members") return { members: [{ name: "implementer", agentId: "b", kind: "agent", agent: "codex" }] };
    if (verb === "thread_history") return historyRows();
    throw new Error(`unexpected verb ${verb}`);
  });
  const laneListeners = new Set<() => void>();
  let laneEntries: { from: string; when: number; body: string; summary?: string | null }[] = [];
  const channelLanes = {
    peek: (gatewayUrl: string, target: string) =>
      gatewayUrl === GATEWAY && target === "Nexus" ? { entries: laneEntries } : null,
    subscribe: (listener: () => void) => {
      laneListeners.add(listener);
      return () => laneListeners.delete(listener);
    },
  };
  const store = new NexusStore({ backend: { invoke }, fail: vi.fn() } as unknown as PluginContext);
  await store.refresh();

  const { channel } = createNexusReferenceOwners({
    store,
    messages: new NexusLoadedMessages(),
    channelPeek: channelPeekRuntime({ store, channelLanes, send, openSideChat, ctx: { fail: vi.fn() } } as unknown as NexusUi),
  });
  const entry = channel.index(SCOPE)!.get("Nexus")!;

  const update = async (
    nextStatus: Partial<typeof status>,
    nextThreads?: typeof threadList,
  ) => {
    status = { ...status, ...nextStatus };
    if (nextThreads) threadList = nextThreads;
    await store.refresh();
  };

  const publishLane = (entries: typeof laneEntries) => {
    laneEntries = entries;
    for (const listener of laneListeners) listener();
  };

  return { channel, entry, store, historyRows, send, openSideChat, invoke, update, publishLane };
}

async function flushMicrotasks() {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

describe("nexusChannelPeek", () => {
  it("moves the channel itself into the right rail, wherever it is open", async () => {
    const { channel, entry, openSideChat } = await fixture();
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsubscribe = session.subscribe(() => undefined);
    await flushMicrotasks();
    session.getSnapshot()!.openRail!();
    expect(openSideChat).toHaveBeenCalledExactlyOnceWith("thread", "Nexus", undefined, undefined, { moveToRegion: true });
    unsubscribe();
  });

  it("only sends a mentioned non-member a DM after the channel post succeeds", async () => {
    const { channel, entry, send } = await fixture();
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsubscribe = session.subscribe(() => undefined);
    await flushMicrotasks();
    const loaded = session.getSnapshot()!;
    expect(loaded.mentions?.candidates.map(candidate => candidate.label)).toEqual(["implementer"]);
    send.mockRejectedValueOnce(new Error("refused"));
    await expect(loaded.send!("@implementer")).rejects.toThrow("refused");
    expect(send).toHaveBeenCalledTimes(1);
    await loaded.send!("@implementer");
    expect(send).toHaveBeenNthCalledWith(2, "thread", "Nexus", "@implementer", { gatewayUrl: GATEWAY });
    expect(send).toHaveBeenNthCalledWith(3, "dm", "implementer", "@implementer", {
      dmRecipient: { target: "implementer", agentId: "b", node: null, gatewayUrl: GATEWAY },
    });
    unsubscribe();
  });

  it("loads live messages, posts to the exact Gateway, and refreshes history after send", async () => {
    const { channel, entry, historyRows, send, invoke } = await fixture();
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE);
    expect(session).not.toBeNull();

    const updates: unknown[] = [];
    const unsub = session!.subscribe(() => updates.push(session!.getSnapshot()));
    expect(session!.getSnapshot()).toBeNull();

    await flushMicrotasks();
    const loaded = session!.getSnapshot();
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe("Nexus");
    expect(loaded!.members).toBe(2);
    expect(loaded!.canSend).toBe(true);
    expect(loaded!.messages).toHaveLength(2);
    expect(invoke).toHaveBeenCalledWith("thread_history", {
      name: "Nexus",
      limit: 2,
      expectedGatewayUrl: GATEWAY,
    }, { read: true });

    historyRows.mockResolvedValueOnce({
      entries: [
        { from: "coordinator", when: 2000, body: "Noted: no detach key.", summary: null },
        { from: "Principal One", when: 3000, body: "Looks great", summary: null },
      ],
    });
    await loaded!.send!("  Looks great  ");
    await flushMicrotasks();

    expect(send).toHaveBeenCalledWith("thread", "Nexus", "Looks great", { gatewayUrl: GATEWAY });
    expect(session!.getSnapshot()!.messages.map((m) => m.text)).toEqual([
      "Noted: no detach key.",
      "Looks great",
    ]);

    // Expanding requests up to 8 messages.
    historyRows.mockResolvedValueOnce({
      entries: [
        { from: "Principal One", when: 1000, body: "one", summary: null },
        { from: "coordinator", when: 2000, body: "two", summary: null },
        { from: "Principal One", when: 3000, body: "three", summary: null },
      ],
    });
    session!.setExpanded!(true);
    await flushMicrotasks();
    expect(invoke).toHaveBeenLastCalledWith("thread_history", {
      name: "Nexus",
      limit: 8,
      expectedGatewayUrl: GATEWAY,
    }, { read: true });
    expect(session!.getSnapshot()!.messages).toHaveLength(3);

    unsub();
  });

  it("keeps snapshot null when history read fails or returns unreadable rows", async () => {
    const { channel, entry, historyRows } = await fixture();
    historyRows.mockRejectedValueOnce(new Error("Gateway down"));
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsub = session.subscribe(() => undefined);
    await flushMicrotasks();
    expect(session.getSnapshot()).toBeNull();
    unsub();

    historyRows.mockResolvedValueOnce({
      entries: [{ from: "coordinator", when: 1, body: "   ", summary: null }],
    });
    const session2 = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsub2 = session2.subscribe(() => undefined);
    await flushMicrotasks();
    expect(session2.getSnapshot()).toBeNull();
    unsub2();
  });

  it.each([
    "disconnected",
    "signed out",
    "channel removed",
    "operator switched",
    "Gateway switched and back",
  ])("fences previously captured send callback and degrades presentation on %s", async (change) => {
    const { channel, entry, send, update } = await fixture();
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsub = session.subscribe(() => undefined);
    await flushMicrotasks();

    const capturedSend = session.getSnapshot()!.send!;
    expect(session.getSnapshot()!.canSend).toBe(true);

    if (change === "disconnected") {
      await update({ connected: false });
    } else if (change === "signed out") {
      await update({ writeAuthenticated: false });
    } else if (change === "channel removed") {
      await update({}, []);
    } else if (change === "operator switched") {
      await update({ localOperatorName: "sender" });
    } else {
      await update({ gatewayUrl: "http://gateway-b" });
      await update({ gatewayUrl: GATEWAY });
    }

    expect(session.getSnapshot()!.canSend).toBe(false);
    expect(session.getSnapshot()!.send).toBeUndefined();
    if (change === "signed out") {
      expect(session.getSnapshot()!.cannotSendReason).toBe("Sign in to message");
    }
    await expect(capturedSend("stale reply")).rejects.toThrow(/not sent/i);
    expect(send).not.toHaveBeenCalled();

    unsub();
  });

  it("updates open peek messages from live channel lane entries when source matches", async () => {
    const { channel, entry, publishLane } = await fixture();
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsub = session.subscribe(() => undefined);
    await flushMicrotasks();

    publishLane([
      { from: "coordinator", when: 2000, body: "Noted: no detach key." },
      { from: "maintainer", when: 4000, body: "Live reply in channel" },
    ]);
    expect(session.getSnapshot()!.messages.map((m) => m.text)).toEqual([
      "Noted: no detach key.",
      "Live reply in channel",
    ]);

    unsub();
  });

  it("refreshes a cold channel peek automatically when conversationRevisions advances, coalescing in-flight reads and stopping on source/membership loss", async () => {
    const { store, historyRows, send, invoke, update } = await fixture();
    // Cold channel: NO channelLanes entry at all (no mounted conversation or brief).
    const { channel } = createNexusReferenceOwners({
      store,
      messages: new NexusLoadedMessages(),
      channelPeek: { store, send },
    });
    const entry = channel.index(SCOPE)!.get("Nexus")!;
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsub = session.subscribe(() => undefined);
    await flushMicrotasks();

    expect(session.getSnapshot()!.messages.map((m) => m.text)).toEqual([
      "there should be no detach key though",
      "Noted: no detach key.",
    ]);
    const initialHistoryReads = invoke.mock.calls.filter(([verb]) => verb === "thread_history").length;

    // Advance conversationRevisions twice while the first refresh is in flight -> coalesces cleanly.
    let resolveFirst!: (value: unknown) => void;
    historyRows.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );
    historyRows.mockResolvedValueOnce({
      entries: [
        { from: "coordinator", when: 2000, body: "Noted: no detach key.", summary: null },
        { from: "inspector", when: 5000, body: "Cold channel live update", summary: null },
      ],
    });

    store.applyBusEvent({ kind: "message", thread: "Nexus" });
    store.applyBusEvent({ kind: "message", thread: "Nexus" });
    await new Promise((r) => setTimeout(r, 65));
    expect(invoke.mock.calls.filter(([verb]) => verb === "thread_history").length).toBe(
      initialHistoryReads + 1,
    );

    resolveFirst({
      entries: [
        { from: "coordinator", when: 2000, body: "Noted: no detach key.", summary: null },
        { from: "inspector", when: 4500, body: "Intermediate message", summary: null },
      ],
    });
    await flushMicrotasks();

    expect(invoke.mock.calls.filter(([verb]) => verb === "thread_history").length).toBe(
      initialHistoryReads + 2,
    );
    expect(session.getSnapshot()!.messages.map((m) => m.text)).toEqual([
      "Noted: no detach key.",
      "Cold channel live update",
    ]);

    // After membership loss, advancing revisions must trigger zero reads and zero sends.
    const readsBeforeLoss = invoke.mock.calls.filter(([verb]) => verb === "thread_history").length;
    await update({}, []);
    store.applyBusEvent({ kind: "message", thread: "Nexus" });
    await flushMicrotasks();
    expect(invoke.mock.calls.filter(([verb]) => verb === "thread_history").length).toBe(readsBeforeLoss);
    expect(session.getSnapshot()!.canSend).toBe(false);
    expect(send).not.toHaveBeenCalled();

    unsub();
  });

  it("filters raw nexus.agent-hook/v1 envelopes and preserves full Markdown body when expanded", async () => {
    const { channel, entry, historyRows } = await fixture();
    const longBody = `Updated **T-621** for @inspector:\n\n\`\`\`ts\n${"const x = 1;\n".repeat(60)}\`\`\``;
    const rawToolEvidence =
      'Saved evidence · tool_call · agent hook observation\n{"protocol":"nexus.agent-hook/v1","document":{"kind":"tool_call","data":{"tool":"run_command"}}}';
    historyRows.mockResolvedValueOnce({
      entries: [
        { from: "reviewer", when: 1000, body: rawToolEvidence, summary: null },
        { from: "inspector", when: 2000, body: longBody, summary: "short summary" },
      ],
    });
    const session = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsub = session.subscribe(() => undefined);
    await flushMicrotasks();

    // Compact mode filters hook JSON without poisoning the snapshot.
    expect(session.getSnapshot()!.messages.map((m) => m.text)).toEqual(["short summary"]);

    // Expanded mode prefers full rich body (above 600 chars) over summary and still filters hook JSON.
    historyRows.mockResolvedValueOnce({
      entries: [
        { from: "reviewer", when: 1000, body: rawToolEvidence, summary: null },
        { from: "inspector", when: 2000, body: longBody, summary: "short summary" },
      ],
    });
    session.setExpanded?.(true);
    await flushMicrotasks();

    const expandedMessages = session.getSnapshot()!.messages;
    expect(expandedMessages).toHaveLength(1);
    expect(expandedMessages[0]!.text).toBe(longBody);
    expect(expandedMessages[0]!.text.length).toBeGreaterThan(600);
    unsub();
  });

  it("paints warm channelLanes and re-opened channel peeks synchronously on frame 0 while refreshing, fenced by sourceEpoch", async () => {
    const { channel, entry, historyRows, publishLane, update } = await fixture();

    // 1. Warm channelLanes paints immediately BEFORE thread_history resolves.
    let resolveHistory!: (value: unknown) => void;
    historyRows.mockImplementationOnce(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );
    publishLane([
      { from: "coordinator", when: 5000, body: "Warm lane message" },
    ]);
    const warmSession = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsubWarm = warmSession.subscribe(() => undefined);
    expect(warmSession.getSnapshot()).not.toBeNull();
    expect(warmSession.getSnapshot()!.messages.map((m) => m.text)).toEqual(["Warm lane message"]);

    // Background thread_history refreshes seamlessly.
    resolveHistory({
      entries: [
        { from: "coordinator", when: 5000, body: "Warm lane message", summary: null },
        { from: "checker", when: 6000, body: "Fresh gateway message", summary: null },
      ],
    });
    await flushMicrotasks();
    expect(warmSession.getSnapshot()!.messages.map((m) => m.text)).toEqual([
      "Warm lane message",
      "Fresh gateway message",
    ]);
    unsubWarm();

    // 2. Re-opening even with an empty channelLane paints from the per-source peek cache on frame 0.
    publishLane([]);
    let resolveSecond!: (value: unknown) => void;
    historyRows.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSecond = resolve; }),
    );
    const secondSession = channel.openChannelPeekSession!("Nexus", entry, SCOPE)!;
    const unsubSecond = secondSession.subscribe(() => undefined);
    expect(secondSession.getSnapshot()).not.toBeNull();
    expect(secondSession.getSnapshot()!.messages.map((m) => m.text)).toEqual([
      "Warm lane message",
      "Fresh gateway message",
    ]);
    resolveSecond({
      entries: [{ from: "checker", when: 7000, body: "Newest message", summary: null }],
    });
    await flushMicrotasks();
    expect(secondSession.getSnapshot()!.messages.map((m) => m.text)).toEqual(["Newest message"]);
    unsubSecond();

    // 3. Switching operator (sourceEpoch changes) NEVER serves cached messages from the previous epoch.
    await update({ localOperatorName: "sender" });
    const nextOperatorEntry = channel.index(SCOPE)!.get("Nexus")!;
    historyRows.mockImplementationOnce(() => new Promise(() => undefined));
    const nextOperatorSession = channel.openChannelPeekSession!("Nexus", nextOperatorEntry, SCOPE)!;
    const unsubNextOperator = nextOperatorSession.subscribe(() => undefined);
    expect(nextOperatorSession.getSnapshot()).toBeNull();
    unsubNextOperator();
  });
});

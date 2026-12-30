import { describe, expect, it, vi } from "vitest";
import {
  BridgeChannelsController,
  parseBridgeChannelsList,
  parseBridgeMessageFrame,
  parseBridgeUnreadFrame,
} from "./bridgeChannels";
import {
  BridgeLiveHub,
  type BridgeLiveHubEvent,
} from "./bridgeChatReader";
import { BridgeAgentsController } from "./bridgeAgents";
import { RailUnreadTracker } from "./railUnread";
import { NexusStore } from "./store";

type MockBridge = {
  hub: BridgeLiveHub;
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  setAvailable: (caps: string[] | null) => void;
  emit: (event: BridgeLiveHubEvent) => void;
  setHandler: (fn: (method: string, params: Record<string, unknown>) => Promise<unknown>) => void;
};

function createMockBridgeHub(): MockBridge {
  const listeners = new Set<(event: BridgeLiveHubEvent) => void>();
  let available = false;
  let caps: string[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let handler: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => ({
    ok: true,
    status: "done",
    result: {},
  });

  const hub = {
    isAvailable: () => available,
    hasCapability: (cap: string) => caps.includes(cap),
    onBridgeEvent: (listener: (event: BridgeLiveHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    request: async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params });
      return handler(method, params);
    },
  } as unknown as BridgeLiveHub;

  return {
    hub,
    requests,
    setAvailable(nextCaps: string[] | null) {
      available = nextCaps !== null;
      caps = nextCaps ?? [];
      const status = available
        ? ({ available: true, daemonBootId: "boot-1", capabilities: caps, liveStatus: "connected" } as const)
        : ({ available: false, reason: "offline" } as const);
      for (const l of listeners) l({ type: "status", status });
    },
    emit(event: BridgeLiveHubEvent) {
      for (const l of listeners) l(event);
    },
    setHandler(fn) {
      handler = fn;
    },
  };
}

describe("BridgeChannelsController and bridge unread badges", () => {
  it("loads channels.list on subscribe, refreshes on live.thread, and reads thread.history / message.post", async () => {
    const mock = createMockBridgeHub();
    mock.setHandler(async (method, params) => {
      if (method === "core.query" && params.method === "channels.list") {
        return {
          threads: [
            {
              threadId: "th_ops",
              name: "daily-ops",
              members: ["operator", "worker"],
              lastAt: 1000,
            },
          ],
          topics: [],
        };
      }
      if (method === "core.query" && params.method === "thread.history") {
        return {
          threadId: "th_ops",
          thread: "daily-ops",
          items: [
            {
              messageId: "m_1",
              from: "worker",
              when: 1000,
              body: "hello channel",
              cursor: { createdAt: 1000, rowid: 0, opaque: "cur_1" },
            },
          ],
          hasMore: false,
          nextBefore: "cur_1",
          nextAfter: "cur_1",
        };
      }
      if (method === "core.query" && params.method === "thread.metadata.get") {
        return { entity: "thread", id: "th_ops", metadata: { description: "Operations channel" }, revision: 1 };
      }
      if (method === "live.command" && params.method === "message.post") {
        return { ok: true, callId: params.callId, status: "done", result: { messageId: "m_2" } };
      }
      return { ok: true };
    });

    const onThreads = vi.fn();
    const onMessage = vi.fn();
    const onUnread = vi.fn();
    const controller = new BridgeChannelsController(mock.hub, {
      onThreadsUpdate: onThreads,
      onThreadMessage: onMessage,
      onUnreadEvent: onUnread,
    });
    controller.start();

    mock.setAvailable(["agents", "send", "operator_proof", "messaging"]);
    await vi.waitFor(() => expect(onThreads).toHaveBeenCalledTimes(1));
    expect(onThreads.mock.calls[0]?.[0]).toEqual([
      {
        name: "daily-ops",
        threadId: "th_ops",
        members: ["operator", "worker"],
        lastAt: 1000,
      },
    ]);

    const page = await controller.readThreadHistory({ thread: "daily-ops", limit: 50 });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({
      messageId: "m_1",
      from: "worker",
      body: "hello channel",
    });
    expect(controller.cursorForMessageId("m_1")).toBe("cur_1");

    const postOutcome = await controller.postMessage({
      callId: "post-1",
      thread: "daily-ops",
      body: "operator update",
    });
    expect(postOutcome).toEqual({
      status: "done",
      callId: "post-1",
      result: { messageId: "m_2" },
    });

    mock.emit({
      type: "event",
      event: "live.message",
      data: {
        data: {
          scope: "thread",
          messageId: "m_3",
          threadId: "th_ops",
          thread: "daily-ops",
          from: "worker",
          body: "ping",
          createdAt: 2000,
        },
      },
    });
    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "thread",
        thread: "daily-ops",
        messageId: "m_3",
        from: "worker",
      }),
    );

    mock.emit({
      type: "event",
      event: "live.unread",
      data: {
        data: {
          action: "message",
          scope: "thread",
          target: "daily-ops",
          threadId: "th_ops",
          thread: "daily-ops",
          messageId: "m_3",
          from: "worker",
          createdAt: 2000,
        },
      },
    });
    expect(onUnread).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "message",
        scope: "thread",
        thread: "daily-ops",
        messageId: "m_3",
      }),
    );

    const meta = await controller.readThreadMetadata("daily-ops");
    expect(meta).toEqual({ description: "Operations channel" });
    expect(
      mock.requests.some(
        (r) =>
          r.method === "core.query" &&
          r.params.method === "thread.metadata.get" &&
          (r.params.params as Record<string, unknown>)?.name === "daily-ops",
      ),
    ).toBe(true);

    mock.setHandler(async (_method, params) => {
      if (params.method === "dm.recency") {
        return {
          daemonBootId: "boot-1",
          livePosition: { bootId: "boot-1", liveSeq: 5 },
          peers: [
            { name: "worker", agentId: "agt_worker", when: 2000, messageId: "m_dm_1", fromMe: false },
            { name: "worker", agentId: "agt_worker", when: 2500, messageId: "m_dm_2", fromMe: true },
            { name: "reviewer", agentId: "agt_reviewer", when: 1500, messageId: "m_dm_3", fromMe: false },
          ],
        };
      }
      return { ok: true };
    });
    const recency = await controller.readDmRecency({ limit: 20 });
    expect(recency).toEqual({
      worker: 2500,
      reviewer: 1500,
    });

    controller.stop();
  });

  it("shows unread badge on pushed live.unread and clears it + sends unread.seen on looking without Gateway calls", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("Gateway must not be called"));
    const ctx = {
      backend: { invoke },
      fail: vi.fn(),
    } as unknown as import("./plugin-api").PluginContext;
    const store = new NexusStore(ctx);
    store.attachBridgeAgents({
      isActive: () => true,
      nodeId: () => "node-1",
      refresh: async () => {},
      isSendReady: () => true,
    });
    store.applyBridgeRoster({
      bootId: "boot-1",
      liveSeq: 1,
      viewer: {
        localOperatorName: "operator",
        localOperatorProject: "default",
        nodeId: "node-1",
      },
      members: [],
      runtimes: [],
      openQuestionsByAgent: {},
    });
    store.applyBridgeThreads([
      { name: "daily-ops", threadId: "th_ops", members: ["operator", "worker"], lastAt: 1000 },
    ]);

    const markSeen = vi.fn().mockResolvedValue({ status: "done" });
    const tracker = new RailUnreadTracker({
      invoke,
      store,
      attended: () => true,
      flushMs: 10,
      seenMs: 10,
    });
    tracker.attachBridgeUnread({
      isActive: () => true,
      markSeen,
    });

    const untrack = tracker.track("bridge://local", [{ kind: "thread", name: "daily-ops" }]);

    // Self-authored post never creates an unread badge.
    tracker.applyBridgeUnreadEvent({
      action: "message",
      scope: "thread",
      target: "daily-ops",
      threadId: "th_ops",
      thread: "daily-ops",
      messageId: "m_self",
      from: "operator",
      createdAt: 1500,
    });
    expect(tracker.mark("bridge://local", { kind: "thread", name: "daily-ops" })).toBeNull();

    // Agent post creates an unread count badge immediately (zero polling).
    tracker.applyBridgeUnreadEvent({
      action: "message",
      scope: "thread",
      target: "daily-ops",
      threadId: "th_ops",
      thread: "daily-ops",
      messageId: "m_peer_1",
      from: "worker",
      createdAt: 2000,
    });
    expect(tracker.mark("bridge://local", { kind: "thread", name: "daily-ops" })).toEqual({
      kind: "count",
      count: 1,
    });

    // Opening the channel clears the badge immediately and dispatches unread.seen.
    const releaseLooking = tracker.looking("bridge://local", { kind: "thread", name: "daily-ops" });
    expect(tracker.mark("bridge://local", { kind: "thread", name: "daily-ops" })).toBeNull();
    expect(markSeen).toHaveBeenCalledWith({
      scope: "thread",
      target: "daily-ops",
      threadId: "th_ops",
      lastMessageId: "m_peer_1",
      lastAt: 2000,
    });
    expect(invoke).not.toHaveBeenCalled();

    releaseLooking();
    untrack();
    tracker.dispose();
    store.dispose();
  });

  it("parses wire payloads defensively", () => {
    expect(parseBridgeChannelsList(null)).toEqual([]);
    expect(parseBridgeMessageFrame({ data: {} })).toBeNull();
    expect(parseBridgeUnreadFrame({ data: { action: "invalid", scope: "thread", target: "x" } })).toBeNull();
  });

  it("sends signed thread mutations and reads/searches messages over the bridge", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["messaging", "send", "operator_proof"]);
    mock.setHandler(async (method: string, params: Record<string, unknown>) => {
      if (method === "core.query" && params.method === "channels.list") {
        return { threads: [] };
      }
      if (method === "core.query" && params.method === "messages.read") {
        return {
          message: {
            id: "m_abc",
            from: "worker",
            scope: "thread",
            thread: "ops",
            body: "status green",
            createdAt: 4200,
          },
        };
      }
      if (method === "core.query" && params.method === "messages.search") {
        return {
          daemonBootId: "boot-1",
          livePosition: 42,
          hits: [
            {
              messageId: "m_abc",
              scope: "thread",
              threadId: "th_1",
              thread: "ops",
              topic: null,
              with: null,
              from: "worker",
              fromAgentId: "a_worker",
              when: 4200,
              snippet: "status green",
              score: 1.5,
            },
          ],
        };
      }
      if (method === "live.command") {
        return { ok: true, status: "done", callId: params.callId };
      }
      return {};
    });

    const controller = new BridgeChannelsController(mock.hub, {
      onThreadsUpdate: vi.fn(),
    });
    controller.start();
    await Promise.resolve();

    const created = await controller.createThread({
      callId: "c-new",
      name: "ops",
      members: ["worker"],
    });
    expect(created.status).toBe("done");
    expect(mock.requests).toContainEqual({
      method: "live.command",
      params: {
        callId: "c-new",
        method: "thread.new",
        params: { name: "ops", members: ["worker"] },
      },
    });

    const added = await controller.addThreadMember({
      callId: "c-add",
      name: "ops-v2",
      member: "helper",
      expectedThreadId: "th_1",
    });
    expect(added.status).toBe("done");
    expect(mock.requests).toContainEqual({
      method: "live.command",
      params: {
        callId: "c-add",
        method: "thread.addMember",
        params: { name: "ops-v2", member: "helper", expectedThreadId: "th_1" },
      },
    });

    const removed = await controller.removeThreadMember({
      callId: "c-rm",
      name: "ops-v2",
      member: "helper",
      expectedThreadId: "th_1",
    });
    expect(removed.status).toBe("done");
    expect(mock.requests).toContainEqual({
      method: "live.command",
      params: {
        callId: "c-rm",
        method: "thread.removeMember",
        params: { name: "ops-v2", member: "helper", expectedThreadId: "th_1" },
      },
    });

    const meta = await controller.setThreadMetadata({
      callId: "c-meta",
      name: "ops-v2",
      metadata: { description: "Operations channel" },
    });
    expect(meta.status).toBe("done");
    expect(mock.requests).toContainEqual({
      method: "live.command",
      params: {
        callId: "c-meta",
        method: "thread.metadata.set",
        params: { name: "ops-v2", metadata: { description: "Operations channel" } },
      },
    });

    const deleted = await controller.deleteThread({
      callId: "c-del",
      name: "ops-v2",
      expectedThreadId: "th_1",
    });
    expect(deleted.status).toBe("done");
    expect(mock.requests).toContainEqual({
      method: "live.command",
      params: {
        callId: "c-del",
        method: "thread.delete",
        params: { name: "ops-v2", expectedThreadId: "th_1" },
      },
    });

    const msg = await controller.readMessage("m_abc");
    expect(msg).toEqual({
      id: "m_abc",
      from: "worker",
      scope: "thread",
      thread: "ops",
      body: "status green",
      createdAt: 4200,
    });

    const found = await controller.searchMessages({
      query: "status",
      thread: "ops",
      since: 1000,
      limit: 10,
    });
    expect(mock.requests).toContainEqual({
      method: "core.query",
      params: {
        method: "messages.search",
        params: { query: "status", thread: "ops", since: 1000, limit: 10 },
      },
    });
    expect(found).toEqual({
      hits: [
        {
          messageId: "m_abc",
          scope: "thread",
          threadId: "th_1",
          thread: "ops",
          topic: null,
          with: null,
          from: "worker",
          fromAgentId: "a_worker",
          when: 4200,
          snippet: "status green",
          score: 1.5,
        },
      ],
    });

    controller.stop();
  });

  it("refuses signed thread mutations with not_sent when send capability is absent", async () => {
    const mock = createMockBridgeHub();
    mock.setAvailable(["messaging"]);
    const controller = new BridgeChannelsController(mock.hub, {
      onThreadsUpdate: vi.fn(),
    });
    controller.start();
    await Promise.resolve();

    const outcome = await controller.createThread({
      callId: "c-blocked",
      name: "blocked",
    });
    expect(outcome.status).toBe("not_sent");
    expect(mock.requests.some((r) => r.method === "live.command")).toBe(false);
    controller.stop();
  });

  it("skips Python nexus.threads reads when local bridge authority or bridge channels are active", async () => {
    const invoked: string[] = [];
    const invoke = vi.fn(async (method: string) => {
      invoked.push(method);
      if (method === "status") {
        // Real --with-gateway case: Gateway runs beside local bridge on the same node.
        return {
          connected: true,
          gatewayUrl: "http://127.0.0.1:4100",
          nodeId: "node-1",
          localOperatorName: "operator",
          localOperatorProject: "default",
        };
      }
      if (method === "threads") {
        throw new Error("thread gateway no longer matches the captured gateway");
      }
      return {};
    });
    const ctx = {
      backend: { invoke },
      fail: vi.fn(),
    } as unknown as import("./plugin-api").PluginContext;
    const store = new NexusStore(ctx);
    const bridgeAgentsRefresh = vi.fn().mockResolvedValue(undefined);
    const bridgeChannelsRefresh = vi.fn().mockResolvedValue(undefined);
    store.attachBridgeAgents({
      isActive: () => true,
      nodeId: () => "node-1",
      refresh: bridgeAgentsRefresh,
    });
    store.setBridgeChannelsSource({
      isActive: () => true,
      refresh: bridgeChannelsRefresh,
    });
    store.applyBridgeRoster({
      bootId: "boot-1",
      liveSeq: 1,
      viewer: {
        localOperatorName: "operator",
        localOperatorProject: "default",
        nodeId: "node-1",
      },
      members: [],
      runtimes: [],
      openQuestionsByAgent: {},
    });

    await store.refresh();

    expect(invoked).not.toContain("threads");
    expect(bridgeAgentsRefresh).toHaveBeenCalled();
    expect(bridgeChannelsRefresh).toHaveBeenCalled();
    expect(store.getSnapshot().errors.threads).toBeUndefined();
    store.dispose();
  });

  it("keeps nexus.threads and roster reads active on a phone window with partial lensElectron", async () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      for (const partialElectron of [
        { platform: "mobile" },
        { bridgeLive: {} },
      ]) {
        (globalThis as { window?: unknown }).window = {
          lensElectron: partialElectron,
        };
        const hub = new BridgeLiveHub();
        hub.start();

        const invoked: string[] = [];
        const invoke = vi.fn(async (method: string) => {
          invoked.push(method);
          if (method === "status") {
            return {
              connected: true,
              gatewayUrl: "https://phone.example.test",
              nodeId: "node-1",
              localOperatorName: "operator",
              localOperatorProject: "default",
            };
          }
          if (method === "threads") {
            return {
              threads: [
                { name: "general", threadId: "th_gen", members: ["operator"], lastAt: 1000 },
              ],
            };
          }
          if (method === "members") return { members: [] };
          if (method === "runtimes") return { runtimes: [] };
          return {};
        });

        const ctx = {
          backend: { invoke },
          fail: vi.fn(),
        } as unknown as import("./plugin-api").PluginContext;
        const store = new NexusStore(ctx);
        const agentsController = new BridgeAgentsController(hub, () => {});
        const channelsController = new BridgeChannelsController(hub, {
          onThreadsUpdate: (threads) => store.applyBridgeThreads(threads),
        });
        agentsController.start();
        channelsController.start();
        store.attachBridgeAgents(agentsController);
        store.setBridgeChannelsSource(channelsController);

        expect(agentsController.isActive()).toBe(false);
        expect(channelsController.isActive()).toBe(false);

        await store.refresh();

        expect(invoked).toContain("threads");
        expect(invoked).toContain("members");
        expect(store.getSnapshot().threads.map((t) => t.name)).toEqual(["general"]);

        channelsController.stop();
        agentsController.stop();
        store.dispose();
        hub.stop();
      }
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});

it("waits for the queued channel refresh and retires the previous grant when it disappears", async () => {
  const bridge = createMockBridgeHub();
  bridge.setAvailable(["messaging"]);
  const retire = vi.fn(), onThreadsUpdate = vi.fn();
  const channels = new BridgeChannelsController(bridge.hub, { retire, onThreadsUpdate });
  const releases: Array<(value: unknown) => void> = [];
  bridge.setHandler(() => new Promise(resolve => releases.push(resolve)));
  channels.start();
  const returned = vi.fn();
  const refreshed = channels.refresh().then(returned);
  releases[0]({ binding: { generation: "first" }, threads: [] });
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  expect(returned).not.toHaveBeenCalled();
  releases[1]({ threads: [{ threadId: "id", name: "new" }] });
  await refreshed;
  expect(retire).toHaveBeenCalledOnce();
  expect(onThreadsUpdate.mock.lastCall?.[0][0].name).toBe("new");
  channels.stop();
});

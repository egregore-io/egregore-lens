// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createPaletteItemSource } from "./paletteItems";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

function makeFakeUi(initial: Partial<NexusSnapshot> = {}) {
  let snapshot: NexusSnapshot = {
    status: {
      configured: true,
      connected: true,
      gatewayUrl: "http://127.0.0.1:4300",
      writeAuthenticated: true,
    },
    threads: [],
    members: [],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
    ...initial,
  };
  const storeListeners = new Set<() => void>();
  const archiveListeners = new Set<() => void>();
  const laneListeners = new Set<() => void>();
  const storageData = new Map<string, unknown>();
  let archived = new Set<string>();
  let activeLane: ReturnType<NexusUi["activeLane"]> = null;
  let replacingPublishedAuthority = false;

  const openAgentSession = vi.fn();
  const openConversation = vi.fn();
  const refresh = vi.fn().mockResolvedValue(undefined);

  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        storeListeners.add(listener);
        return () => storeListeners.delete(listener);
      },
      refresh,
      get replacingPublishedAuthority() {
        return replacingPublishedAuthority;
      },
    },
    ctx: {
      storage: {
        get: <T,>(key: string, fallback?: T) =>
          storageData.has(key) ? (storageData.get(key) as T) : fallback,
        set: async (key: string, value: unknown) => {
          storageData.set(key, value);
        },
      },
    },
    archivedThreadNames: () => archived,
    onArchiveChange: (listener: () => void) => {
      archiveListeners.add(listener);
      return () => archiveListeners.delete(listener);
    },
    activeLane: () => activeLane,
    onLaneChange: (listener: () => void) => {
      laneListeners.add(listener);
      return () => laneListeners.delete(listener);
    },
    openAgentSession,
    openConversation,
  } as unknown as NexusUi;

  return {
    ui,
    openAgentSession,
    openConversation,
    refresh,
    setSnapshot(patch: Partial<NexusSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of storeListeners) listener();
    },
    setReplacing(value: boolean) {
      replacingPublishedAuthority = value;
      for (const listener of storeListeners) listener();
    },
    setArchived(names: string[]) {
      archived = new Set(names);
      for (const listener of archiveListeners) listener();
    },
    setActiveLane(lane: ReturnType<NexusUi["activeLane"]>) {
      activeLane = lane;
      for (const listener of laneListeners) listener();
    },
  };
}

describe("createPaletteItemSource (lens.nexus)", () => {
  it("projects visible agents, humans, and non-archived channels with metadata and opens them", () => {
    const harness = makeFakeUi({
      members: [
        {
          agentId: "a_rook",
          name: "rook",
          sessionId: "s_rook",
          agent: "claude",
          role: "builder",
          presence: "online",
          currentWork: null,
        },
        {
          agentId: "a_hidden",
          name: "internal-egregore",
          sessionId: "s_hidden",
          agent: "egregore",
          role: null,
          presence: "online",
          currentWork: null,
        },
        {
          name: "earl",
          sessionId: "s_earl",
          agent: "human",
          kind: "human",
          role: null,
          presence: "online",
          currentWork: null,
        },
      ],
      threads: [
        { name: "general", members: ["rook", "earl"], lastAt: 1_700_000_000 },
        { name: "archived-chan", members: ["rook"], lastAt: 1_700_000_005 },
      ],
    });
    harness.setArchived(["archived-chan"]);

    const source = createPaletteItemSource(harness.ui);
    const items = source.getSnapshot();

    // Internal egregore member and archived channel are excluded.
    expect(items.map((item) => item.label)).toEqual(["rook", "earl", "#general"]);

    const rook = items.find((item) => item.label === "rook")!;
    expect(rook.kind).toBe("person");
    expect(rook.avatarSeed).toBeTruthy();
    expect(rook.harness?.label).toBe("Claude Code");
    expect(rook.state).toEqual({ label: "online", tone: "positive" });

    rook.run();
    expect(harness.openAgentSession).toHaveBeenCalledWith("rook", {
      agentId: "a_rook",
      sessionId: "s_rook",
    });

    const earl = items.find((item) => item.label === "earl")!;
    expect(earl.harness?.label).toBe("Human");
    earl.run();
    expect(harness.openConversation).toHaveBeenCalledWith("dm", "earl");
    expect(harness.openAgentSession).toHaveBeenCalledTimes(1);

    const general = items.find((item) => item.label === "#general")!;
    expect(general.kind).toBe("channel");
    expect(general.hint).toBe("Nexus");
    expect(general.recentAt).toBe(1_700_000_000_000);
    general.run();
    expect(harness.openConversation).toHaveBeenCalledWith("thread", "general");

    source.dispose();
  });

  it("does not fall back to another same-name member when a captured durable agentId disappears", () => {
    const harness = makeFakeUi({
      members: [
        {
          agentId: "a_rook_original",
          name: "rook",
          sessionId: "s_rook_1",
          agent: "claude",
          role: null,
          presence: "online",
          currentWork: null,
        },
      ],
    });

    const source = createPaletteItemSource(harness.ui);
    const originalRook = source.getSnapshot()[0]!;

    // Replace the roster entry with a different agent reusing the same name.
    harness.setSnapshot({
      members: [
        {
          agentId: "a_rook_replacement",
          name: "rook",
          sessionId: "s_rook_2",
          agent: "codex",
          role: null,
          presence: "online",
          currentWork: null,
        },
      ],
    });

    originalRook.run();
    expect(harness.openAgentSession).not.toHaveBeenCalled();
    expect(harness.openConversation).not.toHaveBeenCalled();

    source.dispose();
  });

  it("tracks lane opens for recency and fences stale run() calls across source epochs", () => {
    const harness = makeFakeUi({
      members: [
        {
          agentId: "a_rook",
          name: "rook",
          sessionId: "s_rook",
          agent: "codex",
          role: null,
          presence: "busy",
          currentWork: null,
        },
      ],
    });

    const source = createPaletteItemSource(harness.ui);
    const before = source.getSnapshot()[0]!;
    expect(before.recentAt).toBeNull();

    harness.setActiveLane({
      mode: "session",
      target: "rook",
      agentId: "a_rook",
      sessionId: "s_rook",
      gatewayUrl: "http://127.0.0.1:4300",
    });

    const after = source.getSnapshot()[0]!;
    expect(after.recentAt).toBeGreaterThan(0);

    // Authority switch retires the previous captured item.
    harness.setSnapshot({ sourceEpoch: 2, rosterEpoch: null });
    expect(source.getSnapshot()).toHaveLength(0);

    after.run();
    expect(harness.openAgentSession).not.toHaveBeenCalled();

    source.dispose();
  });

  it("delegates refresh() to store.refresh() when active", () => {
    const harness = makeFakeUi();
    const source = createPaletteItemSource(harness.ui);

    void source.refresh?.();
    expect(harness.refresh).toHaveBeenCalledTimes(1);

    source.dispose();
    void source.refresh?.();
    expect(harness.refresh).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetLoggedActivityStatesForTest,
  resolveAgentActivity,
} from "./agentActivity";
import { makeConversationHeader } from "./conversationHeader";
import { laneState } from "./laneHeader";
import { NexusStore } from "./store";

describe("unified Nexus-presence activity dot across rail, tabs, and lane header", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetLoggedActivityStatesForTest();
  });

  it("uses Nexus member.presence as the single source of truth for rail, tab, and lane header", () => {
    const busy = resolveAgentActivity({ member: { presence: "busy", sessionId: "s_scout" } });
    expect(busy.working).toBe(true);
    expect(busy.presenceTone).toBe("busy");
    expect(busy.laneState).toEqual({ id: "working", label: "working", tone: "positive" });

    const idle = resolveAgentActivity({ member: { presence: "online", sessionId: "s_scout" } });
    expect(idle.working).toBe(false);
    expect(idle.presenceTone).toBe("on");
    expect(idle.laneState).toEqual({ id: "idle", label: "idle", tone: "neutral" });

    const offline = resolveAgentActivity({ member: { presence: "offline", sessionId: "s_scout" } });
    expect(offline.working).toBe(false);
    expect(offline.presenceTone).toBe("off");
    expect(offline.laneState).toEqual({ id: "offline", label: "offline", tone: "neutral" });

    // laneState delegates to the same presence-driven rule (ignores mounted turnActive).
    expect(laneState({ presence: "busy", sessionId: "s_scout" } as never, false)).toEqual({
      id: "working",
      label: "working",
      tone: "positive",
    });
    expect(laneState({ presence: "online", sessionId: "s_scout" } as never, true)).toEqual({
      id: "idle",
      label: "idle",
      tone: "neutral",
    });
  });

  it("exposes live tabStatus from conversationHeader for inactive/unmounted tabs", () => {
    let memberPresence = "online";
    const listeners = new Set<() => void>();
    let snap: Record<string, unknown> = {
      status: { connected: true, gatewayUrl: "http://127.0.0.1:4100" },
      errors: {},
      avatars: new Map(),
      gatewayOffline: false,
      members: [{ name: "scout", agentId: "a_scout", sessionId: "s_scout", presence: memberPresence }],
    };
    const ui = {
      laneSourceCurrent: () => true,
      memberForAgent: () => ({ name: "scout", agentId: "a_scout", sessionId: "s_scout", presence: memberPresence }),
      store: {
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      },
    } as never;

    const factory = makeConversationHeader(ui);
    const handle = factory({
      surfaceInstanceId: "surf-1",
      params: {
        mode: "session",
        target: "scout",
        agentId: "a_scout",
        sessionId: "s_scout",
        gatewayUrl: "http://127.0.0.1:4100",
      },
    });

    expect(handle.getSnapshot()?.tabStatus).toEqual({ tone: "neutral", label: "idle" });

    memberPresence = "busy";
    snap = {
      ...snap,
      members: [{ name: "scout", agentId: "a_scout", sessionId: "s_scout", presence: "busy" }],
    };
    for (const fn of listeners) fn();

    expect(handle.getSnapshot()?.tabStatus).toEqual({ tone: "positive", label: "working" });
  });

  it("flushes presence transitions immediately without waiting on throttled statusCoalesceTimer", async () => {
    vi.useFakeTimers();
    const ctx = {
      pluginId: "lens.nexus",
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              connected: true,
              gatewayUrl: "http://127.0.0.1:4100",
              recordingMode: "gateway",
            };
          }
          if (verb === "members") {
            return {
              members: [
                { name: "scout", agentId: "a_scout", sessionId: "s_scout", kind: "agent", presence: "online" },
              ],
            };
          }
          if (verb === "runtimes") return { runtimes: [] };
          if (verb === "threads") return { threads: [] };
          return {};
        }),
      },
      fail: vi.fn(),
      notify: vi.fn(),
    } as never;

    const store = new NexusStore(ctx, { statusCoalesceMs: 160 });
    try {
      await store.refresh();
      expect(store.getSnapshot().members[0]?.presence).toBe("online");

      // Rapid presence transition online -> busy -> online within the 160ms coalesce window
      // must commit synchronously without waiting for setTimeout (immune to background throttling).
      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_scout",
        data: { presence: "busy" },
      });
      expect(store.getSnapshot().members[0]?.presence).toBe("busy");

      store.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_scout",
        data: { presence: "online" },
      });
      expect(store.getSnapshot().members[0]?.presence).toBe("online");
    } finally {
      store.dispose();
    }
  });

  it("shows 'working in background' when no foreground turn is active but background work is running", () => {
    const bgShell = resolveAgentActivity({
      member: {
        presence: "busy",
        sessionId: "s_prober",
        turnActive: false,
        backgroundTasks: 1,
        subagents: [
          {
            id: "claude-bg-1",
            who: "shell",
            kind: "background_process",
            task: "cargo test",
            startedAt: 1797000000000,
            live: true,
          },
        ],
      },
    });
    expect(bgShell.working).toBe(true);
    expect(bgShell.presenceTone).toBe("busy");
    expect(bgShell.laneState).toEqual({
      id: "working_background",
      label: "working in background",
      tone: "positive",
    });

    // Foreground turn active + background task still reports primary "working".
    const fgAndBg = resolveAgentActivity({
      member: {
        presence: "busy",
        sessionId: "s_prober",
        turnActive: true,
        backgroundTasks: 1,
      },
    });
    expect(fgAndBg.laneState).toEqual({
      id: "working",
      label: "working",
      tone: "positive",
    });

    // Clearing background work with turnActive=false returns to "idle".
    const cleared = resolveAgentActivity({
      member: {
        presence: "online",
        sessionId: "s_prober",
        turnActive: false,
        backgroundTasks: 0,
        subagents: [],
      },
    });
    expect(cleared.working).toBe(false);
    expect(cleared.presenceTone).toBe("on");
    expect(cleared.laneState).toEqual({
      id: "idle",
      label: "idle",
      tone: "neutral",
    });
  });
});

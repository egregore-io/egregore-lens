// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentActivityStore,
  createLegacyAgentActivityAdapter,
  setAgentActivityStoreForTest,
  useAgentActivityFact,
} from "./agentActivityStore";
import {
  AGENT_RAM_CHANGED,
  AgentRamStore,
  createLegacyAgentRamAdapter,
  setAgentRamStoreForTest,
  useAgentRamFact,
} from "./agentRamStore";
import {
  openAgentFromAgentsPage,
  openHarnessFromAgentsPage,
  openNewAgentFromAgentsPage,
} from "./agentsPageCommands";
import { openProfile } from "./components/NexusDirectory";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";
import { useAgentsPage } from "./useAgentsPage";

vi.mock("./components/NexusDirectory", async () => {
  const actual = await vi.importActual<typeof import("./components/NexusDirectory")>(
    "./components/NexusDirectory",
  );
  return {
    ...actual,
    openProfile: vi.fn(),
  };
});

function makeHarness(options?: {
  backendInvoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}) {
  const listeners = new Set<() => void>();
  const stream = new NexusSessionStreamStore();
  let snapshot: NexusSnapshot = {
    status: {
      connected: true,
      gatewayUrl: "http://local-test",
    } as NexusSnapshot["status"],
    gatewayOffline: false,
    sourceEpoch: 1,
    threads: [],
    members: [
      {
        agentId: "agent-harbor",
        name: "Harbor",
        agent: "codex",
        sessionId: "sess-harbor",
        role: "Builder",
        presence: "busy",
        currentWork: "Building Agents page",
      } as NexusMember,
    ],
    runtimes: [
      {
        agentId: "agent-harbor",
        runtimeId: "sess-harbor",
        harness: "codex",
        active: true,
        presence: "busy",
      } as NexusRuntime,
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };

  const ui = {
    store: {
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      getSnapshot: () => snapshot,
      refresh: vi.fn(async () => {}),
    },
    sessionStream: stream,
    openConversation: vi.fn(),
    ctx: {
      nav: { openSurface: vi.fn() },
      ...(options?.backendInvoke ? { backend: { invoke: options.backendInvoke } } : {}),
    },
  } as unknown as NexusUi;

  return {
    ui,
    bumpSourceEpoch() {
      snapshot = { ...snapshot, sourceEpoch: (snapshot.sourceEpoch ?? 0) + 1 };
      for (const fn of [...listeners]) fn();
    },
  };
}

const cleanupUis = new Set<NexusUi>();

afterEach(() => {
  cleanup();
  for (const ui of cleanupUis) {
    setAgentActivityStoreForTest(ui, null);
    setAgentRamStoreForTest(ui, null);
  }
  cleanupUis.clear();
  vi.mocked(openProfile).mockReset();
  vi.restoreAllMocks();
});

describe("shared agent activity/RAM stores and useAgentsPage", () => {
  it("shares ONE 42h activity read and ONE RAM read across two mounted views, skips reload on reopen, retries after failure, and renews on events", async () => {
    let activityCalls = 0;
    let ramUsageCalls = 0;
    let failActivityOnce = true;
    let currentBytes = 2 * 1024 ** 3;

    const backendInvoke = vi.fn(async (command: string) => {
      if (command === "agent_activity_history") {
        activityCalls += 1;
        if (failActivityOnce) {
          failActivityOnce = false;
          throw new Error("activity timeout");
        }
        return {
          available: true,
          agentId: "agent-harbor",
          bucket: "1h",
          end: "2026-12-26T00:00:00Z",
          points: [{ start: "2026-12-25T23:00:00Z", count: 5 }],
        };
      }
      if (command === "admin_memory_usage") {
        ramUsageCalls += 1;
        return {
          available: true,
          machine: { currentBytes, peakBytes: currentBytes, limitBytes: null, history: [] },
          agents: [
            {
              agentId: "agent-harbor",
              name: "Harbor",
              state: "running",
              currentBytes,
              peakBytes: currentBytes,
              limitBytes: null,
            },
          ],
          restarts: [],
        };
      }
      if (command === "agent_memory_settings_get") {
        return {
          defaults: { memoryHigh: "2G", memoryMax: "3G", harnesses: {} },
          global: { memoryHigh: null, memoryMax: null },
          harnesses: {},
          agents: {},
          applyPolicy: "next_natural_restart",
        };
      }
      return null;
    });

    const harness = makeHarness({ backendInvoke });
    cleanupUis.add(harness.ui);
    setAgentActivityStoreForTest(
      harness.ui,
      new AgentActivityStore(createLegacyAgentActivityAdapter(harness.ui)),
    );
    setAgentRamStoreForTest(
      harness.ui,
      new AgentRamStore(createLegacyAgentRamAdapter(harness.ui)),
    );

    // Mount TWO views for the same agent: one read each
    const first = renderHook(() => ({
      page: useAgentsPage(harness.ui),
      activity: useAgentActivityFact(harness.ui, "agent-harbor"),
    }));
    const second = renderHook(() => ({
      ram: useAgentRamFact(harness.ui),
      activity: useAgentActivityFact(harness.ui, "agent-harbor"),
    }));

    await waitFor(() => {
      expect(first.result.current.page.summary.ramOverview.totalLabel).toBe("2 GB");
      expect(second.result.current.ram.status).toBe("ready");
      expect(first.result.current.activity.status).toBe("unavailable");
    });
    expect(ramUsageCalls).toBe(1);
    expect(activityCalls).toBe(1);

    // Close and reopen: RAM keeps old reading standing immediately while
    // refreshing once on open (shared with any second viewer); failed activity
    // retries once and succeeds.
    first.unmount();
    second.unmount();
    currentBytes = 2.5 * 1024 ** 3;
    const reopened = renderHook(() => ({
      page: useAgentsPage(harness.ui),
      activity: useAgentActivityFact(harness.ui, "agent-harbor"),
    }));
    const reopenedPeer = renderHook(() => ({
      ram: useAgentRamFact(harness.ui),
      activity: useAgentActivityFact(harness.ui, "agent-harbor"),
    }));
    // Standing RAM reading stays visible immediately before the reopen read settles
    expect(reopened.result.current.page.summary.ramOverview.totalLabel).toBe("2 GB");
    await waitFor(() => {
      expect(reopened.result.current.page.summary.ramOverview.totalLabel).toBe("2.5 GB");
      expect(reopenedPeer.result.current.ram.observedAt).not.toBeNull();
      expect(reopened.result.current.activity.status).toBe("ready");
      expect(reopened.result.current.activity.points[0]?.count).toBe(5);
    });
    expect(ramUsageCalls).toBe(2);
    expect(activityCalls).toBe(2);

    // AGENT_RAM_CHANGED renews RAM without touching activity
    currentBytes = 3 * 1024 ** 3;
    act(() => {
      window.dispatchEvent(new Event(AGENT_RAM_CHANGED));
    });
    await waitFor(() => {
      expect(reopened.result.current.page.summary.ramOverview.totalLabel).toBe("3 GB");
    });
    expect(ramUsageCalls).toBe(3);
    expect(activityCalls).toBe(2);

    // sourceEpoch renews both stores once
    act(() => {
      harness.bumpSourceEpoch();
    });
    await waitFor(() => {
      expect(ramUsageCalls).toBe(4);
      expect(activityCalls).toBe(3);
    });
  });

  it("switches to List automatically while searching, returns to Places when cleared, and keeps commands separate", () => {
    const harness = makeHarness();
    cleanupUis.add(harness.ui);
    setAgentRamStoreForTest(
      harness.ui,
      new AgentRamStore({
        readRam: async () => ({ usage: null, settings: null }),
        subscribeInvalidation: () => () => {},
      }),
    );

    const { result } = renderHook(() => useAgentsPage(harness.ui));
    expect(result.current.effectiveViewMode).toBe("places");

    act(() => result.current.setQuery("harb"));
    expect(result.current.effectiveViewMode).toBe("list");
    expect(result.current.summary.searchResults?.map((r) => r.name)).toEqual(["Harbor"]);

    act(() => result.current.setQuery(""));
    expect(result.current.effectiveViewMode).toBe("places");

    openAgentFromAgentsPage(harness.ui, result.current.rows[0]!.key);
    openNewAgentFromAgentsPage(harness.ui, "codex");
    openHarnessFromAgentsPage(harness.ui, "codex");
    expect(harness.ui.openConversation).toHaveBeenCalledWith("session", "Harbor", expect.objectContaining({ agentId: "agent-harbor" }));
    expect(openProfile).not.toHaveBeenCalled();
    expect(harness.ui.ctx.nav.openSurface).toHaveBeenCalledTimes(2);
  });
});

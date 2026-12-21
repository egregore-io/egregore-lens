// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { NexusUi } from "./runtime";
import { AgentBrief } from "./agentBrief";
import { makeConversation } from "./components/Conversation";
import {
  machineSubagentsFromSnapshot,
  resolveAgentLiveSubagents,
  runtimeForMember,
} from "./model";
import { projectNexusFleetRows } from "./ProjectNexusIntegration";
import { parseRuntimeSnapshotFrame, type RuntimeUnavailableReason } from "./runtimeSnapshot";
import { createRuntimeSnapshotState, reduceRuntimeSnapshotState } from "./runtimeSnapshotState";
import type { PluginContext, ProjectIntegrationRuntimeLink } from "./plugin-api";
import { NexusStore, type NexusSnapshot } from "./store";

vi.mock("@/ui/features/chat/ChatPanel", () => ({
  ChatPanel: ({ contract }: { contract: any }) => (
    <div data-testid="mock-chat-panel">
      <div data-testid="contract-subagent-count">
        {contract.addOns?.subagents?.items?.length ?? 0}
      </div>
      {contract.addOns?.subagents?.onOpenBriefTasks ? (
        <button
          type="button"
          data-testid="open-brief-tasks"
          onClick={contract.addOns.subagents.onOpenBriefTasks}
        >
          Open brief tasks
        </button>
      ) : null}
    </div>
  ),
}));

afterEach(cleanup);

describe("Nexus subagents consistency across runtime snapshot, fleet rows, Conversation, and AgentBrief", () => {
  it("normalizes subagents in parseRuntimeSnapshotFrame and drops malformed items safely", () => {
    const frame = parseRuntimeSnapshotFrame({
      t: "runtime.snapshot",
      subscriptionId: "sub_1",
      agentId: "a_helper",
      sequence: 1,
      runtimes: [
        {
          runtimeId: "s_helper",
          agentId: "a_helper",
          harness: "claude",
          presence: "online",
          active: true,
          startedAt: 1000,
          subagents: [
            {
              id: "sub-1",
              who: "researcher",
              kind: "claude_subagent",
              task: "Audit contract",
              started_at: "2026-11-29T10:00:00Z",
              model: "claude-sonnet-4-5",
              live: true,
            },
            { id: "", who: "bad", startedAt: 1000, live: true },
            { id: "sub-2", who: "bad-live", startedAt: 1000, live: "yes" },
          ],
        },
      ],
    });
    expect(frame.t).toBe("runtime.snapshot");
    if (frame.t !== "runtime.snapshot") throw new Error("unreachable");
    expect(frame.runtimes[0]!.subagents).toEqual([
      {
        id: "sub-1",
        who: "researcher",
        kind: "claude_subagent",
        task: "Audit contract",
        startedAt: Date.parse("2026-11-29T10:00:00Z"),
        model: "claude-sonnet-4-5",
        live: true,
      },
    ]);
  });

  it("projects subagents onto ProjectFleetLinkRow only for current online members", () => {
    const now = Date.now();
    const snapshot: NexusSnapshot = {
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://127.0.0.1:4551",
        writeAuthenticated: true,
      },
      threads: [],
      members: [
        {
          agentId: "a_helper",
          name: "Helper",
          sessionId: "s_helper",
          agent: "claude",
          role: "lead",
          presence: "online",
          currentWork: null,
        },
      ],
      runtimes: [
        {
          agentId: "a_helper",
          runtimeId: "s_helper",
          active: true,
          presence: "online",
          harness: "claude",
          subagents: [
            { id: "sub-1", who: "scout", startedAt: now - 4_000, live: true },
            { id: "sub-2", who: "done", startedAt: now - 9_000, live: false },
          ],
        },
      ],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };
    const links: ProjectIntegrationRuntimeLink[] = [
      {
        id: "link-helper",
        project_id: "p1",
        kind: "nexus-agent",
        source: "http://127.0.0.1:4551",
        target_id: "a_helper",
        role: "member",
        provider_id: null,
        integration_id: null,
        created_at: 0,
        updated_at: 0,
        metadata: { label: "Helper" },
      },
    ];
    const rows = projectNexusFleetRows(links, snapshot);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      linkId: "link-helper",
      agentId: "a_helper",
      sessionId: "s_helper",
      subagents: [{ id: "sub-1", who: "scout", startedAt: now - 4_000, live: true }],
    });
  });

  it("wires identical live subagent counts in Conversation and AgentBrief and opens Tasks tab", async () => {
    const now = Date.now();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl: "http://nexus",
          writeAuthenticated: true,
          localOperatorName: "Supervisor",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return {
          members: [
            {
              agentId: "a_helper",
              name: "Helper",
              sessionId: "s_helper",
              agent: "claude",
              role: "lead",
              presence: "online",
              currentWork: null,
            },
          ],
        };
      }
      if (verb === "runtimes") {
        return {
          runtimes: [
            {
              agentId: "a_helper",
              runtimeId: "s_helper",
              active: true,
              presence: "online",
              harness: "claude",
              subagents: [
                {
                  id: "sub-1",
                  who: "research",
                  task: "Verify parity",
                  model: "claude-sonnet-4-5",
                  startedAt: now - 20_000,
                  live: true,
                },
              ],
            },
          ],
        };
      }
      if (verb === "agent_runtimes") {
        return {
          runtimes: [
            {
              agentId: "a_helper",
              runtimeId: "s_helper",
              active: true,
              presence: "online",
              harness: "claude",
              subagents: [
                {
                  id: "sub-1",
                  who: "research",
                  task: "Verify parity",
                  model: "claude-sonnet-4-5",
                  startedAt: now - 20_000,
                  live: true,
                },
              ],
            },
          ],
        };
      }
      if (verb === "session_artifacts") return { total: 0, groups: [] };
      if (verb === "observe_tail") return { entries: [] };
      if (verb === "session_queue") return { commands: [], turnActive: false };
      if (verb === "session_commands") return { harness: "claude", catalogVersion: "1", commands: [] };
      if (verb === "session_models") return { available: "unavailable" };
      if (verb === "hook_requests") return { requests: [] };
      return { ok: true };
    });

    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      surfaces: { bind: vi.fn() },
      rail: { bind: vi.fn() },
      commands: { bind: vi.fn() },
      nav: { openSurface: vi.fn() },
      backend: { invoke },
      chatPlane: createChatPlaneContract(),
      storage: {
        has: () => false,
        get: <T,>(_key: string, fallback?: T) => fallback,
        set: vi.fn(),
        delete: vi.fn(),
        keys: () => [],
        clear: vi.fn(),
      },
      events: {
        on: () => () => {},
      },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        active
        updateParams={vi.fn()}
        params={{
          mode: "session",
          target: "Helper",
          agentId: "a_helper",
          sessionId: "s_helper",
          gatewayUrl: "http://nexus",
        }}
      />,
    );

    await act(async () => {});
    expect(screen.getByTestId("contract-subagent-count").textContent).toBe("1");

    fireEvent.click(screen.getByTestId("open-brief-tasks"));
    await act(async () => {});
    expect(screen.getByTestId("nexus-agent-brief").getAttribute("data-tab")).toBe("overview");
    expect(screen.getByTestId("nexus-agent-brief-live").textContent).toContain("Running subagents");
    expect(screen.getAllByText("research").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("claude-sonnet-4-5").length).toBeGreaterThanOrEqual(1);

    cleanup();
    render(
      <AgentBrief
        ui={ui}
        name="Helper"
        authority={{ agentId: "a_helper", sessionId: "s_helper" }}
        gatewayUrl="http://nexus"
      />,
    );
    await act(async () => {});
    expect(screen.getByTestId("nexus-agent-brief-live").textContent).toContain("research");
    ui.dispose();
  });

  it("enforces strict ID authority in runtimeForMember and forbids cross-agent name fallback", () => {
    const now = Date.now();
    const childB = { id: "sub-b", who: "b-worker", startedAt: now - 5_000, live: true };
    const childCurrent = { id: "sub-cur", who: "cur-worker", startedAt: now - 3_000, live: true };

    const memberA = {
      agentId: "a_A",
      sessionId: "s_A",
      name: "same",
      presence: "online",
      subagents: [],
    };
    const runtimeB = {
      agentId: "a_B",
      runtimeId: "s_B",
      name: "same",
      active: true,
      presence: "online",
      harness: "claude",
      subagents: [childB],
    };

    // Conflicting IDs + same display name: A must NEVER match B's runtime or borrow B's subagents.
    expect(runtimeForMember(memberA, [runtimeB])).toBeNull();
    expect(
      resolveAgentLiveSubagents({
        runtime: runtimeForMember(memberA, [runtimeB]),
        member: memberA,
      }),
    ).toEqual([]);

    // sessionId without agentId also must NOT fall back to display name.
    expect(
      runtimeForMember({ agentId: null, sessionId: "s_A", name: "same" }, [runtimeB]),
    ).toBeNull();
    expect(
      runtimeForMember({ agentId: null, sessionId: "s_B", name: "other" }, [runtimeB]),
    ).toBe(runtimeB);

    // Distinct current vs stale bindings for the same agentId: exact (agentId, runtimeId) wins;
    // when exact sessionId is absent, prefers live active runtime for that agentId only.
    const staleA = {
      agentId: "a_A",
      runtimeId: "s_A_old",
      name: "same",
      active: false,
      presence: "offline",
      harness: "claude",
      subagents: [childB],
    };
    const currentA = {
      agentId: "a_A",
      runtimeId: "s_A",
      name: "same",
      active: true,
      presence: "online",
      harness: "claude",
      subagents: [childCurrent],
    };
    expect(runtimeForMember(memberA, [staleA, runtimeB, currentA])).toBe(currentA);
    expect(
      runtimeForMember({ agentId: "a_A", sessionId: "s_A_missing", name: "same" }, [
        staleA,
        runtimeB,
        currentA,
      ]),
    ).toBe(currentA);

    // Ownerless unambiguous legacy fallback: only when BOTH !agentId && !sessionId AND 1 ownerless match.
    const ownerless1 = {
      name: "legacy",
      active: true,
      presence: "online",
      harness: "claude",
      subagents: [childCurrent],
    };
    const ownerless2 = {
      name: "legacy",
      active: false,
      presence: "offline",
      harness: "claude",
      subagents: [],
    };
    expect(
      runtimeForMember({ agentId: null, sessionId: "", name: "legacy" }, [ownerless1]),
    ).toBe(ownerless1);
    expect(
      runtimeForMember({ agentId: null, sessionId: "", name: "legacy" }, [ownerless1, ownerless2]),
    ).toBeNull();
    expect(
      runtimeForMember({ agentId: null, sessionId: "", name: "same" }, [runtimeB]),
    ).toBeNull();
  });

  it("reconciles fresh-empty and fresh-new lifecycle subagents across members, runtimes, machine total, and in-flight refresh", async () => {
    const now = Date.now();
    const initialChild = { id: "sub-1", who: "scout", startedAt: now - 8_000, live: true };
    const newChild = { id: "sub-2", who: "auditor", startedAt: now - 2_000, live: true };

    let serverMembers: any[] = [
      {
        agentId: "a_A",
        name: "Helper",
        sessionId: "s_A",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: null,
        subagents: [initialChild],
      },
    ];
    let serverRuntimes: any[] = [
      {
        agentId: "a_A",
        runtimeId: "s_A",
        active: true,
        presence: "online",
        harness: "claude",
        subagents: [initialChild],
      },
    ];
    let holdRefresh = false;
    let releaseRefresh!: () => void;

    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return { configured: true, connected: true, gatewayUrl: "http://nexus" };
          }
          if (verb === "threads") return { threads: [] };
          if (verb === "members") {
            if (holdRefresh) {
              await new Promise<void>((resolve) => {
                releaseRefresh = resolve;
              });
            }
            return { members: serverMembers };
          }
          if (verb === "runtimes") return { runtimes: serverRuntimes };
          return {};
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const store = new NexusStore(ctx);
    await store.refresh();
    expect(store.getSnapshot().members[0]?.subagents).toEqual([initialChild]);
    expect(store.getSnapshot().runtimes[0]?.subagents).toEqual([initialChild]);
    expect(machineSubagentsFromSnapshot(store.getSnapshot())).toHaveLength(1);

    // 1. Fresh-empty lifecycle patch clears members, runtimes, and machine total immediately.
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_A",
      data: { subagents: [] },
    });
    expect(store.getSnapshot().members[0]?.subagents).toEqual([]);
    expect(store.getSnapshot().runtimes[0]?.subagents).toEqual([]);
    expect(machineSubagentsFromSnapshot(store.getSnapshot())).toEqual([]);

    // 2. Fresh-new lifecycle patch updates members, runtimes, and machine total
    // after the 160ms trailing status-coalescing window flushes.
    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_A",
      data: { subagents: [newChild] },
    });
    await vi.waitFor(() => {
      expect(store.getSnapshot().members[0]?.subagents).toEqual([newChild]);
    });
    expect(store.getSnapshot().runtimes[0]?.subagents).toEqual([newChild]);
    expect(machineSubagentsFromSnapshot(store.getSnapshot())).toHaveLength(1);

    // 3. In-flight refresh() returning stale data cannot overwrite a newer lifecycle subagents patch.
    serverMembers = [{ ...serverMembers[0], subagents: [initialChild] }];
    serverRuntimes = [{ ...serverRuntimes[0], subagents: [initialChild] }];
    holdRefresh = true;
    const pendingRefresh = store.refresh();
    await vi.waitFor(() => expect(typeof releaseRefresh).toBe("function"));

    store.applyBusEvent({
      kind: "agent_lifecycle",
      lifecycle: "status",
      sessionId: "s_A",
      data: { subagents: [] },
    });
    releaseRefresh();
    await pendingRefresh;

    expect(store.getSnapshot().members[0]?.subagents).toEqual([]);
    expect(store.getSnapshot().runtimes[0]?.subagents).toEqual([]);
    expect(machineSubagentsFromSnapshot(store.getSnapshot())).toEqual([]);
  });

  it("clears live subagents on per-agent runtime.unavailable (unavailable, notFound, unauthorized) and restores on ready", async () => {
    const now = Date.now();
    const child = {
      id: "sub-1",
      who: "research",
      task: "Verify parity",
      model: "claude-sonnet-4-5",
      startedAt: now - 10_000,
      live: true,
    };

    // Unit-level phase matrix: refused/unavailable/disconnected never leak retained or fleet/member subagents.
    const liveRuntime = { active: true, presence: "online", subagents: [child] };
    const staleFleet = { active: true, presence: "online", subagents: [child] };
    const staleMember = { presence: "online", subagents: [child] };
    expect(
      resolveAgentLiveSubagents({
        runtime: liveRuntime,
        runtimePhase: "unavailable",
        fleetRuntime: staleFleet,
        member: staleMember,
      }),
    ).toEqual([]);
    expect(
      resolveAgentLiveSubagents({
        runtime: liveRuntime,
        runtimePhase: "disconnected",
        fleetRuntime: staleFleet,
        member: staleMember,
      }),
    ).toEqual([]);
    expect(
      resolveAgentLiveSubagents({
        runtime: null,
        runtimePhase: "ready",
        fleetRuntime: staleFleet,
        member: staleMember,
      }),
    ).toEqual([]);
    expect(
      resolveAgentLiveSubagents({
        runtime: { active: true, presence: "online", subagents: [] },
        runtimePhase: "ready",
        fleetRuntime: staleFleet,
        member: staleMember,
      }),
    ).toEqual([]);

    // Full component integration: ready -> unavailable (unavailable / notFound / unauthorized) -> ready.
    const handlers = new Set<(event: unknown) => void>();
    const invoke = vi.fn(async (verb: string, _args?: unknown) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl: "http://nexus",
          writeAuthenticated: true,
          localOperatorName: "Supervisor",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "members") {
        return {
          members: [
            {
              agentId: "a_helper",
              name: "Helper",
              sessionId: "s_helper",
              agent: "claude",
              role: "lead",
              presence: "online",
              currentWork: null,
              subagents: [child],
            },
          ],
        };
      }
      if (verb === "runtimes" || verb === "agent_runtimes") {
        return {
          runtimes: [
            {
              agentId: "a_helper",
              runtimeId: "s_helper",
              active: true,
              presence: "online",
              harness: "claude",
              subagents: [child],
            },
          ],
        };
      }
      if (verb === "runtime_watch" || verb === "runtime_unwatch") return { ok: true };
      if (verb === "session_artifacts") return { total: 0, groups: [] };
      if (verb === "observe_tail") return { entries: [] };
      if (verb === "session_queue") return { commands: [], turnActive: false };
      if (verb === "session_commands") return { harness: "claude", catalogVersion: "1", commands: [] };
      if (verb === "session_models") return { available: "unavailable" };
      if (verb === "hook_requests") return { requests: [] };
      return { ok: true };
    });

    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      surfaces: { bind: vi.fn() },
      rail: { bind: vi.fn() },
      commands: { bind: vi.fn() },
      nav: { openSurface: vi.fn() },
      backend: { invoke },
      chatPlane: createChatPlaneContract(),
      storage: {
        has: () => false,
        get: <T,>(_key: string, fallback?: T) => fallback,
        set: vi.fn(),
        delete: vi.fn(),
        keys: () => [],
        clear: vi.fn(),
      },
      events: {
        on: (stream: string, handler: (event: unknown) => void) => {
          if (stream === "runtime-snapshot") handlers.add(handler);
          const stop = () => {
            handlers.delete(handler);
          };
          return stream === "runtime-snapshot"
            ? Object.assign(stop, { ready: Promise.resolve() })
            : stop;
        },
      },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const emitSnapshot = (event: unknown) => {
      for (const handler of handlers) handler(event);
    };

    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const Conversation = makeConversation(ui);
    render(
      <>
        <Conversation
          active
          updateParams={vi.fn()}
          params={{
            mode: "session",
            target: "Helper",
            agentId: "a_helper",
            sessionId: "s_helper",
            gatewayUrl: "http://nexus",
          }}
        />
        <AgentBrief
          ui={ui}
          name="Helper"
          authority={{ agentId: "a_helper", sessionId: "s_helper" }}
          gatewayUrl="http://nexus"
        />
      </>,
    );

    // story 2 r2: the Conversation, its header and the AgentBrief of one
    // agent lane share ONE runtime watch.
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "runtime_watch").length,
      ).toBe(1),
    );
    const watchIds = invoke.mock.calls
      .filter(([verb]) => verb === "runtime_watch")
      .map((call) => (call[1] as { watchId: string }).watchId);

    const emitForAllWatches = (build: (watchId: string) => unknown) => {
      act(() => {
        for (const watchId of watchIds) {
          emitSnapshot(build(watchId));
        }
      });
    };

    let sequence = 1;
    const readyFrame = () => ({
      t: "runtime.snapshot",
      subscriptionId: "sub_helper",
      agentId: "a_helper",
      sequence: sequence++,
      runtimes: [
        {
          agentId: "a_helper",
          runtimeId: "s_helper",
          active: true,
          presence: "online",
          harness: "claude",
          startedAt: now - 60_000,
          subagents: [child],
        },
      ],
    });

    emitForAllWatches((watchId) => ({
      watchId,
      gatewayUrl: "http://nexus",
      agentId: "a_helper",
      connectionGeneration: 1,
      subscriptionId: "sub_helper",
      kind: "connecting",
    }));
    const firstReady = readyFrame();
    emitForAllWatches((watchId) => ({
      watchId,
      gatewayUrl: "http://nexus",
      agentId: "a_helper",
      connectionGeneration: 1,
      subscriptionId: "sub_helper",
      kind: "frame",
      frame: firstReady,
    }));

    expect(screen.getByTestId("contract-subagent-count").textContent).toBe("1");
    expect(screen.getByTestId("nexus-agent-brief-live").textContent).toContain("research");

    for (const reason of ["unavailable", "notFound", "unauthorized"] as RuntimeUnavailableReason[]) {
      const unavailableFrame = {
        t: "runtime.unavailable",
        subscriptionId: "sub_helper",
        agentId: "a_helper",
        sequence: sequence++,
        reason,
      };
      emitForAllWatches((watchId) => ({
        watchId,
        gatewayUrl: "http://nexus",
        agentId: "a_helper",
        connectionGeneration: 1,
        subscriptionId: "sub_helper",
        kind: "frame",
        frame: unavailableFrame,
      }));
      expect(screen.getByTestId("contract-subagent-count").textContent).toBe("0");
      expect(screen.getByTestId("nexus-agent-brief-live").textContent).not.toContain("Running subagents");
      expect(screen.queryByText("research")).toBeNull();
    }

    // Recovery back to ready restores cleanly.
    const recoveredFrame = readyFrame();
    emitForAllWatches((watchId) => ({
      watchId,
      gatewayUrl: "http://nexus",
      agentId: "a_helper",
      connectionGeneration: 1,
      subscriptionId: "sub_helper",
      kind: "frame",
      frame: recoveredFrame,
    }));
    expect(screen.getByTestId("contract-subagent-count").textContent).toBe("1");
    expect(screen.getByTestId("nexus-agent-brief-live").textContent).toContain("research");

    // R6 reconnect control: ready(1) -> unavailable(unauthorized/notFound/unavailable) -> connecting gen 2
    // MUST keep stale fleet/member counts vetoed (0) until a fresh ready frame arrives, then accept fresh empty (0) and fresh new (1).
    let gen = 2;
    for (const reason of ["unauthorized", "notFound", "unavailable"] as RuntimeUnavailableReason[]) {
      const subId = `sub_helper_gen_${gen}`;
      const prevSubId = gen === 2 ? "sub_helper" : `sub_helper_gen_${gen - 1}`;
      emitForAllWatches((watchId) => ({
        watchId,
        gatewayUrl: "http://nexus",
        agentId: "a_helper",
        connectionGeneration: gen - 1,
        subscriptionId: prevSubId,
        kind: "frame",
        frame: {
          t: "runtime.unavailable",
          subscriptionId: prevSubId,
          agentId: "a_helper",
          sequence: sequence++,
          reason,
        },
      }));
      expect(screen.getByTestId("contract-subagent-count").textContent).toBe("0");
      expect(screen.getByTestId("nexus-agent-brief-live").textContent).not.toContain("Running subagents");
      expect(screen.queryByText("research")).toBeNull();

      // Reconnecting on next generation without a fresh frame MUST NOT revive stale fleet/member [child].
      emitForAllWatches((watchId) => ({
        watchId,
        gatewayUrl: "http://nexus",
        agentId: "a_helper",
        connectionGeneration: gen,
        subscriptionId: subId,
        kind: "connecting",
      }));
      expect(screen.getByTestId("contract-subagent-count").textContent).toBe("0");
      expect(screen.getByTestId("nexus-agent-brief-live").textContent).not.toContain("Running subagents");
      expect(screen.queryByText("research")).toBeNull();

      // Fresh ready empty snapshot keeps count at 0 and clears awaitingRecovery.
      emitForAllWatches((watchId) => ({
        watchId,
        gatewayUrl: "http://nexus",
        agentId: "a_helper",
        connectionGeneration: gen,
        subscriptionId: subId,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: subId,
          agentId: "a_helper",
          sequence: 1,
          runtimes: [
            {
              agentId: "a_helper",
              runtimeId: "s_helper",
              active: true,
              presence: "online",
              harness: "claude",
              startedAt: now - 60_000,
              subagents: [],
            },
          ],
        },
      }));
      expect(screen.getByTestId("contract-subagent-count").textContent).toBe("0");
      expect(screen.getByTestId("nexus-agent-brief-live").textContent).not.toContain("Running subagents");
      expect(screen.queryByText("research")).toBeNull();

      // Fresh ready snapshot with a new child restores count cleanly.
      const freshChild = {
        id: `sub-fresh-${gen}`,
        who: `fresh-${reason}`,
        startedAt: now - 1_000,
        live: true,
      };
      emitForAllWatches((watchId) => ({
        watchId,
        gatewayUrl: "http://nexus",
        agentId: "a_helper",
        connectionGeneration: gen,
        subscriptionId: subId,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: subId,
          agentId: "a_helper",
          sequence: 2,
          runtimes: [
            {
              agentId: "a_helper",
              runtimeId: "s_helper",
              active: true,
              presence: "online",
              harness: "claude",
              startedAt: now - 60_000,
              subagents: [freshChild],
            },
          ],
        },
      }));
      expect(screen.getByTestId("contract-subagent-count").textContent).toBe("1");
      expect(screen.getByTestId("nexus-agent-brief-live").textContent).toContain(`fresh-${reason}`);
      gen += 1;
    }

    ui.dispose();
  });

  it("reducer + selector trace preserves initial handshake fallback while latching refusal across reconnect", () => {
    const now = Date.now();
    const binding = { gatewayUrl: "http://nexus", agentId: "a_helper", runtimeId: "s_helper" };
    const staleChild = { id: "sub-stale", who: "stale-worker", startedAt: now - 5_000, live: true };
    const freshChild = { id: "sub-new", who: "new-worker", startedAt: now - 1_000, live: true };
    const staleFleet = { active: true, presence: "online", subagents: [staleChild] };
    const staleMember = { presence: "online", subagents: [staleChild] };

    const resolve = (snap: ReturnType<typeof createRuntimeSnapshotState>) =>
      resolveAgentLiveSubagents({
        runtime: snap.runtime ?? null,
        runtimePhase: snap.phase,
        runtimeAwaitingRecovery: snap.awaitingRecovery,
        fleetRuntime: staleFleet,
        member: staleMember,
      });

    // 1. Initial handshake connecting gen 1 -> awaitingSnapshot (not refused) preserves fleet fallback (count 1).
    let state = reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding), {
      ...binding,
      kind: "connecting",
      connectionGeneration: 1,
      subscriptionId: "s1",
    });
    expect(state.phase).toBe("awaitingSnapshot");
    expect(resolve(state).map((s) => s.id)).toEqual(["sub-stale"]);

    // 2. Ready snapshot with child -> count 1.
    state = reduceRuntimeSnapshotState(state, {
      ...binding,
      kind: "frame",
      connectionGeneration: 1,
      subscriptionId: "s1",
      frame: {
        t: "runtime.snapshot",
        subscriptionId: "s1",
        agentId: "a_helper",
        sequence: 1,
        runtimes: [
          {
            agentId: "a_helper",
            runtimeId: "s_helper",
            active: true,
            presence: "online",
            harness: "claude",
            startedAt: now - 60_000,
            subagents: [staleChild],
          },
        ],
      },
    });
    expect(state.phase).toBe("ready");
    expect(resolve(state).map((s) => s.id)).toEqual(["sub-stale"]);

    // 3. runtime.unavailable (unauthorized) -> count 0.
    state = reduceRuntimeSnapshotState(state, {
      ...binding,
      kind: "frame",
      connectionGeneration: 1,
      subscriptionId: "s1",
      frame: {
        t: "runtime.unavailable",
        subscriptionId: "s1",
        agentId: "a_helper",
        sequence: 2,
        reason: "unauthorized",
      },
    });
    expect(state.phase).toBe("unavailable");
    expect(resolve(state)).toEqual([]);

    // 4. Reconnecting gen 2 -> awaitingSnapshot MUST stay count 0 before fresh ready frame.
    state = reduceRuntimeSnapshotState(state, {
      ...binding,
      kind: "connecting",
      connectionGeneration: 2,
      subscriptionId: "s2",
    });
    expect(state.phase).toBe("awaitingSnapshot");
    expect(state.awaitingRecovery).toBe(true);
    expect(resolve(state)).toEqual([]);

    // 5. Fresh ready empty -> stays count 0.
    state = reduceRuntimeSnapshotState(state, {
      ...binding,
      kind: "frame",
      connectionGeneration: 2,
      subscriptionId: "s2",
      frame: {
        t: "runtime.snapshot",
        subscriptionId: "s2",
        agentId: "a_helper",
        sequence: 1,
        runtimes: [
          {
            agentId: "a_helper",
            runtimeId: "s_helper",
            active: true,
            presence: "online",
            harness: "claude",
            startedAt: now - 60_000,
            subagents: [],
          },
        ],
      },
    });
    expect(state.phase).toBe("ready");
    expect(state.awaitingRecovery).toBe(false);
    expect(resolve(state)).toEqual([]);

    // 6. Fresh ready with new child -> count 1 (new child).
    state = reduceRuntimeSnapshotState(state, {
      ...binding,
      kind: "frame",
      connectionGeneration: 2,
      subscriptionId: "s2",
      frame: {
        t: "runtime.snapshot",
        subscriptionId: "s2",
        agentId: "a_helper",
        sequence: 2,
        runtimes: [
          {
            agentId: "a_helper",
            runtimeId: "s_helper",
            active: true,
            presence: "online",
            harness: "claude",
            startedAt: now - 60_000,
            subagents: [freshChild],
          },
        ],
      },
    });
    expect(resolve(state).map((s) => s.id)).toEqual(["sub-new"]);
  });
});

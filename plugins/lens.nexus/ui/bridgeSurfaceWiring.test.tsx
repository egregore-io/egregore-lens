// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { gatewaySourceProblem } from "./projectNexusLinkWrite";
import { ProjectAgentLauncher } from "./components/ProjectAgentLauncher";
import { dispatchAgentBriefLifecycle } from "./agentBrief";
import { createLegacyAgentSessionsHistoryAdapter } from "./agentSessionsHistoryStore";
import { useEarlierSessions } from "./components/profile/EarlierSession";
import { useFinishedSubagents } from "./components/FinishedSubagents";
import { resetSwitcherRecencyForTest, useSwitcherRecency } from "./switcherRecency";
import { useDmPreview } from "./dmPreview";
import { compactLane } from "./composerCompact";
import { Agent } from "@egregore/nexus-sdk/objects";
import {
  applyBridgeAgentHealthFrame,
  parseBridgeAgentsRoster,
} from "./bridgeAgents";
import { SessionWedgeCheckBand } from "./components/WedgeCheckStrip";
import { PREVIOUS_BUILD_NOTE } from "./wedgeCheck";
import { createProjectNexusIntegrationBinding } from "./ProjectNexusIntegration";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import type { NexusSnapshot } from "./store";

afterEach(() => {
  cleanup();
  resetSwitcherRecencyForTest();
});

function makeBridgeSnapshot(overrides: Partial<NexusSnapshot> = {}): NexusSnapshot {
  const member: NexusMember = {
    agentId: "agt_worker",
    name: "worker",
    sessionId: "s_worker",
    agent: "claude",
    role: null,
    currentWork: null,
    presence: "online",
    remote: false,
  };
  return {
    status: {
      configured: true,
      connected: true,
      gatewayUrl: "bridge://local",
      recordingMode: "bridge",
      writeAuthenticated: true,
      agentLifecycleAuthorized: true,
      localOperatorName: "operator",
      localOperatorProject: "default",
    },
    members: [member],
    threads: [],
    runtimes: [
      {
        runtimeId: "s_worker",
        agentId: "agt_worker",
        name: "worker",
        active: true,
        presence: "online",
        harness: "claude",
        cwd: "/work/repo",
      },
    ],
    loading: false,
    error: null,
    errors: {},
    gatewayOffline: false,
    rosterLoaded: true,
    rosterGatewayUrl: "bridge://local",
    threadsLoaded: true,
    threadsGatewayUrl: "bridge://local",
    sourceEpoch: 1,
    rosterEpoch: 1,
    conversationRevisions: {},
    ...overrides,
  } as NexusSnapshot;
}

describe("local bridge wiring across project, brief, health, sessions, compact, subagents, and DM surfaces", () => {
  it("accepts bridge://local in gatewaySourceProblem and launches project agents via ui.launchAgent without Gateway invoke", async () => {
    expect(gatewaySourceProblem("bridge://local")).toBeNull();
    expect(gatewaySourceProblem("bridge://other")).not.toBeNull();

    const snap = makeBridgeSnapshot();
    const invoke = vi.fn().mockRejectedValue(new Error("Gateway must not be called"));
    const launchAgent = vi.fn().mockResolvedValue({
      name: "scout",
      sessionId: "s_scout",
      agentId: "agt_scout",
      state: "starting",
    });
    const refresh = vi.fn().mockResolvedValue(undefined);
    const ui = {
      ctx: { backend: { invoke } },
      store: {
        getSnapshot: () => snap,
        subscribe: () => () => {},
        refresh,
        seedStartingMember: vi.fn(),
        replacingPublishedAuthority: false,
      },
      launchAgent,
      openAgentSession: vi.fn(),
      conversationRows: vi.fn().mockResolvedValue([]),
    } as unknown as import("./ProjectNexusIntegration").ProjectNexusUi;

    const { getByRole, getByLabelText, getAllByRole } = render(
      <ProjectAgentLauncher
        ui={ui}
        snapshot={snap}
        project={{
          projectName: "default",
          folders: [{ id: "f1", label: "repo", path: "/work/repo" }],
        }}
        projectId="proj_1"
        pending={false}
      />,
    );

    fireEvent.click(getByRole("button", { name: /launch agent/i }));
    const nameInput = getByLabelText(/^Name/i);
    fireEvent.change(nameInput, { target: { value: "scout" } });
    fireEvent.click(getByRole("button", { name: /review launch/i }));
    const launchButtons = getAllByRole("button", { name: /^launch agent$/i });
    fireEvent.click(launchButtons[launchButtons.length - 1]!);

    await waitFor(() => expect(launchAgent).toHaveBeenCalledTimes(1));
    expect(launchAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "claude",
        name: "scout",
        project: "default",
        expectedGatewayUrl: "bridge://local",
      }),
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it("routes agent brief evict_agent through ui.evictAgent without Gateway invoke", async () => {
    const snap = makeBridgeSnapshot();
    const invoke = vi.fn().mockRejectedValue(new Error("Gateway must not be called"));
    const evictAgent = vi.fn().mockResolvedValue(undefined);
    const ui = {
      ctx: { backend: { invoke }, fail: vi.fn() },
      store: { getSnapshot: () => snap },
      memberForAgent: () => snap.members[0]!,
      evictAgent,
    } as unknown as NexusUi;

    await dispatchAgentBriefLifecycle({
      ui,
      verb: "evict_agent",
      name: "worker",
      capturedGateway: "bridge://local",
      gatewayUrl: "bridge://local",
      member: snap.members[0]!,
    });

    expect(evictAgent).toHaveBeenCalledWith("agt_worker", { name: "worker" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("uses Agent runtime state for bridge://local sessions without calling agent_doctor or readAgentDoctor", async () => {
    const snap = makeBridgeSnapshot();
    const invoke = vi.fn().mockRejectedValue(new Error("Gateway must not be called"));
    const readAgentDoctor = vi.fn().mockRejectedValue(new Error("agent.doctor must not be called"));
    const ui = {
      ctx: { backend: { invoke } },
      store: { getSnapshot: () => snap },
      readAgentDoctor,
    } as unknown as NexusUi;

    render(
      <SessionWedgeCheckBand
        ui={ui}
        target="worker"
        sessionAuthority={{
          gatewayUrl: "bridge://local",
          agentId: "agt_worker",
          sessionId: "s_worker",
        }}
        laneMember={snap.members[0]!}
        runtime={snap.runtimes[0]!}
        streamSnapshot={{
          rows: [],
          queueCommands: new Map(),
          turnActive: false,
          turnStartedAt: null,
          lastEventAt: null,
          inFlight: false,
          hasBefore: false,
          loadingBefore: false,
        } as unknown as import("./sessionStreamStore").NexusSessionStreamState}
        liveSubagentsCount={0}
        pendingHitlCount={0}
        active={true}
      />,
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(readAgentDoctor).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("renders Agent.health delivery_stalled first, previousBuild info note, live.agent_health updates, and quiet 0.3.9 unknown health", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("Gateway must not be called"));
    const readAgentDoctor = vi.fn().mockRejectedValue(new Error("agent.doctor must not be called"));

    const roster = parseBridgeAgentsRoster({
      livePosition: { bootId: "boot_1", liveSeq: 1 },
      agents: [
        {
          agentId: "agt_worker",
          sessionId: "s_worker",
          name: "worker",
          harness: "claude",
          mode: "headless",
          computer: "local",
          project: "default",
          presence: "busy",
          health: {
            state: "unhealthy",
            reasons: ["inconsistent_state", "delivery_stalled", "quota_exhausted"],
            pendingDeliveries: 3,
          },
        },
      ],
    })!;
    expect(roster.agents[0]!.health.state).toBe("unhealthy");
    expect(roster.agents[0]!.health.pendingDeliveries).toBe(3);

    // Older session live.agent_health frame is ignored; matching session removed:true clears to unknown.
    const staleIgnored = applyBridgeAgentHealthFrame(roster.agents, {
      agentId: "agt_worker",
      sessionId: "s_old_session",
      health: { state: "healthy", reasons: [] },
    });
    expect(staleIgnored.changed).toBe(false);
    const cleared = applyBridgeAgentHealthFrame(roster.agents, {
      agentId: "agt_worker",
      sessionId: "s_worker",
      removed: true,
    });
    expect(cleared.changed).toBe(true);
    expect(cleared.agents[0]!.health).toEqual({ state: "unknown", reasons: [] });

    const snap = makeBridgeSnapshot();
    const ui = {
      ctx: { backend: { invoke } },
      store: { getSnapshot: () => snap },
      readAgentDoctor,
    } as unknown as NexusUi;
    const baseStream = {
      rows: new Map(),
      queueCommands: new Map(),
      deliveryEvents: new Map(),
      turnActive: false,
      turnStartedAt: null,
      lastEventAt: null,
      inFlight: false,
      hasBefore: false,
      loadingBefore: false,
    } as unknown as import("./sessionStreamStore").NexusSessionStreamState;

    // 1. delivery_stalled with pendingDeliveries is prioritized first.
    const { rerender, queryByTestId } = render(
      <SessionWedgeCheckBand
        ui={ui}
        target="worker"
        sessionAuthority={{ gatewayUrl: "bridge://local", agentId: "agt_worker", sessionId: "s_worker" }}
        laneMember={snap.members[0]!}
        runtime={{ ...snap.runtimes[0]!, health: roster.agents[0]!.health }}
        streamSnapshot={baseStream}
        liveSubagentsCount={0}
        pendingHitlCount={0}
        active={true}
      />,
    );
    const stalledStrip = queryByTestId("wedge-check-strip");
    expect(stalledStrip?.getAttribute("data-verdict")).toBe("confirmed_wedged");
    expect(stalledStrip?.textContent).toContain("Message delivery stalled (3 queued)");

    // 2. healthy + previousBuild renders quiet info note.
    rerender(
      <SessionWedgeCheckBand
        ui={ui}
        target="worker"
        sessionAuthority={{ gatewayUrl: "bridge://local", agentId: "agt_worker", sessionId: "s_worker" }}
        laneMember={snap.members[0]!}
        runtime={{
          ...snap.runtimes[0]!,
          health: Agent.decodeHealth({ state: "healthy", reasons: [], previousBuild: true }),
        }}
        streamSnapshot={baseStream}
        liveSubagentsCount={0}
        pendingHitlCount={0}
        active={true}
      />,
    );
    const infoStrip = queryByTestId("wedge-check-strip");
    expect(infoStrip?.getAttribute("data-verdict")).toBe("plain_fact");
    expect(infoStrip?.getAttribute("data-tone")).toBe("info");
    expect(infoStrip?.textContent).toContain(PREVIOUS_BUILD_NOTE);

    // 3. unknown (0.3.9 missing health or removed:true) stays quiet with zero agent.doctor calls.
    rerender(
      <SessionWedgeCheckBand
        ui={ui}
        target="worker"
        sessionAuthority={{ gatewayUrl: "bridge://local", agentId: "agt_worker", sessionId: "s_worker" }}
        laneMember={snap.members[0]!}
        runtime={{ ...snap.runtimes[0]!, health: cleared.agents[0]!.health }}
        streamSnapshot={baseStream}
        liveSubagentsCount={0}
        pendingHitlCount={0}
        active={true}
      />,
    );
    expect(queryByTestId("wedge-check-strip")).toBeNull();
    expect(readAgentDoctor).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reads ended sessions, project workdirs, finished subagents, DM recency, and DM preview through bridge ui helpers", async () => {
    const snap = makeBridgeSnapshot();
    const endedRuntime: NexusRuntime = {
      runtimeId: "s_worker_prev",
      agentId: "agt_worker",
      name: "worker",
      active: false,
      presence: "offline",
      harness: "claude",
      startedAt: 1_700_000_000_000,
      stoppedAt: 1_700_000_050_000,
      cwd: "/work/repo",
    };
    const invoke = vi.fn().mockRejectedValue(new Error("Gateway must not be called"));
    const readAgentRuntimes = vi.fn().mockResolvedValue({ runtimes: [endedRuntime] });
    const readSessionSubagents = vi.fn().mockResolvedValue({
      available: true,
      sessionId: "s_worker",
      subagents: [
        {
          id: "sub_1",
          parentSessionId: "s_worker",
          parentAgentId: "agt_worker",
          parentRuntimeId: "s_worker",
          label: "Check logs",
          role: "researcher",
          status: "completed",
          finishedAt: new Date(1_700_000_100_000).toISOString(),
        },
      ],
    });
    const readDmRecency = vi.fn().mockResolvedValue({ times: { worker: 1_700_000_200_000 } });
    const readDmHistoryPreview = vi.fn().mockResolvedValue({
      entries: [
        {
          messageId: "m_dm_1",
          from: "worker",
          when: 1_700_000_200_000,
          body: "Ready for review",
        },
      ],
    });

    const ui = {
      ctx: { backend: { invoke } },
      store: {
        getSnapshot: () => snap,
        subscribe: () => () => {},
        refresh: vi.fn().mockResolvedValue(undefined),
      },
      readAgentRuntimes,
      readSessionSubagents,
      readDmRecency,
      readDmHistoryPreview,
      conversationRows: vi.fn().mockResolvedValue([]),
    } as unknown as NexusUi;

    // 1. AgentSessionsHistoryStore adapter
    const adapter = createLegacyAgentSessionsHistoryAdapter(ui);
    const ended = await adapter.readEndedSessions("agt_worker", "s_worker");
    expect(ended.readFailed).toBe(false);
    expect(ended.sessions.map((s) => s.runtimeId)).toEqual(["s_worker_prev"]);

    // 2. useEarlierSessions hook
    const earlierHook = renderHook(() => useEarlierSessions(ui, snap, snap.members[0]!));
    await waitFor(() => expect(earlierHook.result.current.sessions).toHaveLength(1));
    expect(earlierHook.result.current.sessions?.[0]?.runtimeId).toBe("s_worker_prev");

    // 3. ProjectNexusIntegration workdirs
    const provider = createProjectNexusIntegrationBinding(
      ui as unknown as import("./ProjectNexusIntegration").ProjectNexusUi,
    );
    const workdirs = await provider.fleet?.workdirs?.([
      {
        id: "lnk_1",
        projectId: "proj_1",
        kind: "nexus-agent",
        source: "bridge://local",
        targetId: "agt_worker",
        metadata: { label: "worker" },
      } as unknown as import("./plugin-api").ProjectIntegrationRenderProps["runtimeLinks"][number],
    ]);
    expect(workdirs).toBeTruthy();

    // 4. FinishedSubagents hook
    const subagentsHook = renderHook(() => useFinishedSubagents(ui, ["s_worker"]));
    await waitFor(() => expect(subagentsHook.result.current).toHaveLength(1));
    expect(subagentsHook.result.current?.[0]?.id).toBe("sub_1");

    // 5. SwitcherRecency hook
    const recencyHook = renderHook(() =>
      useSwitcherRecency(ui, "bridge://local", false, ["worker"]),
    );
    await waitFor(() => expect(recencyHook.result.current.state).toBe("ready"));
    expect(recencyHook.result.current.times?.get("worker")).toBe(1_700_000_200_000);

    // 6. DmPreview hook
    const previewHook = renderHook(() =>
      useDmPreview(ui, { name: "worker", enabled: true, gatewayUrl: "bridge://local" }),
    );
    await waitFor(() => expect(previewHook.result.current.state).toBe("ready"));
    if (previewHook.result.current.state === "ready") {
      expect(previewHook.result.current.messages[0]?.body).toBe("Ready for review");
    }

    expect(invoke).not.toHaveBeenCalled();
  });

  it("polls compact status over ui.bridgeCommandStatus when compact runs over the bridge", async () => {
    const snap = makeBridgeSnapshot();
    const invoke = vi.fn().mockRejectedValue(new Error("Gateway compact_status must not be called"));
    const compactViaBridge = vi.fn().mockResolvedValue({
      ok: false,
      status: "pending",
      clientCommandId: "cmp-bridge-1",
    });
    const bridgeCommandStatus = vi.fn().mockResolvedValue({
      ok: true,
      callId: "cmp-bridge-1",
      found: true,
      outcome: { status: "done", callId: "cmp-bridge-1", result: { ok: true } },
    });

    const ui = {
      ctx: { backend: { invoke } },
      store: {
        getSnapshot: () => snap,
        subscribe: () => () => {},
        replacingPublishedAuthority: false,
      },
      canUseBridgeSend: () => true,
      compactViaBridge,
      bridgeCommandStatus,
    } as unknown as NexusUi;

    await act(async () => {
      await compactLane(
        ui,
        "worker",
        snap.members[0]!,
        "bridge://local",
        undefined,
        { pollIntervalMs: 1 },
      );
    });

    expect(compactViaBridge).toHaveBeenCalledTimes(1);
    expect(bridgeCommandStatus).toHaveBeenCalledWith("cmp-bridge-1");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not invoke Gateway members, threads, or runtimes when status returns recordingMode bridge", async () => {
    const { NexusStore } = await import("./store");
    const invoke = vi.fn().mockImplementation(async (command: string) => {
      if (command === "status") {
        return {
          configured: true,
          connected: true,
          gatewayUrl: "bridge://local",
          recordingMode: "bridge",
          writeAuthenticated: true,
        };
      }
      throw new Error(`Unexpected Gateway invoke: ${command}`);
    });
    const ctx = {
      backend: { invoke },
      fail: vi.fn(),
    } as unknown as import("./plugin-api").PluginContext;
    const store = new NexusStore(ctx);
    await store.refresh();
    expect(invoke.mock.calls.map((c) => c[0])).toEqual(["status"]);
    store.dispose();
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import { selectRuntime } from "./agentBrief";
import {
  AgentLifecycleTracker,
  isOperatorStoppedRuntime,
  isRuntimeAuthoritativeIdleForLifecycle,
  resolveAgentLifecycleAvailability,
  type LifecycleTransport,
} from "./agentLifecycle";
import { exactAgentSideChatBinding } from "./exactAgentSideChat";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusMember, NexusRuntime } from "./model";
import type { PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GW_A = "http://127.0.0.1:4100";
const GW_B = "http://127.0.0.1:4200";
const CODEX_AGENT_ID = "a_drafter";
const DEAD_LEGACY_SID = "s_11111111";
const LIVE_ACP_SID = "s_33333333";

const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Args = Record<string, unknown>;

async function createHarness(initial: {
  gateway?: string;
  members?: NexusMember[];
  runtimes?: NexusRuntime[];
} = {}) {
  const backend = {
    gateway: initial.gateway ?? GW_A,
    members: initial.members ?? [
      {
        name: "Drafter",
        agentId: CODEX_AGENT_ID,
        sessionId: LIVE_ACP_SID,
        agent: "codex",
        role: null,
        currentWork: null,
        presence: "online",
      },
    ],
    runtimes: initial.runtimes ?? [
      {
        agentId: CODEX_AGENT_ID,
        runtimeId: DEAD_LEGACY_SID,
        harness: "codex",
        transport: "codex-appserver",
        active: false,
        presence: "offline",
        stoppedAt: 1000,
        startedAt: 500,
      },
      {
        agentId: CODEX_AGENT_ID,
        runtimeId: LIVE_ACP_SID,
        harness: "codex",
        transport: "acp",
        active: true,
        presence: "online",
        startedAt: 2000,
      },
    ],
  };

  const invoke = vi.fn(async (verb: string, args: Args = {}): Promise<unknown> => {
    switch (verb) {
      case "status":
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          agentLifecycleAuthorized: true,
          gatewayUrl: backend.gateway,
          recordingMode: "gateway",
          localOperatorName: "Supervisor",
          localOperatorProject: "default",
        };
      case "members":
        return { members: backend.members, runtimes: backend.runtimes };
      case "runtimes":
        return { runtimes: backend.runtimes };
      case "threads":
        return { threads: [] };
      case "observe_tail":
        return { events: [], turnActive: false };
      case "queue_snapshot":
        return { target: args.name, sessionId: args.sessionId, commands: [], seq: 0, revision: 0 };
      case "session_transcript":
        return { events: [] };
      case "models":
        return {
          agentId: args.agentId,
          sessionId: args.sessionId,
          runtimeId: String(args.sessionId),
          adapterGeneration: "gen-1",
          catalogRevision: "rev-1",
          availability: "selectable",
          models: [{ id: "gpt-5", displayName: "GPT-5" }],
        };
      case "commands":
        return { harness: "codex", catalogVersion: "v1", commands: [] };
      case "prompt":
        return {
          ok: true,
          status: "accepted",
          sessionId: args.sessionId,
          commandId: "cmd_1",
          clientMessageId: args.clientMessageId,
        };
      default:
        return {};
    }
  });

  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();

  const updateFleet = async (next: { gateway?: string; members?: NexusMember[]; runtimes?: NexusRuntime[] }) => {
    if (next.gateway !== undefined) backend.gateway = next.gateway;
    if (next.members !== undefined) backend.members = next.members;
    if (next.runtimes !== undefined) backend.runtimes = next.runtimes;
    await act(async () => {
      await ui.store.refresh();
    });
  };

  return { ui, invoke, backend, updateFleet };
}

function calls(invoke: ReturnType<typeof vi.fn>, verb: string): Args[] {
  return invoke.mock.calls
    .filter(([name]) => name === verb)
    .map(([, args]) => (args ?? {}) as Args);
}

describe("stale session rebind & canonical ACP selection", () => {
  it("rebinds an open Conversation pane from dead legacy session to live ACP successor and sends to the live sessionId", async () => {
    const { ui, invoke } = await createHarness();
    const updateParams = vi.fn();
    const Conversation = makeConversation(ui);

    render(
      <Conversation
        params={{
          mode: "session",
          target: "Drafter",
          agentId: CODEX_AGENT_ID,
          sessionId: DEAD_LEGACY_SID,
          gatewayUrl: GW_A,
        }}
        active
        updateParams={updateParams}
      />,
    );

    // Tab params without exact chatBinding sync cleanly to the live successor sessionId.
    await waitFor(() => {
      expect(updateParams).toHaveBeenCalledWith(
        { sessionId: LIVE_ACP_SID },
        undefined,
      );
    });

    // Sending from the composer targets the live ACP sessionId, never the dead legacy sessionId.
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "there?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(calls(invoke, "prompt")).toHaveLength(1));
    expect(calls(invoke, "prompt")[0]).toMatchObject({
      name: "Drafter",
      agentId: CODEX_AGENT_ID,
      sessionId: LIVE_ACP_SID,
      expectedGatewayUrl: GW_A,
    });
    expect(calls(invoke, "prompt")[0]?.sessionId).not.toBe(DEAD_LEGACY_SID);
    expect(screen.queryByText(/Waiting for the agent to reconnect/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  });

  it("rebinds an exact chatBinding pane to the live successor without mutating params into a binding mismatch", async () => {
    const { ui, invoke } = await createHarness();
    const updateParams = vi.fn();
    const Conversation = makeConversation(ui);
    const binding = exactAgentSideChatBinding(
      { gatewayUrl: GW_A, agentId: CODEX_AGENT_ID, sessionId: DEAD_LEGACY_SID },
      "Drafter",
    );

    render(
      <Conversation
        params={{
          mode: "session",
          target: "Drafter",
          agentId: CODEX_AGENT_ID,
          sessionId: DEAD_LEGACY_SID,
          gatewayUrl: GW_A,
        }}
        chatBinding={binding}
        active
        updateParams={updateParams}
      />,
    );

    const input = await screen.findByRole("textbox");
    expect(screen.queryByTestId("nexus-side-chat-unavailable")).toBeNull();
    // Must not overwrite params.sessionId while exact chatBinding pins DEAD_LEGACY_SID.
    expect(updateParams).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: LIVE_ACP_SID }),
      expect.anything(),
    );

    fireEvent.change(input, { target: { value: "hello live ACP" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls(invoke, "prompt")).toHaveLength(1));
    expect(calls(invoke, "prompt")[0]).toMatchObject({
      agentId: CODEX_AGENT_ID,
      sessionId: LIVE_ACP_SID,
    });
  });

  it("never rebinds across Gateways, different agentIds, or different nodes", async () => {
    const { ui, updateFleet } = await createHarness({
      members: [
        { name: "Drafter", agentId: "a_other_agent", sessionId: LIVE_ACP_SID, agent: "codex", role: null, currentWork: null, presence: "online" },
        { name: "Drafter", agentId: CODEX_AGENT_ID, sessionId: "s_remote", agent: "codex", role: null, currentWork: null, presence: "online", remote: true, node: "laptop" },
      ],
      runtimes: [
        { agentId: CODEX_AGENT_ID, runtimeId: DEAD_LEGACY_SID, harness: "codex", active: false, presence: "offline", stoppedAt: 1000 },
        { agentId: "a_other_agent", runtimeId: LIVE_ACP_SID, harness: "codex", active: true, presence: "online" },
        { agentId: CODEX_AGENT_ID, runtimeId: "s_remote", harness: "codex", active: true, presence: "online", remote: true, node: "laptop" },
      ],
    });

    // Different agentId or remote node must never match a local Drafter authority.
    expect(
      ui.liveSuccessorMemberForAgent("Drafter", {
        gatewayUrl: GW_A,
        agentId: CODEX_AGENT_ID,
        sessionId: DEAD_LEGACY_SID,
      }),
    ).toBeNull();

    // Switching Gateway must never rebind a GW_A-linked authority.
    await updateFleet({
      gateway: GW_B,
      members: [
        { name: "Drafter", agentId: CODEX_AGENT_ID, sessionId: LIVE_ACP_SID, agent: "codex", role: null, currentWork: null, presence: "online" },
      ],
      runtimes: [
        { agentId: CODEX_AGENT_ID, runtimeId: LIVE_ACP_SID, harness: "codex", active: true, presence: "online" },
      ],
    });
    expect(
      ui.liveSuccessorMemberForAgent("Drafter", {
        gatewayUrl: GW_A,
        agentId: CODEX_AGENT_ID,
        sessionId: DEAD_LEGACY_SID,
      }),
    ).toBeNull();
  });

  it("liveSuccessorMemberForAgent resolves active ACP runtime from runtimes even before members catches up, and prefers active over lingering legacy", async () => {
    // Case 1: snapshot.members still only has the dead legacy row, snapshot.runtimes already has the live active ACP row.
    const { ui, updateFleet } = await createHarness({
      members: [
        { name: "Drafter", agentId: CODEX_AGENT_ID, sessionId: DEAD_LEGACY_SID, agent: "codex", role: null, currentWork: null, presence: "offline" },
      ],
      runtimes: [
        { agentId: CODEX_AGENT_ID, runtimeId: DEAD_LEGACY_SID, harness: "codex", transport: "codex-appserver", active: false, presence: "offline", stoppedAt: 1000 },
        { agentId: CODEX_AGENT_ID, runtimeId: LIVE_ACP_SID, harness: "codex", transport: "acp", active: true, presence: "online", startedAt: 2000 },
      ],
    });

    const fromRuntime = ui.liveSuccessorMemberForAgent("Drafter", {
      gatewayUrl: GW_A,
      agentId: CODEX_AGENT_ID,
      sessionId: DEAD_LEGACY_SID,
    });
    expect(fromRuntime).toMatchObject({
      agentId: CODEX_AGENT_ID,
      sessionId: LIVE_ACP_SID,
      presence: "online",
    });

    // Case 2: two live member rows exist, only the ACP runtime has active === true.
    await updateFleet({
      members: [
        { name: "Drafter", agentId: CODEX_AGENT_ID, sessionId: "s_lingering", agent: "codex", role: null, currentWork: null, presence: "online" },
        { name: "Drafter", agentId: CODEX_AGENT_ID, sessionId: LIVE_ACP_SID, agent: "codex", role: null, currentWork: null, presence: "online" },
      ],
      runtimes: [
        { agentId: CODEX_AGENT_ID, runtimeId: "s_lingering", harness: "codex", transport: "codex-appserver", presence: "online", startedAt: 1000 },
        { agentId: CODEX_AGENT_ID, runtimeId: LIVE_ACP_SID, harness: "codex", transport: "acp", active: true, presence: "online", startedAt: 2000 },
      ],
    });
    const activeWinner = ui.liveSuccessorMemberForAgent("Drafter", {
      gatewayUrl: GW_A,
      agentId: CODEX_AGENT_ID,
      sessionId: DEAD_LEGACY_SID,
    });
    expect(activeWinner?.sessionId).toBe(LIVE_ACP_SID);
  });

  it("selectRuntime prefers live and ACP runtimes over older stopped legacy runtimes", () => {
    const legacyStopped: NexusRuntime = {
      agentId: CODEX_AGENT_ID,
      runtimeId: DEAD_LEGACY_SID,
      harness: "codex",
      transport: "codex-appserver",
      active: false,
      presence: "offline",
      stoppedAt: 1500,
      startedAt: 1000,
    };
    const acpStopped: NexusRuntime = {
      agentId: CODEX_AGENT_ID,
      runtimeId: LIVE_ACP_SID,
      harness: "codex",
      transport: "acp",
      active: false,
      presence: "offline",
      stoppedAt: 2500,
      startedAt: 2000,
    };
    expect(selectRuntime([legacyStopped, acpStopped])?.runtimeId).toBe(LIVE_ACP_SID);

    const acpLive: NexusRuntime = {
      ...acpStopped,
      active: undefined,
      stoppedAt: null,
      presence: "online",
    };
    expect(selectRuntime([legacyStopped, acpLive])?.runtimeId).toBe(LIVE_ACP_SID);
  });
});

describe("lifecycle banner & outgoing waiting clear on live runtime activity", () => {
  const TARGET = { gatewayUrl: GW_A, agentId: CODEX_AGENT_ID, sessionId: LIVE_ACP_SID };
  const CONTEXT = { authorityKey: "auth-1", gatewayUrl: GW_A };
  const INC_NEW = { id: `ri_${"b".repeat(64)}`, startedAt: 2000 };
  const RUNTIME_ONLINE: NexusRuntime = {
    agentId: CODEX_AGENT_ID,
    runtimeId: LIVE_ACP_SID,
    harness: "codex",
    transport: "acp",
    active: true,
    presence: "online",
    incarnation: INC_NEW,
    incarnationRevision: 2,
  };
  const RUNTIME_STOPPED: NexusRuntime = {
    agentId: CODEX_AGENT_ID,
    runtimeId: LIVE_ACP_SID,
    harness: "codex",
    transport: "acp",
    active: false,
    presence: "offline",
    stoppedAt: 1000,
    incarnationRevision: 1,
  };

  it("clears 'Resuming session…' immediately when canonical runtime evidence reports online", async () => {
    vi.useFakeTimers();
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({ commandId: "cmd_r1", status: "pending", createdAt: 1000, revision: 1, seq: 1 })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_r1",
        agentId: TARGET.agentId,
        sessionId: TARGET.sessionId,
        action: "resume" as const,
        phase: "resuming" as const,
        revision: 2,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport);
    tracker.reconcileCanonicalRuntimes(GW_A, [RUNTIME_STOPPED], { authoritativeFleet: true });
    await tracker.submit(TARGET, "resume", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GW_A, TARGET.agentId, TARGET.sessionId)?.phase).toBe("resuming");

    // Canonical runtime.upserted / watch reports online -> clears immediately without waiting for another readStatus.
    tracker.reconcileCanonicalRuntimes(GW_A, [RUNTIME_ONLINE], { source: "watch", watchWitnessId: "w1" });
    expect(tracker.getOperation(GW_A, TARGET.agentId, TARGET.sessionId)).toBeNull();
  });

  it("clears 'Waiting for the agent to reconnect' when reboundIncarnation is null on idle AND immediately on live delivery while busy", async () => {
    vi.useFakeTimers();
    let now = 5_000;
    const transportNullInc: LifecycleTransport = {
      submit: vi.fn(async () => ({ commandId: "cmd_null_inc", status: "pending", createdAt: now, revision: 1, seq: 1 })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_null_inc",
        agentId: TARGET.agentId,
        sessionId: TARGET.sessionId,
        action: "resume" as const,
        phase: "resumed" as const,
        reboundIncarnation: null,
        revision: 2,
      })),
    };
    const trackerA = new AgentLifecycleTracker(transportNullInc, { now: () => now });
    trackerA.reconcileCanonicalRuntimes(GW_A, [RUNTIME_STOPPED], { authoritativeFleet: true });
    await trackerA.submit(TARGET, "resume", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(trackerA.getOperation(GW_A, TARGET.agentId, TARGET.sessionId)?.phase).toBe("resumed");

    trackerA.reconcileCanonicalRuntimes(GW_A, [RUNTIME_ONLINE], { source: "watch", watchWitnessId: "w1" });
    expect(trackerA.getOperation(GW_A, TARGET.agentId, TARGET.sessionId)).toBeNull();

    // Case B: runtime is busy (with reboundIncarnation set), and the live agent delivers a reply -> banner clears immediately!
    const transportBusy: LifecycleTransport = {
      submit: vi.fn(async () => ({ commandId: "cmd_busy", status: "pending", createdAt: now, revision: 1, seq: 1 })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_busy",
        agentId: TARGET.agentId,
        sessionId: TARGET.sessionId,
        action: "resume" as const,
        phase: "resumed" as const,
        reboundIncarnation: INC_NEW,
        revision: 2,
      })),
    };
    const trackerB = new AgentLifecycleTracker(transportBusy, { now: () => now });
    await trackerB.submit(TARGET, "resume", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    trackerB.reconcileCanonicalRuntimes(
      GW_A,
      [{ ...RUNTIME_ONLINE, presence: "busy" }],
      { source: "watch", watchWitnessId: "w2" },
    );
    expect(trackerB.getOperation(GW_A, TARGET.agentId, TARGET.sessionId)?.phase).toBe("resumed");

    // Pre-submit historical message must not clear it.
    expect(trackerB.noteLiveRuntimeDelivery(GW_A, TARGET.agentId, TARGET.sessionId, now - 1000)).toBe(false);
    expect(trackerB.getOperation(GW_A, TARGET.agentId, TARGET.sessionId)?.phase).toBe("resumed");

    // Live assistant reply delivered after submit clears it immediately.
    expect(trackerB.noteLiveRuntimeDelivery(GW_A, TARGET.agentId, TARGET.sessionId, now + 500)).toBe(true);
    expect(trackerB.getOperation(GW_A, TARGET.agentId, TARGET.sessionId)).toBeNull();
  });

  it("clears 'Waiting for agent…' and prevents false 30s timeout once the live agent replies in the stream (even if PACT is frozen)", () => {
    vi.useFakeTimers();
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    let activity: "idle" | "busy" = "busy";
    const lane = "lane:drafter";
    const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 30_000 });
    const stream = new NexusSessionStreamStore();

    outgoing.begin(lane, {
      clientMessageId: "cmsg_hello",
      gateway: GW_A,
      agentId: CODEX_AGENT_ID,
      sessionId: LIVE_ACP_SID,
      text: "hello",
      canonical: [],
      isCurrent: () => true,
      activityState: () => activity,
      retry: async () => {},
    });
    outgoing.confirmTier(lane, "cmsg_hello", "hook");

    // 30s elapses while busy -> shows neutral "Waiting for agent…".
    vi.advanceTimersByTime(30_000);
    expect(outgoing.project(lane, [], "Supervisor")[0]?.outgoingWaiting).toBe("busy");

    // An unkeyed live assistant row without message ID proof must NOT clear waiting by clock alone.
    stream.applyBatch([
      {
        session: lane,
        op: "upsert",
        row: {
          id: "msg_drafter_reply_1",
          role: "assistant",
          text: "I'm here, Supervisor — ready to pick up.",
          when: baseTime + 35_000,
        },
      },
    ]);
    outgoing.observe(stream);
    expect(outgoing.project(lane, [], "Supervisor")[0]?.outgoingWaiting).toBe("busy");

    // Once Nexus proves cmsg_hello was answered by exact ID (even while PACT recording is frozen),
    // waiting clears and the row does not time out.
    stream.applyBatch([
      {
        session: lane,
        runtimeSessionId: LIVE_ACP_SID,
        op: "delivery_status",
        delivery: {
          stage: "answered",
          sessionId: LIVE_ACP_SID,
          agentId: CODEX_AGENT_ID,
          exchangeId: "ex_drafter_1",
          clientMessageIds: ["cmsg_hello"],
          ts: baseTime + 35_000,
        },
      },
    ]);
    outgoing.observe(stream);

    const afterReply = outgoing.project(lane, [], "Supervisor")[0];
    expect(afterReply?.outgoingStatus).toBe("sent");
    expect(afterReply?.outgoingWaiting).toBeUndefined();

    // Even when the agent later goes idle and 60s passes without PACT catching up, it does NOT flip to failed.
    activity = "idle";
    vi.advanceTimersByTime(60_000);
    const afterIdle = outgoing.project(lane, [], "Supervisor")[0];
    expect(afterIdle?.outgoingStatus).toBe("sent");
    expect(afterIdle?.outgoingWaiting).toBeUndefined();

    // When PACT later catches up, it still promotes cleanly to in_context.
    outgoing.confirmRecorded(lane, "cmsg_hello", "hello");
    const settled = outgoing.project(
      lane,
      [
        {
          key: "canon:hello",
          clientMessageId: "cmsg_hello",
          author: "Supervisor",
          authorKind: "human",
          sessionId: LIVE_ACP_SID,
          mine: true,
          when: baseTime,
          body: "hello",
        },
      ],
      "Supervisor",
    )[0];
    expect(settled?.outgoingStatus).toBe("in_context");
    expect(settled?.outgoingTier).toBe("pact");
  });

  it("renders a manual Dismiss (×) button next to Resume on 'Waiting for the agent to reconnect' and clears the banner when clicked", async () => {
    const { ui, invoke } = await createHarness({
      members: [
        {
          name: "Drafter",
          agentId: CODEX_AGENT_ID,
          sessionId: LIVE_ACP_SID,
          agent: "codex",
          role: null,
          currentWork: null,
          presence: "offline",
        },
      ],
      runtimes: [
        {
          agentId: CODEX_AGENT_ID,
          runtimeId: LIVE_ACP_SID,
          harness: "codex",
          transport: "acp",
          active: false,
          presence: "offline",
          stoppedAt: 1000,
          incarnationRevision: 1,
        },
      ],
    });

    invoke.mockImplementation(async (verb: string, args: Args = {}) => {
      if (verb === "agent_lifecycle_submit") {
        return { commandId: "cmd_manual_dismiss", status: "pending", createdAt: 1000, revision: 1, seq: 1 };
      }
      if (verb === "agent_lifecycle_status") {
        return {
          commandId: "cmd_manual_dismiss",
          agentId: CODEX_AGENT_ID,
          sessionId: LIVE_ACP_SID,
          action: "resume",
          phase: "resumed",
          reboundIncarnation: INC_NEW,
          revision: 2,
        };
      }
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          agentLifecycleAuthorized: true,
          gatewayUrl: GW_A,
          recordingMode: "gateway",
          localOperatorName: "Supervisor",
          localOperatorProject: "default",
        };
      }
      if (verb === "members") {
        return {
          members: [
            {
              name: "Drafter",
              agentId: CODEX_AGENT_ID,
              sessionId: LIVE_ACP_SID,
              agent: "codex",
              role: null,
              currentWork: null,
              presence: "offline",
            },
          ],
          runtimes: [
            {
              agentId: CODEX_AGENT_ID,
              runtimeId: LIVE_ACP_SID,
              harness: "codex",
              transport: "acp",
              active: false,
              presence: "offline",
              stoppedAt: 1000,
              incarnationRevision: 1,
            },
          ],
        };
      }
      if (verb === "observe_tail") return { events: [], turnActive: false };
      if (verb === "queue_snapshot") return { target: args.name, sessionId: args.sessionId, commands: [], seq: 0, revision: 0 };
      if (verb === "session_transcript") return { events: [] };
      if (verb === "commands") return { harness: "codex", catalogVersion: "v1", commands: [] };
      return {};
    });

    await act(async () => {
      await ui.runAgentLifecycleAction(
        { name: "Drafter", agentId: CODEX_AGENT_ID, sessionId: LIVE_ACP_SID, agent: "codex" },
        "resume",
      );
    });

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{
          mode: "session",
          target: "Drafter",
          agentId: CODEX_AGENT_ID,
          sessionId: LIVE_ACP_SID,
          gatewayUrl: GW_A,
        }}
        active
        updateParams={() => {}}
      />,
    );

    const banner = await screen.findByTestId("nexus-session-lifecycle-banner");
    expect(banner.textContent).toContain("Waiting for the agent to reconnect");
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    const dismissBtn = screen.getByRole("button", { name: "Dismiss lifecycle notice" });
    expect(dismissBtn.textContent).toBe("\u00d7");

    fireEvent.click(dismissBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("nexus-session-lifecycle-banner")).toBeNull();
    });
  });

  it("ignores stale supervisionReport.reason='operator_stop' on an explicitly live active runtime and clears Resume + reconnecting banner", async () => {
    const staleOperatorStopLiveBusy: NexusRuntime = {
      agentId: CODEX_AGENT_ID,
      runtimeId: LIVE_ACP_SID,
      harness: "codex",
      transport: "acp",
      active: true,
      stoppedAt: null,
      presence: "busy",
      incarnation: INC_NEW,
      incarnationRevision: 2,
      supervisionReport: { state: "disabled", reason: "operator_stop" },
    };
    const staleOperatorStopLiveOnline: NexusRuntime = {
      ...staleOperatorStopLiveBusy,
      presence: "online",
    };

    expect(isOperatorStoppedRuntime(staleOperatorStopLiveBusy)).toBe(false);
    expect(isOperatorStoppedRuntime(staleOperatorStopLiveOnline)).toBe(false);
    expect(isRuntimeAuthoritativeIdleForLifecycle(staleOperatorStopLiveOnline)).toBe(true);

    const avail = resolveAgentLifecycleAvailability({
      status: {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        agentLifecycleAuthorized: true,
        gatewayUrl: GW_A,
      },
      offline: false,
      member: {
        agentId: CODEX_AGENT_ID,
        sessionId: LIVE_ACP_SID,
        kind: "agent",
        agent: "codex",
        presence: "busy",
      },
      runtime: staleOperatorStopLiveBusy,
      operation: null,
    });
    expect(avail.isOperatorStopped).toBe(false);
    expect(avail.isStopped).toBe(false);
    expect(avail.canResume).toBe(false);
    expect(avail.canRestart).toBe(true);

    // Real stopped runtime still reports isOperatorStopped === true.
    expect(
      isOperatorStoppedRuntime({
        ...staleOperatorStopLiveBusy,
        active: false,
        presence: "offline",
        stoppedAt: 1000,
      }),
    ).toBe(true);

    // Tracker settles "Waiting for the agent to reconnect" cleanly on online even with stale operator_stop supervisionReport.
    vi.useFakeTimers();
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({ commandId: "cmd_stale_sup", status: "pending", createdAt: 1000, revision: 1, seq: 1 })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_stale_sup",
        agentId: CODEX_AGENT_ID,
        sessionId: LIVE_ACP_SID,
        action: "resume" as const,
        phase: "resumed" as const,
        reboundIncarnation: INC_NEW,
        revision: 2,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport);
    await tracker.submit(TARGET, "resume", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GW_A, CODEX_AGENT_ID, LIVE_ACP_SID)?.phase).toBe("resumed");

    tracker.reconcileCanonicalRuntimes(GW_A, [staleOperatorStopLiveOnline], {
      source: "watch",
      watchWitnessId: "w-stale-sup",
    });
    expect(tracker.getOperation(GW_A, CODEX_AGENT_ID, LIVE_ACP_SID)).toBeNull();
  });

  it("clears 'Waiting for the agent to reconnect' immediately in Conversation when the live session has turnActive=true", async () => {
    const { ui, invoke } = await createHarness({
      members: [
        {
          name: "Drafter",
          agentId: CODEX_AGENT_ID,
          sessionId: LIVE_ACP_SID,
          agent: "codex",
          role: null,
          currentWork: null,
          presence: "busy",
        },
      ],
      runtimes: [
        {
          agentId: CODEX_AGENT_ID,
          runtimeId: LIVE_ACP_SID,
          harness: "codex",
          transport: "acp",
          active: true,
          stoppedAt: null,
          presence: "busy",
          incarnation: INC_NEW,
          incarnationRevision: 2,
          supervisionReport: { state: "disabled", reason: "operator_stop" },
        },
      ],
    });

    invoke.mockImplementation(async (verb: string, args: Args = {}): Promise<unknown> => {
      if (verb === "agent_lifecycle_submit") {
        return { commandId: "cmd_turn_active", status: "pending", createdAt: 1000, revision: 1, seq: 1 };
      }
      if (verb === "agent_lifecycle_status") {
        return {
          commandId: "cmd_turn_active",
          agentId: CODEX_AGENT_ID,
          sessionId: LIVE_ACP_SID,
          action: "resume",
          phase: "resumed",
          reboundIncarnation: INC_NEW,
          revision: 2,
        };
      }
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          agentLifecycleAuthorized: true,
          gatewayUrl: GW_A,
          recordingMode: "gateway",
          localOperatorName: "Supervisor",
          localOperatorProject: "default",
        };
      }
      if (verb === "members") {
        return {
          members: [
            {
              name: "Drafter",
              agentId: CODEX_AGENT_ID,
              sessionId: LIVE_ACP_SID,
              agent: "codex",
              role: null,
              currentWork: null,
              presence: "busy",
            },
          ],
          runtimes: [
            {
              agentId: CODEX_AGENT_ID,
              runtimeId: LIVE_ACP_SID,
              harness: "codex",
              transport: "acp",
              active: true,
              stoppedAt: null,
              presence: "busy",
              incarnation: INC_NEW,
              incarnationRevision: 2,
              supervisionReport: { state: "disabled", reason: "operator_stop" },
            },
          ],
        };
      }
      if (verb === "observe_tail") return { events: [], turnActive: true };
      if (verb === "queue_snapshot") return { target: args.name, sessionId: args.sessionId, commands: [], seq: 0, revision: 0 };
      if (verb === "session_transcript") return { events: [] };
      if (verb === "commands") return { harness: "codex", catalogVersion: "v1", commands: [] };
      return {};
    });

    await act(async () => {
      await ui.runAgentLifecycleAction(
        { name: "Drafter", agentId: CODEX_AGENT_ID, sessionId: LIVE_ACP_SID, agent: "codex" },
        "resume",
      );
    });
    const laneKey = ui.sessionLaneKey("Drafter", {
      gatewayUrl: GW_A,
      agentId: CODEX_AGENT_ID,
      sessionId: LIVE_ACP_SID,
    });
    ui.sessionStream.applyBatch([{ session: laneKey, op: "turn_active", turnActive: true }]);

    const Conversation = makeConversation(ui);
    render(
      <Conversation
        params={{
          mode: "session",
          target: "Drafter",
          agentId: CODEX_AGENT_ID,
          sessionId: LIVE_ACP_SID,
          gatewayUrl: GW_A,
        }}
        active
        updateParams={() => {}}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("nexus-session-lifecycle-banner")).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentLifecycleTracker,
  canUseAgentLifecycleControls,
  formatAgentLifecycleStatus,
  parseLifecycleStatus,
  resolveAgentLifecycleAvailability,
  type LifecycleAuthorityContext,
  type LifecycleTransport,
  type RuntimeLifecycleReason,
} from "./agentLifecycle";
import type { NexusMember, NexusRuntime, NexusStatus } from "./model";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";

const GATEWAY = "http://127.0.0.1:4551";

const OPERATOR_STATUS: NexusStatus = {
  configured: true,
  connected: true,
  gatewayUrl: GATEWAY,
  writeAuthenticated: true,
  agentLifecycleAuthorized: true,
  localOperatorName: "Earl",
  localOperatorProject: "egregore",
  sourceGeneration: "gen-1",
};

const MEMBER_LIVE: NexusMember = {
  agentId: "a_rook",
  sessionId: "s_rook",
  kind: "agent",
  name: "rook",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

const RUNTIME_LIVE: NexusRuntime = {
  agentId: "a_rook",
  runtimeId: "s_rook",
  active: true,
  presence: "online",
  harness: "claude",
};

const RUNTIME_OPERATOR_STOPPED: NexusRuntime = {
  agentId: "a_rook",
  runtimeId: "s_rook",
  active: false,
  presence: "offline",
  harness: "claude",
  stoppedAt: 1700000000000,
  supervisionReport: { state: "disabled", reason: "operator_stop" },
};

const CONTEXT: LifecycleAuthorityContext = {
  authorityKey: "auth-1",
  gatewayUrl: GATEWAY,
  expectedOperator: { localOperatorName: "Earl", localOperatorProject: "egregore" },
  expectedSourceGeneration: "gen-1",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("T-795 operator lifecycle authority & availability", () => {
  it("never grants lifecycle controls from writeAuthenticated alone", () => {
    expect(
      canUseAgentLifecycleControls({
        configured: true,
        connected: true,
        gatewayUrl: GATEWAY,
        writeAuthenticated: true,
      }),
    ).toBe(false);
    expect(
      canUseAgentLifecycleControls({
        ...OPERATOR_STATUS,
        connected: false,
      }),
    ).toBe(false);
    expect(canUseAgentLifecycleControls(OPERATOR_STATUS)).toBe(true);
  });

  it("exposes Restart+Stop on live agents, Resume on stopped agents, and keeps Stop enabled during Restart", () => {
    const live = resolveAgentLifecycleAvailability({
      status: OPERATOR_STATUS,
      offline: false,
      member: MEMBER_LIVE,
      runtime: RUNTIME_LIVE,
      operation: null,
    });
    expect(live).toMatchObject({
      authorized: true,
      canRestart: true,
      canStop: true,
      canResume: false,
      isOperatorStopped: false,
    });

    const stopped = resolveAgentLifecycleAvailability({
      status: OPERATOR_STATUS,
      offline: false,
      member: { ...MEMBER_LIVE, presence: "offline" },
      runtime: RUNTIME_OPERATOR_STOPPED,
      operation: null,
    });
    expect(stopped).toMatchObject({
      authorized: true,
      canRestart: false,
      canStop: false,
      canResume: true,
      isOperatorStopped: true,
      isStopped: true,
    });

    const restarting = resolveAgentLifecycleAvailability({
      status: OPERATOR_STATUS,
      offline: false,
      member: MEMBER_LIVE,
      runtime: RUNTIME_LIVE,
      operation: {
        gatewayUrl: GATEWAY,
        agentId: "a_rook",
        sessionId: "s_rook",
        action: "restart",
        idempotencyKey: "k1",
        commandId: "cmd_1",
        receiptStatus: "pending",
        phase: "waiting_for_idle",
        reason: "busy",
        revision: 1,
        submitting: false,
        error: null,
        updatedAt: 1,
      },
    });
    expect(restarting).toMatchObject({
      authorized: true,
      canRestart: false,
      canStop: true,
      canResume: false,
    });
  });

  it("refuses human rows and members missing exact agentId/sessionId", () => {
    const human = resolveAgentLifecycleAvailability({
      status: OPERATOR_STATUS,
      offline: false,
      member: { ...MEMBER_LIVE, kind: "human", agent: "human" },
      runtime: null,
      operation: null,
    });
    expect(human.authorized).toBe(false);

    const noAgentId = resolveAgentLifecycleAvailability({
      status: OPERATOR_STATUS,
      offline: false,
      member: { ...MEMBER_LIVE, agentId: "" },
      runtime: null,
      operation: null,
    });
    expect(noAgentId.authorized).toBe(false);
  });

  it("rejects fabricated result/RSS fields and target mismatches on GET status", () => {
    expect(() =>
      parseLifecycleStatus(
        {
          commandId: "cmd_1",
          agentId: "a_rook",
          sessionId: "s_rook",
          action: "restart",
          phase: "resumed",
          revision: 2,
          memoryFreed: 500,
        },
        { commandId: "cmd_1", agentId: "a_rook", sessionId: "s_rook", action: "restart" },
      ),
    ).toThrow(/Unexpected lifecycle status field/);

    expect(() =>
      parseLifecycleStatus(
        {
          commandId: "cmd_1",
          agentId: "a_other",
          sessionId: "s_rook",
          action: "restart",
          phase: "resumed",
          revision: 2,
        },
        { commandId: "cmd_1", agentId: "a_rook", sessionId: "s_rook", action: "restart" },
      ),
    ).toThrow(/agentId mismatch/);
  });

  it("formats all 16 closed reasons truthfully without fabricating memory-freed or Ready", () => {
    const reasons: RuntimeLifecycleReason[] = [
      "busy",
      "pending_input",
      "draft_present",
      "unobservable",
      "subagents",
      "approval_pending",
      "operator_stopped",
      "not_running",
      "invalid_native_identity",
      "ownership_changed",
      "exit_unconfirmed",
      "outcome_unconfirmed",
      "wait_timed_out",
      "shutdown",
      "superseded",
      "resume_failed",
    ];
    for (const reason of reasons) {
      const display = formatAgentLifecycleStatus({
        gatewayUrl: GATEWAY,
        agentId: "a_rook",
        sessionId: "s_rook",
        action: "restart",
        idempotencyKey: "k",
        commandId: "cmd_1",
        receiptStatus: "pending",
        phase: "waiting_for_idle",
        reason,
        revision: 1,
        submitting: false,
        error: null,
        updatedAt: 1,
      });
      expect(display?.detailLabel).toMatch(/Restarting… waiting for idle \(.+\)/);
      expect(display?.detailLabel).not.toMatch(/MB|RSS|memory freed|Ready/i);
    }

    const resumed = formatAgentLifecycleStatus({
      gatewayUrl: GATEWAY,
      agentId: "a_rook",
      sessionId: "s_rook",
      action: "restart",
      idempotencyKey: "k",
      commandId: "cmd_1",
      receiptStatus: "done",
      phase: "resumed",
      reason: null,
      revision: 5,
      submitting: false,
      error: null,
      updatedAt: 5,
    });
    expect(resumed?.shortLabel).toBe("Restarted — awaiting runtime");
    expect(resumed?.detailLabel).not.toMatch(/\bReady\b|memory freed|RSS/i);
  });
});

describe("T-795 AgentLifecycleTracker", () => {
  it("retains exact (agentId, sessionId), enforces monotonic revision, and clears resumed only on canonical live runtime", async () => {
    vi.useFakeTimers();
    const responses = [
      { commandId: "cmd_1", agentId: "a_rook", sessionId: "s_rook", action: "restart", phase: "waiting_for_idle", reason: "busy", revision: 2 },
      // Stale out-of-order lower revision must be ignored!
      { commandId: "cmd_1", agentId: "a_rook", sessionId: "s_rook", action: "restart", phase: "queued", revision: 1 },
      { commandId: "cmd_1", agentId: "a_rook", sessionId: "s_rook", action: "restart", phase: "resumed", revision: 4 },
    ];
    let pollIdx = 0;
    const onTerminal = vi.fn();
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({
        commandId: "cmd_1",
        status: "pending",
        createdAt: 100,
        revision: 1,
        seq: 1,
        sessionId: "s_UNRELATED_GENERIC",
      })),
      readStatus: vi.fn(async () => responses[Math.min(pollIdx++, responses.length - 1)]!),
    };
    const tracker = new AgentLifecycleTracker(transport, {
      activePollMs: 50,
      waitingPollMs: 50,
      onTerminal,
    });

    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);

    // Must keep original s_rook (never s_UNRELATED_GENERIC from generic receipt).
    expect(transport.readStatus).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "a_rook", sessionId: "s_rook", commandId: "cmd_1", action: "restart" }),
    );
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
      phase: "waiting_for_idle",
      reason: "busy",
      revision: 2,
    });

    // Second poll returns stale revision 1 -> ignored, remains waiting_for_idle rev 2.
    await vi.advanceTimersByTimeAsync(60);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
      phase: "waiting_for_idle",
      revision: 2,
    });

    // Third poll returns resumed rev 4 -> terminal, triggers onTerminal, does NOT disappear until canonical runtime is live.
    await vi.advanceTimersByTimeAsync(60);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
      phase: "resumed",
      revision: 4,
    });
    expect(onTerminal).toHaveBeenCalledTimes(1);

    // Offline runtime does NOT clear resumed banner.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_OPERATOR_STOPPED]);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")?.phase).toBe("resumed");

    // Canonical live runtime clears the transient awaiting-runtime banner.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_LIVE]);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toBeNull();
  });

  it("allows Stop to preempt a waiting_for_idle Restart immediately with a fresh Idempotency-Key", async () => {
    vi.useFakeTimers();
    const keys: string[] = [];
    const transport: LifecycleTransport = {
      submit: vi.fn(async (args) => {
        keys.push(args.idempotencyKey);
        return {
          commandId: args.action === "restart" ? "cmd_restart" : "cmd_stop",
          status: "pending",
          createdAt: 100,
          revision: 1,
          seq: keys.length,
        };
      }),
      readStatus: vi.fn(async (args) => {
        if (args.commandId === "cmd_restart") {
          return {
            commandId: "cmd_restart",
            agentId: "a_rook",
            sessionId: "s_rook",
            action: "restart",
            phase: "waiting_for_idle",
            reason: "draft_present",
            revision: 1,
          };
        }
        return {
          commandId: "cmd_stop",
          agentId: "a_rook",
          sessionId: "s_rook",
          action: "stop",
          phase: "stopped",
          reason: "operator_stopped",
          revision: 2,
        };
      }),
    };
    const tracker = new AgentLifecycleTracker(transport, { activePollMs: 50, waitingPollMs: 50 });

    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
      action: "restart",
      phase: "waiting_for_idle",
      reason: "draft_present",
    });

    // Stop preempts without blocking on Restart.
    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" }, "stop", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
      action: "stop",
      commandId: "cmd_stop",
      phase: "stopped",
      reason: "operator_stopped",
    });
  });

  it("review: a second lifecycle gesture after the 202 is lost cannot mint a second operation", async () => {
    const keys: string[] = [];
    const transport: LifecycleTransport = {
      submit: vi.fn(async (args) => {
        keys.push(args.idempotencyKey);
        throw new Error("Gateway reply timed out after dispatch");
      }),
      readStatus: vi.fn(),
    };
    const tracker = new AgentLifecycleTracker(transport, { generateKey: () => `request-${keys.length + 1}` });
    const target = { gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" };
    expect((await tracker.submit(target, "restart", CONTEXT)).phase).toBe("unknown");
    await tracker.submit(target, "restart", CONTEXT);
    expect(new Set(keys).size).toBe(1);
  });

  it("review: held active evidence from before a restart cannot clear the rebound wait", async () => {
    vi.useFakeTimers();
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({
        commandId: "cmd_rebound", status: "pending", createdAt: 100, revision: 1, seq: 1,
      })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_rebound", agentId: "a_rook", sessionId: "s_rook",
        action: "restart", phase: "resumed", revision: 2,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport, { activePollMs: 50, waitingPollMs: 50 });
    const heldBeforeRestart = { ...RUNTIME_LIVE };
    tracker.reconcileCanonicalRuntimes(GATEWAY, [heldBeforeRestart]);
    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")?.phase).toBe("resumed");
    tracker.reconcileCanonicalRuntimes(GATEWAY, [heldBeforeRestart]);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")?.phase).toBe("resumed");

    // A genuinely fresh post-restart runtime (newer startedAt) clears the rebound wait.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [
      { ...RUNTIME_LIVE, startedAt: 1700000009999 },
    ]);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toBeNull();
  });

  it.each(["old-process heartbeat while waiting for idle", "another open pane's snapshot"])(
    "R2 review: %s cannot satisfy the restart rebound wait",
    async (scenario) => {
      vi.useFakeTimers();
      const target = { gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" };
      const status = {
        commandId: "cmd_rebound", agentId: target.agentId, sessionId: target.sessionId,
        action: "restart" as const,
      };
      const transport: LifecycleTransport = {
        submit: vi.fn(async () => ({
          commandId: status.commandId, status: "pending", createdAt: 100, revision: 1, seq: 1,
        })),
        readStatus: vi.fn<LifecycleTransport["readStatus"]>()
          .mockResolvedValueOnce({ ...status, phase: "waiting_for_idle", revision: 2 })
          .mockResolvedValueOnce({ ...status, phase: "resumed", revision: 3 }),
      };
      const tracker = new AgentLifecycleTracker(transport, { activePollMs: 50, waitingPollMs: 50 });
      const old = { ...RUNTIME_LIVE, startedAt: 100, lastHeartbeat: 110 };
      tracker.reconcileCanonicalRuntimes(GATEWAY, [old]);
      await tracker.submit(target, "restart", CONTEXT);
      await vi.advanceTimersByTimeAsync(0);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("waiting_for_idle");

      const held = scenario.startsWith("old-process") ? { ...old, lastHeartbeat: 120 } : old;
      tracker.reconcileCanonicalRuntimes(GATEWAY, scenario.startsWith("old-process")
        ? [held]
        : [{ ...RUNTIME_LIVE, agentId: "a_other", runtimeId: "s_other" }]);
      await vi.advanceTimersByTimeAsync(50);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
      tracker.reconcileCanonicalRuntimes(GATEWAY, [held]);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
      tracker.reconcileCanonicalRuntimes(GATEWAY, [{ ...held, startedAt: 200, lastHeartbeat: 210 }]);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();
    },
  );

  it("treats absence as stop evidence only on authoritativeFleet snapshots while still rejecting stale old-incarnation replays", async () => {
    vi.useFakeTimers();
    const target = { gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" };
    const status = {
      commandId: "cmd_fleet", agentId: target.agentId, sessionId: target.sessionId,
      action: "restart" as const,
    };
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({
        commandId: status.commandId, status: "pending", createdAt: 100, revision: 1, seq: 1,
      })),
      readStatus: vi.fn<LifecycleTransport["readStatus"]>()
        .mockResolvedValueOnce({ ...status, phase: "stopping", revision: 2 })
        .mockResolvedValueOnce({ ...status, phase: "resumed", revision: 3 }),
    };
    const tracker = new AgentLifecycleTracker(transport, { activePollMs: 50, waitingPollMs: 50 });
    const old = { ...RUNTIME_LIVE, startedAt: 100, lastHeartbeat: 110 };
    tracker.reconcileCanonicalRuntimes(GATEWAY, [old], { authoritativeFleet: true });
    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    // Authoritative empty fleet proves old process exited.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [], { authoritativeFleet: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
    // Even after authoritative exit, a stale cached replay with the old startedAt must NOT clear rebound.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [old], { authoritativeFleet: false });
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
    // A positively newer incarnation clears rebound.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [{ ...RUNTIME_LIVE, startedAt: 200, lastHeartbeat: 210 }]);
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();
  });

  it("resumes polling an already-known commandId after unknown instead of minting a duplicate, while Stop still preempts", async () => {
    vi.useFakeTimers();
    const keys: string[] = [];
    let pollAttempt = 0;
    const transport: LifecycleTransport = {
      submit: vi.fn(async (args) => {
        keys.push(args.idempotencyKey);
        return {
          commandId: args.action === "restart" ? "cmd_known" : "cmd_stop_preempt",
          status: "pending",
          createdAt: 100,
          revision: 1,
          seq: keys.length,
        };
      }),
      readStatus: vi.fn(async (args) => {
        pollAttempt += 1;
        if (args.commandId === "cmd_known") {
          return {
            commandId: "cmd_known",
            agentId: "a_rook",
            sessionId: "s_rook",
            action: "restart",
            phase: pollAttempt === 1 ? "unknown" : "waiting_for_idle",
            reason: pollAttempt === 1 ? "exit_unconfirmed" : "busy",
            revision: pollAttempt,
          };
        }
        return {
          commandId: "cmd_stop_preempt",
          agentId: "a_rook",
          sessionId: "s_rook",
          action: "stop",
          phase: "stopped",
          reason: "operator_stopped",
          revision: 2,
        };
      }),
    };
    const tracker = new AgentLifecycleTracker(transport, {
      activePollMs: 50,
      waitingPollMs: 50,
      generateKey: (action) => `${action}-${keys.length + 1}`,
    });
    const target = { gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" };

    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")?.phase).toBe("unknown");

    // Second Restart with already-known commandId polls cmd_known instead of POSTing a second command.
    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.submit).toHaveBeenCalledTimes(1);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")?.phase).toBe("waiting_for_idle");

    // Independent Stop still preempts cleanly with its own key.
    await tracker.submit(target, "stop", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.submit).toHaveBeenCalledTimes(2);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
      action: "stop",
      phase: "stopped",
    });
  });

  it("never auto-retries unknown exit_unconfirmed and clears operations on authority change", async () => {
    vi.useFakeTimers();
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({
        commandId: "cmd_u",
        status: "pending",
        createdAt: 100,
        revision: 1,
        seq: 1,
      })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_u",
        agentId: "a_rook",
        sessionId: "s_rook",
        action: "restart",
        phase: "unknown",
        reason: "exit_unconfirmed",
        revision: 3,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport, { activePollMs: 50, waitingPollMs: 50 });

    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_rook", sessionId: "s_rook" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(200);

    // Submitted exactly once — never auto-retried!
    expect(transport.submit).toHaveBeenCalledTimes(1);
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
      phase: "unknown",
      reason: "exit_unconfirmed",
    });

    tracker.syncAuthority("auth-2");
    expect(tracker.getOperation(GATEWAY, "a_rook", "s_rook")).toBeNull();
  });

  it("wires NexusUi.runAgentLifecycleAction through exact IPC verbs and rejects writeAuthenticated alone", async () => {
    vi.useFakeTimers();
    const calls: Array<{ verb: string; args: unknown }> = [];
    let authorized = false;
    const ctx = {
      backend: {
        invoke: vi.fn(async (verb: string, args: unknown) => {
          calls.push({ verb, args });
          if (verb === "status") {
            return {
              ...OPERATOR_STATUS,
              ...(authorized ? { agentLifecycleAuthorized: true } : { agentLifecycleAuthorized: false }),
            };
          }
          if (verb === "members") return { members: [MEMBER_LIVE] };
          if (verb === "threads") return { threads: [] };
          if (verb === "runtimes") return { runtimes: [RUNTIME_LIVE] };
          if (verb === "agent_lifecycle_submit") {
            return {
              commandId: "cmd_rt_1",
              status: "pending",
              createdAt: 1000,
              revision: 1,
              seq: 1,
            };
          }
          if (verb === "agent_lifecycle_status") {
            return {
              commandId: "cmd_rt_1",
              agentId: "a_rook",
              sessionId: "s_rook",
              action: "stop",
              phase: "stopped",
              reason: "operator_stopped",
              revision: 2,
            };
          }
          return {};
        }),
      },
      storage: { get: (_k: string, d: unknown) => d, set: vi.fn() },
      events: { on: () => () => {} },
      nav: { openSurface: vi.fn(), focusSurface: vi.fn(), closeSurface: vi.fn() },
      fail: vi.fn(),
    } as unknown as PluginContext;

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();

      // writeAuthenticated alone MUST reject before any IPC submit.
      await expect(ui.runAgentLifecycleAction(MEMBER_LIVE, "stop")).rejects.toThrow(
        /Operator lifecycle authority required/,
      );
      expect(calls.some((c) => c.verb === "agent_lifecycle_submit")).toBe(false);

      // Verified human admin + agent:lifecycle -> dispatches exact submit & polls status.
      authorized = true;
      await ui.store.refresh();
      const op = await ui.runAgentLifecycleAction(MEMBER_LIVE, "stop");
      await vi.advanceTimersByTimeAsync(0);

      expect(op?.commandId).toBe("cmd_rt_1");
      const submitCall = calls.find((c) => c.verb === "agent_lifecycle_submit");
      expect(submitCall?.args).toMatchObject({
        agentId: "a_rook",
        sessionId: "s_rook",
        action: "stop",
        expectedGatewayUrl: GATEWAY,
        expectedSourceGeneration: "gen-1",
        expectedOperator: { localOperatorName: "Earl", localOperatorProject: "egregore" },
      });
      const statusCall = calls.find((c) => c.verb === "agent_lifecycle_status");
      expect(statusCall?.args).toMatchObject({
        agentId: "a_rook",
        commandId: "cmd_rt_1",
        sessionId: "s_rook",
        action: "stop",
        expectedGatewayUrl: GATEWAY,
      });
      expect(ui.agentLifecycle.getOperation(GATEWAY, "a_rook", "s_rook")).toMatchObject({
        phase: "stopped",
        reason: "operator_stopped",
      });
    } finally {
      ui.dispose();
    }
  });
});

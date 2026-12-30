import * as diagnostics from "./chatStreamLog";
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
  localOperatorName: "Principal",
  localOperatorProject: "egregore",
  sourceGeneration: "gen-1",
};

const MEMBER_LIVE: NexusMember = {
  agentId: "a_reviewer",
  sessionId: "s_reviewer",
  kind: "agent",
  name: "reviewer",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

const INC_OLD = { id: `ri_${"a".repeat(64)}`, startedAt: 100 };
const INC_NEW = { id: `ri_${"b".repeat(64)}`, startedAt: 200 };

const RUNTIME_LIVE: NexusRuntime = {
  agentId: "a_reviewer",
  runtimeId: "s_reviewer",
  active: true,
  presence: "online",
  harness: "claude",
  incarnation: INC_OLD,
  incarnationRevision: 1,
};

const RUNTIME_OPERATOR_STOPPED: NexusRuntime = {
  agentId: "a_reviewer",
  runtimeId: "s_reviewer",
  active: false,
  presence: "offline",
  harness: "claude",
  stoppedAt: 1700000000000,
  supervisionReport: { state: "disabled", reason: "operator_stop" },
};

const CONTEXT: LifecycleAuthorityContext = {
  authorityKey: "auth-1",
  gatewayUrl: GATEWAY,
  expectedOperator: { localOperatorName: "Principal", localOperatorProject: "egregore" },
  expectedSourceGeneration: "gen-1",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("operator lifecycle authority & availability", () => {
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
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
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

    // Active runtimes on sign_in / needs_setup / errored screens still have a live process and must expose Stop.
    for (const presence of ["sign_in", "needs_setup", "errored"] as const) {
      const waiting = resolveAgentLifecycleAvailability({
        status: OPERATOR_STATUS,
        offline: false,
        member: { ...MEMBER_LIVE, presence },
        runtime: { ...RUNTIME_LIVE, active: true, stoppedAt: null, presence },
        operation: null,
      });
      expect(waiting, presence).toMatchObject({
        authorized: true,
        isStopped: false,
        canStop: true,
        canResume: false,
      });
    }

    // A stale supervisionReport.reason="operator_stop" during active startup must not hide Stop.
    const startingWithStaleStop = resolveAgentLifecycleAvailability({
      status: OPERATOR_STATUS,
      offline: false,
      member: { ...MEMBER_LIVE, presence: "starting" },
      runtime: {
        ...RUNTIME_LIVE,
        active: true,
        stoppedAt: null,
        presence: "starting",
        supervisionReport: { state: "disabled", reason: "operator_stop" },
      },
      operation: null,
    });
    expect(startingWithStaleStop).toMatchObject({
      authorized: true,
      isOperatorStopped: false,
      isStopped: false,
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
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "restart",
          phase: "resumed",
          revision: 2,
          memoryFreed: 500,
        },
        { commandId: "cmd_1", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart" },
      ),
    ).toThrow(/Unexpected lifecycle status field/);

    expect(() =>
      parseLifecycleStatus(
        {
          commandId: "cmd_1",
          agentId: "a_other",
          sessionId: "s_reviewer",
          action: "restart",
          phase: "resumed",
          revision: 2,
        },
        { commandId: "cmd_1", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart" },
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
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
        action: "restart",
        idempotencyKey: "k",
        commandId: "cmd_1",
        receiptStatus: "pending",
        phase: "waiting_for_idle",
        reason,
        memory: null,
        reboundIncarnation: null,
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
      agentId: "a_reviewer",
      sessionId: "s_reviewer",
      action: "restart",
      idempotencyKey: "k",
      commandId: "cmd_1",
      receiptStatus: "done",
      phase: "resumed",
      reason: null,
      memory: null,
      reboundIncarnation: INC_NEW,
      revision: 5,
      submitting: false,
      error: null,
      updatedAt: 5,
    });
    expect(resumed?.shortLabel).toBe("Restarted · reconnecting…");
    expect(resumed?.detailLabel).not.toMatch(/\bReady\b|memory freed|RSS/i);

    const resumedWithMemory = formatAgentLifecycleStatus({
      gatewayUrl: GATEWAY,
      agentId: "a_reviewer",
      sessionId: "s_reviewer",
      action: "restart",
      idempotencyKey: "k",
      commandId: "cmd_1",
      receiptStatus: "done",
      phase: "resumed",
      reason: null,
      memory: {
        state: "available",
        method: "process_tree_rss",
        rssBeforeBytes: 420 * 1024 * 1024,
        rssAfterBytes: 278 * 1024 * 1024,
        memoryFreedBytes: 142 * 1024 * 1024,
      },
      reboundIncarnation: INC_NEW,
      revision: 6,
      submitting: false,
      error: null,
      updatedAt: 6,
    });
    expect(resumedWithMemory?.shortLabel).toBe("Restarted · 142 MB freed");
    expect(resumedWithMemory?.detailLabel).toContain("process-tree RSS freed");

    // Unavailable memory never fabricates 0 B freed.
    const resumedUnavailable = formatAgentLifecycleStatus({
      gatewayUrl: GATEWAY,
      agentId: "a_reviewer",
      sessionId: "s_reviewer",
      action: "restart",
      idempotencyKey: "k",
      commandId: "cmd_1",
      receiptStatus: "done",
      phase: "resumed",
      reason: null,
      memory: { state: "unavailable", reason: "idle_not_confirmed" },
      reboundIncarnation: INC_NEW,
      revision: 6,
      submitting: false,
      error: null,
      updatedAt: 6,
    });
    expect(resumedUnavailable?.shortLabel).toBe("Restarted · reconnecting…");
    expect(resumedUnavailable?.detailLabel).not.toMatch(/0 B|freed/i);
  });

  it("validates strict memory and reboundIncarnation fields on parseLifecycleStatus", () => {
    const ok = parseLifecycleStatus(
      {
        commandId: "cmd_1",
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
        action: "restart",
        phase: "resumed",
        revision: 4,
        reboundIncarnation: INC_NEW,
        memory: {
          state: "available",
          method: "process_tree_rss",
          rssBeforeBytes: 500,
          rssAfterBytes: 300,
          memoryFreedBytes: 200,
        },
      },
      { commandId: "cmd_1", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart" },
    );
    expect(ok.reboundIncarnation).toEqual(INC_NEW);
    expect(ok.memory?.state).toBe("available");

    const withDetail = parseLifecycleStatus(
      {
        commandId: "cmd_d",
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
        action: "restart",
        phase: "failed",
        reason: "busy",
        detail: "background work still running",
        revision: 3,
      },
      { commandId: "cmd_d", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart" },
    );
    expect(withDetail.detail).toBe("background work still running");
    const plainStatus = formatAgentLifecycleStatus(
      {
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
        action: "restart",
        idempotencyKey: "k_d",
        commandId: "cmd_d",
        receiptStatus: "pending",
        phase: "failed",
        reason: "busy",
        detail: "background work still running",
        revision: 3,
        submitting: false,
        error: null,
        updatedAt: 1,
      },
      null,
      "reviewer",
    );
    expect(plainStatus).not.toBeNull();
    expect(plainStatus!.detailLabel).toMatch(/background work is still running/i);
    expect(plainStatus!.detailLabel).toMatch(/could not restart reviewer/i);

    // Unknown, technical, ID, UUID, path, or JSON payloads must never leak into the main human-facing label.
    for (const [label, detail, forbidden] of [
      ["agent id sentence", "Agent a_reviewer is unavailable", /a_reviewer/i],
      ["runtime id sentence", "Runtime r_1234567890abcdef is unavailable", /r_1234567890abcdef/i],
      ["embedded uuid", "Session 550e8400-e29b-41d4-a716-446655440000 is unavailable", /550e8400-e29b-41d4-a716-446655440000/i],
      ["filesystem path", "Failed executing /opt/egregore-lens/bin/nexus", /\/opt\/egregore-lens\/bin\/nexus/i],
      ["json payload with secret", '{"error":"boom","agentId":"a_s_1234abcd","path":"/api/v1/agents","token":"sk-secret123456"}', /a_s_1234abcd|\/api\/v1\/|sk-secret|\{"error"/i],
    ] as const) {
      const status = formatAgentLifecycleStatus(
        {
          gatewayUrl: GATEWAY,
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "restart",
          idempotencyKey: `k_${label}`,
          commandId: "cmd_t",
          receiptStatus: "pending",
          phase: "failed",
          reason: null,
          detail,
          revision: 4,
          submitting: false,
          error: null,
          updatedAt: 1,
        },
        null,
        "reviewer",
      );
      expect(status, label).not.toBeNull();
      expect(status!.detailLabel, label).toMatch(/could not restart reviewer/i);
      expect(status!.detailLabel, label).toMatch(/open Details/i);
      expect(status!.detailLabel, label).not.toMatch(forbidden);
      expect(status!.technicalDetail ?? "", label).not.toContain("sk-secret123456");
    }
    expect(() =>
      parseLifecycleStatus(
        {
          commandId: "cmd_d",
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "restart",
          phase: "failed",
          detail: 123,
          revision: 3,
        },
        { commandId: "cmd_d", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart" },
      ),
    ).toThrow(/detail/i);

    // Stop must never carry reboundIncarnation.
    expect(() =>
      parseLifecycleStatus(
        {
          commandId: "cmd_2",
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "stop",
          phase: "stopped",
          revision: 2,
          reboundIncarnation: INC_NEW,
        },
        { commandId: "cmd_2", agentId: "a_reviewer", sessionId: "s_reviewer", action: "stop" },
      ),
    ).toThrow(/reboundIncarnation/i);

    // Rejects invalid incarnation ID or invalid memory method / missing bytes.
    expect(() =>
      parseLifecycleStatus(
        {
          commandId: "cmd_1",
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "restart",
          phase: "resumed",
          revision: 4,
          reboundIncarnation: { id: "not-a-valid-ri", startedAt: 200 },
        },
        { commandId: "cmd_1", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart" },
      ),
    ).toThrow(/reboundIncarnation\.id/i);
    expect(() =>
      parseLifecycleStatus(
        {
          commandId: "cmd_1",
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "restart",
          phase: "resumed",
          revision: 4,
          memory: { state: "available", method: "bogus", rssBeforeBytes: 10, rssAfterBytes: 5, memoryFreedBytes: 5 },
        },
        { commandId: "cmd_1", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart" },
      ),
    ).toThrow(/memory method/i);
  });
});

describe("AgentLifecycleTracker", () => {
  it.each(["stopped", "unknown owner"] as const)(
    "retains exact (agentId, sessionId), settles matching idle, and clears memory on %s",
    async (loss) => {
    vi.useFakeTimers();
    const responses = [
      { commandId: "cmd_1", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart", phase: "waiting_for_idle", reason: "busy", revision: 2 },
      // Stale out-of-order lower revision must be ignored!
      { commandId: "cmd_1", agentId: "a_reviewer", sessionId: "s_reviewer", action: "restart", phase: "queued", revision: 1 },
      {
        commandId: "cmd_1",
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
        action: "restart",
        phase: "resumed",
        reboundIncarnation: INC_NEW,
        memory: {
          state: "available",
          method: "process_tree_rss",
          rssBeforeBytes: 300 * 1024 * 1024,
          rssAfterBytes: 180 * 1024 * 1024,
          memoryFreedBytes: 120 * 1024 * 1024,
        },
        revision: 4,
      },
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
      onTerminal,
    });

    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);

    // Must keep original s_reviewer (never s_UNRELATED_GENERIC from generic receipt).
    expect(transport.readStatus).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "a_reviewer", sessionId: "s_reviewer", commandId: "cmd_1", action: "restart" }),
    );
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
      phase: "waiting_for_idle",
      reason: "busy",
      revision: 2,
    });

    // Second read triggered by pushed agent.lifecycle returns stale revision 1 -> ignored, remains waiting_for_idle rev 2.
    tracker.applyPushedLifecycleEvent(GATEWAY, {
      t: "agent.lifecycle",
      commandId: "cmd_1",
      agentId: "a_reviewer",
      sessionId: "s_reviewer",
      action: "restart",
      phase: "starting",
      revision: 1,
      detail: null,
      error: null,
      incarnation: null,
      incarnationRevision: null,
      ts: "2026-12-08T14:00:00.000Z",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
      phase: "waiting_for_idle",
      revision: 2,
    });

    // Third read triggered by pushed agent.lifecycle returns resumed rev 4 -> terminal, triggers onTerminal, does NOT disappear until matching INC_NEW is idle.
    tracker.applyPushedLifecycleEvent(GATEWAY, {
      t: "agent.lifecycle",
      commandId: "cmd_1",
      agentId: "a_reviewer",
      sessionId: "s_reviewer",
      action: "restart",
      phase: "ready",
      revision: 2,
      detail: null,
      error: null,
      incarnation: INC_NEW,
      incarnationRevision: 3,
      ts: "2026-12-08T14:00:01.000Z",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
      phase: "resumed",
      reboundIncarnation: INC_NEW,
      revision: 4,
    });
    expect(onTerminal).toHaveBeenCalledTimes(1);

    // Offline runtime or old incarnation or busy new incarnation do NOT clear resumed banner.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_OPERATOR_STOPPED]);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")?.phase).toBe("resumed");
    tracker.reconcileCanonicalRuntimes(GATEWAY, [{ ...RUNTIME_LIVE, incarnation: INC_OLD, incarnationRevision: 2 }]);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")?.phase).toBe("resumed");
    tracker.reconcileCanonicalRuntimes(GATEWAY, [
      { ...RUNTIME_LIVE, presence: "busy", incarnation: INC_NEW, incarnationRevision: 3 },
    ]);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")?.phase).toBe("resumed");

    // Matching INC_NEW + authoritative native idle ("online") clears awaiting-runtime and retains settled memory freed.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [
      { ...RUNTIME_LIVE, presence: "online", incarnation: INC_NEW, incarnationRevision: 4 },
    ]);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBeNull();
    const settled = tracker.getSettledResult(GATEWAY, "a_reviewer", "s_reviewer");
    expect(settled?.memory.memoryFreedBytes).toBe(120 * 1024 * 1024);
    expect(formatAgentLifecycleStatus(null, settled)?.shortLabel).toBe("Restarted · 120 MB freed");

    // A legacy omitted/zero revision without incarnation does NOT falsely clear settled RSS.
    tracker.reconcileCanonicalRuntimes(
      GATEWAY,
      [{ ...RUNTIME_LIVE, incarnation: undefined, incarnationRevision: 0 }],
      { authoritativeFleet: true },
    );
    expect(tracker.getSettledResult(GATEWAY, "a_reviewer", "s_reviewer")?.memory.memoryFreedBytes).toBe(
      120 * 1024 * 1024,
    );

    // If the runtime later stops (operator_stop) or receives a higher-revision owner revocation,
    // the settled memory badge clears so stale RSS is retired and Stopped wins.
    tracker.reconcileCanonicalRuntimes(
      GATEWAY,
      loss === "stopped"
        ? [RUNTIME_OPERATOR_STOPPED]
        : [{ ...RUNTIME_LIVE, incarnation: undefined, incarnationRevision: 5 }],
      { authoritativeFleet: true },
    );
    expect(tracker.getSettledResult(GATEWAY, "a_reviewer", "s_reviewer")).toBeNull();
  });

  it("review: a delayed fleet online sample cannot override the exact busy watch of the same rebound", async () => {
    vi.useFakeTimers();
    const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({ commandId: "cmd_review", status: "pending", createdAt: 100, revision: 1, seq: 1 })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_review", agentId: target.agentId, sessionId: target.sessionId,
        action: "restart", phase: "resumed", reboundIncarnation: INC_NEW, revision: 2,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport);
    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    const rebound = { ...RUNTIME_LIVE, incarnation: INC_NEW, incarnationRevision: 2 };
    tracker.reconcileCanonicalRuntimes(GATEWAY, [{ ...rebound, presence: "busy" }], { authoritativeFleet: false });
    tracker.reconcileCanonicalRuntimes(GATEWAY, [rebound], { authoritativeFleet: true });
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");

    // Once the exact watch itself reports online, the rebound settles cleanly.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [rebound], { authoritativeFleet: false });
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();
  });

  it.each(["before stop", "after stop"] as const)(
    "retires a superseded rebound when the terminal status arrives %s",
    async (order) => {
      vi.useFakeTimers();
      const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };
      const transport: LifecycleTransport = {
        submit: vi.fn(async () => ({ commandId: "cmd_sup", status: "pending", createdAt: 100, revision: 1, seq: 1 })),
        readStatus: vi.fn(async () => ({
          commandId: "cmd_sup", agentId: target.agentId, sessionId: target.sessionId,
          action: "restart", phase: "resumed", reboundIncarnation: INC_NEW, revision: 2,
        })),
      };
      if (order === "after stop") {
        vi.mocked(transport.readStatus).mockResolvedValueOnce({
          commandId: "cmd_sup", agentId: target.agentId, sessionId: target.sessionId,
          action: "restart", phase: "resuming", revision: 1,
        });
      }
      const tracker = new AgentLifecycleTracker(transport);
      await tracker.submit(target, "restart", CONTEXT);
      await vi.advanceTimersByTimeAsync(0);
      // Rebound incarnation seen busy, then stopped out-of-band before ever going idle.
      tracker.reconcileCanonicalRuntimes(
        GATEWAY,
        [{ ...RUNTIME_LIVE, presence: "busy", incarnation: INC_NEW, incarnationRevision: 2 }],
        { source: "watch", watchWitnessId: "pane-1" },
      );
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe(
        order === "after stop" ? "resuming" : "resumed",
      );
      tracker.reconcileCanonicalRuntimes(
        GATEWAY,
        [{ ...RUNTIME_OPERATOR_STOPPED, incarnationRevision: 3 }],
        { source: "fleet", authoritativeFleet: true },
      );
      if (order === "after stop") await vi.advanceTimersByTimeAsync(50);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();
    },
  );

  it("retiring one watch witness preserves another active watch and partial REST fleet cannot borrow watch priority", async () => {
    vi.useFakeTimers();
    const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({ commandId: "cmd_w", status: "pending", createdAt: 100, revision: 1, seq: 1 })),
      readStatus: vi.fn(async () => ({
        commandId: "cmd_w", agentId: target.agentId, sessionId: target.sessionId,
        action: "restart", phase: "resumed", reboundIncarnation: INC_NEW, revision: 2,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport);
    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    const rebound = { ...RUNTIME_LIVE, incarnation: INC_NEW, incarnationRevision: 2 };

    // Two open panes watch the same busy rebound.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [{ ...rebound, presence: "busy" }], { source: "watch", watchWitnessId: "pane-a" });
    tracker.reconcileCanonicalRuntimes(GATEWAY, [{ ...rebound, presence: "busy" }], { source: "watch", watchWitnessId: "pane-b" });
    // Fleet reports online at equal revision -> still blocked by active watches.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [rebound], { source: "fleet", authoritativeFleet: true });
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");

    // Closing pane-a alone must NOT invalidate pane-b's active busy watch.
    tracker.retireRuntimeWatchWitness("pane-a");
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");

    // Closing pane-b releases equal-revision settlement to fleet immediately!
    tracker.retireRuntimeWatchWitness("pane-b");
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();

    // Truncated REST fleet (source: "fleet", authoritativeFleet: false) reporting busy
    // must NEVER borrow watch priority over a subsequent authoritative fleet online.
    const incNext = { id: `ri_${"c".repeat(64)}`, startedAt: 400 };
    const reboundNext = { ...RUNTIME_LIVE, incarnation: incNext, incarnationRevision: 3 };
    vi.mocked(transport.readStatus).mockResolvedValue({
      commandId: "cmd_w", agentId: target.agentId, sessionId: target.sessionId,
      action: "restart", phase: "resumed", reboundIncarnation: incNext, revision: 3,
    });
    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    tracker.reconcileCanonicalRuntimes(GATEWAY, [{ ...reboundNext, presence: "busy" }], { source: "fleet", authoritativeFleet: false });
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
    tracker.reconcileCanonicalRuntimes(GATEWAY, [reboundNext], { source: "fleet", authoritativeFleet: true });
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();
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
            agentId: "a_reviewer",
            sessionId: "s_reviewer",
            action: "restart",
            phase: "waiting_for_idle",
            reason: "draft_present",
            revision: 1,
          };
        }
        return {
          commandId: "cmd_stop",
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "stop",
          phase: "stopped",
          reason: "operator_stopped",
          revision: 2,
        };
      }),
    };
    const tracker = new AgentLifecycleTracker(transport);

    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
      action: "restart",
      phase: "waiting_for_idle",
      reason: "draft_present",
    });

    // Stop preempts without blocking on Restart.
    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" }, "stop", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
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
    const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };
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
        commandId: "cmd_rebound", agentId: "a_reviewer", sessionId: "s_reviewer",
        action: "restart", phase: "resumed", reboundIncarnation: INC_NEW, revision: 2,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport);
    const heldBeforeRestart = { ...RUNTIME_LIVE, incarnation: INC_OLD };
    tracker.reconcileCanonicalRuntimes(GATEWAY, [heldBeforeRestart]);
    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")?.phase).toBe("resumed");
    tracker.reconcileCanonicalRuntimes(GATEWAY, [heldBeforeRestart]);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")?.phase).toBe("resumed");

    // A genuinely fresh post-restart runtime carrying matching reboundIncarnation clears the rebound wait.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [
      { ...RUNTIME_LIVE, incarnation: INC_NEW, incarnationRevision: 2 },
    ]);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBeNull();
  });

  it.each([
    "old-process heartbeat while waiting for idle",
    "another open pane's snapshot",
    "old-process fleet presence changes while waiting for idle",
  ])(
    "%s cannot satisfy the restart rebound wait",
    async (scenario) => {
      vi.useFakeTimers();
      const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };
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
          .mockResolvedValueOnce({ ...status, phase: "resumed", reboundIncarnation: INC_NEW, revision: 3 }),
      };
      const tracker = new AgentLifecycleTracker(transport);
      const fleet = scenario.includes("fleet presence");
      const old = { ...RUNTIME_LIVE, startedAt: 100, lastHeartbeat: fleet ? 100 : 110, incarnation: INC_OLD, incarnationRevision: 1 };
      tracker.reconcileCanonicalRuntimes(GATEWAY, [old], { authoritativeFleet: fleet });
      await tracker.submit(target, "restart", CONTEXT);
      await vi.advanceTimersByTimeAsync(0);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("waiting_for_idle");

      // Even if mutable startedAt/lastHeartbeat bump during busy->idle on the old incarnation,
      // the incarnation ID is still INC_OLD and must NEVER satisfy reboundIncarnation INC_NEW.
      const held = scenario.startsWith("old-process")
        ? { ...old, ...(fleet ? { startedAt: 120 } : {}), lastHeartbeat: 120 }
        : old;
      tracker.reconcileCanonicalRuntimes(
        GATEWAY,
        scenario.startsWith("old-process")
          ? [held]
          : [{ ...RUNTIME_LIVE, agentId: "a_other", runtimeId: "s_other" }],
        { authoritativeFleet: fleet },
      );
      tracker.applyPushedLifecycleEvent(GATEWAY, {
        t: "agent.lifecycle",
        commandId: status.commandId,
        agentId: target.agentId,
        sessionId: target.sessionId,
        action: "restart",
        phase: "ready",
        revision: 2,
        detail: null,
        error: null,
        incarnation: INC_NEW,
        incarnationRevision: 2,
        ts: "2026-12-08T14:00:01.000Z",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
      tracker.reconcileCanonicalRuntimes(GATEWAY, [held], { authoritativeFleet: fleet });
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");

      // Matching reboundIncarnation INC_NEW + online clears rebound.
      tracker.reconcileCanonicalRuntimes(GATEWAY, [
        { ...held, incarnation: INC_NEW, incarnationRevision: 2 },
      ]);
      expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();
    },
  );

  it("a cold Resume settles immediately when the new incarnation arrived idle before status reached resumed", async () => {
    vi.useFakeTimers();
    const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };
    const status = {
      commandId: "cmd_cold", agentId: target.agentId, sessionId: target.sessionId, action: "resume" as const,
    };
    const transport: LifecycleTransport = {
      submit: vi.fn(async () => ({
        commandId: status.commandId, status: "pending", createdAt: 100, revision: 1, seq: 1,
      })),
      readStatus: vi.fn<LifecycleTransport["readStatus"]>()
        .mockResolvedValueOnce({ ...status, phase: "resuming", revision: 2 })
        .mockResolvedValueOnce({ ...status, phase: "resumed", reboundIncarnation: INC_NEW, revision: 3 }),
    };
    const tracker = new AgentLifecycleTracker(transport);
    tracker.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_OPERATOR_STOPPED], { authoritativeFleet: true });
    await tracker.submit(target, "resume", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resuming");

    // New incarnation arrives idle BEFORE the status poll returns "resumed".
    const firstLive = { ...RUNTIME_LIVE, startedAt: 200, lastHeartbeat: 200, incarnation: INC_NEW, incarnationRevision: 2 };
    tracker.reconcileCanonicalRuntimes(GATEWAY, [firstLive], { authoritativeFleet: true });
    // As soon as status reaches "resumed" naming INC_NEW, it settles immediately without waiting for another fleet poll!
    await vi.advanceTimersByTimeAsync(50);
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)).toBeNull();
  });

  it("ignores out-of-order lower incarnationRevision rows and rejects stale replays after stop", async () => {
    vi.useFakeTimers();
    const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };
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
        .mockResolvedValueOnce({ ...status, phase: "resumed", reboundIncarnation: INC_NEW, revision: 3 }),
    };
    const tracker = new AgentLifecycleTracker(transport);
    const old = { ...RUNTIME_LIVE, startedAt: 100, lastHeartbeat: 110, incarnation: INC_OLD, incarnationRevision: 1 };
    tracker.reconcileCanonicalRuntimes(GATEWAY, [old], { authoritativeFleet: true });
    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    tracker.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_OPERATOR_STOPPED], { authoritativeFleet: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
    // Stale old-incarnation replay must NOT clear rebound.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [old], { authoritativeFleet: false });
    expect(tracker.getOperation(GATEWAY, target.agentId, target.sessionId)?.phase).toBe("resumed");
    // Matching INC_NEW clears rebound.
    tracker.reconcileCanonicalRuntimes(GATEWAY, [
      { ...RUNTIME_LIVE, incarnation: INC_NEW, incarnationRevision: 2 },
    ]);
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
            agentId: "a_reviewer",
            sessionId: "s_reviewer",
            action: "restart",
            phase: pollAttempt === 1 ? "unknown" : "waiting_for_idle",
            reason: pollAttempt === 1 ? "exit_unconfirmed" : "busy",
            revision: pollAttempt,
          };
        }
        return {
          commandId: "cmd_stop_preempt",
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "stop",
          phase: "stopped",
          reason: "operator_stopped",
          revision: 2,
        };
      }),
    };
    const tracker = new AgentLifecycleTracker(transport, {
      generateKey: (action) => `${action}-${keys.length + 1}`,
    });
    const target = { gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" };

    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")?.phase).toBe("unknown");

    // Second Restart with already-known commandId polls cmd_known instead of POSTing a second command.
    await tracker.submit(target, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.submit).toHaveBeenCalledTimes(1);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")?.phase).toBe("waiting_for_idle");

    // Independent Stop still preempts cleanly with its own key.
    await tracker.submit(target, "stop", CONTEXT);
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.submit).toHaveBeenCalledTimes(2);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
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
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
        action: "restart",
        phase: "unknown",
        reason: "exit_unconfirmed",
        revision: 3,
      })),
    };
    const tracker = new AgentLifecycleTracker(transport);

    await tracker.submit({ gatewayUrl: GATEWAY, agentId: "a_reviewer", sessionId: "s_reviewer" }, "restart", CONTEXT);
    await vi.advanceTimersByTimeAsync(200);

    // Submitted exactly once — never auto-retried!
    expect(transport.submit).toHaveBeenCalledTimes(1);
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
      phase: "unknown",
      reason: "exit_unconfirmed",
    });

    tracker.syncAuthority("auth-2");
    expect(tracker.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBeNull();
  });

  it.each(["stop", "dismissed", "new_turn", "ready", "in_context"] as const)("reports the terminal outcome and respects %s evidence", async (reason) => {
    const action = reason === "stop" ? "stop" : "restart";
    const log = vi.spyOn(diagnostics, "emitChatStreamLog");
    let receive!: (mutation: unknown) => void;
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
          if (verb === "runtimes") return { runtimes: reason === "ready" ? [] : [RUNTIME_LIVE] };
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
              agentId: "a_reviewer",
              sessionId: "s_reviewer",
              action,
              phase: action === "stop" ? "stopped" : "failed",
              reason: action === "stop" ? "operator_stopped" : "busy",
              revision: 2,
            };
          }
          return {};
        }),
      },
      storage: { get: (_k: string, d: unknown) => d, set: vi.fn() },
      events: { on: (name: string, cb: typeof receive) => { if (name === "session-stream") receive = cb; return () => {}; } },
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
      vi.mocked(ctx.fail).mockClear();
      if (reason === "in_context") {
        ui.sessionStream.apply({
          session: "reviewer",
          runtimeSessionId: "s_reviewer",
          agentId: "a_reviewer",
          op: "delivery_status",
          delivery: {
            stage: "recorded",
            state: "in_context",
            tier: "pact",
            kind: "pact_recorded",
            clientMessageId: "msg_pre",
            deliveryEpoch: "ep_1",
            deliveredSeq: 5,
            ts: 1_000,
          },
        });
      }
      const op = await ui.runAgentLifecycleAction(MEMBER_LIVE, action);
      await vi.advanceTimersByTimeAsync(0);

      expect(op?.commandId).toBe("cmd_rt_1");
      const submitCall = calls.find((c) => c.verb === "agent_lifecycle_submit");
      expect(submitCall?.args).toMatchObject({
        agentId: "a_reviewer",
        sessionId: "s_reviewer",
        action,
        expectedGatewayUrl: GATEWAY,
        expectedSourceGeneration: "gen-1",
        expectedOperator: { localOperatorName: "Principal", localOperatorProject: "egregore" },
      });
      const statusCall = calls.find((c) => c.verb === "agent_lifecycle_status");
      expect(statusCall?.args).toMatchObject({
        agentId: "a_reviewer",
        commandId: "cmd_rt_1",
        sessionId: "s_reviewer",
        action,
        expectedGatewayUrl: GATEWAY,
      });
      expect(ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toMatchObject({
        phase: action === "stop" ? "stopped" : "failed",
        reason: action === "stop" ? "operator_stopped" : "busy",
      });
      if (action === "restart") {
        const failure = ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")!;
        const fresh = { observedAt: failure.updatedAt + 1 };
        ui.agentLifecycle.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_LIVE], fresh);
        expect(ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBe(failure);
        ui.agentLifecycle.clearFailure({ ...failure }, "dismissed");
        expect(ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBe(failure);
        ui.agentLifecycle.reconcileCanonicalRuntimes(GATEWAY, [{ ...RUNTIME_LIVE, presence: "busy", turnActive: false }], fresh);
        ui.agentLifecycle.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_LIVE], {
          observedAt: failure.updatedAt - 1, source: "fleet",
        });
        expect(ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBe(failure);
        if (reason === "dismissed") ui.agentLifecycle.clearFailure(failure, "dismissed");
        if (reason === "ready") ui.agentLifecycle.reconcileCanonicalRuntimes(GATEWAY, [RUNTIME_LIVE], fresh);
        if (reason === "new_turn") ui.agentLifecycle.reconcileCanonicalRuntimes(GATEWAY, [{ ...RUNTIME_LIVE, presence: "busy", turnActive: true }], fresh);
        if (reason === "in_context") {
          // A pre-failure recorded message (seq <= 5) replayed with a NEWER wall-clock ts must NOT
          // clear the failure, even with a brand-new message ID at stale seq 4.
          receive({
            op: "delivery_status",
            session: "reviewer",
            gateway: GATEWAY,
            agentId: "a_reviewer",
            runtimeSessionId: "s_reviewer",
            delivery: {
              stage: "recorded",
              state: "in_context",
              tier: "pact",
              kind: "pact_recorded",
              clientMessageId: "msg_pre",
              deliveryEpoch: "ep_1",
              deliveredSeq: 5,
              ts: failure.updatedAt + 500,
            },
          });
          receive({
            op: "delivery_status",
            session: "reviewer",
            gateway: GATEWAY,
            agentId: "a_reviewer",
            runtimeSessionId: "s_reviewer",
            delivery: {
              stage: "recorded",
              state: "in_context",
              tier: "pact",
              kind: "pact_recorded",
              clientMessageId: "msg_stale_seq",
              deliveryEpoch: "ep_1",
              deliveredSeq: 4,
              ts: failure.updatedAt + 900,
            },
          });
          await vi.advanceTimersByTimeAsync(20);
          expect(ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBe(failure);

          // New post-failure ID at higher deliveredSeq clears even with a REVERSED wall-clock ts.
          receive({
            op: "delivery_status",
            session: "reviewer",
            gateway: GATEWAY,
            agentId: "a_reviewer",
            runtimeSessionId: "s_reviewer",
            delivery: {
              stage: "recorded",
              state: "in_context",
              tier: "pact",
              kind: "pact_recorded",
              clientMessageId: "msg_post",
              deliveryEpoch: "ep_1",
              deliveredSeq: 6,
              ts: failure.updatedAt - 500,
            },
          });
          await vi.advanceTimersByTimeAsync(20);
        }
        expect(log).toHaveBeenCalledWith(expect.objectContaining({
          event: "agent.lifecycle.failure_cleared", data: expect.objectContaining({ reason }),
        }));
        expect(ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBeNull();
        expect(ctx.fail).toHaveBeenCalledTimes(1);
        expect(ctx.fail).toHaveBeenCalledWith("Restart reviewer", expect.any(Error));
      } else {
        expect(ctx.fail).not.toHaveBeenCalled();
      }
    } finally {
      log.mockRestore();
      ui.dispose();
    }
  });

  it.each([
    {
      label: "plain detail",
      detail: "background work still running",
      expectedMatch: /background work is still running/i,
      forbiddenMatch: null as RegExp | null,
    },
    {
      label: "agent id sentence",
      detail: "Agent a_reviewer is unavailable",
      expectedMatch: /could not restart reviewer.*open Details/i,
      forbiddenMatch: /a_reviewer/i,
    },
    {
      label: "runtime id sentence",
      detail: "Runtime r_1234567890abcdef is unavailable",
      expectedMatch: /could not restart reviewer.*open Details/i,
      forbiddenMatch: /r_1234567890abcdef/i,
    },
    {
      label: "embedded uuid",
      detail: "Session 550e8400-e29b-41d4-a716-446655440000 is unavailable",
      expectedMatch: /could not restart reviewer.*open Details/i,
      forbiddenMatch: /550e8400-e29b-41d4-a716-446655440000/i,
    },
    {
      label: "filesystem path",
      detail: "Failed executing /opt/egregore-lens/bin/nexus",
      expectedMatch: /could not restart reviewer.*open Details/i,
      forbiddenMatch: /\/opt\/egregore-lens\/bin\/nexus/i,
    },
    {
      label: "technical JSON payload",
      detail: '{"error":"boom","agentId":"a_s_9999abcd","path":"/api/v1/agents","token":"sk-leak123456"}',
      expectedMatch: /could not restart reviewer.*open Details/i,
      forbiddenMatch: /a_s_9999abcd|\/api\/v1\/|sk-leak|\{"error"/i,
    },
  ])("surfaces accepted-then-failed terminal notification safely for $label", async ({ detail, expectedMatch, forbiddenMatch }) => {
    vi.useFakeTimers();
    const ctx = {
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return { ...OPERATOR_STATUS, agentLifecycleAuthorized: true };
          if (verb === "members") return { members: [MEMBER_LIVE] };
          if (verb === "threads") return { threads: [] };
          if (verb === "runtimes") return { runtimes: [RUNTIME_LIVE] };
          if (verb === "agent_lifecycle_submit") {
            return {
              commandId: "cmd_term_1",
              status: "pending",
              createdAt: 100,
              revision: 1,
              seq: 1,
            };
          }
          if (verb === "agent_lifecycle_status") {
            return {
              commandId: "cmd_term_1",
              agentId: "a_reviewer",
              sessionId: "s_reviewer",
              action: "restart",
              phase: "failed",
              reason: null,
              detail,
              revision: 2,
            };
          }
          return {};
        }),
      },
      storage: { get: () => undefined, set: () => {} },
      events: { on: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.runAgentLifecycleAction(MEMBER_LIVE, "restart");
      await vi.advanceTimersByTimeAsync(200);
      expect(ctx.fail).toHaveBeenCalledTimes(1);
      const err = (ctx.fail as ReturnType<typeof vi.fn>).mock.calls[0]![1] as Record<symbol, { message: string; technicalDetail: string | null }>;
      const plain = err[Symbol.for("lens.plainActionError")]!;
      expect(plain.message).toMatch(expectedMatch);
      if (forbiddenMatch) {
        expect(plain.message).not.toMatch(forbiddenMatch);
        expect(plain.technicalDetail ?? "").not.toContain("sk-leak123456");
      }
    } finally {
      ui.dispose();
    }
  });

  it("clears failed lifecycle on new post-failure recorded ID with equal timestamp without wall-clock comparison", async () => {
    vi.useFakeTimers();
    let receive!: (mutation: unknown) => void;
    const ctx = {
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") return { ...OPERATOR_STATUS, agentLifecycleAuthorized: true };
          if (verb === "members") return { members: [MEMBER_LIVE] };
          if (verb === "threads") return { threads: [] };
          if (verb === "runtimes") return { runtimes: [RUNTIME_LIVE] };
          if (verb === "agent_lifecycle_submit") {
            return { commandId: "cmd_eq_1", status: "pending", createdAt: 100, revision: 1, seq: 1 };
          }
          if (verb === "agent_lifecycle_status") {
            return {
              commandId: "cmd_eq_1",
              agentId: "a_reviewer",
              sessionId: "s_reviewer",
              action: "restart",
              phase: "failed",
              reason: "busy",
              detail: null,
              revision: 2,
            };
          }
          return {};
        }),
      },
      storage: { get: (_k: string, d: unknown) => d, set: vi.fn() },
      events: {
        on: (name: string, cb: typeof receive) => {
          if (name === "session-stream") receive = cb;
          return () => {};
        },
      },
      nav: { openSurface: vi.fn(), focusSurface: vi.fn(), closeSurface: vi.fn() },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      await ui.runAgentLifecycleAction(MEMBER_LIVE, "restart");
      await vi.advanceTimersByTimeAsync(0);
      const failure = ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer");
      expect(failure?.phase).toBe("failed");

      // New post-failure recorded ID with EQUAL timestamp (ts === failure.updatedAt) clears the failure.
      receive({
        op: "delivery_status",
        session: "reviewer",
        gateway: GATEWAY,
        agentId: "a_reviewer",
        runtimeSessionId: "s_reviewer",
        delivery: {
          stage: "recorded",
          state: "in_context",
          tier: "pact",
          kind: "pact_recorded",
          clientMessageId: "msg_equal_ts",
          deliveryEpoch: "ep_eq",
          deliveredSeq: 1,
          ts: failure!.updatedAt,
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      expect(ui.agentLifecycle.getOperation(GATEWAY, "a_reviewer", "s_reviewer")).toBeNull();
    } finally {
      ui.dispose();
      vi.useRealTimers();
    }
  });
});

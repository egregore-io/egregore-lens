import { describe, expect, it, vi } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import acpFixture from "../tests/fixtures/session-model-catalog-acp.json";
import r8aFixture from "../tests/fixtures/session-model-catalog-r8a.json";
import { createNexusSessionModelProfile } from "./chatContract";
import { buildComposerTelemetry } from "./telemetryBrief";
import {
  resolveBriefContextFact,
  resolveBriefLiveFacts,
  resolveBriefModelFact,
} from "./briefLiveFacts";
import {
  EMPTY_SESSION_MODEL_SNAPSHOT,
  NexusSessionModelState,
} from "./sessionModelState";
import {
  createRuntimeSnapshotState,
  reduceRuntimeSnapshotState,
  type RuntimeSnapshotState,
} from "./runtimeSnapshotState";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import {
  NexusSessionStreamStore,
  countWaitingMessagesDuringCompaction,
} from "./sessionStreamStore";
import type { NexusMember } from "./model";
import type { LaneHookRequest } from "./hookRequests";

const MEMBER: NexusMember = {
  agentId: "a_integrator",
  identity: "nexus-identity-integrator",
  name: "integrator",
  sessionId: "s_integrator",
  agent: "claude",
  role: "verifier",
  project: "egregore",
  presence: "online",
  currentWork: "running checks",
};

function makeRuntimeSnapshot(
  overrides: Partial<typeof fixture> & {
    modelReportOverrides?: Record<string, unknown>;
  } = {},
): RuntimeSnapshotState {
  const row = structuredClone(fixture);
  row.agentId = MEMBER.agentId!;
  row.runtimeId = MEMBER.sessionId;
  if (overrides.modelReportOverrides) {
    Object.assign(row.modelReport, overrides.modelReportOverrides);
  }
  const { modelReportOverrides: _ignored, ...rest } = overrides;
  Object.assign(row, rest);
  let state = createRuntimeSnapshotState({
    gatewayUrl: "http://nexus",
    agentId: MEMBER.agentId!,
    runtimeId: MEMBER.sessionId,
  });
  const common = {
    gatewayUrl: "http://nexus",
    agentId: MEMBER.agentId!,
    connectionGeneration: 1,
    subscriptionId: "watch-1",
  };
  state = reduceRuntimeSnapshotState(state, { ...common, kind: "connecting" });
  return reduceRuntimeSnapshotState(state, {
    ...common,
    kind: "frame",
    frame: {
      t: "runtime.snapshot",
      subscriptionId: "watch-1",
      agentId: MEMBER.agentId!,
      sequence: 1,
      runtimes: [row],
    },
  });
}

function makePermission(overrides: Partial<LaneHookRequest> = {}): LaneHookRequest {
  return {
    gatewayUrl: "http://nexus",
    agentId: MEMBER.agentId!,
    sessionId: MEMBER.sessionId,
    runtimeId: MEMBER.sessionId,
    harness: "claude",
    streamIncarnation: "inc-1",
    offerSeq: 1,
    requestId: "req-1",
    method: "session/request_permission",
    state: "pending",
    submitting: false,
    toolCall: { toolCallId: "tc-1", title: "Run command" },
    options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
    ...overrides,
  } as LaneHookRequest;
}

describe("briefLiveFacts parity with composer", () => {
  it("keeps Brief on reported model and effort and only shows switch failures", () => {
    const binding = {
      gateway: "http://nexus",
      agentId: MEMBER.agentId!,
      sessionId: MEMBER.sessionId,
    };
    const modelStore = new NexusSessionModelState();
    const acpPayload = structuredClone(acpFixture);
    acpPayload.binding = {
      agentId: MEMBER.agentId!,
      runtimeId: MEMBER.sessionId,
      sessionId: MEMBER.sessionId,
    };
    modelStore.replaceCatalog(binding, acpPayload);

    const runtimeSnapshot = makeRuntimeSnapshot({
      modelReportOverrides: {
        responseReported: {
          status: "observed",
          capability: "supported",
          observation: {
            modelId: "m/a",
            providerId: "native",
            source: "acp",
            observedAt: 42,
          },
        },
      },
    });

    const profile = () =>
      createNexusSessionModelProfile({
        snapshot: modelStore.getSnapshot(binding),
        runtimeSnapshot,
        refreshCatalog: async () => modelStore.getSnapshot(binding),
        readSnapshot: () => modelStore.getSnapshot(binding),
        setDesired: vi.fn(),
        configureNative: vi.fn(),
      });

    // Live reported model + effort
    const composerProfile = profile();
    const briefModel = resolveBriefModelFact({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      modelSnapshot: modelStore.getSnapshot(binding),
      connected: true,
    });
    expect(composerProfile.activeModel?.provider).toBe("m/a");
    expect(composerProfile.activeModel?.reasoningEffort).toBe("low");
    expect(composerProfile.activeModelDescription).toContain("response");
    expect(composerProfile.activeModelDescription).toContain("Low");
    expect(briefModel.modelId).toBe("m/a");
    expect(briefModel.modelLabel).toBe("A");
    expect(briefModel.effortLabel).toBe("Low");
    expect(briefModel.sourceLabel).toBe("response");
    expect(briefModel.displayModel).toBe("A · response · Low");

    // Pending native switch
    const choice = modelStore.getSnapshot(binding).acpCatalog!.choices[1]!;
    const req = modelStore.beginNativeSwitch(binding, choice)!;
    const switchingProfile = profile();
    const switchingFact = resolveBriefModelFact({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      modelSnapshot: modelStore.getSnapshot(binding),
      connected: true,
    });
    expect(switchingProfile.presentation?.label).toBe("Changing to B");
    expect(switchingProfile.activeModel?.provider).toBe("m/a");
    expect(switchingFact.displayModel).toBe("A · response · Low");

    // Rejected native switch
    modelStore.settleNativeSwitch(binding, req.id, "rejected");
    const rejectedProfile = profile();
    const rejectedFact = resolveBriefModelFact({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      modelSnapshot: modelStore.getSnapshot(binding),
      connected: true,
    });
    expect(rejectedProfile.presentation?.label).toBe("A");
    expect(rejectedProfile.presentation?.catalogWarning).toBeUndefined();
    expect(rejectedFact).toEqual(briefModel);
    expect(modelStore.getSnapshot(binding).nativeSwitch?.status).toBe("rejected");

    const notSent = modelStore.beginNativeSwitch(binding, choice)!;
    modelStore.settleNativeSwitch(binding, notSent.id, "not-sent");
    const notSentFact = resolveBriefModelFact({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      modelSnapshot: modelStore.getSnapshot(binding),
      connected: true,
    });
    expect(profile().presentation?.label).toBe("A");
    expect(profile().presentation?.catalogWarning).toBeUndefined();
    expect(notSentFact).toEqual(briefModel);
    expect(modelStore.getSnapshot(binding).nativeSwitch?.status).toBe("not-sent");
  });

  it("matches composer headed model effort and configured-only fallback", () => {
    const binding = {
      gateway: "http://nexus",
      agentId: MEMBER.agentId!,
      sessionId: MEMBER.sessionId,
    };
    const modelStore = new NexusSessionModelState();
    const headedPayload = structuredClone(r8aFixture);
    headedPayload.binding = {
      agentId: MEMBER.agentId!,
      runtimeId: MEMBER.sessionId,
      sessionId: MEMBER.sessionId,
    };
    (headedPayload.reportedActive as Record<string, unknown>).effort = "high";
    modelStore.replaceCatalog(binding, headedPayload);

    const runtimeSnapshot = makeRuntimeSnapshot();
    const profile = createNexusSessionModelProfile({
      snapshot: modelStore.getSnapshot(binding),
      runtimeSnapshot,
      refreshCatalog: async () => modelStore.getSnapshot(binding),
      readSnapshot: () => modelStore.getSnapshot(binding),
      setDesired: vi.fn(),
      configureNative: vi.fn(),
    });
    const briefModel = resolveBriefModelFact({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      modelSnapshot: modelStore.getSnapshot(binding),
      connected: true,
    });

    expect(profile.activeModel?.provider).toBe("claude-opus-4-1");
    expect(profile.presentation?.title).toContain("Effort is High.");
    expect(briefModel.modelId).toBe("claude-opus-4-1");
    expect(briefModel.effortLabel).toBe("High");
    expect(briefModel.displayModel).toBe("claude-opus-4-1 · response · High");
  });

  it("projects exact context remaining % and provenance matching buildComposerTelemetry", () => {
    const runtimeSnapshot = makeRuntimeSnapshot();
    const composerTelemetry = buildComposerTelemetry(runtimeSnapshot, true);
    const briefContext = resolveBriefContextFact({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      connected: true,
    });
    const liveFacts = resolveBriefLiveFacts({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      connected: true,
    });

    expect(composerTelemetry.context.remainingPercent).toBe(75);
    expect(briefContext).toEqual({
      used: 250,
      max: 1000,
      remainingPercent: 75,
      provenance: "native",
    });
    expect(liveFacts.composerTelemetry).toEqual(composerTelemetry);
    expect(liveFacts.liveStatusRows.find((r) => r.label === "Context")?.value).toBe(
      "75% remaining · native · Live",
    );

    // Derived remainingPercent from usedPercent when remainingPercent is omitted
    const derivedRow = structuredClone(fixture);
    derivedRow.agentId = MEMBER.agentId!;
    derivedRow.runtimeId = MEMBER.sessionId;
    delete (derivedRow.modelReport.telemetry.context.observation as Record<string, unknown>)
      .remainingPercent;
    (derivedRow.modelReport.telemetry.context.observation as Record<string, unknown>)
      .usedPercent = { value: 30, provenance: "native" };
    const derivedSnap = makeRuntimeSnapshot({
      modelReportOverrides: derivedRow.modelReport,
    });
    const derivedComposer = buildComposerTelemetry(derivedSnap, true);
    const derivedBrief = resolveBriefLiveFacts({
      member: MEMBER,
      runtime: derivedSnap.runtime,
      runtimePhase: derivedSnap.phase,
      connected: true,
    });
    expect(derivedComposer.context.remainingPercent).toBe(70);
    expect(derivedBrief.context.remainingPercent).toBe(70);
    expect(derivedBrief.context.provenance).toBe("derived");
  });

  it("projects active compaction, waiting messages, queued count, waiting requests, and no-signal harness", () => {
    const streamStore = new NexusSessionStreamStore();
    const laneKey = "integrator-lane";
    streamStore.bindRuntimeSession(laneKey, MEMBER.sessionId);
    streamStore.apply({
      session: laneKey,
      runtimeSessionId: MEMBER.sessionId,
      op: "queue_snapshot",
      queueRevision: 1,
      queueSequence: 1,
      commands: [
        {
          commandId: "q-1",
          clientMessageId: "c-1",
          sessionId: MEMBER.sessionId,
          text: "queued prompt",
          state: "queued",
          createdAt: 100,
          revision: 1,
          sequence: 1,
        },
      ],
    });
    streamStore.apply({
      session: laneKey,
      runtimeSessionId: MEMBER.sessionId,
      op: "compaction_state",
      state: "active",
      compaction: {
        operationId: "cmp-1",
        phase: "started",
        source: "claude",
        trigger: "auto",
      },
    });

    const streamSnap = streamStore.getSnapshot(laneKey);
    const waitingCount = countWaitingMessagesDuringCompaction(streamSnap);
    expect(waitingCount).toBe(1);

    const facts = resolveBriefLiveFacts({
      member: MEMBER,
      runtime: makeRuntimeSnapshot().runtime,
      runtimePhase: "ready",
      connected: true,
      streamSnapshot: streamSnap,
      queueMessages: [
        {
          id: "q-1",
          commandId: "q-1",
          content: "queued prompt",
          timestamp: 100,
          state: "queued",
        },
      ],
      hookRequests: [makePermission()],
    });

    // Compaction takes hero priority over waiting request & currentWork
    expect(facts.liveActivity).toBe("Compacting context · auto · 1 message waiting");
    expect(facts.compactionLabel).toBe("Compacting context · auto");
    expect(facts.queueLabel).toBe("1 held");
    expect(facts.waitingRequestsLabel).toBe("1 pending request");

    // When compaction ends, waiting request takes priority over currentWork
    streamStore.apply({
      session: laneKey,
      runtimeSessionId: MEMBER.sessionId,
      op: "compaction_state",
      state: "completed",
      compaction: {
        operationId: "cmp-1",
        phase: "ended",
        source: "claude",
        trigger: "auto",
      },
    });
    const afterCompaction = resolveBriefLiveFacts({
      member: MEMBER,
      runtime: makeRuntimeSnapshot().runtime,
      runtimePhase: "ready",
      connected: true,
      streamSnapshot: streamStore.getSnapshot(laneKey),
      queueMessages: [
        {
          id: "q-1",
          commandId: "q-1",
          content: "queued prompt",
          timestamp: 100,
          state: "queued",
        },
      ],
      hookRequests: [
        makePermission({ requestId: "req-1" }),
        makePermission({ requestId: "req-2" }),
      ],
    });
    expect(afterCompaction.liveActivity).toBe("2 requests waiting on you");
    expect(afterCompaction.queueLabel).toBe("1 queued");
    expect(afterCompaction.waitingRequestsLabel).toBe("2 pending requests");

    // OpenCode no-signal harness
    const openCodeFacts = resolveBriefLiveFacts({
      member: { ...MEMBER, agent: "opencode", currentWork: null },
      runtime: {
        ...makeRuntimeSnapshot().runtime!,
        harness: "opencode",
      },
      runtimePhase: "ready",
      connected: true,
      streamSnapshot: { ...streamStore.getSnapshot(laneKey), turnActive: true },
    });
    expect(openCodeFacts.compactionLabel).toBe("Not reported by harness");
    expect(openCodeFacts.liveActivity).toBe("working");
  });

  it.each([
    "disconnected",
    "unavailable",
    "awaitingSnapshot",
    "stopped",
    "replaced",
    "observerClosed",
  ] as const)(
    "fails closed on %s matching composer telemetry and profile",
    (scenario) => {
      const binding = {
        gateway: "http://nexus",
        agentId: MEMBER.agentId!,
        sessionId: MEMBER.sessionId,
      };
      const modelStore = new NexusSessionModelState();
      const acpPayload = structuredClone(acpFixture);
      acpPayload.binding = {
        agentId: MEMBER.agentId!,
        runtimeId: MEMBER.sessionId,
        sessionId: MEMBER.sessionId,
      };
      modelStore.replaceCatalog(binding, acpPayload);

      let snapshot = makeRuntimeSnapshot({
        modelReportOverrides: {
          responseReported: {
            status: "observed",
            capability: "supported",
            observation: {
              modelId: "m/a",
              source: "acp",
              observedAt: 42,
            },
          },
        },
      });
      let connected = true;
      if (scenario === "disconnected") {
        connected = false;
        snapshot = { ...snapshot, phase: "disconnected" };
      } else if (scenario === "unavailable") {
        snapshot = { ...snapshot, phase: "unavailable" };
      } else if (scenario === "awaitingSnapshot") {
        snapshot = { ...snapshot, phase: "awaitingSnapshot" };
      } else if (scenario === "stopped") {
        snapshot.runtime!.active = false;
        snapshot.runtimes![0]!.active = false;
      } else if (scenario === "replaced") {
        snapshot = reduceRuntimeSnapshotState(snapshot, {
          gatewayUrl: "http://nexus",
          agentId: MEMBER.agentId!,
          connectionGeneration: 1,
          subscriptionId: "watch-1",
          kind: "frame",
          frame: {
            t: "runtime.snapshot",
            subscriptionId: "watch-1",
            agentId: MEMBER.agentId!,
            sequence: 2,
            runtimes: [{ ...snapshot.runtime!, runtimeId: "s_replaced" }],
          },
        });
      } else if (scenario === "observerClosed") {
        snapshot.runtime!.modelReport = parseRuntimeModelReport({
          ...snapshot.runtime!.modelReport!,
          observerActive: false,
        });
      }

      const composerTelemetry = buildComposerTelemetry(snapshot, connected);
      const composerProfile = createNexusSessionModelProfile({
        snapshot:
          scenario === "unavailable" || scenario === "awaitingSnapshot"
            ? EMPTY_SESSION_MODEL_SNAPSHOT
            : modelStore.getSnapshot(binding),
        runtimeSnapshot: snapshot,
        refreshCatalog: async () => modelStore.getSnapshot(binding),
        readSnapshot: () => modelStore.getSnapshot(binding),
        setDesired: vi.fn(),
      });

      const facts = resolveBriefLiveFacts({
        member: MEMBER,
        runtime: snapshot.runtime,
        runtimePhase: snapshot.phase,
        connected,
        modelSnapshot: modelStore.getSnapshot(binding),
        queueMessages: [
          {
            id: "q-1",
            commandId: "q-1",
            content: "queued",
            timestamp: 100,
            state: "queued",
          },
        ],
        hookRequests: [makePermission()],
      });

      // Context numbers must NEVER leak when disconnected/unavailable/awaitingSnapshot/stopped/replaced/observerClosed
      expect(composerTelemetry.context.remainingPercent).toBeUndefined();
      expect(facts.context).toEqual({});
      expect(facts.composerTelemetry).toEqual(composerTelemetry);

      if (scenario !== "observerClosed") {
        expect(composerProfile.activeModel).toBeNull();
        expect(facts.model.displayModel).toBeNull();
      } else {
        // Inactive observer retains historical label only, never live
        expect(facts.model.historical).toBe(true);
        expect(facts.model.displayModel).toContain("historical");
      }

      if (scenario === "disconnected" || scenario === "unavailable") {
        expect(facts.queueLabel).toBeNull();
        expect(facts.waitingRequestsLabel).toBeNull();
        expect(facts.liveActivity).toBeNull();
      }
    },
  );

  it("never fabricates a model from desired local picks when disconnected or missing", () => {
    const modelFact = resolveBriefModelFact({
      member: MEMBER,
      runtime: null,
      runtimePhase: "ready",
      modelSnapshot: {
        ...EMPTY_SESSION_MODEL_SNAPSHOT,
        desired: { catalogRevision: "rev-1", modelId: "phantom-model" },
      },
      connected: true,
    });
    expect(modelFact.displayModel).toBeNull();
    expect(modelFact.modelId).toBeNull();
  });

  it.each(["stopped", "readyAbsent", "awaitingSnapshot", "offline"] as const)(
    "vetoes cached compaction, queue, requests, and active turn on %s and recovers on fresh live evidence",
    (scenario) => {
      const streamStore = new NexusSessionStreamStore();
      const laneKey = "integrator-lane-r1";
      streamStore.bindRuntimeSession(laneKey, MEMBER.sessionId);
      streamStore.apply({
        session: laneKey,
        runtimeSessionId: MEMBER.sessionId,
        op: "queue_snapshot",
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          {
            commandId: "q-1",
            clientMessageId: "c-1",
            sessionId: MEMBER.sessionId,
            text: "queued prompt",
            state: "queued",
            createdAt: 100,
            revision: 1,
            sequence: 1,
          },
        ],
      });
      streamStore.apply({
        session: laneKey,
        runtimeSessionId: MEMBER.sessionId,
        op: "compaction_state",
        state: "active",
        compaction: {
          operationId: "cmp-1",
          phase: "started",
          source: "claude",
          trigger: "auto",
        },
      });
      const populatedStream = {
        ...streamStore.getSnapshot(laneKey),
        turnActive: true,
      };
      const queueMessages = [
        {
          id: "q-1",
          commandId: "q-1",
          content: "queued prompt",
          timestamp: 100,
          state: "queued" as const,
        },
      ];
      const hookRequests = [makePermission()];

      // Baseline live lane confirms populated activity/counts are active
      const liveRuntime = makeRuntimeSnapshot().runtime!;
      const baseline = resolveBriefLiveFacts({
        member: MEMBER,
        runtime: liveRuntime,
        runtimePhase: "ready",
        connected: true,
        streamSnapshot: populatedStream,
        queueMessages,
        hookRequests,
      });
      expect(baseline.liveAvailable).toBe(true);
      expect(baseline.compactionActive).toBe(true);
      expect(baseline.queueCount).toBe(1);
      expect(baseline.waitingRequestsCount).toBe(1);
      expect(baseline.turnActive).toBe(true);
      expect(baseline.liveActivity).toBe("Compacting context · auto · 1 message waiting");

      // Contradictory current-evidence transition must veto ALL live flags/counts/cues
      const nextMember =
        scenario === "offline" ? { ...MEMBER, presence: "offline" as const } : MEMBER;
      const nextRuntime =
        scenario === "stopped"
          ? { ...liveRuntime, active: false, presence: "offline" as const, stoppedAt: 2 }
          : scenario === "readyAbsent"
            ? null
            : liveRuntime;
      const nextPhase = scenario === "awaitingSnapshot" ? "awaitingSnapshot" : "ready";

      const vetoed = resolveBriefLiveFacts({
        member: nextMember,
        runtime: nextRuntime,
        runtimePhase: nextPhase,
        connected: true,
        streamSnapshot: populatedStream,
        queueMessages,
        hookRequests,
      });
      expect(vetoed.liveAvailable).toBe(false);
      expect(vetoed.compactionActive).toBe(false);
      expect(vetoed.compactionLabel).toBeNull();
      expect(vetoed.waitingMessagesCount).toBe(0);
      expect(vetoed.queueCount).toBe(0);
      expect(vetoed.queueAvailable).toBe(false);
      expect(vetoed.queueLabel).toBeNull();
      expect(vetoed.waitingRequestsCount).toBe(0);
      expect(vetoed.waitingRequestsLabel).toBeNull();
      expect(vetoed.turnActive).toBe(false);
      expect(vetoed.liveActivity).toBeNull();
      expect(vetoed.context).toEqual({});
      expect(vetoed.model.displayModel).toBeNull();
      expect(vetoed.liveStatusRows.find((r) => r.label === "Compaction")).toBeUndefined();
      expect(vetoed.liveStatusRows.find((r) => r.label === "Queue")).toBeUndefined();
      expect(vetoed.liveStatusRows.find((r) => r.label === "Waiting on you")).toBeUndefined();

      // Recovery on genuinely fresh live evidence restores live facts
      const recovered = resolveBriefLiveFacts({
        member: MEMBER,
        runtime: liveRuntime,
        runtimePhase: "ready",
        connected: true,
        streamSnapshot: populatedStream,
        queueMessages,
        hookRequests,
      });
      expect(recovered.liveAvailable).toBe(true);
      expect(recovered.compactionActive).toBe(true);
      expect(recovered.queueCount).toBe(1);
      expect(recovered.waitingRequestsCount).toBe(1);
      expect(recovered.turnActive).toBe(true);
      expect(recovered.liveActivity).toBe("Compacting context · auto · 1 message waiting");
    },
  );

  it("preserves legacy unsupported-watch fallback when runtimePhase is undefined and runtime is absent on an online lane", () => {
    const streamStore = new NexusSessionStreamStore();
    const laneKey = "integrator-lane-legacy";
    streamStore.bindRuntimeSession(laneKey, MEMBER.sessionId);
    streamStore.apply({
      session: laneKey,
      runtimeSessionId: MEMBER.sessionId,
      op: "compaction_state",
      state: "active",
      compaction: {
        operationId: "cmp-legacy",
        phase: "started",
        source: "claude",
        trigger: "manual",
      },
    });
    const streamSnapshot = { ...streamStore.getSnapshot(laneKey), turnActive: true };
    const facts = resolveBriefLiveFacts({
      member: MEMBER,
      runtime: null,
      runtimePhase: undefined,
      connected: true,
      streamSnapshot,
      queueMessages: [
        {
          id: "q-legacy",
          commandId: "q-legacy",
          content: "queued",
          timestamp: 100,
          state: "queued",
        },
      ],
      hookRequests: [makePermission()],
    });
    expect(facts.liveAvailable).toBe(true);
    expect(facts.compactionActive).toBe(true);
    expect(facts.queueCount).toBe(1);
    expect(facts.waitingRequestsCount).toBe(1);
    expect(facts.turnActive).toBe(true);
    expect(facts.liveActivity).toBe("Compacting context · manual");
  });

  it("prefers selected configured model over responseReported side-call fallback", () => {
    const runtimeSnapshot = makeRuntimeSnapshot({
      modelReportOverrides: {
        configured: {
          status: "observed",
          capability: "supported",
          observation: {
            modelId: "gemini-4-maintainer",
            source: "antigravity.statusline",
            observedAt: 100,
          },
        },
        responseReported: {
          status: "observed",
          capability: "supported",
          observation: {
            modelId: "gemini-4-hydrogen-low",
            source: "antigravity.transcript.planner",
            observedAt: 200,
          },
        },
      },
    });
    const fact = resolveBriefModelFact({
      member: MEMBER,
      runtime: runtimeSnapshot.runtime,
      runtimePhase: runtimeSnapshot.phase,
      connected: true,
    });
    expect(fact.modelId).toBe("gemini-4-maintainer");
    expect(fact.sourceLabel).toBe("configured");

    // Also verify catalog-reported configured model (e.g. live agy footer / claude statusLine)
    // beats a response-only runtime report.
    const binding = {
      gateway: "http://nexus",
      agentId: MEMBER.agentId!,
      sessionId: MEMBER.sessionId,
    };
    const modelStore = new NexusSessionModelState();
    const headedPayload = structuredClone(r8aFixture);
    headedPayload.binding = {
      agentId: MEMBER.agentId!,
      runtimeId: MEMBER.sessionId,
      sessionId: MEMBER.sessionId,
    };
    (headedPayload as Record<string, unknown>).reportedActive = {
      kind: "configured",
      modelId: "claude-opus-5-5",
      effort: "medium",
      source: "claude.statusline",
      observedAt: 50,
    };
    modelStore.replaceCatalog(binding, headedPayload);
    const responseOnlySnapshot = makeRuntimeSnapshot({
      modelReportOverrides: {
        configured: { status: "unknown", capability: "supported" },
        responseReported: {
          status: "observed",
          capability: "supported",
          observation: {
            modelId: "claude-haiku-4-5",
            source: "claude.transcript.assistant",
            observedAt: 250,
          },
        },
      },
    });
    const briefWithCatalog = resolveBriefModelFact({
      member: MEMBER,
      runtime: responseOnlySnapshot.runtime,
      runtimePhase: responseOnlySnapshot.phase,
      modelSnapshot: modelStore.getSnapshot(binding),
      connected: true,
    });
    expect(briefWithCatalog.modelId).toBe("claude-opus-5-5");
    expect(briefWithCatalog.sourceLabel).toBe("configured");
  });
});

// @vitest-environment jsdom
import { reportedLogin } from "../composerAccount";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CompactingStrip,
  findExactRuntimeForMember,
  isRuntimeCompactionLive,
} from "./CompactingStrip";
import {
  createRuntimeSnapshotState,
  reduceRuntimeSnapshotState,
} from "../runtimeSnapshotState";
import { CompactionTranscriptMarker } from "./CompactionTranscriptMarker";
import { makeRailSection } from "./RailSection";
import { buildLaneHeader } from "../laneHeader";
import { NexusSessionStreamStore, type NexusLaneCompactionState } from "../sessionStreamStore";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import type { NexusMember, NexusRuntime } from "../model";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("CompactingStrip (approved Mock-up B)", () => {
  it("renders active state with spinner, trigger, and waiting-messages badge", () => {
    const compaction: NexusLaneCompactionState = {
      active: {
        operationId: "cmp-1",
        phase: "started",
        source: "claude",
        trigger: "auto",
        startedAt: 1_700_000_000_000,
      },
      lastCompleted: null,
    };
    render(<CompactingStrip compaction={compaction} waitingCount={2} />);

    const strip = screen.getByTestId("nexus-compacting-strip");
    expect(strip.textContent).toContain("Compacting context");
    expect(strip.textContent).toContain("auto");
    expect(strip.getAttribute("title")).toBe("Compacting context · auto");

    const waitBadge = screen.getByTestId("nexus-compacting-waiting");
    expect(waitBadge.textContent).toContain("2");
    expect(waitBadge.getAttribute("title")).toBe(
      "2 messages waiting · sent when compaction ends",
    );
  });

  it("hides waiting badge when waitingCount is 0", () => {
    const compaction: NexusLaneCompactionState = {
      active: {
        operationId: "cmp-2",
        phase: "started",
        source: "agy",
        trigger: "manual",
      },
      lastCompleted: null,
    };
    render(<CompactingStrip compaction={compaction} waitingCount={0} />);
    expect(screen.queryByTestId("nexus-compacting-waiting")).toBeNull();
    expect(screen.getByTestId("nexus-compacting-strip").textContent).toContain("manual");
  });

  it("transitions to verified 'Context compacted' briefly (~1.8s), collapses, and unmounts", () => {
    vi.useFakeTimers();
    const active: NexusLaneCompactionState = {
      active: {
        operationId: "cmp-3",
        phase: "started",
        source: "claude",
        trigger: "auto",
      },
      lastCompleted: null,
    };
    const { rerender } = render(<CompactingStrip compaction={active} waitingCount={1} />);
    expect(screen.getByTestId("nexus-compacting-strip").textContent).toContain(
      "Compacting context",
    );

    const completed: NexusLaneCompactionState = {
      active: null,
      lastCompleted: {
        operationId: "cmp-3",
        phase: "ended",
        source: "claude",
        trigger: "auto",
        endedAt: 1_700_000_072_000,
        durationMs: 72_000,
      },
    };
    rerender(<CompactingStrip compaction={completed} waitingCount={0} />);

    const doneStrip = screen.getByTestId("nexus-compacting-strip");
    expect(doneStrip.textContent).toContain("Context compacted");
    expect(doneStrip.getAttribute("data-state")).toBe("done");
    expect(doneStrip.className).not.toContain("nx-compact-strip-out");

    act(() => {
      vi.advanceTimersByTime(1850);
    });
    expect(screen.getByTestId("nexus-compacting-strip").className).toContain(
      "nx-compact-strip-out",
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
  });

  it("unmounts quietly on fail-closed clear WITHOUT showing Context compacted", () => {
    const active: NexusLaneCompactionState = {
      active: { operationId: "cmp-4", phase: "started", source: "claude" },
      lastCompleted: null,
    };
    const { rerender } = render(<CompactingStrip compaction={active} waitingCount={0} />);
    expect(screen.getByTestId("nexus-compacting-strip")).toBeTruthy();

    rerender(
      <CompactingStrip
        compaction={{ active: null, lastCompleted: null }}
        waitingCount={0}
      />,
    );
    expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
    expect(screen.queryByText(/Context compacted/i)).toBeNull();
  });

  it("does NOT re-announce an expired Context compacted confirmation when remounted 60s later", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-27T14:32:00Z"));
    const store = new NexusSessionStreamStore();
    store.bindRuntimeSession("inspector", "s_inspector");
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-remount", phase: "started", source: "claude", trigger: "auto" },
    });
    store.apply({
      session: "inspector",
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "completed",
      compaction: {
        operationId: "cmp-remount",
        phase: "ended",
        source: "claude",
        trigger: "auto",
        durationMs: 12_000,
      },
    });

    const first = render(
      <CompactingStrip compaction={store.getSnapshot("inspector").compaction} waitingCount={0} />,
    );
    expect(screen.getByTestId("nexus-compacting-strip").textContent).toContain("Context compacted");
    first.unmount();

    // Advance 60 seconds and remount the pane with the same store snapshot
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    render(<CompactingStrip compaction={store.getSnapshot("inspector").compaction} waitingCount={0} />);
    expect(screen.queryByTestId("nexus-compacting-strip")).toBeNull();
    expect(screen.queryByText(/Context compacted/i)).toBeNull();
  });
});

describe("CompactionTranscriptMarker", () => {
  it("renders active left-aligned chip with spinner and trigger", () => {
    render(
      <CompactionTranscriptMarker
        role="system"
        content=""
        metadata={{
          source: "nexus-compaction",
          compaction: {
            operationId: "cmp-1",
            phase: "started",
            trigger: "auto",
          },
        }}
      />,
    );
    const chip = screen.getByTestId("nexus-compaction-marker");
    expect(chip.textContent).toContain("Compacting…");
    expect(chip.textContent).toContain("auto");
    expect(chip.getAttribute("data-state")).toBe("active");
  });

  it("renders the completed chip and tooltip without duration", () => {
    const endedAt = new Date(2026, 10, 27, 14, 32, 0).getTime();
    const { rerender } = render(
      <CompactionTranscriptMarker
        role="system"
        content=""
        metadata={{
          source: "nexus-compaction",
          compaction: {
            operationId: "cmp-1",
            phase: "ended",
            trigger: "auto",
            endedAt,
            durationMs: 72_000,
          },
        }}
      />,
    );
    const chip = screen.getByTestId("nexus-compaction-marker");
    expect(chip.textContent).toContain("Context compacted");
    expect(chip.textContent).toContain("auto");
    expect(chip.textContent).not.toContain("1m 12s");
    expect(chip.getAttribute("title")).toBe("Compacted automatically at 14:32");

    // Unknown fields omitted cleanly
    rerender(
      <CompactionTranscriptMarker
        role="system"
        content=""
        metadata={{
          source: "nexus-compaction",
          compaction: {
            operationId: "cmp-2",
            phase: "ended",
          },
        }}
      />,
    );
    const minimal = screen.getByTestId("nexus-compaction-marker");
    expect(minimal.textContent).toContain("Context compacted");
    expect(minimal.getAttribute("title")).toBe("Context compacted");
  });
});

describe("Left rail compaction badge and waiting count (Mock-up B)", () => {
  it("shows avatar spinner badge while keeping the harness mark, plus waiting count badge", () => {
    const stream = new NexusSessionStreamStore();
    const laneKey = "exact:inspector";
    stream.bindRuntimeSession(laneKey, "s_inspector");
    stream.apply({
      session: laneKey,
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-rail", phase: "started", source: "claude", trigger: "auto" },
    });
    stream.apply({
      session: laneKey,
      runtimeSessionId: "s_inspector",
      op: "queue_snapshot",
      queueRevision: 2,
      queueSequence: 2,
      commands: [
        { commandId: "q1", text: "msg 1", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
        { commandId: "q2", text: "msg 2", state: "queued", createdAt: 2, sequence: 2, revision: 2 },
      ],
    });

    const snapshot: NexusSnapshot = {
      status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100" },
      threads: [],
      members: [
        {
          agentId: "a_inspector",
          name: "inspector",
          sessionId: "s_inspector",
          agent: "claude",
          role: null,
          presence: "busy",
          currentWork: null,
        },
        {
          agentId: "a_implementer",
          name: "implementer",
          sessionId: "s_implementer",
          agent: "codex",
          role: null,
          presence: "online",
          currentWork: null,
        },
      ],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };

    const ui = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      sessionStream: stream,
      sessionLaneKey: (name: string) => (name === "inspector" ? laneKey : `exact:${name}`),
      ctx: {
        storage: { get: (_k: string, fb: unknown) => fb, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
    } as unknown as NexusUi;

    const Rail = makeRailSection(ui);
    render(<Rail />);

    const badges = screen.getAllByTestId("nexus-rail-compacting-badge");
    expect(badges).toHaveLength(1);
    expect(badges[0]?.parentElement?.querySelector('.nx-av-mark [data-harness="claude"]')).toBeTruthy();
    expect(badges[0]?.getAttribute("title")).toBe("Compacting context · auto");

    const waitBadge = screen.getByTestId("nexus-rail-waiting-badge");
    expect(waitBadge.textContent).toContain("2");
    expect(waitBadge.getAttribute("title")).toBe(
      "2 messages waiting · sent when compaction ends",
    );

    // Loss of queue authority hides cached rail waiting badge while keeping avatar spinner
    act(() => {
      stream.apply({
        session: laneKey,
        runtimeSessionId: "s_inspector",
        op: "queue_authority",
        available: false,
        phase: "refresh",
        error: "refresh failed",
      });
    });
    expect(screen.queryByTestId("nexus-rail-waiting-badge")).toBeNull();
    expect(screen.getAllByTestId("nexus-rail-compacting-badge")).toHaveLength(1);
  });

  it("vetoes rail compacting and waiting badges when exact runtime is stopped while roster remains online, and recovers on fresh live runtime", () => {
    const stream = new NexusSessionStreamStore();
    const laneKey = "exact:a_inspector:s_inspector";
    stream.bindRuntimeSession(laneKey, "s_inspector");
    stream.apply({
      session: laneKey,
      runtimeSessionId: "s_inspector",
      op: "compaction_state",
      state: "active",
      compaction: { operationId: "cmp-rail-1", phase: "started", source: "claude", trigger: "auto" },
    });
    stream.apply({
      session: laneKey,
      runtimeSessionId: "s_inspector",
      op: "queue_snapshot",
      queueRevision: 1,
      queueSequence: 1,
      commands: [
        { commandId: "q1", text: "msg 1", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
      ],
    });

    const baseSnapshot: NexusSnapshot = {
      status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100" },
      threads: [],
      members: [
        {
          agentId: "a_inspector",
          name: "inspector",
          sessionId: "s_inspector",
          agent: "claude",
          role: null,
          presence: "online",
          currentWork: null,
        },
      ],
      runtimes: [
        {
          agentId: "a_inspector",
          runtimeId: "s_inspector",
          active: true,
          presence: "online",
          harness: "claude",
        },
      ],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };
    let current = baseSnapshot;
    const listeners = new Set<() => void>();
    const ui = {
      store: {
        getSnapshot: () => current,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        refresh: vi.fn(),
      },
      sessionStream: stream,
      sessionLaneKey: (_name: string, auth?: { agentId: string; sessionId: string }) =>
        auth ? `exact:${auth.agentId}:${auth.sessionId}` : laneKey,
      ctx: {
        storage: { get: (_k: string, fb: unknown) => fb, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
    } as unknown as NexusUi;

    const Rail = makeRailSection(ui);
    render(<Rail />);
    expect(screen.getAllByTestId("nexus-rail-compacting-badge")).toHaveLength(1);
    expect(screen.getAllByTestId("nexus-rail-waiting-badge")).toHaveLength(1);

    // Contradictory stopped canonical runtime vetoes rail badges even with online roster retained.
    act(() => {
      current = {
        ...baseSnapshot,
        runtimes: [
          {
            agentId: "a_other",
            runtimeId: "s_other",
            active: true,
            presence: "online",
            harness: "claude",
          },
          {
            agentId: "a_inspector",
            runtimeId: "s_inspector",
            active: false,
            presence: "offline",
            stoppedAt: 2,
            harness: "claude",
          },
        ],
      };
      for (const fn of listeners) fn();
    });
    expect(screen.queryByTestId("nexus-rail-compacting-badge")).toBeNull();
    expect(screen.queryByTestId("nexus-rail-waiting-badge")).toBeNull();

    // Recovery requires fresh current evidence (active live runtime + fresh live episode).
    act(() => {
      stream.clearCompaction(laneKey);
      current = {
        ...baseSnapshot,
        runtimes: [
          {
            agentId: "a_inspector",
            runtimeId: "s_inspector",
            active: true,
            presence: "online",
            harness: "claude",
          },
        ],
      };
      for (const fn of listeners) fn();
    });
    expect(screen.queryByTestId("nexus-rail-compacting-badge")).toBeNull();

    act(() => {
      stream.apply({
        session: laneKey,
        runtimeSessionId: "s_inspector",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-rail-2", phase: "started", source: "claude", trigger: "manual" },
      });
    });
    expect(screen.getAllByTestId("nexus-rail-compacting-badge")).toHaveLength(1);
    expect(screen.getAllByTestId("nexus-rail-waiting-badge")).toHaveLength(1);
  });
});

describe("isRuntimeCompactionLive & findExactRuntimeForMember", () => {
  it("fails closed on stopped, absent, or non-ready runtime evidence and enforces strict ID matching", () => {
    expect(
      isRuntimeCompactionLive({
        connected: true,
        memberPresence: "online",
        runtime: { active: false, presence: "offline", stoppedAt: 2 },
      }),
    ).toBe(false);
    expect(
      isRuntimeCompactionLive({
        connected: true,
        memberPresence: "online",
        runtime: { active: true, presence: "online", stoppedAt: 2 },
      }),
    ).toBe(false);
    expect(
      isRuntimeCompactionLive({
        connected: true,
        memberPresence: "online",
        runtime: { active: true, presence: "offline" },
      }),
    ).toBe(false);
    for (const phase of ["unavailable", "disconnected", "awaitingSnapshot"] as const) {
      expect(
        isRuntimeCompactionLive({
          connected: true,
          memberPresence: "online",
          runtime: { active: true, presence: "online" },
          runtimePhase: phase,
        }),
      ).toBe(false);
    }
    expect(
      isRuntimeCompactionLive({
        connected: true,
        memberPresence: "online",
        runtime: null,
        runtimePhase: "ready",
      }),
    ).toBe(false);
    expect(
      isRuntimeCompactionLive({
        connected: true,
        memberPresence: "online",
        runtime: { active: true, presence: "online" },
        runtimePhase: "ready",
      }),
    ).toBe(true);

    const matched = findExactRuntimeForMember(
      [
        { agentId: "a2", runtimeId: "s2", name: "inspector", active: false, presence: "offline", harness: "claude" },
        { agentId: "a1", runtimeId: "s1", active: true, presence: "online", harness: "claude" },
      ],
      { agentId: "a1", sessionId: "s1", name: "inspector" },
    );
    expect(matched?.agentId).toBe("a1");
    expect(
      findExactRuntimeForMember(
        [{ agentId: "a2", runtimeId: "s2", name: "inspector", active: true, presence: "online", harness: "claude" }],
        { agentId: "a1", sessionId: "s1", name: "inspector" },
      ),
    ).toBeNull();

    // Locality isolation: never match a local runtime for a remote peer or a peer runtime for a local member.
    const localRuntime: NexusRuntime = {
      agentId: "a1",
      runtimeId: "s1",
      active: true,
      presence: "online",
      harness: "claude",
    };
    const peerRuntime: NexusRuntime = {
      agentId: "a1",
      runtimeId: "s1",
      active: true,
      presence: "online",
      harness: "codex",
      remote: true,
      node: "box2",
    };
    expect(
      findExactRuntimeForMember([localRuntime], {
        agentId: "a1",
        sessionId: "s1",
        name: "sender@box2",
        remote: true,
        node: "box2",
      }),
    ).toBeNull();
    expect(
      findExactRuntimeForMember([peerRuntime], {
        agentId: "a1",
        sessionId: "s1",
        name: "sender",
      }),
    ).toBeNull();
    expect(
      findExactRuntimeForMember([localRuntime, peerRuntime], {
        agentId: "a1",
        sessionId: "s1",
        name: "sender@box2",
        remote: true,
        node: "box2",
      }),
    ).toBe(peerRuntime);
  });

  it("never gives a peer session the login of a local one with the same ids", () => {
    const ids = { agentId: "a1", runtimeId: "s1", active: true, presence: "online", harness: "claude" } as const;
    const local: NexusRuntime = { ...ids, accountLoginHandle: "local@example.org" };
    const peer: NexusRuntime = { ...ids, remote: true, node: "box2", accountLoginHandle: "peer@example.org" };
    const session = { remote: true, node: "box2" };
    const login = (runtimes: NexusRuntime[]) =>
      // The watch knows only the ids, so it can answer with the local session.
      reportedLogin(session, local, findExactRuntimeForMember(runtimes, { agentId: "a1", sessionId: "s1", name: "sender@box2", ...session }));
    expect(login([local, peer])).toBe("peer@example.org");
    expect(login([local])).toBeNull();
    expect(login([local, { ...peer, accountLoginHandle: null }])).toBeNull();
    expect(login([local, { ...peer, node: "box3" }])).toBeNull();
    expect(login([local, { ...peer, active: false }])).toBeNull();
    expect(login([local, { ...peer, presence: "offline" }])).toBeNull();
    // Remote, but which machine is not known.
    expect(reportedLogin({ remote: true }, local, peer)).toBeNull();
    expect(reportedLogin({ remote: false }, local, null)).toBe("local@example.org");
  });
});

describe("Lane header: Antigravity label and no-signal harness indicator", () => {
  const baseMember = (over: Partial<NexusMember> = {}): NexusMember => ({
    agentId: "a_1",
    name: "relayer",
    sessionId: "s_1",
    agent: "opencode",
    role: null,
    presence: "busy",
    currentWork: null,
    ...over,
  });
  const baseRuntime = (over: Partial<NexusRuntime> = {}): NexusRuntime => ({
    agentId: "a_1",
    runtimeId: "s_1",
    presence: "online",
    harness: "opencode",
    transport: "acp",
    cwd: "/tmp",
    ...over,
  });

  it("maps agy to Antigravity and keeps header state pill as 'working'", () => {
    const decl = buildLaneHeader({
      member: baseMember({ name: "maintainer", agent: "agy" }),
      runtime: baseRuntime({ harness: "agy", transport: "pty" }),
      turnActive: true,
      workingSince: 0,
      now: 180_000,
      face: "chat",
      setFace: vi.fn(),
      onInterrupt: vi.fn(),
      avatarSeed: "maintainer",
    });
    const harness = decl.items.find((i) => i.id === "harness");
    expect(harness?.label).toContain("Antigravity");
    const state = decl.items.find((i) => i.id === "state");
    expect(state?.label).toBe("working");
    expect(decl.items.find((i) => i.id === "compaction-unsupported")).toBeUndefined();
  });

  it.each([
    ["opencode", "OpenCode does not report compaction"],
    ["hermes", "Hermes does not report compaction"],
    ["pi", "Pi does not report compaction"],
  ] as const)("keeps the no-signal telemetry icon one step away in ⋯ (v23 A-001) for %s", (agent, expectedLabel) => {
    const decl = buildLaneHeader({
      member: baseMember({ name: "relayer", agent }),
      runtime: baseRuntime({ harness: agent }),
      turnActive: true,
      workingSince: 0,
      now: 60_000,
      face: "chat",
      setFace: vi.fn(),
      onInterrupt: vi.fn(),
      avatarSeed: "relayer",
    });
    const indicator = decl.items.find((i) => i.id === "compaction-unsupported");
    expect(indicator).toBeTruthy();
    expect(indicator?.display).toBe("icon");
    expect(indicator?.fold).toBe("always");
    expect(indicator?.label).toBe(expectedLabel);
  });

  it.each(["claude", "codex", "agy"] as const)(
    "omits no-signal telemetry icon for compaction-reporting harness %s",
    (agent) => {
      const decl = buildLaneHeader({
        member: baseMember({ name: "relayer", agent }),
        runtime: baseRuntime({ harness: agent }),
        turnActive: true,
        workingSince: 0,
        now: 60_000,
        face: "chat",
        setFace: vi.fn(),
        onInterrupt: vi.fn(),
        avatarSeed: "relayer",
      });
      expect(decl.items.find((i) => i.id === "compaction-unsupported")).toBeUndefined();
    },
  );
});

describe("isRuntimeCompactionLive recovery invalidation without manual clear", () => {
  it.each(["unavailable", "stopped", "ready-absent", "disconnected"] as const)(
    "keeps old-op vetoed across ready -> %s -> ready(same live runtime) until a fresh start arrives",
    (outage) => {
      const stream = new NexusSessionStreamStore();
      const laneKey = "exact:a_integrator:s_integrator";
      stream.bindRuntimeSession(laneKey, "s_integrator");
      const binding = { gatewayUrl: "http://nexus", agentId: "a_integrator", runtimeId: "s_integrator" };
      const liveRow = {
        agentId: "a_integrator",
        runtimeId: "s_integrator",
        harness: "claude",
        active: true,
        presence: "online",
        startedAt: 1,
      };

      // 1. Initial ready runtime + cached old-op start
      let snap = reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding), {
        ...binding,
        kind: "connecting",
        connectionGeneration: 1,
        subscriptionId: "s1",
      });
      snap = reduceRuntimeSnapshotState(snap, {
        ...binding,
        kind: "frame",
        connectionGeneration: 1,
        subscriptionId: "s1",
        frame: { t: "runtime.snapshot", subscriptionId: "s1", agentId: "a_integrator", sequence: 1, runtimes: [liveRow] },
      });
      stream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "old-op", phase: "started", source: "claude", trigger: "auto" },
      });

      const check = () =>
        isRuntimeCompactionLive({
          gatewayOffline: false,
          connected: true,
          memberPresence: "online",
          runtime: snap.runtime ?? null,
          runtimePhase: snap.phase,
          runtimeInvalidatedEpoch: snap.compactionInvalidatedEpoch,
          activeEpisode: stream.getSnapshot(laneKey).compaction.active,
        });

      expect(check()).toBe(true);

      // 2. Positive outage / contradiction transition (NO manual clearCompaction!)
      if (outage === "unavailable") {
        snap = reduceRuntimeSnapshotState(snap, {
          ...binding,
          kind: "frame",
          connectionGeneration: 1,
          subscriptionId: "s1",
          frame: { t: "runtime.unavailable", subscriptionId: "s1", agentId: "a_integrator", sequence: 2, reason: "unavailable" },
        });
      } else if (outage === "stopped") {
        snap = reduceRuntimeSnapshotState(snap, {
          ...binding,
          kind: "frame",
          connectionGeneration: 1,
          subscriptionId: "s1",
          frame: {
            t: "runtime.snapshot",
            subscriptionId: "s1",
            agentId: "a_integrator",
            sequence: 2,
            runtimes: [{ ...liveRow, active: false, presence: "offline", stoppedAt: 2 }],
          },
        });
      } else if (outage === "ready-absent") {
        snap = reduceRuntimeSnapshotState(snap, {
          ...binding,
          kind: "frame",
          connectionGeneration: 1,
          subscriptionId: "s1",
          frame: { t: "runtime.snapshot", subscriptionId: "s1", agentId: "a_integrator", sequence: 2, runtimes: [] },
        });
      } else {
        snap = reduceRuntimeSnapshotState(snap, {
          ...binding,
          kind: "disconnected",
          connectionGeneration: 1,
          subscriptionId: "s1",
        });
      }
      expect(check()).toBe(false);

      // 3. Recovery to ready(same live runtime) WITHOUT any new compaction start -> old-op MUST remain vetoed!
      if (outage === "disconnected") {
        snap = reduceRuntimeSnapshotState(snap, {
          ...binding,
          kind: "connecting",
          connectionGeneration: 2,
          subscriptionId: "s2",
        });
        expect(check()).toBe(false);
        snap = reduceRuntimeSnapshotState(snap, {
          ...binding,
          kind: "frame",
          connectionGeneration: 2,
          subscriptionId: "s2",
          frame: { t: "runtime.snapshot", subscriptionId: "s2", agentId: "a_integrator", sequence: 1, runtimes: [liveRow] },
        });
      } else {
        snap = reduceRuntimeSnapshotState(snap, {
          ...binding,
          kind: "frame",
          connectionGeneration: 1,
          subscriptionId: "s1",
          frame: { t: "runtime.snapshot", subscriptionId: "s1", agentId: "a_integrator", sequence: 3, runtimes: [liveRow] },
        });
      }
      expect(snap.phase).toBe("ready");
      expect(check()).toBe(false);

      // 4. Fresh compaction start event on the recovered live runtime displays normally.
      stream.apply({
        session: laneKey,
        runtimeSessionId: "s_integrator",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "fresh-op", phase: "started", source: "claude", trigger: "manual" },
      });
      expect(check()).toBe(true);
    },
  );
});

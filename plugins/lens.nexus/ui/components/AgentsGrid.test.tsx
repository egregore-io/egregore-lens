// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentsGrid } from "./AgentsGrid";
import { NexusSessionStreamStore } from "../sessionStreamStore";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";

afterEach(cleanup);

function makeGridHarness() {
  const stream = new NexusSessionStreamStore();
  let snapshot: NexusSnapshot = {
    status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100" },
    threads: [],
    members: [
      {
        agentId: "a_paul",
        name: "paul",
        sessionId: "s_paul",
        agent: "claude",
        role: null,
        presence: "busy",
        currentWork: "working",
      },
      {
        agentId: "a_bob",
        name: "bob",
        sessionId: "s_bob",
        agent: "codex",
        role: null,
        presence: "offline",
        currentWork: null,
      },
    ],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
  const listeners = new Set<() => void>();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      refresh: vi.fn(),
    },
    sessionStream: stream,
    sessionLaneKey: (name: string, authority?: { agentId: string; sessionId: string }) =>
      authority ? `exact:${authority.agentId}:${authority.sessionId}` : `name:${name}`,
    openAgentSession: vi.fn(),
  } as unknown as NexusUi;
  const setSnapshot = (next: NexusSnapshot) => {
    snapshot = next;
    for (const fn of listeners) fn();
  };
  return { ui, stream, snapshot, setSnapshot };
}

describe("AgentsGrid live compaction badge", () => {
  it("renders compacting badge with spinner and waiting count on online card, and clears offline", () => {
    const { ui, stream, snapshot, setSnapshot } = makeGridHarness();
    const paulLane = "exact:a_paul:s_paul";
    const bobLane = "exact:a_bob:s_bob";
    stream.bindRuntimeSession(paulLane, "s_paul");
    stream.bindRuntimeSession(bobLane, "s_bob");

    render(<AgentsGrid ui={ui} />);
    expect(screen.queryByTestId("nexus-agent-card-compacting")).toBeNull();

    act(() => {
      stream.apply({
        session: paulLane,
        runtimeSessionId: "s_paul",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-grid", phase: "started", source: "claude", trigger: "auto" },
      });
      // Offline member must never render a live compacting badge.
      stream.apply({
        session: bobLane,
        runtimeSessionId: "s_bob",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-bob", phase: "started", source: "codex", trigger: "manual" },
      });
      stream.apply({
        session: paulLane,
        runtimeSessionId: "s_paul",
        op: "queue_snapshot",
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          { commandId: "q1", text: "msg 1", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
          { commandId: "q2", text: "msg 2", state: "claimed", createdAt: 2, sequence: 2, revision: 2 },
        ],
      });
    });

    const badges = screen.getAllByTestId("nexus-agent-card-compacting");
    expect(badges).toHaveLength(1);
    expect(badges[0]?.getAttribute("title")).toBe("Compacting context · auto");
    expect(badges[0]?.textContent).toContain("Compacting");
    expect(badges[0]?.querySelector(".nx-compact-spin")).toBeTruthy();

    const waiting = screen.getByTestId("nexus-agent-card-compacting-waiting");
    expect(waiting.textContent).toContain("2");
    expect(waiting.getAttribute("title")).toBe("2 messages waiting · sent when compaction ends");

    // Non-live presence hides the badge immediately.
    act(() => {
      setSnapshot({
        ...snapshot,
        members: snapshot.members.map((m) =>
          m.name === "paul" ? { ...m, presence: "offline" } : m,
        ),
      });
    });
    expect(screen.queryByTestId("nexus-agent-card-compacting")).toBeNull();

    // Restore online, then gatewayOffline clears immediately.
    act(() => setSnapshot(snapshot));
    expect(screen.getAllByTestId("nexus-agent-card-compacting")).toHaveLength(1);
    act(() => setSnapshot({ ...snapshot, gatewayOffline: true }));
    expect(screen.queryByTestId("nexus-agent-card-compacting")).toBeNull();
  });

  it("vetoes live badge and waiting count when exact runtime is stopped despite online roster, ignores foreign runtimes, and recovers on fresh live evidence", () => {
    const { ui, stream, snapshot, setSnapshot } = makeGridHarness();
    const paulLane = "exact:a_paul:s_paul";
    stream.bindRuntimeSession(paulLane, "s_paul");

    render(<AgentsGrid ui={ui} />);
    act(() => {
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_paul",
            runtimeId: "s_paul",
            active: true,
            presence: "online",
            harness: "claude",
            transport: "pty",
          },
        ],
      });
      stream.apply({
        session: paulLane,
        runtimeSessionId: "s_paul",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-grid-1", phase: "started", source: "claude", trigger: "auto" },
      });
      stream.apply({
        session: paulLane,
        runtimeSessionId: "s_paul",
        op: "queue_snapshot",
        queueRevision: 1,
        queueSequence: 1,
        commands: [
          { commandId: "q1", text: "msg 1", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
        ],
      });
    });
    expect(screen.getAllByTestId("nexus-agent-card-compacting")).toHaveLength(1);
    expect(screen.getByTestId("nexus-agent-card-compacting-waiting").textContent).toContain("1");

    // Foreign stopped runtime (even with matching display name) must not veto paul's exact lane.
    act(() => {
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_other",
            runtimeId: "s_other",
            name: "paul",
            active: false,
            presence: "offline",
            stoppedAt: 2,
            harness: "claude",
          },
          {
            agentId: "a_paul",
            runtimeId: "s_paul",
            active: true,
            presence: "online",
            harness: "claude",
            transport: "pty",
          },
        ],
      });
    });
    expect(screen.getAllByTestId("nexus-agent-card-compacting")).toHaveLength(1);

    // Contradictory stopped canonical runtime for (a_paul, s_paul) vetoes badge & waiting count.
    act(() => {
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_paul",
            runtimeId: "s_paul",
            active: false,
            presence: "offline",
            stoppedAt: 2,
            harness: "claude",
          },
        ],
      });
    });
    expect(screen.queryByTestId("nexus-agent-card-compacting")).toBeNull();
    expect(screen.queryByTestId("nexus-agent-card-compacting-waiting")).toBeNull();

    // Recovery requires fresh current evidence; cleared/stopped state never revives stale start.
    act(() => {
      stream.clearCompaction(paulLane);
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_paul",
            runtimeId: "s_paul",
            active: true,
            presence: "online",
            harness: "claude",
          },
        ],
      });
    });
    expect(screen.queryByTestId("nexus-agent-card-compacting")).toBeNull();

    act(() => {
      stream.apply({
        session: paulLane,
        runtimeSessionId: "s_paul",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-grid-2", phase: "started", source: "claude", trigger: "manual" },
      });
    });
    expect(screen.getAllByTestId("nexus-agent-card-compacting")).toHaveLength(1);
    expect(screen.getByTestId("nexus-agent-card-compacting").getAttribute("title")).toBe(
      "Compacting context · manual",
    );
  });
});

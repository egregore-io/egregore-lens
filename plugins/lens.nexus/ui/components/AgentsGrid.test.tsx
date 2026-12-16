// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentsGrid } from "./AgentsGrid";
import { NexusSessionStreamStore } from "../sessionStreamStore";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import {
  resetJobRolesStoreForTest,
  updateJobRole,
} from "@/stores/workbench/appChrome/jobRolesSettings";

beforeEach(() => {
  window.localStorage.clear();
  resetJobRolesStoreForTest();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  resetJobRolesStoreForTest();
});

function makeGridHarness() {
  const stream = new NexusSessionStreamStore();
  let snapshot: NexusSnapshot = {
    status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100" },
    threads: [],
    members: [
      {
        agentId: "a_prism",
        name: "prism",
        sessionId: "s_prism",
        agent: "claude",
        role: null,
        presence: "busy",
        currentWork: "working",
      },
      {
        agentId: "a_bravo",
        name: "bravo",
        sessionId: "s_bravo",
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

it("keeps harnesses searchable and named when displayed as icons", () => {
  const { ui } = makeGridHarness();
  render(<AgentsGrid ui={ui} />);
  const search = screen.getByRole("searchbox", { name: "Search agents, roles or harnesses" });
  expect(screen.getByRole("img", { name: "Claude Code" }).getAttribute("title")).toBe("Claude Code");
  fireEvent.change(search, { target: { value: " CODEX " } });
  expect(screen.getByText("bravo")).toBeTruthy();
  expect(screen.queryByText("prism")).toBeNull();
  expect(screen.getByRole("img", { name: "Codex" })).toBeTruthy();
  fireEvent.change(search, { target: { value: "unknown harness" } });
  expect(screen.getByRole("status").textContent).toBe("No matching agents.");
  fireEvent.change(search, { target: { value: "" } });
  expect(screen.getByText("prism")).toBeTruthy();
});

describe("AgentsGrid live compaction badge", () => {
  it("renders compacting badge with spinner and waiting count on online card, and clears offline", () => {
    const { ui, stream, snapshot, setSnapshot } = makeGridHarness();
    const exactLane = "exact:a_prism:s_prism";
    const offlineLane = "exact:a_bravo:s_bravo";
    stream.bindRuntimeSession(exactLane, "s_prism");
    stream.bindRuntimeSession(offlineLane, "s_bravo");

    render(<AgentsGrid ui={ui} />);
    expect(screen.queryByTestId("nexus-agent-card-compacting")).toBeNull();

    act(() => {
      stream.apply({
        session: exactLane,
        runtimeSessionId: "s_prism",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-grid", phase: "started", source: "claude", trigger: "auto" },
      });
      // Offline member must never render a live compacting badge.
      stream.apply({
        session: offlineLane,
        runtimeSessionId: "s_bravo",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-bravo", phase: "started", source: "codex", trigger: "manual" },
      });
      stream.apply({
        session: exactLane,
        runtimeSessionId: "s_prism",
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
          m.name === "prism" ? { ...m, presence: "offline" } : m,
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
    const exactLane = "exact:a_prism:s_prism";
    stream.bindRuntimeSession(exactLane, "s_prism");

    render(<AgentsGrid ui={ui} />);
    act(() => {
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_prism",
            runtimeId: "s_prism",
            active: true,
            presence: "online",
            harness: "claude",
            transport: "pty",
          },
        ],
      });
      stream.apply({
        session: exactLane,
        runtimeSessionId: "s_prism",
        op: "compaction_state",
        state: "active",
        compaction: { operationId: "cmp-grid-1", phase: "started", source: "claude", trigger: "auto" },
      });
      stream.apply({
        session: exactLane,
        runtimeSessionId: "s_prism",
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

    // Foreign stopped runtime (even with matching display name) must not veto prism's exact lane.
    act(() => {
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_other",
            runtimeId: "s_other",
            name: "prism",
            active: false,
            presence: "offline",
            stoppedAt: 2,
            harness: "claude",
          },
          {
            agentId: "a_prism",
            runtimeId: "s_prism",
            active: true,
            presence: "online",
            harness: "claude",
            transport: "pty",
          },
        ],
      });
    });
    expect(screen.getAllByTestId("nexus-agent-card-compacting")).toHaveLength(1);

    // Contradictory stopped canonical runtime for (a_prism, s_prism) vetoes badge & waiting count.
    act(() => {
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_prism",
            runtimeId: "s_prism",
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
      stream.clearCompaction(exactLane);
      setSnapshot({
        ...snapshot,
        runtimes: [
          {
            agentId: "a_prism",
            runtimeId: "s_prism",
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
        session: exactLane,
        runtimeSessionId: "s_prism",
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

  it("renders resolved jobRole in quiet secondary metadata line (zero header pill) and live-updates on Settings rename", () => {
    const { ui, snapshot, setSnapshot } = makeGridHarness();
    act(() => {
      setSnapshot({
        ...snapshot,
        members: [
          { ...snapshot.members[0]!, role: "legacy-pill", jobRole: "builder-ui" },
          { ...snapshot.members[1]!, role: null, jobRole: null },
        ],
      });
    });

    const { container } = render(<AgentsGrid ui={ui} />);
    const heads = container.querySelectorAll(".nx-agent-head");
    expect(heads[0]?.querySelector(".nx-lane-tag")).toBeNull();
    expect(heads[1]?.querySelector(".nx-lane-tag")).toBeNull();

    const builderRoleMeta = screen.getByTestId("nexus-agent-card-job-role-prism");
    expect(builderRoleMeta.textContent).toContain("Builder UI");
    expect(screen.queryByTestId("nexus-agent-card-job-role-bravo")).toBeNull();

    act(() => {
      updateJobRole("builder-ui", { label: "Frontend Craft" });
    });
    expect(screen.getByTestId("nexus-agent-card-job-role-prism").textContent).toContain(
      "Frontend Craft",
    );
  });
});

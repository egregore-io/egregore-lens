// @vitest-environment jsdom
// Rail agent lists show a details-only hover peek (never the mention
// chat peek) and expose 'Open agent session in main' / 'Open agent session in
// rail' in the right-click context menu on both the Nexus rail and the
// project rail.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { NexusSessionStreamStore } from "../sessionStreamStore";
import { makeRailSection } from "./RailSection";
import { AgentDetailsPeek } from "./AgentDetailsPeek";
import {
  NEXUS_AGENT_LINK_KIND,
  ProjectNexusIntegrationView,
  type ProjectNexusUi,
} from "../ProjectNexusIntegration";
import type { ProjectIntegrationRuntimeLink } from "../plugin-api";
import telemetryFixture from "../../tests/fixtures/runtime.telemetry.json";
import {
  resetJobRolesStoreForTest,
  updateJobRole,
} from "@/stores/workbench/appChrome/jobRolesSettings";

const GATEWAY = "http://127.0.0.1:4100";

beforeEach(() => {
  window.localStorage.clear();
  resetJobRolesStoreForTest();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  resetJobRolesStoreForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeSnapshot(now = Date.now()): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY },
    threads: [],
    members: [
      {
        agentId: "a_reviewer",
        name: "reviewer",
        sessionId: "s_reviewer0001",
        agent: "claude",
        role: "design",
        project: "egregore-lens",
        presence: "busy",
        currentWork: "Polishing T-638 details peek",
      },
    ],
    runtimes: [
      {
        agentId: "a_reviewer",
        runtimeId: "s_reviewer0001",
        active: true,
        harness: "claude",
        presence: "busy",
        model: "claude-opus-4-6",
        cwd: "/home/principal/Projects/egregore-lens",
        lastHeartbeat: now - 120_000,
        subagents: [
          { id: "sub-1", who: "researcher", task: "Inspect rail", startedAt: now - 12_000, live: true },
          { id: "sub-2", who: "verifier", task: "Check tests", startedAt: now - 5_000, live: true },
        ],
      },
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
  };
}

describe("rail agent details-only hover peek & context menu", () => {
  it("shows a details-only hover peek (not mention chat peek) in Nexus rail and closes it on context menu", async () => {
    vi.useFakeTimers();
    const snapshot = makeSnapshot(Date.now());
    const openAgentSession = vi.fn();
    const openAgentSessionInRail = vi.fn();
    const ui = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession,
      openAgentSessionInRail,
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;

    const Rail = makeRailSection(ui);
    render(<Rail />);

    const row = screen.getByRole("button", { name: /reviewer/i });
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    // agent preview: name, role · project, status, the session row and
    // the question/footer actions. No model, subagent or usage rows.
    const peek = screen.getByTestId("nexus-agent-details-peek");
    expect(peek.textContent).toContain("reviewer");
    expect(peek.textContent).toContain("design · egregore-lens");
    expect(peek.textContent).toContain("Claude Code");
    expect(peek.textContent).toContain("Working");
    expect(peek.textContent).toContain("Updated 2 min ago");
    expect(peek.textContent).toContain("Polishing T-638 details peek");
    expect(peek.textContent).not.toContain("claude-opus-4-6");
    expect(peek.textContent).not.toContain("2 running");
    for (const name of ["Actions", "View profile", "Message"]) {
      expect(within(peek).getByRole("button", { name: new RegExp(name) })).toBeTruthy();
    }
    fireEvent.click(within(peek).getByRole("button", { name: /Message/ }));
    expect(openAgentSession).toHaveBeenCalledTimes(1);
    openAgentSession.mockClear();

    // Strictly details-only: NO mention chat peek, NO message composer.
    expect(document.querySelector(".lens-agent-peek")).toBeNull();
    expect(document.querySelector("textarea")).toBeNull();

    // Right-clicking closes the hover peek and exposes Open in main + Open in rail.
    vi.useRealTimers();
    fireEvent.contextMenu(row);
    expect(screen.queryByTestId("nexus-agent-details-peek")).toBeNull();

    const openMain = await screen.findByRole("menuitem", { name: "Open agent session in main" });
    const openRail = screen.getByRole("menuitem", { name: "Open agent session in rail" });
    expect(openMain).toBeTruthy();
    expect(openRail).toBeTruthy();

    fireEvent.click(openMain);
    expect(openAgentSession).toHaveBeenCalledWith("reviewer", {
      agentId: "a_reviewer",
      sessionId: "s_reviewer0001",
      gatewayUrl: GATEWAY,
    });

    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open agent session in rail" }));
    expect(openAgentSessionInRail).toHaveBeenCalledWith("reviewer", {
      agentId: "a_reviewer",
      sessionId: "s_reviewer0001",
      gatewayUrl: GATEWAY,
    });
  });

  it("shows the same details-only hover peek and open-in-main/rail actions on left-rail project agents", async () => {
    vi.useFakeTimers();
    const snapshot = makeSnapshot(Date.now());
    const openAgentSession = vi.fn();
    const openAgentSessionInRail = vi.fn();
    const ui: ProjectNexusUi = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(async () => undefined),
      },
      conversationRows: async () => [],
      openAgentSession,
      openAgentSessionInRail,
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    };
    const link: ProjectIntegrationRuntimeLink = {
      id: "link-reviewer",
      project_id: "proj-1",
      kind: NEXUS_AGENT_LINK_KIND,
      source: GATEWAY,
      target_id: "a_reviewer",
      role: "member",
      created_at: 1,
      updated_at: 1,
      metadata: { label: "reviewer" },
      provider_id: "lens.nexus",
      integration_id: "nexus",
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[link]}
        selectedId={null}
        onSelect={vi.fn()}
        ui={ui}
      />,
    );

    const row = screen.getByRole("button", { name: /^reviewer,/i });
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    const peek = screen.getByTestId("nexus-agent-details-peek");
    expect(peek.textContent).toContain("reviewer");
    expect(peek.textContent).toContain("Updated 2 min ago");
    expect(peek.textContent).not.toContain("claude-opus-4-6");
    expect(peek.textContent).toContain("Polishing T-638 details peek");
    expect(document.querySelector(".lens-agent-peek")).toBeNull();
    expect(document.querySelector("textarea")).toBeNull();

    vi.useRealTimers();
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open agent session in main" }));
    expect(openAgentSession).toHaveBeenCalledWith("reviewer", {
      agentId: "a_reviewer",
      sessionId: "s_reviewer0001",
      gatewayUrl: GATEWAY,
    });

    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open agent session in rail" }));
    expect(openAgentSessionInRail).toHaveBeenCalledWith("reviewer", {
      agentId: "a_reviewer",
      sessionId: "s_reviewer0001",
      gatewayUrl: GATEWAY,
    });
  });

  it("rejects retained rail menu open actions after Gateway or sourceEpoch change in both rails", async () => {
    let currentSnapshot = makeSnapshot(Date.now());
    const openAgentSession = vi.fn();
    const openAgentSessionInRail = vi.fn();
    const onSelect = vi.fn();

    // 1) Nexus rail: open menu under Gateway A, switch store to Gateway B before clicking.
    const railUi = {
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession,
      openAgentSessionInRail,
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;
    const Rail = makeRailSection(railUi);
    render(<Rail />);

    const railRow = screen.getByRole("button", { name: /reviewer/i });
    fireEvent.contextMenu(railRow);
    const railOpenMain = await screen.findByRole("menuitem", { name: "Open agent session in main" });

    // Switch store to Gateway B WITHOUT unmounting the open context menu.
    currentSnapshot = {
      ...currentSnapshot,
      status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4200" },
      sourceEpoch: 2,
      rosterEpoch: 2,
    };
    fireEvent.click(railOpenMain);
    expect(openAgentSession).not.toHaveBeenCalled();

    cleanup();

    // 2) Project rail: open menu under sourceEpoch 1, bump sourceEpoch to 2 before clicking.
    currentSnapshot = makeSnapshot(Date.now());
    const projUi: ProjectNexusUi = {
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: () => () => {},
        refresh: vi.fn(async () => undefined),
      },
      conversationRows: async () => [],
      openAgentSession,
      openAgentSessionInRail,
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    };
    const link: ProjectIntegrationRuntimeLink = {
      id: "link-reviewer",
      project_id: "proj-1",
      kind: NEXUS_AGENT_LINK_KIND,
      source: GATEWAY,
      target_id: "a_reviewer",
      role: "member",
      created_at: 1,
      updated_at: 1,
      metadata: { label: "reviewer" },
      provider_id: "lens.nexus",
      integration_id: "nexus",
    };
    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[link]}
        selectedId={null}
        onSelect={onSelect}
        ui={projUi}
      />,
    );
    const projRow = screen.getByRole("button", { name: /^reviewer,/i });
    fireEvent.contextMenu(projRow);
    const projOpenRail = await screen.findByRole("menuitem", { name: "Open agent session in rail" });

    currentSnapshot = {
      ...currentSnapshot,
      sourceEpoch: 2,
      rosterEpoch: 2,
    };
    fireEvent.click(projOpenRail);
    expect(openAgentSessionInRail).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("never attributes another runtime's model or subagents to the selected session and distinguishes disconnected telemetry", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    // Member has sessionId s_reviewer_selected, while snapshot.runtimes ONLY has a DIFFERENT runtime s_reviewer_other.
    const mismatchedSnapshot: NexusSnapshot = {
      ...makeSnapshot(now),
      members: [
        {
          agentId: "a_reviewer",
          name: "reviewer",
          sessionId: "s_reviewer_selected",
          agent: "claude",
          role: "design",
          project: "egregore-lens",
          presence: "online",
          currentWork: "Working on selected session",
        },
      ],
      runtimes: [
        {
          agentId: "a_reviewer",
          runtimeId: "s_reviewer_other",
          active: true,
          harness: "claude",
          presence: "busy",
          model: "claude-other-session-model",
          cwd: "/home/principal/Projects/wrong-project",
          lastHeartbeat: now - 30_000,
          subagents: [
            { id: "sub-other", who: "foreign-subagent", task: "Wrong session", startedAt: now - 5_000, live: true },
          ],
        },
      ],
    };

    const railUi = {
      store: {
        getSnapshot: () => mismatchedSnapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentSessionInRail: vi.fn(),
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;
    const Rail = makeRailSection(railUi);
    render(<Rail />);

    const row = screen.getByRole("button", { name: /reviewer/i });
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    const peek = screen.getByTestId("nexus-agent-details-peek");
    expect(peek.textContent).not.toContain("claude-other-session-model");
    expect(peek.textContent).not.toContain("foreign-subagent");

    cleanup();

    // Live runtime-snapshot disconnect MUST stop presenting stale pre-disconnect model/usage as live.
    let listener: ((event: unknown) => void) | null = null;
    let watchIdCaptured = "";
    const liveSnapshot = makeSnapshot(now);
    const liveUi = {
      store: {
        getSnapshot: () => liveSnapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        events: {
          on: (_name: string, fn: (event: unknown) => void) => {
            listener = fn;
            const unsub = (() => {
              listener = null;
            }) as (() => void) & { ready: Promise<void> };
            unsub.ready = Promise.resolve();
            return unsub;
          },
        },
        backend: {
          invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === "runtime_watch" && typeof args?.watchId === "string") {
              watchIdCaptured = args.watchId;
            }
            return undefined;
          }),
        },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentSessionInRail: vi.fn(),
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;

    const LiveRail = makeRailSection(liveUi);
    render(<LiveRail />);
    fireEvent.pointerEnter(screen.getByRole("button", { name: /reviewer/i }), { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(watchIdCaptured).not.toBe("");

    await act(async () => {
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "connecting",
        connectionGeneration: 1,
        subscriptionId: "sub-1",
      });
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "frame",
        connectionGeneration: 1,
        subscriptionId: "sub-1",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "sub-1",
          agentId: "a_reviewer",
          sequence: 1,
          runtimes: [
            {
              ...telemetryFixture,
              agentId: "a_reviewer",
              runtimeId: "s_reviewer0001",
              active: true,
              presence: "busy",
              modelReport: {
                ...telemetryFixture.modelReport,
                reportRevision: 10,
              },
            },
          ],
        },
      });
    });
    // shows the live state, never usage rows.
    const readyPeek = screen.getByTestId("nexus-agent-details-peek");
    expect(readyPeek.textContent).toContain("Working");
    expect(readyPeek.textContent).not.toContain("75% remaining");

    // Disconnect the watch: retained model/telemetry/subagents MUST NOT stay presented as live.
    await act(async () => {
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "disconnected",
        connectionGeneration: 1,
        subscriptionId: "sub-1",
      });
    });
    const degradedPeek = screen.getByTestId("nexus-agent-details-peek");
    expect(degradedPeek.textContent).not.toContain("75% remaining");
    expect(degradedPeek.textContent).not.toContain("120 tokens");
    expect(degradedPeek.textContent).not.toContain("claude-opus-4-6");
    expect(degradedPeek.textContent).not.toContain("2 running");

    cleanup();

    // Live runtime.snapshot ready frame explicitly reporting subagents: [] MUST override pre-watch fleet subagents.
    let zeroSubagentListener: ((event: unknown) => void) | null = null;
    let zeroWatchId = "";
    const zeroSnapshot = makeSnapshot(now);
    const zeroUi = {
      store: {
        getSnapshot: () => zeroSnapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        events: {
          on: (_name: string, fn: (event: unknown) => void) => {
            zeroSubagentListener = fn;
            const unsub = (() => {
              zeroSubagentListener = null;
            }) as (() => void) & { ready: Promise<void> };
            unsub.ready = Promise.resolve();
            return unsub;
          },
        },
        backend: {
          invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === "runtime_watch" && typeof args?.watchId === "string") {
              zeroWatchId = args.watchId;
            }
            return undefined;
          }),
        },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentSessionInRail: vi.fn(),
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;

    const ZeroSubagentsRail = makeRailSection(zeroUi);
    render(<ZeroSubagentsRail />);
    fireEvent.pointerEnter(screen.getByRole("button", { name: /reviewer/i }), { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(zeroWatchId).not.toBe("");

    await act(async () => {
      zeroSubagentListener?.({
        watchId: zeroWatchId,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "connecting",
        connectionGeneration: 1,
        subscriptionId: "sub-zero",
      });
      zeroSubagentListener?.({
        watchId: zeroWatchId,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "frame",
        connectionGeneration: 1,
        subscriptionId: "sub-zero",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "sub-zero",
          agentId: "a_reviewer",
          sequence: 1,
          runtimes: [
            {
              ...telemetryFixture,
              agentId: "a_reviewer",
              runtimeId: "s_reviewer0001",
              active: true,
              presence: "busy",
              subagents: [],
              modelReport: {
                ...telemetryFixture.modelReport,
                reportRevision: 10,
              },
            },
          ],
        },
      });
    });

    const zeroPeek = screen.getByTestId("nexus-agent-details-peek");
    expect(zeroPeek.textContent).not.toContain("2 running");
  });

  it("vetoes cached fleet compaction cue when exact runtime watch reports absent, stopped, or disconnected", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const snapshot = makeSnapshot(now);
    const sessionStream = new NexusSessionStreamStore();
    const laneKey = "reviewer:a_reviewer/s_reviewer0001";
    sessionStream.apply({
      session: laneKey,
      op: "compaction_state",
      state: "active",
      compaction: {
        operationId: "cmp-hover-1",
        phase: "started",
        source: "claude",
        trigger: "auto",
      },
      revision: 1,
    });

    let listener: ((event: unknown) => void) | null = null;
    let watchIdCaptured = "";
    const ui = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      sessionStream,
      sessionLaneKey: () => laneKey,
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        events: {
          on: (_name: string, fn: (event: unknown) => void) => {
            listener = fn;
            const unsub = (() => {
              listener = null;
            }) as (() => void) & { ready: Promise<void> };
            unsub.ready = Promise.resolve();
            return unsub;
          },
        },
        backend: {
          invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === "runtime_watch" && typeof args?.watchId === "string") {
              watchIdCaptured = args.watchId;
            }
            return undefined;
          }),
        },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentSessionInRail: vi.fn(),
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;

    const Rail = makeRailSection(ui);
    render(<Rail />);
    fireEvent.pointerEnter(screen.getByRole("button", { name: /reviewer/i }), { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(watchIdCaptured).not.toBe("");

    // Before live watch confirms, awaitingSnapshot must not present stale compaction as live.
    expect(screen.getByTestId("nexus-agent-details-peek").textContent).not.toContain("Compacting");

    // 1. Live watch confirms active runtime -> shows Compacting cue.
    await act(async () => {
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "connecting",
        connectionGeneration: 1,
        subscriptionId: "sub-cmp",
      });
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "frame",
        connectionGeneration: 1,
        subscriptionId: "sub-cmp",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "sub-cmp",
          agentId: "a_reviewer",
          sequence: 1,
          runtimes: [
            {
              ...telemetryFixture,
              agentId: "a_reviewer",
              runtimeId: "s_reviewer0001",
              active: true,
              presence: "busy",
            },
          ],
        },
      });
    });
    expect(screen.getByTestId("nexus-agent-details-peek").textContent).toContain("Compacting");

    // 2. Live watch reports runtime absent (runtimes: []) -> vetoes cached compaction cue.
    await act(async () => {
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "frame",
        connectionGeneration: 1,
        subscriptionId: "sub-cmp",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "sub-cmp",
          agentId: "a_reviewer",
          sequence: 2,
          runtimes: [],
        },
      });
    });
    const absentPeek = screen.getByTestId("nexus-agent-details-peek");
    expect(absentPeek.textContent).not.toContain("Compacting");
    expect(absentPeek.textContent).toContain("Offline");

    // 3. Live watch reports runtime stopped -> still vetoes cached compaction cue.
    await act(async () => {
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "frame",
        connectionGeneration: 1,
        subscriptionId: "sub-cmp",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "sub-cmp",
          agentId: "a_reviewer",
          sequence: 3,
          runtimes: [
            {
              ...telemetryFixture,
              agentId: "a_reviewer",
              runtimeId: "s_reviewer0001",
              active: false,
              stoppedAt: now,
              presence: "offline",
              modelReport: {
                ...telemetryFixture.modelReport,
                reportRevision: 2,
              },
            },
          ],
        },
      });
    });
    const stoppedPeek = screen.getByTestId("nexus-agent-details-peek");
    expect(stoppedPeek.textContent).not.toContain("Compacting");
    expect(stoppedPeek.textContent).toContain("Offline");

    // 4. Live watch disconnects and later recovers with active runtime -> pre-disconnect cached episode remains vetoed.
    await act(async () => {
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "disconnected",
        connectionGeneration: 1,
        subscriptionId: "sub-cmp",
      });
    });
    expect(screen.getByTestId("nexus-agent-details-peek").textContent).not.toContain("Compacting");

    await act(async () => {
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "connecting",
        connectionGeneration: 2,
        subscriptionId: "sub-cmp-2",
      });
      listener?.({
        watchId: watchIdCaptured,
        gatewayUrl: GATEWAY,
        agentId: "a_reviewer",
        kind: "frame",
        connectionGeneration: 2,
        subscriptionId: "sub-cmp-2",
        frame: {
          t: "runtime.snapshot",
          subscriptionId: "sub-cmp-2",
          agentId: "a_reviewer",
          sequence: 1,
          runtimes: [
            {
              ...telemetryFixture,
              agentId: "a_reviewer",
              runtimeId: "s_reviewer0001",
              active: true,
              presence: "busy",
              modelReport: {
                ...telemetryFixture.modelReport,
                reportRevision: 3,
              },
            },
          ],
        },
      });
    });
    expect(screen.getByTestId("nexus-agent-details-peek").textContent).not.toContain("Compacting");
  });

  it("skips local-only runtime_watch and local runtime telemetry when hovering a remote peer with colliding IDs", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const snapshot: NexusSnapshot = {
      status: { configured: true, connected: true, gatewayUrl: GATEWAY },
      threads: [],
      members: [
        {
          agentId: "a_shared",
          name: "reviewer",
          sessionId: "s_shared",
          agent: "claude",
          role: null,
          presence: "online",
          currentWork: null,
        },
        {
          agentId: "a_shared",
          name: "reviewer@box2",
          sessionId: "s_shared",
          agent: "codex",
          role: null,
          presence: "online",
          currentWork: "Peer task",
          remote: true,
          node: "box2",
        },
      ],
      runtimes: [
        {
          agentId: "a_shared",
          runtimeId: "s_shared",
          active: false,
          stoppedAt: now,
          harness: "claude",
          presence: "offline",
          model: "local-secret-model",
          cwd: "/home/local/secret-project",
          lastHeartbeat: now - 120_000,
          subagents: [{ id: "sub-local", who: "local-subagent", task: "Local only", startedAt: now - 10_000, live: true }],
        },
      ],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
      sourceEpoch: 1,
      rosterEpoch: 1,
    };

    const invoke = vi.fn(async () => ({ ok: true }));
    const eventsOn = vi.fn(() => Object.assign(() => {}, { ready: Promise.resolve() }));
    const ui = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        events: { on: eventsOn },
        backend: { invoke },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentSessionInRail: vi.fn(),
    } as unknown as NexusUi;

    const Rail = makeRailSection(ui);
    render(<Rail />);
    // remote agents sit in a node group that starts collapsed.
    fireEvent.click(screen.getByRole("button", { name: "Remote · box2" }));

    const peerRow = screen.getByRole("button", { name: /reviewer@box2/i });
    fireEvent.pointerEnter(peerRow, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    const peek = screen.getByTestId("nexus-agent-details-peek");
    expect(peek.textContent).toContain("reviewer");
    expect(peek.textContent).toContain("@box2");
    expect(peek.textContent).toContain("Codex");
    expect(peek.textContent).toContain("Idle");
    expect(peek.textContent).not.toContain("local-secret-model");
    expect(peek.textContent).not.toContain("secret-project");
    expect(peek.textContent).not.toContain("local-subagent");
    expect(peek.textContent).not.toContain("Offline");
    expect(invoke).not.toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true });
  });

  it("v5: the Nexus rail preview shows the job role read-only beside the project and live-updates on Settings rename", async () => {
    vi.useFakeTimers();
    const base = makeSnapshot(Date.now());
    let currentSnapshot: NexusSnapshot = {
      ...base,
      members: [
        {
          ...base.members[0]!,
          tier: "agent",
          kind: "agent",
          jobRole: "designer",
        },
      ],
    };
    const listeners = new Set<() => void>();
    const setAgentJobRole = vi.fn(async (_ref: string, jobRole: string | null) => {
      currentSnapshot = {
        ...currentSnapshot,
        members: [{ ...currentSnapshot.members[0]!, jobRole }],
      };
      for (const fn of listeners) fn();
    });

    const ui = {
      store: {
        getSnapshot: () => currentSnapshot,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentSessionInRail: vi.fn(),
      renameAgent: vi.fn(),
      setAgentJobRole,
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;

    const Rail = makeRailSection(ui);
    render(<Rail />);

    const row = screen.getByRole("button", { name: /reviewer/i });
    // ZERO role pills on rail row.
    expect(row.querySelector(".nx-lane-tag")).toBeNull();
    expect(row.textContent).not.toContain("Designer");

    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    const peek = screen.getByTestId("nexus-agent-details-peek");
    // Title row has NO competing role pill; the role reads beside the project.
    expect(peek.querySelector(".nx-adp-title-row .nx-adp-tag")).toBeNull();
    expect(peek.textContent).toContain("Designer · egregore-lens");
    // no inline role picker in the Nexus preview (roles are assigned from
    // the row's Job role menu and in Projects).
    expect(within(peek).queryByRole("button", { name: "Job role" })).toBeNull();

    // Rename in Settings live-updates the displayed label in the preview.
    act(() => {
      updateJobRole("designer", { label: "UX Lead" });
    });
    expect(screen.getByTestId("nexus-agent-details-peek").textContent).toContain(
      "UX Lead · egregore-lens",
    );
    expect(setAgentJobRole).not.toHaveBeenCalled();
  });

  it("supports keyboard menu opening/dismissal with focus return and closes the peek on outside dismissal after leave", async () => {
    vi.useFakeTimers();
    const base = makeSnapshot(Date.now());
    const snapshot: NexusSnapshot = {
      ...base,
      runtimes: base.runtimes.map((runtime) => ({ ...runtime, subagents: [] })),
      members: [
        {
          ...base.members[0]!,
          tier: "agent",
          kind: "agent",
          jobRole: "designer",
        },
      ],
    };
    const ui = {
      store: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        refresh: vi.fn(),
      },
      ctx: {
        storage: { get: (_k: string, f: unknown) => f, set: vi.fn() },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      openAgentSessionInRail: vi.fn(),
      renameAgent: vi.fn(),
      setAgentJobRole: vi.fn(async () => undefined),
      killAgent: vi.fn(),
      deleteAgent: vi.fn(),
    } as unknown as NexusUi;

    // the Nexus rail preview has no role picker; the picker stays where
    // roles are assigned (the Projects agent rows pass onSetJobRole). Drive
    // that peek directly, with the row's ⋯ after it as in the rails.
    void ui;
    render(
      <>
        <AgentDetailsPeek
          member={snapshot.members[0]!}
          runtime={snapshot.runtimes[0]}
          gatewayUrl={GATEWAY}
          onSetJobRole={vi.fn(async () => undefined)}
        >
          <button type="button">reviewer</button>
        </AgentDetailsPeek>
        <button type="button" aria-label="More agent actions" title="Actions for reviewer" />
        <button type="button">Next workbench control</button>
      </>,
    );
    const row = screen.getByRole("button", { name: /^reviewer$/i });
    act(() => row.focus());
    let roleTrigger = screen.getByRole<HTMLButtonElement>("button", { name: "Job role" });
    expect(roleTrigger.tabIndex).toBe(0);
    // jsdom doesn't run native Tab's default action. Run it for the mounted
    // controls in this fixture (all are zero-tabindex DOM-order candidates).
    if (fireEvent.keyDown(row, { key: "Tab" })) {
      const controls = Array.from(document.querySelectorAll<HTMLElement>("button, a[href], [tabindex]"))
        .filter((item) => item.tabIndex === 0 && !item.hasAttribute("disabled") && !item.closest("[hidden]"));
      act(() => controls[controls.indexOf(row) + 1]?.focus());
    }
    expect(document.activeElement).toBe(roleTrigger);
    // Leave the one-control, non-modal peek in sequential tab order. Simulate
    // the native default only if the real handlers did not consume Tab.
    if (fireEvent.keyDown(roleTrigger, { key: "Tab" })) {
      const controls = Array.from(document.querySelectorAll<HTMLElement>("button, a[href], [tabindex]"))
        .filter((item) => item.tabIndex === 0 && !item.hasAttribute("disabled") && !item.closest("[hidden]"));
      act(() => controls[controls.indexOf(roleTrigger) + 1]?.focus());
    }
    // The redesigned row has its own ⋯ (More agent actions) after the peek's
    // control, so Tab leaves the peek onto that row's ⋯.
    expect(document.activeElement).toBe(
      screen.getAllByRole("button", { name: "More agent actions" }).find((el) => el.getAttribute("title") === "Actions for reviewer"),
    );

    act(() => row.focus());
    fireEvent.keyDown(row, { key: "Tab" });
    roleTrigger = screen.getByRole<HTMLButtonElement>("button", { name: "Job role" });
    fireEvent.keyDown(roleTrigger, { key: "Enter" });
    const menu = screen.getByRole("menu");
    expect(menu).toBeTruthy();

    fireEvent.keyDown(menu, { key: "Escape" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(roleTrigger);
    expect(screen.getByTestId("nexus-agent-details-peek")).toBeTruthy();

    // Pressing Escape on the focused trigger inside the peek closes the peek and returns focus to the rail row without re-opening.
    fireEvent.keyDown(roleTrigger, { key: "Escape" });
    expect(screen.queryByTestId("nexus-agent-details-peek")).toBeNull();
    expect(document.activeElement).toBe(row);

    // Re-open peek on hover to verify menu + leave dismissal.
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const roleTriggerAgain = screen.getByRole<HTMLButtonElement>("button", { name: "Job role" });
    roleTriggerAgain.focus();

    // 2. Re-open menu, move pointer away (close timer expires -> open=false), then Escape -> peek closes cleanly (not stuck open).
    fireEvent.keyDown(roleTriggerAgain, { key: "Enter" });
    const menu2 = screen.getByRole("menu");
    expect(menu2).toBeTruthy();
    fireEvent.pointerLeave(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.getByTestId("nexus-agent-details-peek")).toBeTruthy();

    fireEvent.keyDown(menu2, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByTestId("nexus-agent-details-peek")).toBeNull();

    // 3. Outside pointerdown closes role menu AND closes peek when pointer has left.
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Job role" }), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.pointerLeave(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.getByTestId("nexus-agent-details-peek")).toBeTruthy();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByTestId("nexus-agent-details-peek")).toBeNull();
  });
});

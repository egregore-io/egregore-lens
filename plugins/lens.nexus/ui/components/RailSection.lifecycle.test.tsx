// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRailSection } from "./RailSection";
import {
  agentLifecycleTargetKey,
  type AgentLifecycleOperation,
} from "../agentLifecycle";
import type { NexusUi } from "../runtime";
import { NexusStore, type NexusSnapshot } from "../store";
import type { PluginContext } from "../plugin-api";
import type { NexusMember, NexusRuntime } from "../model";

const GATEWAY = "http://127.0.0.1:4551";

const LIVE_MEMBER: NexusMember = {
  agentId: "a_reviewer",
  sessionId: "s_reviewer",
  kind: "agent",
  name: "reviewer",
  agent: "claude",
  role: null,
  presence: "online",
  currentWork: null,
};

const STOPPED_MEMBER: NexusMember = {
  agentId: "a_bishop",
  sessionId: "s_bishop",
  kind: "agent",
  name: "bishop",
  agent: "codex",
  role: null,
  presence: "offline",
  currentWork: null,
};

const LIVE_RUNTIME: NexusRuntime = {
  agentId: "a_reviewer",
  runtimeId: "s_reviewer",
  active: true,
  presence: "online",
  harness: "claude",
};

const STOPPED_RUNTIME: NexusRuntime = {
  agentId: "a_bishop",
  runtimeId: "s_bishop",
  active: false,
  presence: "offline",
  harness: "codex",
  stoppedAt: 1700000000000,
  supervisionReport: { state: "disabled", reason: "operator_stop" },
};

function makeHarness(options: {
  agentLifecycleAuthorized?: boolean;
  lifecycleOps?: ReadonlyMap<string, AgentLifecycleOperation>;
} = {}) {
  const snapshot: NexusSnapshot = {
    status: {
      configured: true,
      connected: true,
      gatewayUrl: GATEWAY,
      writeAuthenticated: true,
      ...(options.agentLifecycleAuthorized
        ? { agentLifecycleAuthorized: true }
        : {}),
      localOperatorName: "Principal",
      localOperatorProject: "egregore",
      sourceGeneration: "gen-1",
    },
    threads: [],
    members: [LIVE_MEMBER, STOPPED_MEMBER],
    runtimes: [LIVE_RUNTIME, STOPPED_RUNTIME],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
  };
  const ops = options.lifecycleOps ?? new Map<string, AgentLifecycleOperation>();
  const runAgentLifecycleAction = vi.fn(async () => null);
  const ui = {
    store: {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      refresh: vi.fn(async () => undefined),
    },
    unread: {
      subscribe: () => () => {},
      getSnapshot: () => new Map(),
      getVersion: () => 0,
      track: () => () => {},
      mark: () => null,
    },
    sessionStream: {
      subscribe: () => () => {},
      getSnapshot: () => null,
      isQueueCommandDismissed: () => false,
    },
    ctx: {
      storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
      backend: { invoke: vi.fn(async () => ({})) },
      events: { on: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    openAgentSessionInRail: vi.fn(),
    openThread: vi.fn(),
    openDashboard: vi.fn(),
    renameAgent: vi.fn(async () => null),
    killAgent: vi.fn(async () => undefined),
    deleteAgent: vi.fn(async () => undefined),
    subscribeAgentLifecycle: () => () => {},
    getAgentLifecycleSnapshot: () => ops,
    runAgentLifecycleAction,
  } as unknown as NexusUi;
  return { ui, runAgentLifecycleAction };
}

afterEach(() => {
  cleanup();
});

describe("RailSection operator lifecycle controls", () => {
  it("hides Restart, Stop, and Resume when only writeAuthenticated is true", async () => {
    const { ui } = makeHarness({ agentLifecycleAuthorized: false });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const agentRow = screen.getByRole("button", { name: /reviewer/i });
    fireEvent.contextMenu(agentRow);

    expect(await screen.findByRole("menuitem", { name: "Rename agent" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Restart agent" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Stop agent" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Resume agent" })).toBeNull();
  });

  it("shows Restart + Stop on live agents and Resume on operator-stopped agents for verified operators", async () => {
    const { ui, runAgentLifecycleAction } = makeHarness({
      agentLifecycleAuthorized: true,
    });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    // Operator-stopped agent displays truthful Stopped badge.
    const stoppedBadge = screen.getByTestId("nexus-rail-lifecycle-a_bishop");
    expect(stoppedBadge.textContent).toBe("Stopped");
    expect(stoppedBadge.getAttribute("title")).toBe("Stopped by operator");

    // Live agent context menu -> Restart + Stop (no Resume).
    const agentRow = screen.getByRole("button", { name: /reviewer/i });
    fireEvent.contextMenu(agentRow);
    const restartItem = await screen.findByRole("menuitem", { name: "Restart agent" });
    expect(screen.getByRole("menuitem", { name: "Stop agent" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Resume agent" })).toBeNull();
    fireEvent.click(restartItem);
    // Restart asks first ("Restart reviewer?"); nothing runs until Restart now.
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Restart now" }));
    await waitFor(() => expect(runAgentLifecycleAction).toHaveBeenCalledWith(LIVE_MEMBER, "restart"));

    // Stopped agent context menu -> Resume only (no Restart on cold target).
    const bishopRow = screen.getByRole("button", { name: /bishop/i });
    fireEvent.contextMenu(bishopRow);
    const resumeItem = await screen.findByRole("menuitem", { name: "Resume agent" });
    expect(screen.queryByRole("menuitem", { name: "Restart agent" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Stop agent" })).toBeNull();
    fireEvent.click(resumeItem);
    expect(runAgentLifecycleAction).toHaveBeenCalledWith(STOPPED_MEMBER, "resume");
  });

  it("shows 'Restarting…' cue with waiting-for-idle tooltip and keeps Stop enabled to preempt Restart", async () => {
    const ops = new Map<string, AgentLifecycleOperation>([
      [
        agentLifecycleTargetKey(GATEWAY, "a_reviewer", "s_reviewer"),
        {
          gatewayUrl: GATEWAY,
          agentId: "a_reviewer",
          sessionId: "s_reviewer",
          action: "restart",
          idempotencyKey: "k-restart",
          commandId: "cmd_1",
          receiptStatus: "pending",
          phase: "waiting_for_idle",
          reason: "busy",
          revision: 2,
          submitting: false,
          error: null,
          updatedAt: 100,
        },
      ],
    ]);
    const { ui, runAgentLifecycleAction } = makeHarness({
      agentLifecycleAuthorized: true,
      lifecycleOps: ops,
    });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const badge = screen.getByTestId("nexus-rail-lifecycle-a_reviewer");
    expect(badge.textContent).toBe("Restarting…");
    expect(badge.getAttribute("title")).toBe(
      "Restarting… waiting for idle (active turn in progress)",
    );
    expect(badge.textContent).not.toMatch(/MB|RSS|memory freed/i);

    const agentRow = screen.getByRole("button", { name: /reviewer/i });
    fireEvent.contextMenu(agentRow);
    expect(screen.queryByRole("menuitem", { name: "Restart agent" })).toBeNull();
    const stopItem = await screen.findByRole("menuitem", { name: "Stop agent" });
    fireEvent.click(stopItem);
    expect(runAgentLifecycleAction).toHaveBeenCalledWith(LIVE_MEMBER, "stop");
  });

  it("recomputes AgentRow stopped state and Stop/Resume/Restart actions on volatile presence updates without structural rail redraw", async () => {
    const storeCtx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              configured: true,
              connected: true,
              gatewayUrl: GATEWAY,
              writeAuthenticated: true,
              agentLifecycleAuthorized: true,
              localOperatorName: "Principal",
              localOperatorProject: "egregore",
              sourceGeneration: "gen-1",
            };
          }
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: [LIVE_MEMBER] };
          if (verb === "runtimes") return { runtimes: [] };
          return {};
        }),
      },
      events: { on: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const realStore = new NexusStore(storeCtx, { statusCoalesceMs: 0 });
    await realStore.refresh();

    const structureNotifies = vi.fn();
    const unsubStruct = realStore.subscribeFleetStructure(structureNotifies);
    const { ui } = makeHarness({ agentLifecycleAuthorized: true });
    (ui as unknown as { store: NexusStore }).store = realStore;

    const Rail = makeRailSection(ui);
    render(<Rail />);

    // Initially online -> Stop + Restart present, Resume absent.
    const agentRow = screen.getByRole("button", { name: /reviewer/i });
    fireEvent.contextMenu(agentRow);
    expect(await screen.findByRole("menuitem", { name: "Stop agent" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Restart agent" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Resume agent" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    // Volatile bus status transitions reviewer to offline (no structural fleet redraw).
    act(() => {
      realStore.applyBusEvent({
        kind: "agent_lifecycle",
        lifecycle: "status",
        sessionId: "s_reviewer",
        data: { presence: "offline" },
      });
    });
    expect(structureNotifies).not.toHaveBeenCalled();

    // AgentRow must reflect stopped state live: Resume present, Stop & Restart absent.
    fireEvent.contextMenu(screen.getByRole("button", { name: /reviewer/i }));
    expect(await screen.findByRole("menuitem", { name: "Resume agent" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Stop agent" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Restart agent" })).toBeNull();
    unsubStruct();
    realStore.dispose();
  });

  it("surfaces stop and resume failures in an alert instead of swallowing them", async () => {
    const { ui } = makeHarness({ agentLifecycleAuthorized: true });
    (ui as unknown as { runAgentLifecycleAction: ReturnType<typeof vi.fn> }).runAgentLifecycleAction =
      vi.fn(async () => {
        throw new Error("background work still running");
      });

    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(screen.getByRole("button", { name: /reviewer/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Stop agent" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent ?? "").toMatch(/reviewer/i);
    expect(alert.textContent ?? "").toMatch(/stop/i);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

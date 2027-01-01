// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen as rtlScreen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentBrief, dispatchAgentBriefLifecycle } from "./agentBrief";
import { AgentDetailsPeek } from "./components/AgentDetailsPeek";
import type { NexusMember, NexusRuntime } from "./model";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

// agent-brief design: one brief page; queries read inside it.
const screen = new Proxy(rtlScreen, {
  get(target, prop, receiver) {
    const root = typeof document === "undefined" ? null : document.querySelector<HTMLElement>('[data-testid="nexus-agent-brief"]');
    if (root && typeof prop === "string" && /^(get|query|find)(All)?By(?!TestId)/.test(prop)) {
      return (within(root) as unknown as Record<string, unknown>)[prop];
    }
    return Reflect.get(target, prop, receiver);
  },
});

afterEach(() => {
  cleanup();
});

function tab(name: string) {
  const nav = rtlScreen.getByTestId("nexus-agent-brief-tabs");
  fireEvent.click(within(nav).getByRole("button", { name: new RegExp(`^${name}`) }));
}
function pill(): HTMLElement {
  return rtlScreen.getByTestId("nexus-agent-brief-status-pill");
}
function kvValue(label: string, section?: string): string | null {
  const root = section ? rtlScreen.getByTestId(section) : document.body;
  const row = [...root.querySelectorAll(".nx-ap-kv")].find((el) => el.querySelector(":scope > span")?.textContent === label);
  return row?.querySelector(":scope > strong")?.textContent ?? null;
}

async function makeRemoteUi(options: {
  member: NexusMember;
  fleetRuntimes: NexusRuntime[];
}) {
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        writeAuthenticated: true,
        gatewayUrl: "http://nexus",
      };
    }
    if (verb === "threads") {
      return { threads: [] };
    }
    if (verb === "members") {
      return { members: [options.member] };
    }
    if (verb === "runtimes") {
      return { runtimes: options.fleetRuntimes };
    }
    if (verb === "session_artifacts") {
      return { session_id: options.member.sessionId, total: 0, groups: [] };
    }
    if (verb === "runtime_watch" || verb === "runtime_unwatch" || verb === "agent_runtimes") {
      throw new Error(`remote brief must not call local runtime verb ${verb}`);
    }
    return { ok: true };
  });

  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    nav: { openSurface: vi.fn() },
    backend: { invoke },
    storage: {
      has: () => false,
      get: (_k: string, fallback: unknown) => fallback,
      set: async () => {},
      delete: async () => {},
      keys: () => [],
      clear: async () => {},
    },
    events: {
      on: (_stream: string) => {
        const stop = () => {};
        return Object.assign(stop, { ready: Promise.resolve() });
      },
    },
    terminal: { open: vi.fn() },
    fail: vi.fn(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  return { ui, invoke };
}

async function makeLocalWatchUi(options: {
  initialMembers: NexusMember[];
  initialRuntimes: NexusRuntime[];
}) {
  let members = options.initialMembers;
  let runtimes = options.initialRuntimes;
  const eventHandlers = new Map<string, Set<(event: unknown) => void>>();
  const emit = (stream: string, event: unknown) => {
    for (const handler of eventHandlers.get(stream) ?? []) handler(event);
  };
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://nexus" };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "members") return { members };
    if (verb === "runtimes" || verb === "agent_runtimes") return { runtimes };
    if (verb === "runtime_watch") {
      const watchId = typeof args?.watchId === "string" ? args.watchId : "";
      queueMicrotask(() => {
        emit("runtime-snapshot", {
          watchId,
          gatewayUrl: "http://nexus",
          agentId: "a_integrator",
          connectionGeneration: 1,
          subscriptionId: "sub-1",
          kind: "connecting",
        });
        emit("runtime-snapshot", {
          watchId,
          gatewayUrl: "http://nexus",
          agentId: "a_integrator",
          connectionGeneration: 1,
          subscriptionId: "sub-1",
          kind: "frame",
          frame: {
            t: "runtime.snapshot",
            subscriptionId: "sub-1",
            agentId: "a_integrator",
            sequence: 1,
            runtimes,
          },
        });
      });
      return { ok: true };
    }
    if (verb === "runtime_unwatch") return { ok: true };
    if (verb === "kill_agent" || verb === "evict_agent" || verb === "delete_agent") return { ok: true };
    return { ok: true };
  });
  const terminalOpen = vi.fn();
  const fail = vi.fn();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    nav: { openSurface: vi.fn() },
    backend: { invoke },
    storage: {
      has: () => false,
      get: (_k: string, fallback: unknown) => fallback,
      set: async () => {},
      delete: async () => {},
      keys: () => [],
      clear: async () => {},
    },
    events: {
      on: (stream: string, handler: (event: unknown) => void) => {
        const handlers = eventHandlers.get(stream) ?? new Set();
        handlers.add(handler);
        eventHandlers.set(stream, handlers);
        const stop = () => {
          handlers.delete(handler);
        };
        return Object.assign(stop, { ready: Promise.resolve() });
      },
    },
    terminal: { open: terminalOpen },
    fail,
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  return {
    ui,
    invoke,
    fail,
    terminalOpen,
    setRoster: (nextMembers: NexusMember[], nextRuntimes: NexusRuntime[]) => {
      members = nextMembers;
      runtimes = nextRuntimes;
    },
  };
}

describe("remote brief & details peek fleetRuntime fallback", () => {
  it("projects remote brief live online presence and lastSeen from fleetRuntime without calling local runtime endpoints", async () => {
    const now = Date.now();
    const remoteMember: NexusMember = {
      agentId: "a_visitor",
      identity: "nexus-identity-visitor",
      name: "Visitor@other-computer",
      sessionId: "s_visitor",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "other-computer",
      remoteName: "Visitor",
    };
    const remoteFleetRuntime: NexusRuntime = {
      agentId: "a_visitor",
      runtimeId: "s_visitor",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      startedAt: now - 120_000,
      lastHeartbeat: now - 30_000,
      remote: true,
      node: "other-computer",
    };
    const { ui, invoke } = await makeRemoteUi({
      member: remoteMember,
      fleetRuntimes: [remoteFleetRuntime],
    });
    invoke.mockClear();

    const rendered = render(
      <AgentBrief
        ui={ui}
        name="Visitor@other-computer"
        authority={{ agentId: "a_visitor", sessionId: "s_visitor", node: "other-computer" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(
        invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes"),
      ).toBe(false);
      expect(pill().textContent).toBe("Quiet");
      expect(pill().dataset.state).toBe("idle");

      tab("Session");
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).not.toBe("Not available yet");
      expect(kvValue("Supervision", "nexus-agent-brief-status")).toBe("Running");
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it("projects remote codex harness, model, usage, and context from fleetRuntime.modelReport and preserves node on name-only AgentBrief", async () => {
    const now = Date.now();
    const remoteMember: NexusMember = {
      agentId: "a_codex",
      identity: "nexus-identity-codex",
      name: "RemoteAgent@builder-1",
      sessionId: "s_codex",
      agent: "codex",
      role: "reviewer",
      presence: "online",
      currentWork: null,
      remote: true,
      node: "builder-1",
      remoteName: "RemoteAgent",
    };
    const remoteFleetRuntime: NexusRuntime = {
      agentId: "a_codex",
      runtimeId: "s_codex",
      active: true,
      presence: "online",
      harness: "codex",
      transport: "pty",
      capabilities: ["prompt", "observe"],
      startedAt: now - 300_000,
      lastHeartbeat: now - 15_000,
      remote: true,
      node: "builder-1",
      modelReport: {
        backend: "codex",
        reportRevision: 3,
        observerActive: true,
        configured: {
          status: "observed",
          capability: "supported",
          observation: {
            modelId: "gpt-6.2-sol",
            source: "codex/config",
            observedAt: now - 20_000,
          },
        },
        turnSelected: { status: "unknown", capability: "unverified" },
        responseReported: {
          status: "observed",
          capability: "supported",
          observation: {
            modelId: "gpt-6.2-sol",
            source: "codex/response",
            observedAt: now - 15_000,
          },
        },
        telemetry: {
          context: {
            status: "observed",
            capability: "supported",
            observation: {
              metadata: {
                nativeSessionId: "01a26545-32c6-7b33-8aaf-bdeba7ba7b88",
                source: "codex/status",
                observedAt: now - 15_000,
              },
              usedTokens: { value: 40_000, provenance: "native" },
              effectiveCapacityTokens: { value: 200_000, provenance: "native" },
              remainingPercent: { value: 80, provenance: "native" },
            },
          },
          usage: {
            status: "observed",
            capability: "supported",
            observation: {
              metadata: {
                nativeSessionId: "01a26545-32c6-7b33-8aaf-bdeba7ba7b88",
                source: "codex/status",
                observedAt: now - 15_000,
              },
              scope: "sessionCumulative",
              counterId: "session-total",
              totalTokens: 42_500,
            },
          },
          quota: { status: "unknown", capability: "unverified" },
        },
      },
    };
    const { ui } = await makeRemoteUi({
      member: remoteMember,
      fleetRuntimes: [remoteFleetRuntime],
    });
    const sessionModelSpy = vi.spyOn(ui, "sessionModelSnapshot");

    // Mount by qualified name@node without explicit authority (e.g. NexusPane / NexusAgentBriefLane).
    const rendered = render(
      <AgentBrief
        ui={ui}
        name="RemoteAgent@builder-1"
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(pill().textContent).toBe("Quiet");
      // 80% remaining → 20% used, 40k of 200k tokens.
      expect(within(screen.getByTestId("nexus-agent-brief-context")).getByText("20%")).toBeTruthy();
      expect(screen.getByText("40k of 200k tokens")).toBeTruthy();
      expect(sessionModelSpy).toHaveBeenCalledWith(
        "RemoteAgent@builder-1",
        expect.objectContaining({
          agentId: "a_codex",
          sessionId: "s_codex",
          node: "builder-1",
        }),
      );
      tab("Session");
      expect(screen.getByRole("button", { name: "Codex harness · status" })).toBeTruthy();
      expect(screen.queryByText(/other harness/i)).toBeNull();
      expect(kvValue("Model", "nexus-agent-brief-configuration")).toMatch(/gpt-6\.2-sol/);
      expect(kvValue("Interface", "nexus-agent-brief-runtime")).toBe("Headed · builder-1");
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it("reflects stopped remote fleetRuntime accurately on AgentBrief", async () => {
    const now = Date.now();
    const remoteMember: NexusMember = {
      agentId: "a_visitor",
      identity: "nexus-identity-visitor",
      name: "Visitor@other-computer",
      sessionId: "s_visitor",
      agent: "claude",
      role: "builder",
      presence: "online",
      currentWork: null,
      remote: true,
      node: "other-computer",
      remoteName: "Visitor",
    };
    const stoppedFleetRuntime: NexusRuntime = {
      agentId: "a_visitor",
      runtimeId: "s_visitor",
      active: false,
      stoppedAt: now - 5_000,
      presence: "offline",
      harness: "claude",
      startedAt: now - 120_000,
      lastHeartbeat: now - 10_000,
      remote: true,
      node: "other-computer",
    };
    const { ui } = await makeRemoteUi({
      member: remoteMember,
      fleetRuntimes: [stoppedFleetRuntime],
    });

    const rendered = render(
      <AgentBrief
        ui={ui}
        name="Visitor@other-computer"
        authority={{ agentId: "a_visitor", sessionId: "s_visitor", node: "other-computer" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(pill().textContent).toBe("Stopped");
      expect(pill().getAttribute("title")).toMatch(/stopped · last reported offline/i);
      expect(pill().dataset.state).toBe("stopped");
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it("reflects live fleetRuntime presence on AgentDetailsPeek for remote agents without calling runtime_watch", async () => {
    const now = Date.now();
    const remoteMember: NexusMember = {
      agentId: "a_visitor",
      name: "Visitor@other-computer",
      sessionId: "s_visitor",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "other-computer",
      remoteName: "Visitor",
    };
    const remoteFleetRuntime: NexusRuntime = {
      agentId: "a_visitor",
      runtimeId: "s_visitor",
      active: true,
      presence: "online",
      harness: "claude",
      startedAt: now - 60_000,
      lastHeartbeat: now - 15_000,
      remote: true,
      node: "other-computer",
    };
    const { ui, invoke } = await makeRemoteUi({
      member: remoteMember,
      fleetRuntimes: [remoteFleetRuntime],
    });
    invoke.mockClear();

    const rendered = render(
      <AgentDetailsPeek
        member={remoteMember}
        runtime={remoteFleetRuntime}
        gatewayUrl="http://nexus"
        ctx={ui.ctx}
        sourceEpoch={1}
      >
        <button type="button">Visitor@other-computer</button>
      </AgentDetailsPeek>,
    );
    try {
      fireEvent.focus(screen.getByRole("button", { name: "Visitor@other-computer" }));
      await act(async () => {});
      expect(invoke.mock.calls.some(([verb]) => verb === "runtime_watch")).toBe(false);
      const peek = screen.getByTestId("nexus-agent-details-peek");
      // a live, not-busy agent reads Quiet.
      expect(peek.textContent).toContain("Quiet");
      expect(peek.textContent).not.toContain("Offline");
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it("does not borrow live successor B heartbeat, startedAt, capabilities, presence, or operatorStopped on remote AgentBrief or AgentDetailsPeek for old session A", async () => {
    const now = Date.now();
    const remoteOldMember: NexusMember = {
      agentId: "a_visitor",
      identity: "nexus-identity-visitor",
      name: "Visitor@other-computer",
      sessionId: "s_visitor_old",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "other-computer",
      remoteName: "Visitor",
    };
    const liveSuccessorRuntime: NexusRuntime = {
      agentId: "a_visitor",
      runtimeId: "s_visitor_new",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      startedAt: now - 120_000,
      lastHeartbeat: now - 30_000,
      remote: true,
      node: "other-computer",
    };
    const { ui, invoke } = await makeRemoteUi({
      member: remoteOldMember,
      fleetRuntimes: [liveSuccessorRuntime],
    });
    invoke.mockClear();

    const rendered = render(
      <AgentBrief
        ui={ui}
        name="Visitor@other-computer"
        authority={{ agentId: "a_visitor", sessionId: "s_visitor_old", node: "other-computer" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(
        invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes"),
      ).toBe(false);
      expect(pill().textContent).not.toBe("Quiet");
      expect(pill().dataset.state).toBe("offline");

      tab("Session");
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).toBe("Not available yet");
      expect(kvValue("Started", "nexus-agent-brief-runtime")).toBe("Not available yet");
      expect(kvValue("Capabilities", "nexus-agent-brief-runtime")).toBeNull();
      expect(kvValue("Supervision", "nexus-agent-brief-status")).not.toBe("Stopped by operator");
    } finally {
      rendered.unmount();
    }

    // Also when old session A is completely absent from members and only live successor B exists in members + runtimes.
    const remoteLiveSuccessorMember: NexusMember = {
      ...remoteOldMember,
      sessionId: "s_visitor_new",
      presence: "online",
    };
    const absentUi = await makeRemoteUi({
      member: remoteLiveSuccessorMember,
      fleetRuntimes: [liveSuccessorRuntime],
    });
    const absentRendered = render(
      <AgentBrief
        ui={absentUi.ui}
        name="Visitor@other-computer"
        authority={{ agentId: "a_visitor", sessionId: "s_visitor_old", node: "other-computer" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(pill().textContent).not.toBe("Quiet");
      tab("Session");
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).toBe("Not available yet");
      expect(kvValue("Capabilities", "nexus-agent-brief-runtime")).toBeNull();
      expect(kvValue("Supervision", "nexus-agent-brief-status")).not.toBe("Stopped by operator");
    } finally {
      absentRendered.unmount();
      absentUi.ui.dispose();
    }

    const peekRendered = render(
      <AgentDetailsPeek
        member={remoteOldMember}
        runtime={liveSuccessorRuntime}
        gatewayUrl="http://nexus"
        ctx={ui.ctx}
        sourceEpoch={1}
      >
        <button type="button">Visitor@other-computer</button>
      </AgentDetailsPeek>,
    );
    try {
      fireEvent.focus(screen.getByRole("button", { name: "Visitor@other-computer" }));
      await act(async () => {});
      const peek = screen.getByTestId("nexus-agent-details-peek");
      expect(peek.textContent).toContain("Offline");
      expect(peek.textContent).not.toContain("Online");
      expect(peek.textContent).not.toContain("Last seen");
    } finally {
      peekRendered.unmount();
      ui.dispose();
    }
  });

  it("does not borrow stopped (operatorStopped) successor B operatorStopped or timestamps on remote AgentBrief or AgentDetailsPeek for old session A", async () => {
    const now = Date.now();
    const remoteOldMember: NexusMember = {
      agentId: "a_visitor",
      identity: "nexus-identity-visitor",
      name: "Visitor@other-computer",
      sessionId: "s_visitor_old",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "other-computer",
      remoteName: "Visitor",
    };
    const operatorStoppedSuccessorRuntime: NexusRuntime = {
      agentId: "a_visitor",
      runtimeId: "s_visitor_new",
      active: false,
      stoppedAt: now - 5_000,
      presence: "offline",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt"],
      startedAt: now - 120_000,
      lastHeartbeat: now - 10_000,
      supervisionReport: { reason: "operator_stop", state: "stopped" },
      remote: true,
      node: "other-computer",
    };
    const { ui } = await makeRemoteUi({
      member: remoteOldMember,
      fleetRuntimes: [operatorStoppedSuccessorRuntime],
    });

    const rendered = render(
      <AgentBrief
        ui={ui}
        name="Visitor@other-computer"
        authority={{ agentId: "a_visitor", sessionId: "s_visitor_old", node: "other-computer" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(pill().getAttribute("title")).not.toMatch(/stopped · last reported/i);
      expect(pill().getAttribute("title")).toMatch(/offline · no activity yet/i);

      tab("Session");
      expect(kvValue("Supervision", "nexus-agent-brief-status")).not.toBe("Stopped by operator");
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).toBe("Not available yet");
    } finally {
      rendered.unmount();
    }

    // Also when old session A is completely absent from members and only stopped successor B exists in members + runtimes.
    const remoteStoppedSuccessorMember: NexusMember = {
      ...remoteOldMember,
      sessionId: "s_visitor_new",
      presence: "offline",
    };
    const absentUi = await makeRemoteUi({
      member: remoteStoppedSuccessorMember,
      fleetRuntimes: [operatorStoppedSuccessorRuntime],
    });
    const absentRendered = render(
      <AgentBrief
        ui={absentUi.ui}
        name="Visitor@other-computer"
        authority={{ agentId: "a_visitor", sessionId: "s_visitor_old", node: "other-computer" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(pill().getAttribute("title")).not.toMatch(/stopped · last reported/i);
      expect(pill().getAttribute("title")).toMatch(/offline · no activity yet/i);
      tab("Session");
      expect(kvValue("Supervision", "nexus-agent-brief-status")).not.toBe("Stopped by operator");
      expect(kvValue("Heartbeat", "nexus-agent-brief-runtime")).toBe("Not available yet");
    } finally {
      absentRendered.unmount();
      absentUi.ui.dispose();
    }

    const peekRendered = render(
      <AgentDetailsPeek
        member={remoteOldMember}
        runtime={operatorStoppedSuccessorRuntime}
        gatewayUrl="http://nexus"
        ctx={ui.ctx}
        sourceEpoch={1}
      >
        <button type="button">Visitor@other-computer</button>
      </AgentDetailsPeek>,
    );
    try {
      fireEvent.focus(screen.getByRole("button", { name: "Visitor@other-computer" }));
      await act(async () => {});
      const peek = screen.getByTestId("nexus-agent-details-peek");
      expect(peek.textContent).not.toContain("Last seen");
    } finally {
      peekRendered.unmount();
      ui.dispose();
    }
  });

  it("refuses runtime_watch, terminal attach, and Kill/Evict lifecycle dispatch for successor B on a mounted old pinned local AgentBrief A", async () => {
    const memberB: NexusMember = {
      agentId: "a_integrator",
      identity: "nexus-identity-integrator",
      name: "integrator",
      sessionId: "s_integrator_new",
      agent: "claude",
      role: "builder",
      presence: "online",
      currentWork: null,
    };
    const runtimeB: NexusRuntime = {
      agentId: "a_integrator",
      runtimeId: "s_integrator_new",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      startedAt: Date.now() - 10_000,
      remote: false,
    };
    const { ui, invoke, fail, terminalOpen, setRoster } = await makeLocalWatchUi({
      initialMembers: [memberB],
      initialRuntimes: [runtimeB],
    });
    invoke.mockClear();

    const authorityA = { agentId: "a_integrator", sessionId: "s_integrator_old" };
    const rendered = render(
      <AgentBrief
        ui={ui}
        name="integrator"
        authority={authorityA}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(invoke.mock.calls.some(([verb]) => verb === "runtime_watch")).toBe(false);

      tab("Session");
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();
      expect(terminalOpen).not.toHaveBeenCalled();

      await dispatchAgentBriefLifecycle({
        ui,
        name: "integrator",
        verb: "kill_agent",
        authority: authorityA,
        member: null,
        capturedGateway: "http://nexus",
        gatewayUrl: "http://nexus",
      });
      await dispatchAgentBriefLifecycle({
        ui,
        name: "integrator",
        verb: "evict_agent",
        authority: authorityA,
        member: null,
        capturedGateway: "http://nexus",
        gatewayUrl: "http://nexus",
      });
      await act(async () => {});

      expect(
        invoke.mock.calls.some(([verb]) => verb === "kill_agent" || verb === "evict_agent" || verb === "delete_agent"),
      ).toBe(false);
      expect(fail).toHaveBeenCalledWith("nexus.kill_agent(integrator)", expect.any(Error));
      expect(fail).toHaveBeenCalledWith("nexus.evict_agent(integrator)", expect.any(Error));

      // Also verify that when A WAS mounted and then replaced by B, Open terminal disappears and Kill/Evict stay absent + refused.
      rendered.unmount();
      const memberA: NexusMember = {
        agentId: "a_integrator",
        identity: "nexus-identity-integrator",
        name: "integrator",
        sessionId: "s_integrator_old",
        agent: "claude",
        role: "builder",
        presence: "online",
        currentWork: null,
      };
      const runtimeA: NexusRuntime = {
        agentId: "a_integrator",
        runtimeId: "s_integrator_old",
        active: true,
        presence: "online",
        harness: "claude",
        transport: "pty",
        capabilities: ["prompt", "observe", "attach"],
        startedAt: Date.now() - 10_000,
        remote: false,
      };
      setRoster([memberA], [runtimeA]);
      await ui.store.refresh();
      invoke.mockClear();
      fail.mockClear();
      terminalOpen.mockClear();

      const reboundRendered = render(
        <AgentBrief
          ui={ui}
          name="integrator"
          authority={authorityA}
          gatewayUrl="http://nexus"
        />,
      );
      try {
        await act(async () => {});
        tab("Session");
        expect(await screen.findByRole("button", { name: "Open terminal" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();
        expect(invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toHaveLength(1);
        invoke.mockClear();

        // Replace A with B in the roster without unmounting.
        setRoster([memberB], [runtimeB]);
        await act(async () => {
          await ui.store.refresh();
        });
        expect(invoke.mock.calls.some(([verb]) => verb === "runtime_watch")).toBe(false);
        expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();
        expect(terminalOpen).not.toHaveBeenCalled();

        await dispatchAgentBriefLifecycle({
          ui,
          name: "integrator",
          verb: "kill_agent",
          authority: authorityA,
          member: memberA,
          capturedGateway: "http://nexus",
          gatewayUrl: "http://nexus",
        });
        await dispatchAgentBriefLifecycle({
          ui,
          name: "integrator",
          verb: "evict_agent",
          authority: authorityA,
          member: memberA,
          capturedGateway: "http://nexus",
          gatewayUrl: "http://nexus",
        });
        await act(async () => {});
        expect(
          invoke.mock.calls.some(([verb]) => verb === "kill_agent" || verb === "evict_agent" || verb === "delete_agent"),
        ).toBe(false);
      } finally {
        reboundRendered.unmount();
      }
    } finally {
      ui.dispose();
    }
  });

  it("suppresses and refuses agent-wide Kill/Evict writes on mounted pinned local AgentBrief A when roster retains offline A plus live B", async () => {
    const now = Date.now();
    const liveA: NexusMember = {
      agentId: "a_integrator",
      identity: "nexus-identity-integrator",
      name: "integrator",
      sessionId: "s_integrator_old",
      agent: "claude",
      role: "builder",
      presence: "online",
      currentWork: null,
    };
    const runtimeA: NexusRuntime = {
      agentId: "a_integrator",
      runtimeId: "s_integrator_old",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      startedAt: now - 20_000,
      remote: false,
    };
    const { ui, invoke, fail, terminalOpen, setRoster } = await makeLocalWatchUi({
      initialMembers: [liveA],
      initialRuntimes: [runtimeA],
    });
    const authorityA = { agentId: "a_integrator", sessionId: "s_integrator_old" };
    const rendered = render(
      <AgentBrief
        ui={ui}
        name="integrator"
        authority={authorityA}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      tab("Session");
      expect(await screen.findByRole("button", { name: "Open terminal" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();

      // Roster now retains offline A alongside relaunched live B sharing agentId a_integrator.
      const offlineA: NexusMember = { ...liveA, presence: "offline" };
      const liveB: NexusMember = {
        agentId: "a_integrator",
        identity: "nexus-identity-integrator",
        name: "integrator",
        sessionId: "s_integrator_new",
        agent: "claude",
        role: "builder",
        presence: "online",
        currentWork: null,
      };
      const runtimeB: NexusRuntime = {
        agentId: "a_integrator",
        runtimeId: "s_integrator_new",
        active: true,
        presence: "online",
        harness: "claude",
        transport: "pty",
        capabilities: ["prompt", "observe", "attach"],
        startedAt: now - 5_000,
        remote: false,
      };
      setRoster([offlineA, liveB], [runtimeB]);
      invoke.mockClear();
      fail.mockClear();
      terminalOpen.mockClear();

      await act(async () => {
        await ui.store.refresh();
      });

      // memberForAgent still finds retained offline A, but pinned Brief must emit zero agent-wide writes.
      expect(ui.memberForAgent("integrator", authorityA)?.sessionId).toBe("s_integrator_old");
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      expect(terminalOpen).not.toHaveBeenCalled();

      await dispatchAgentBriefLifecycle({
        ui,
        name: "integrator",
        verb: "kill_agent",
        authority: authorityA,
        member: offlineA,
        capturedGateway: "http://nexus",
        gatewayUrl: "http://nexus",
      });
      await dispatchAgentBriefLifecycle({
        ui,
        name: "integrator",
        verb: "evict_agent",
        authority: authorityA,
        member: offlineA,
        capturedGateway: "http://nexus",
        gatewayUrl: "http://nexus",
      });
      await act(async () => {});

      expect(
        invoke.mock.calls.some(([verb]) => verb === "kill_agent" || verb === "evict_agent" || verb === "delete_agent"),
      ).toBe(false);
      expect(fail).toHaveBeenCalledWith("nexus.kill_agent(integrator)", expect.any(Error));
      expect(fail).toHaveBeenCalledWith("nexus.evict_agent(integrator)", expect.any(Error));
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it("suppresses and refuses agent-wide Kill/Evict writes on mounted pinned local AgentBrief A under held/stale roster while daemon relaunched B", async () => {
    const now = Date.now();
    // Stale roster snapshot still holds A as online even though daemon has already relaunched B.
    const staleLiveA: NexusMember = {
      agentId: "a_integrator",
      identity: "nexus-identity-integrator",
      name: "integrator",
      sessionId: "s_integrator_old",
      agent: "claude",
      role: "builder",
      presence: "online",
      currentWork: null,
    };
    const relaunchedRuntimeB: NexusRuntime = {
      agentId: "a_integrator",
      runtimeId: "s_integrator_new",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      startedAt: now - 5_000,
      remote: false,
    };
    const { ui, invoke, fail } = await makeLocalWatchUi({
      initialMembers: [staleLiveA],
      initialRuntimes: [relaunchedRuntimeB],
    });
    invoke.mockClear();

    const authorityA = { agentId: "a_integrator", sessionId: "s_integrator_old" };
    const rendered = render(
      <AgentBrief
        ui={ui}
        name="integrator"
        authority={authorityA}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      tab("Session");

      expect(ui.memberForAgent("integrator", authorityA)?.presence).toBe("online");
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Evict" })).toBeNull();

      await dispatchAgentBriefLifecycle({
        ui,
        name: "integrator",
        verb: "kill_agent",
        authority: authorityA,
        member: staleLiveA,
        capturedGateway: "http://nexus",
        gatewayUrl: "http://nexus",
      });
      await dispatchAgentBriefLifecycle({
        ui,
        name: "integrator",
        verb: "evict_agent",
        authority: authorityA,
        member: staleLiveA,
        capturedGateway: "http://nexus",
        gatewayUrl: "http://nexus",
      });
      await act(async () => {});

      expect(
        invoke.mock.calls.some(([verb]) => verb === "kill_agent" || verb === "evict_agent" || verb === "delete_agent"),
      ).toBe(false);
      expect(fail).toHaveBeenCalledWith("nexus.kill_agent(integrator)", expect.any(Error));
      expect(fail).toHaveBeenCalledWith("nexus.evict_agent(integrator)", expect.any(Error));
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });
});

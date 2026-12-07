// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentBrief } from "./agentBrief";
import { AgentDetailsPeek } from "./components/AgentDetailsPeek";
import type { NexusMember, NexusRuntime } from "./model";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

afterEach(() => {
  cleanup();
});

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

describe("T-1083 remote brief & details peek fleetRuntime fallback", () => {
  it("projects remote brief live online presence and lastSeen from fleetRuntime without calling local runtime endpoints", async () => {
    const now = Date.now();
    const remoteMember: NexusMember = {
      agentId: "a_vox",
      identity: "nexus-identity-vox",
      name: "Vox@agent-box",
      sessionId: "s_vox",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "agent-box",
      remoteName: "Vox",
    };
    const remoteFleetRuntime: NexusRuntime = {
      agentId: "a_vox",
      runtimeId: "s_vox",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "pty",
      capabilities: ["prompt", "observe", "attach"],
      startedAt: now - 120_000,
      lastHeartbeat: now - 30_000,
      remote: true,
      node: "agent-box",
    };
    const { ui, invoke } = await makeRemoteUi({
      member: remoteMember,
      fleetRuntimes: [remoteFleetRuntime],
    });
    invoke.mockClear();

    const rendered = render(
      <AgentBrief
        ui={ui}
        name="Vox@agent-box"
        authority={{ agentId: "a_vox", sessionId: "s_vox", node: "agent-box" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(
        invoke.mock.calls.some(([verb]) => verb === "runtime_watch" || verb === "agent_runtimes"),
      ).toBe(false);
      expect(screen.getByText("online")).toBeTruthy();
      expect(screen.queryByText(/offline/i)).toBeNull();
      expect(document.querySelector('.lens-brief-dot[data-state="online"]')).toBeTruthy();

      fireEvent.click(screen.getByRole("tab", { name: "Details" }));
      expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
      expect(screen.queryByText("no activity yet")).toBeNull();
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it("reflects stopped remote fleetRuntime accurately on AgentBrief", async () => {
    const now = Date.now();
    const remoteMember: NexusMember = {
      agentId: "a_vox",
      identity: "nexus-identity-vox",
      name: "Vox@agent-box",
      sessionId: "s_vox",
      agent: "claude",
      role: "builder",
      presence: "online",
      currentWork: null,
      remote: true,
      node: "agent-box",
      remoteName: "Vox",
    };
    const stoppedFleetRuntime: NexusRuntime = {
      agentId: "a_vox",
      runtimeId: "s_vox",
      active: false,
      stoppedAt: now - 5_000,
      presence: "offline",
      harness: "claude",
      startedAt: now - 120_000,
      lastHeartbeat: now - 10_000,
      remote: true,
      node: "agent-box",
    };
    const { ui } = await makeRemoteUi({
      member: remoteMember,
      fleetRuntimes: [stoppedFleetRuntime],
    });

    const rendered = render(
      <AgentBrief
        ui={ui}
        name="Vox@agent-box"
        authority={{ agentId: "a_vox", sessionId: "s_vox", node: "agent-box" }}
        gatewayUrl="http://nexus"
      />,
    );
    try {
      await act(async () => {});
      expect(screen.getByText(/stopped · last reported offline/i)).toBeTruthy();
      expect(document.querySelector('.lens-brief-dot[data-state="offline"]')).toBeTruthy();
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it("reflects live fleetRuntime presence on AgentDetailsPeek for remote agents without calling runtime_watch", async () => {
    const now = Date.now();
    const remoteMember: NexusMember = {
      agentId: "a_vox",
      name: "Vox@agent-box",
      sessionId: "s_vox",
      agent: "claude",
      role: "builder",
      presence: "offline",
      currentWork: null,
      remote: true,
      node: "agent-box",
      remoteName: "Vox",
    };
    const remoteFleetRuntime: NexusRuntime = {
      agentId: "a_vox",
      runtimeId: "s_vox",
      active: true,
      presence: "online",
      harness: "claude",
      startedAt: now - 60_000,
      lastHeartbeat: now - 15_000,
      remote: true,
      node: "agent-box",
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
        <button type="button">Vox@agent-box</button>
      </AgentDetailsPeek>,
    );
    try {
      fireEvent.focus(screen.getByRole("button", { name: "Vox@agent-box" }));
      await act(async () => {});
      expect(invoke.mock.calls.some(([verb]) => verb === "runtime_watch")).toBe(false);
      const peek = screen.getByTestId("nexus-agent-details-peek");
      expect(peek.textContent).toContain("Online");
      expect(peek.textContent).not.toContain("Offline");
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });
});

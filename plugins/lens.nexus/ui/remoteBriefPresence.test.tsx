// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen as rtlScreen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchAgentBriefLifecycle } from "./agentBrief";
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

describe("remote brief & details peek fleetRuntime fallback", () => {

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
      // a live, not-busy agent reads Idle.
      expect(peek.textContent).toContain("Idle");
      expect(peek.textContent).not.toContain("Offline");
    } finally {
      rendered.unmount();
      ui.dispose();
    }
  });

  it.each(["kill_agent", "evict_agent", "delete_agent"] as const)("refuses %s for a brief that is held on one session", async (verb) => {
    const member: NexusMember = { agentId: "a_visitor", name: "Visitor", sessionId: "s_visitor", agent: "claude", role: null, presence: "online", currentWork: null };
    const { ui, invoke } = await makeRemoteUi({ member, fleetRuntimes: [] });
    invoke.mockClear();
    try {
      await dispatchAgentBriefLifecycle({
        ui, name: "Visitor", verb, authority: { agentId: "a_visitor", sessionId: "s_visitor" }, member,
        capturedGateway: "http://nexus", gatewayUrl: "http://nexus",
      });
      expect(invoke.mock.calls.filter(([called]) => /kill|evict|delete|lifecycle/.test(called))).toEqual([]);
      expect(ui.ctx.fail).toHaveBeenCalledWith(`nexus.${verb}(Visitor)`, expect.any(Error));
    } finally {
      ui.dispose();
    }
  });
});

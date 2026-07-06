// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import { AgentBrief } from "./agentBrief";
import type { PluginContext } from "./plugin-api";

afterEach(() => {
  cleanup();
});

describe("AgentBrief", () => {
  it("fills the shared session brief contract from nexus agent data", async () => {
    const { ui, invoke, nav } = await fakeUi();

    render(<AgentBrief ui={ui} name="harbor" />);

    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.getByText("harbor")).toBeTruthy();
    expect(screen.getByText(/deploying/)).toBeTruthy();
    expect(screen.getAllByText("egregore-lens-wt-p17")).toHaveLength(2);
    expect(document.querySelector(".lens-brief-avatar .nx-identicon")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Claude harness/ }));
    expect(nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "harness-status", harness: "claude" },
      { title: "Claude harness" },
    );

    fireEvent.click(screen.getByRole("tab", { name: "Session" }));
    expect(screen.getByText("Capabilities")).toBeTruthy();
    expect(screen.getByText("shell")).toBeTruthy();
    expect(screen.getByText("#core-leads")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Compact" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("compact", { name: "harbor" }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByText("nexus-identity-harbor")).toBeTruthy();
    expect(screen.queryByText("a_harbor")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "harbor" }),
    );
    expect(invoke).toHaveBeenCalledWith("evict_agent", { name: "harbor" });
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("polls nexus members and runtimes after a lifecycle action", async () => {
    const { ui, invoke, setKilled } = await fakeUi();

    render(<AgentBrief ui={ui} name="harbor" />);

    expect(await screen.findByText("online")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(await screen.findByText("1")).toBeTruthy();

    setKilled();
    const membersBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "members",
    ).length;
    const runtimesBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "agent_runtimes",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "harbor" }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "members").length,
      ).toBeGreaterThan(membersBefore),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "agent_runtimes").length,
      ).toBeGreaterThan(runtimesBefore),
    );
    await waitFor(() => expect(screen.getByText(/offline/)).toBeTruthy());
    expect(screen.getByText("0")).toBeTruthy();
  });
});

async function fakeUi() {
  let killed = false;
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return { configured: true, connected: true, gatewayUrl: "http://nexus" };
    }
    if (verb === "threads") {
      return {
        threads: [
          { name: "core-leads", members: ["harbor", "cara"], lastAt: null },
        ],
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            agentId: "a_harbor",
            identity: "nexus-identity-harbor",
            name: "harbor",
            sessionId: "s_harbor",
            agent: "claude",
            role: "verifier",
            presence: killed ? "offline" : "online",
            currentWork: killed ? null : "deploying",
          },
        ],
      };
    }
    if (verb === "agent_runtimes") {
      if (killed) return { runtimes: [] };
      return {
        runtimes: [
          {
            name: "harbor",
            transport: "pty",
            presence: "online",
            harness: "claude",
            cwd: "/home/developer/Projects/egregore-lens-wt-p17",
            capabilities: ["shell", "fs.read"],
            startedAt: Date.now() - 120_000,
            lastHeartbeat: Date.now() - 30_000,
          },
        ],
      };
    }
    if (verb === "compact") return { ok: true };
    if (verb === "kill_agent" || verb === "evict_agent") {
      return { ok: true };
    }
    throw new Error(`unexpected verb ${verb}`);
  });
  const nav = { openSurface: vi.fn() };
  const kv = new Map<string, unknown>();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    nav,
    backend: { invoke },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: { on: () => () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  return {
    ui,
    invoke,
    nav,
    setKilled: () => {
      killed = true;
    },
  };
}

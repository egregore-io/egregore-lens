// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import { AgentBrief } from "./agentBrief";
import type { PluginContext } from "./plugin-api";
import type { NexusRuntime } from "./model";
import { installLensRuntime } from "@/runtime";
import type { LensRuntimeContract } from "@/runtime";

afterEach(() => {
  cleanup();
});

describe("AgentBrief", () => {
  it("fills the shared session brief contract from nexus agent data", async () => {
    const { ui, invoke, nav } = await fakeUi();

    render(<AgentBrief ui={ui} name="hugo" />);

    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.getByText("hugo")).toBeTruthy();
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
      expect(invoke).toHaveBeenCalledWith("compact", { name: "hugo" }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByText("nexus-identity-hugo")).toBeTruthy();
    expect(screen.queryByText("a_hugo")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "hugo" }),
    );
    expect(invoke).toHaveBeenCalledWith("evict_agent", { name: "hugo" });
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("polls nexus members and runtimes after a lifecycle action", async () => {
    const { ui, invoke, setKilled } = await fakeUi();

    render(<AgentBrief ui={ui} name="hugo" />);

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
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "hugo" }),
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

  it("renders Open terminal only for attach-capable runtimes", async () => {
    const { ui } = await fakeUi({
      runtime: {
        transport: "pty",
        capabilities: ["prompt", "observe", "attach"],
      },
    });

    render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(
      screen.getByRole("button", { name: "Open terminal" }),
    ).toBeTruthy();

    cleanup();

    const { ui: acpUi } = await fakeUi({
      runtime: {
        transport: "acp",
        capabilities: ["prompt", "observe"],
      },
    });

    render(<AgentBrief ui={acpUi} name="hugo" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(
      screen.queryByRole("button", { name: "Open terminal" }),
    ).toBeNull();
  });

  it("drilldown shows the agent's recorded PACT artifacts via the kernel command", async () => {
    const listSessionArtifacts = vi.fn(async (sessionId: string) => {
      expect(sessionId).toBe("hugo"); // recorder keys by observe target = agent name
      return {
        session_id: sessionId,
        total: 1,
        groups: [
          {
            id: "turn-3",
            label: "TURN 3",
            turn: 3,
            artifacts: [
              {
                id: "a1",
                name: "proof.md",
                path: "/tmp/proof.md",
                kind: "md",
                turn: 3,
              },
            ],
          },
        ],
      };
    });
    installLensRuntime({
      scaffolds: { listSessionArtifacts },
    } as unknown as LensRuntimeContract);
    try {
      const { ui } = await fakeUi();
      render(<AgentBrief ui={ui} name="hugo" />);
      expect(await screen.findByText("proof.md")).toBeTruthy();
      expect(listSessionArtifacts).toHaveBeenCalled();
    } finally {
      installLensRuntime(null as unknown as LensRuntimeContract);
    }
  });

  it("drilldown stays honestly empty without a runtime", async () => {
    const { ui } = await fakeUi();
    render(<AgentBrief ui={ui} name="hugo" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.queryByText("proof.md")).toBeNull();
  });
});

async function fakeUi(options: { runtime?: Partial<NexusRuntime> } = {}) {
  let killed = false;
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return { configured: true, connected: true, gatewayUrl: "http://nexus" };
    }
    if (verb === "threads") {
      return {
        threads: [
          { name: "core-leads", members: ["hugo", "cara"], lastAt: null },
        ],
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            agentId: "a_hugo",
            identity: "nexus-identity-hugo",
            name: "hugo",
            sessionId: "s_hugo",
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
            name: "hugo",
            transport: "pty",
            presence: "online",
            harness: "claude",
            cwd: "/home/user/Projects/egregore-lens-wt-p17",
            capabilities: ["shell", "fs.read"],
            startedAt: Date.now() - 120_000,
            lastHeartbeat: Date.now() - 30_000,
            ...options.runtime,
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

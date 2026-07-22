// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import { AgentBrief } from "./agentBrief";
import type { PluginContext } from "./plugin-api";
import type { NexusRuntime } from "./model";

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
    expect(screen.getByText("metadata-project")).toBeTruthy();
    expect(
      document.querySelector(".lens-brief-avatar .nx-identicon"),
    ).toBeTruthy();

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
    expect(screen.getByText("verifier")).toBeTruthy();
    expect(screen.getAllByText("metadata-project")).toHaveLength(2);
    expect(screen.getByText("nexus-identity-harbor")).toBeTruthy();
    expect(screen.queryByText("a_harbor")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kill" }));
    fireEvent.click(screen.getByRole("button", { name: "Evict" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_harbor" }),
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
      expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_harbor" }),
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

    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy();

    cleanup();

    const { ui: acpUi } = await fakeUi({
      runtime: {
        transport: "acp",
        capabilities: ["prompt", "observe"],
      },
    });

    render(<AgentBrief ui={acpUi} name="harbor" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
  });

  it("renders busy as a live running lane instead of offline", async () => {
    const { ui } = await fakeUi({ presence: "busy" });

    render(<AgentBrief ui={ui} name="harbor" />);

    expect(await screen.findByText("busy")).toBeTruthy();
    expect(
      document.querySelector('.lens-brief-dot[data-state="running"]'),
    ).toBeTruthy();
    expect(screen.queryByText(/offline/)).toBeNull();
  });

  it("drilldown shows the agent's recorded PACT artifacts via the plugin command", async () => {
    const { ui, invoke } = await fakeUi({
      sessionArtifacts: {
        session_id: "harbor",
        total: 1,
        groups: [
          {
            id: "latest",
            label: "LATEST",
            turn: null,
            artifacts: [
              {
                id: "a1",
                name: "proof.md",
                path: "/tmp/proof.md",
                kind: "md",
                turn: null,
                created_at_ms: 1_700_000_000_000,
              },
            ],
          },
        ],
      },
    });
    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByText("proof.md")).toBeTruthy();
    expect(
      document.querySelector('.lens-brief-card-recency[data-recency="latest"]'),
    ).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/Search artifacts/), {
      target: { value: "proof" },
    });
    expect(await screen.findByText("Results · 1")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
    ).toHaveLength(1);
  });

  it("drilldown stays honestly empty when the recording has no artifacts", async () => {
    const { ui } = await fakeUi();
    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    expect(screen.queryByText("proof.md")).toBeNull();
  });

  it("retries a torn head-only projection instead of caching false empty history", async () => {
    const row = (id: string) => ({
      id,
      name: `${id}.md`,
      path: `/work/${id}.md`,
      kind: "md",
      turn: null,
      created_at_ms: 1_700_000_000_000,
    });
    const { ui, invoke } = await fakeUi({
      artifactResponses: [
        {
          session_id: "harbor",
          total: 3,
          groups: [
            {
              id: "latest",
              label: "LATEST",
              turn: null,
              artifacts: [row("head")],
            },
          ],
        },
        {
          session_id: "harbor",
          total: 3,
          groups: [
            {
              id: "latest",
              label: "LATEST",
              turn: null,
              artifacts: [row("head")],
            },
            {
              id: "earlier",
              label: "EARLIER",
              turn: null,
              artifacts: [row("older-a"), row("older-b")],
            },
          ],
        },
      ],
    });

    render(<AgentBrief ui={ui} name="harbor" />);

    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
      ).toHaveLength(2),
    );
    expect(await screen.findByText("older-a.md")).toBeTruthy();
    expect(screen.getByText("older-b.md")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
    ).toHaveLength(2);
  });

  it("retains the last artifact projection until a PACT update replaces it", async () => {
    const artifact = (name: string) => ({
      session_id: "harbor",
      total: 1,
      groups: [
        {
          id: "latest",
          label: "LATEST",
          turn: null,
          artifacts: [
            {
              id: name,
              name,
              path: `/tmp/${name}`,
              kind: "md",
              turn: null,
              created_at_ms: 1_700_000_000_000,
            },
          ],
        },
      ],
    });
    const { ui, invoke, emit } = await fakeUi({
      artifactResponses: [
        artifact("cached.md"),
        new Error("transient reader failure"),
        artifact("updated.md"),
      ],
    });

    const first = render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByText("cached.md")).toBeTruthy();
    first.unmount();

    render(<AgentBrief ui={ui} name="harbor" />);
    expect(screen.getByText("cached.md")).toBeTruthy();
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_artifacts"),
      ).toHaveLength(2),
    );
    expect(screen.getByText("cached.md")).toBeTruthy();

    emit("pact", { session: "harbor" });
    expect(await screen.findByText("updated.md")).toBeTruthy();
    expect(screen.queryByText("cached.md")).toBeNull();
  });

  it("opens attach-capable runtimes through the terminal plane", async () => {
    const { ui, terminalOpen } = await fakeUi({
      runtime: {
        transport: "pty",
        capabilities: ["prompt", "observe", "attach"],
      },
    });

    render(<AgentBrief ui={ui} name="harbor" />);
    expect(await screen.findByTestId("nexus-agent-brief")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));

    expect(terminalOpen).toHaveBeenCalledWith(
      {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "harbor",
          title: "harbor",
          writable: true,
          resizePty: true,
        },
      },
      { title: "harbor — shared terminal", placement: "split" },
    );
  });
});

async function fakeUi(
  options: {
    runtime?: Partial<NexusRuntime>;
    sessionArtifacts?: unknown;
    artifactResponses?: Array<unknown | Error>;
    presence?: string;
  } = {},
) {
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
            project: "metadata-project",
            presence: killed ? "offline" : (options.presence ?? "online"),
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
            ...options.runtime,
          },
        ],
      };
    }
    if (verb === "session_artifacts") {
      const response = options.artifactResponses?.shift();
      if (response instanceof Error) throw response;
      if (response !== undefined) return response;
      return (
        options.sessionArtifacts ?? { session_id: "harbor", total: 0, groups: [] }
      );
    }
    if (verb === "compact") return { ok: true };
    if (verb === "kill_agent" || verb === "evict_agent") {
      return { ok: true };
    }
    throw new Error(`unexpected verb ${verb}`);
  });
  const nav = { openSurface: vi.fn() };
  const terminalOpen = vi.fn();
  const kv = new Map<string, unknown>();
  const eventHandlers = new Map<string, Set<(event: unknown) => void>>();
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
    events: {
      on: (stream: string, handler: (event: unknown) => void) => {
        const handlers = eventHandlers.get(stream) ?? new Set();
        handlers.add(handler);
        eventHandlers.set(stream, handlers);
        return () => handlers.delete(handler);
      },
    },
    terminal: { open: terminalOpen },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  return {
    ui,
    invoke,
    nav,
    terminalOpen,
    emit: (stream: string, event: unknown) => {
      for (const handler of eventHandlers.get(stream) ?? []) handler(event);
    },
    setKilled: () => {
      killed = true;
    },
  };
}

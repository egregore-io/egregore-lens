// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeRailSection } from "./RailSection";

afterEach(cleanup);

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true },
  threads: [{ name: "egregore-lens", members: ["iris"], lastAt: 100 }],
  members: [
    {
      agentId: "agent-dexter",
      name: "dexter",
      sessionId: "s_dexter0001",
      agent: "codex",
      role: "review",
      presence: "online",
      currentWork: null,
    },
  ],
  runtimes: [],
  avatars: new Map(),
  errors: {},
  loading: false,
};

function makeUi(overrides: Partial<NexusUi> = {}) {
  const openAgentSession = vi.fn();
  const refresh = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh,
    },
    ctx: {
      storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    projectForThread: () => "egregore",
    openConversation: vi.fn(),
    openAgentSession,
    ...overrides,
  } as unknown as NexusUi & {
    openAgentSession: ReturnType<typeof vi.fn>;
    store: { refresh: ReturnType<typeof vi.fn> };
  };
  return { ui, openAgentSession, refresh };
}

describe("NexusRailSection launch affordance", () => {
  it("launches an agent from the Agents section head and opens its session", async () => {
    const invoke = vi.fn().mockResolvedValue({ name: "ada", sessionId: "s_ada" });
    const { ui, openAgentSession, refresh } = makeUi();
    (ui.ctx as unknown as { backend: unknown }).backend = { invoke };
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));
    // The modal hosts the ONE shared LaunchAgentForm.
    expect(
      screen.getByRole("heading", { name: "Launch agent" }),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Agent name"), {
      target: { value: "ada" },
    });
    fireEvent.change(screen.getByLabelText("Folder"), {
      target: { value: "/home/earl/Projects/egregore-lens" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Launch$/ }));

    // Modal closes on success and the new agent's session opens (the same
    // destination a rail agent row opens).
    await vi.waitFor(() => {
      expect(openAgentSession).toHaveBeenCalledWith("ada");
    });
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "claude",
      name: "ada",
      cwd: "/home/earl/Projects/egregore-lens",
    });
    expect(refresh).toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Launch agent" })).toBeNull();
  });

  it("opens the same launch modal from the New agent slab (New-chat mimic)", () => {
    const invoke = vi.fn();
    const { ui } = makeUi();
    (ui.ctx as unknown as { backend: unknown }).backend = { invoke };
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const slab = screen.getByTestId("nexus-rail-new-agent");
    // Verbatim New-chat slab: the shared class carries the monochrome look.
    expect(slab.className).toContain("lens-rail-newchat");
    fireEvent.click(slab);
    expect(
      screen.getByRole("heading", { name: "Launch agent" }),
    ).toBeTruthy();
  });

  it("closes the launch modal without launching", () => {
    const invoke = vi.fn();
    const { ui } = makeUi();
    (ui.ctx as unknown as { backend: unknown }).backend = { invoke };
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("heading", { name: "Launch agent" })).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});

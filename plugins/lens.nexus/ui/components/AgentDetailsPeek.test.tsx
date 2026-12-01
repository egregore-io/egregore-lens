// @vitest-environment jsdom
// T-638: Rail agent lists show a details-only hover peek (never the mention
// chat peek) and expose 'Open agent session in main' / 'Open agent session in
// rail' in the right-click context menu on both the Nexus rail and the T-600
// project rail.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeRailSection } from "./RailSection";
import {
  NEXUS_AGENT_LINK_KIND,
  ProjectNexusIntegrationView,
  type ProjectNexusUi,
} from "../ProjectNexusIntegration";
import type { ProjectIntegrationRuntimeLink } from "../plugin-api";

const GATEWAY = "http://127.0.0.1:4100";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeSnapshot(now = Date.now()): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY },
    threads: [],
    members: [
      {
        agentId: "a_rook",
        name: "rook",
        sessionId: "s_rook0001",
        agent: "claude",
        role: "design",
        project: "egregore-lens",
        presence: "busy",
        currentWork: "Polishing T-638 details peek",
      },
    ],
    runtimes: [
      {
        agentId: "a_rook",
        runtimeId: "s_rook0001",
        active: true,
        harness: "claude",
        presence: "busy",
        model: "claude-opus-4-6",
        cwd: "/home/earl/Projects/egregore-lens",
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

describe("T-638 rail agent details-only hover peek & context menu", () => {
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

    const row = screen.getByRole("button", { name: /rook/i });
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    const peek = screen.getByTestId("nexus-agent-details-peek");
    expect(peek.textContent).toContain("rook");
    expect(peek.textContent).toContain("Claude Code");
    expect(peek.textContent).toContain("claude-opus-4-6");
    expect(peek.textContent).toContain("Working");
    expect(peek.textContent).toContain("Last seen 2m ago");
    expect(peek.textContent).toContain("Polishing T-638 details peek");
    expect(peek.textContent).toContain("egregore-lens");
    expect(peek.textContent).toContain("2 running · researcher, verifier");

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
    expect(openAgentSession).toHaveBeenCalledWith("rook", {
      agentId: "a_rook",
      sessionId: "s_rook0001",
    });

    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open agent session in rail" }));
    expect(openAgentSessionInRail).toHaveBeenCalledWith("rook", {
      agentId: "a_rook",
      sessionId: "s_rook0001",
    });
  });

  it("shows the same details-only hover peek and open-in-main/rail actions on left-rail project agents (T-600)", async () => {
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
      id: "link-rook",
      project_id: "proj-1",
      kind: NEXUS_AGENT_LINK_KIND,
      source: GATEWAY,
      target_id: "a_rook",
      role: "member",
      created_at: 1,
      updated_at: 1,
      metadata: { label: "rook" },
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

    const row = screen.getByRole("button", { name: /^rook,/i });
    fireEvent.pointerEnter(row, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    const peek = screen.getByTestId("nexus-agent-details-peek");
    expect(peek.textContent).toContain("rook");
    expect(peek.textContent).toContain("claude-opus-4-6");
    expect(peek.textContent).toContain("Polishing T-638 details peek");
    expect(document.querySelector(".lens-agent-peek")).toBeNull();
    expect(document.querySelector("textarea")).toBeNull();

    vi.useRealTimers();
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open agent session in main" }));
    expect(openAgentSession).toHaveBeenCalledWith("rook", {
      agentId: "a_rook",
      sessionId: "s_rook0001",
      gatewayUrl: GATEWAY,
    });

    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open agent session in rail" }));
    expect(openAgentSessionInRail).toHaveBeenCalledWith("rook", {
      agentId: "a_rook",
      sessionId: "s_rook0001",
      gatewayUrl: GATEWAY,
    });
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeRailSection } from "./RailSection";

afterEach(cleanup);

const GATEWAY = "http://nexus.test";

function makeSnapshot(withSubagents: boolean): NexusSnapshot {
  const now = Date.now();
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY },
    threads: [],
    members: [
      {
        agentId: "a_dexter",
        name: "dexter",
        sessionId: "s_dexter",
        agent: "codex",
        role: "review",
        presence: "online",
        currentWork: null,
      },
    ],
    runtimes: withSubagents
      ? [
          {
            agentId: "a_dexter",
            runtimeId: "s_dexter",
            active: true,
            presence: "online",
            harness: "codex",
            subagents: [
              {
                id: "sub-1",
                who: "auditor",
                task: "Verify diffs",
                model: "gpt-5-codex",
                startedAt: now - 12_000,
                live: true,
              },
              {
                id: "sub-2",
                who: "runner",
                task: "Execute tests",
                startedAt: now - 5_000,
                live: true,
              },
            ],
          },
        ]
      : [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
}

function makeUi(snapshot: NexusSnapshot) {
  const openAgentSession = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(),
    },
    ctx: {
      storage: {
        get: (_key: string, fallback: unknown) => fallback,
        set: vi.fn(),
      },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    openConversation: vi.fn(),
    openAgentSession,
  } as unknown as NexusUi;
  return { ui, openAgentSession };
}

describe("RailSection AgentRow subagents badge", () => {
  it("hides the count badge when zero subagents are running", () => {
    const { ui } = makeUi(makeSnapshot(false));
    const Rail = makeRailSection(ui);
    render(<Rail />);
    expect(screen.queryByTestId("nexus-rail-subagents-dexter")).toBeNull();
  });

  it("opens drill-down popover from count badge without opening the agent session", () => {
    const { ui, openAgentSession } = makeUi(makeSnapshot(true));
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const badge = screen.getByTestId("nexus-rail-subagents-dexter");
    expect(badge.getAttribute("aria-label")).toBe("2 subagents running");
    expect(badge.getAttribute("title")).toBe("2 subagents running");
    expect(badge.textContent).toBe("2");

    fireEvent.click(badge);
    expect(openAgentSession).not.toHaveBeenCalled();
    expect(screen.getByText("auditor")).toBeTruthy();
    expect(screen.getByText("Verify diffs")).toBeTruthy();
    expect(screen.getByText("gpt-5-codex")).toBeTruthy();
    expect(screen.getByText("12s")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /dexter/i }));
    // A row opens only against the connected Gateway it was drawn from (be5a35be).
    expect(openAgentSession).toHaveBeenCalledWith("dexter", {
      agentId: "a_dexter",
      sessionId: "s_dexter",
      gatewayUrl: GATEWAY,
    });
  });
});

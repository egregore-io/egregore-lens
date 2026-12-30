// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { NexusDirectory } from "./NexusDirectory";
import { AgentsGrid } from "./AgentsGrid";
import { HarnessStatusView, HarnessesView } from "./AgentDirectory";

afterEach(cleanup);

const GW = "http://127.0.0.1:4197";
const now = Date.now();

function snapshotWith(overrides: Partial<NexusSnapshot> = {}): NexusSnapshot {
  return {
    status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: GW },
    threads: [{ name: "lens-ui", threadId: "t_1", members: ["Designer", "Reviewer"], lastAt: now }],
    members: [
      {
        agentId: "a_designer",
        name: "Designer",
        sessionId: "s_designer",
        agent: "codex",
        role: null,
        project: "Lens",
        kind: "agent",
        presence: "busy",
        currentWork: "Refining the usage strip",
      },
      {
        agentId: "a_kal",
        name: "Estimator",
        sessionId: "s_kal",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ],
    runtimes: [
      {
        agentId: "a_designer",
        runtimeId: "s_designer",
        active: true,
        presence: "busy",
        harness: "codex",
        transport: "acp",
        startedAt: now - 3_600_000,
        lastHeartbeat: now - 120_000,
      },
      {
        agentId: "a_designer",
        runtimeId: "s_designer_old",
        active: false,
        presence: "offline",
        harness: "codex",
        stoppedAt: now - 3 * 86_400_000,
      },
    ],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    ...overrides,
  };
}

function makeUi(snapshot: NexusSnapshot) {
  return {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(),
    },
    ctx: {
      backend: {
        invoke: vi.fn(async (verb: string) =>
          verb === "accounts_list"
            ? {
                providerAvailable: true,
                accounts: [
                  {
                    id: "acc_1",
                    harness: "codex",
                    label: "Work account",
                    attachedIdentities: [{ agentId: "a_designer" }],
                  },
                ],
              }
            : {},
        ),
      },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
    },
    archivedThreadNames: () => new Set<string>(),
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    openAgentBrief: vi.fn(),
  } as unknown as NexusUi;
}

describe("Sessions", () => {
  it("lists live and ended sessions with v5 pills, relative times and exact bindings", () => {
    const snapshot = snapshotWith();
    const ui = makeUi(snapshot);
    render(<NexusDirectory ui={ui} snapshot={snapshot} params={{ view: "sessions" }} />);
    expect(screen.getByRole("heading", { level: 1, name: "Sessions" })).toBeTruthy();
    expect(screen.getByText("Return to a conversation or inspect its context.")).toBeTruthy();
    const list = screen.getByTestId("nexus-sessions");
    const runningSession = within(list).getByRole("button", { name: /Designer · Refining the usage strip/ });
    expect(runningSession.textContent).toContain("/ Lens · 2 min ago");
    expect(within(runningSession).getByText("Running")).toBeTruthy();
    expect(
      within(within(list).getByRole("button", { name: /Estimator · Available/ })).getByText("Idle"),
    ).toBeTruthy();
    const ended = within(list).getByRole("button", { name: /Designer · Ended session/ });
    expect(within(ended).getByText("Ended")).toBeTruthy();
    fireEvent.click(ended);
    expect(ui.openAgentSession).toHaveBeenLastCalledWith("Designer", {
      agentId: "a_designer",
      sessionId: "s_designer_old",
    });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), {
      target: { value: "nothing like this" },
    });
    expect(screen.getByRole("status").textContent).toContain("No matching sessions");
  });

  it("shows the loading and empty states", () => {
    const loading = snapshotWith({ members: [], runtimes: [], loading: true });
    const { rerender } = render(
      <NexusDirectory ui={makeUi(loading)} snapshot={loading} params={{ view: "sessions" }} />,
    );
    expect(screen.getByRole("status").textContent).toContain("Loading sessions");
    const empty = snapshotWith({ members: [], runtimes: [] });
    rerender(<NexusDirectory ui={makeUi(empty)} snapshot={empty} params={{ view: "sessions" }} />);
    expect(screen.getByRole("status").textContent).toContain("No sessions yet");
  });
});

describe("Agent profile", () => {
  it("renders the hero and overview and opens real actions on the exact agent", async () => {
    const snapshot = snapshotWith();
    const ui = makeUi(snapshot);
    render(
      <NexusDirectory
        ui={ui}
        snapshot={snapshot}
        params={{ view: "profile", gatewayUrl: GW, agentId: "a_designer", sessionId: "s_designer" }}
      />,
    );
    const hero = screen.getByTestId("nexus-profile");
    expect(within(hero).getByRole("heading", { name: "Designer" })).toBeTruthy();
    expect(within(hero).getByText("Working")).toBeTruthy();
    expect(within(hero).getByText("Codex")).toBeTruthy();
    expect(within(hero).getByText("This machine · local")).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Configured account: (?!No account|Checking)/ })).toBeTruthy();
    expect(screen.getByText("2 min ago")).toBeTruthy();
    expect(screen.queryByText("Shared spaces")).toBeNull();
    expect(screen.queryByText("Project role")).toBeNull();
    fireEvent.click(within(hero).getByRole("button", { name: /Message/ }));
    expect(ui.openConversation).toHaveBeenCalledWith("dm", "Designer", {
      agentId: "a_designer",
      sessionId: "s_designer",
    });
    expect(screen.getByTestId("nexus-profile-task").textContent).toContain("Refining the usage strip");
    fireEvent.click(screen.getByRole("button", { name: /^Codex · .*Since/ }));
    expect(ui.openAgentSession).toHaveBeenCalledWith("Designer", { agentId: "a_designer", sessionId: "s_designer" });
  });

  it("explains a session that is no longer on the roster", () => {
    const snapshot = snapshotWith();
    render(
      <NexusDirectory
        ui={makeUi(snapshot)}
        snapshot={snapshot}
        params={{ view: "profile", gatewayUrl: GW, agentId: "a_gone", sessionId: "s_gone" }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Profile unavailable");
  });
});

describe("Agents directory cards", () => {
  it("opens the exact profile from the whole card and shows activity history as not available", () => {
    const snapshot = snapshotWith();
    const ui = makeUi(snapshot);
    render(<AgentsGrid ui={ui} />);
    expect(screen.getByTestId("nexus-agent-card-activity-Designer").textContent).toBe(
      "Activity history is not available yet",
    );
    fireEvent.click(screen.getByRole("button", { name: "View profile for Designer" }));
    expect(ui.ctx.nav.openSurface).toHaveBeenLastCalledWith(
      "nexus",
      { view: "profile", gatewayUrl: GW, agentId: "a_designer", sessionId: "s_designer" },
      { title: "Nexus" },
    );
  });
});

describe("Harnesses", () => {
  it("shows each harness's agents and interface, and the status page's mode controls", () => {
    const snapshot = snapshotWith();
    const ui = makeUi(snapshot);
    const { unmount } = render(<HarnessesView ui={ui} />);
    const codex = document.querySelector<HTMLElement>('[data-nxh="codex"]')!;
    expect(within(codex).getByText("Model switching and compact controls")).toBeTruthy();
    expect(within(codex).getByText("Agents").nextSibling?.textContent).toBe("1");
    expect(within(codex).getByText("Headed & headless")).toBeTruthy();
    unmount();
    render(<HarnessStatusView ui={ui} harness="codex" />);
    const headed = screen.getByTestId("nexus-harness-mode-headed");
    expect(within(headed).getByText("When offered by session")).toBeTruthy();
    expect(within(headed).getByText("Ready")).toBeTruthy();
    const running = screen.getByRole("button", { name: /Designer/ });
    expect(running.textContent).toContain("Headless · Lens");
    expect(within(running).getByText("Working")).toBeTruthy();
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeNexusContextPane } from "./NexusContextPane";

vi.mock("./Conversation", () => ({
  makeSideChat: () =>
    function MockSideChat(props: { params: Record<string, unknown> }) {
      return (
        <div data-testid="mock-side-chat">
          {String(props.params.mode)}:{String(props.params.target)}
        </div>
      );
    },
}));

afterEach(cleanup);

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true },
  threads: [
    { name: "egregore-lens", members: ["iris", "dexter"], lastAt: 100 },
    { name: "Nexus-lens", members: ["otto"], lastAt: 90 },
  ],
  members: [
    {
      agentId: "agent-dexter",
      name: "dexter",
      sessionId: "s_dexter0001",
      agent: "codex",
      role: "review",
      presence: "online",
      currentWork: "reviewing",
    },
    {
      agentId: "agent-egregore",
      name: "internal",
      sessionId: "s_internal",
      agent: "egregore",
      role: null,
      presence: "online",
      currentWork: null,
    },
  ],
  runtimes: [],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
};

function makeUi(overrides: Partial<NexusUi> = {}) {
  const openSideChat = vi.fn();
  const refresh = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh,
    },
    archivedThreadNames: () => new Set<string>(),
    openSideChat,
    ...overrides,
  } as unknown as NexusUi & {
    openSideChat: ReturnType<typeof vi.fn>;
    store: { refresh: ReturnType<typeof vi.fn> };
  };
  return { ui, openSideChat, refresh };
}

const props = {
  params: {},
  active: true,
  updateParams: () => {},
};

describe("NexusContextPane chat chooser", () => {
  it("renders a Nexus-branded chooser with threads and visible agents", () => {
    const { ui } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} />);

    expect(screen.getByRole("heading", { name: "Nexus" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Open thread #egregore-lens/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Open thread #Nexus-lens/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Open agent dexter/i }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Open agent internal/i }),
    ).toBeNull();
    expect(screen.queryByText(/Spawned from/i)).toBeNull();
  });

  it("selects a thread inside the current Nexus pane instead of opening another rail pane", () => {
    const updateParams = vi.fn();
    const { ui, openSideChat } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} updateParams={updateParams} />);

    fireEvent.click(
      screen.getByRole("button", { name: /Open thread #egregore-lens/i }),
    );

    expect(openSideChat).not.toHaveBeenCalled();
    expect(updateParams).toHaveBeenCalledWith(
      {
        mode: "thread",
        target: "egregore-lens",
      },
      { title: "# egregore-lens" },
    );
  });

  it("selects an agent inside the current Nexus pane instead of opening another rail pane", () => {
    const updateParams = vi.fn();
    const { ui, openSideChat } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} updateParams={updateParams} />);

    fireEvent.click(screen.getByRole("button", { name: /Open agent dexter/i }));

    expect(openSideChat).not.toHaveBeenCalled();
    expect(updateParams).toHaveBeenCalledWith(
      {
        mode: "session",
        target: "dexter",
      },
      { title: "dexter" },
    );
  });

  it("renders the selected chat inside the Nexus pane when params carry a target", () => {
    const { ui } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(
      <Pane {...props} params={{ mode: "thread", target: "egregore-lens" }} />,
    );

    expect(screen.getByTestId("mock-side-chat").textContent).toBe(
      "thread:egregore-lens",
    );
    expect(
      screen.queryByRole("button", { name: /Open thread #egregore-lens/i }),
    ).toBeNull();
  });

  it("launches a new agent from the Agents section and opens its conversation", async () => {
    const updateParams = vi.fn();
    const invoke = vi
      .fn()
      .mockResolvedValue({ name: "ada", sessionId: "s_ada" });
    const { ui, refresh } = makeUi({
      ctx: {
        backend: { invoke },
        fail: vi.fn(),
      },
    } as never);
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} updateParams={updateParams} />);

    // Collapsed by default; the toggle lives in the Agents section head.
    fireEvent.click(screen.getByRole("button", { name: /Launch agent/i }));
    fireEvent.change(screen.getByLabelText("Agent name"), {
      target: { value: "ada" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Launch$/i }));

    await screen.findByRole("button", { name: /Launch agent/i });
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "claude",
      name: "ada",
    });
    expect(refresh).toHaveBeenCalled();
    expect(updateParams).toHaveBeenCalledWith(
      { mode: "session", target: "ada" },
      { title: "ada" },
    );
  });
});

describe("visible DM entry (Paul, dm m_c85870f9)", () => {
  it("each agent row offers a DM action that opens the dm conversation", () => {
    const openConversation = vi.fn();
    const { ui } = makeUi({ openConversation } as Partial<NexusUi>);
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} />);

    fireEvent.click(screen.getByRole("button", { name: "DM dexter" }));
    expect(openConversation).toHaveBeenCalledWith("dm", "dexter");
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeNexusContextPane } from "./NexusContextPane";

vi.mock("./Conversation", () => ({
  makeConversation: () =>
    function MockSideChat(props: { params: Record<string, unknown> }) {
      return (
        <div data-testid="mock-side-chat">
          <span data-testid="chat-label">{String(props.params.mode)}:{String(props.params.target)}</span>
          <output data-testid="chat-params">{JSON.stringify(props.params)}</output>
        </div>
      );
    },
}));

afterEach(cleanup);

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true, gatewayUrl: "http://gateway-a" },
  threads: [
    { name: "egregore-lens", members: ["watcher", "drafter"], lastAt: 100 },
    { name: "Nexus-lens", members: ["organizer"], lastAt: 90 },
  ],
  members: [
    {
      agentId: "agent-drafter",
      name: "drafter",
      sessionId: "s_drafter0001",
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
      screen.getByRole("button", { name: /Open agent drafter/i }),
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
        agentId: null, sessionId: null, gatewayUrl: null, node: null, me: null, suggestedName: null,
      },
      { title: "# egregore-lens" },
    );
  });

  it("selects an agent inside the current Nexus pane instead of opening another rail pane", () => {
    const updateParams = vi.fn();
    const { ui, openSideChat } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} updateParams={updateParams} />);

    fireEvent.click(screen.getByRole("button", { name: /Open agent drafter/i }));

    expect(openSideChat).not.toHaveBeenCalled();
    expect(updateParams).toHaveBeenCalledWith(
      {
        mode: "session",
        target: "drafter",
        agentId: "agent-drafter", sessionId: "s_drafter0001", gatewayUrl: "http://gateway-a", node: null, me: null, suggestedName: null,
      },
      { title: "drafter" },
    );
  });

  it("selects the peer session with its explicit node and keeps the bus DM qualified", () => {
    const updateParams = vi.fn();
    const openConversation = vi.fn();
    const remote = { ...snapshot.members[0]!, name: "drafter@box2", node: "box2", remote: true };
    const remoteSnapshot = { ...snapshot, members: [snapshot.members[0]!, remote] };
    const { ui } = makeUi({
      store: {
        getSnapshot: () => remoteSnapshot,
        subscribe: () => () => {},
      } as unknown as NexusUi["store"],
      openConversation,
    });
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} params={{ mode: "session", target: "drafter@box2", node: "box2" }} updateParams={updateParams} />);

    fireEvent.click(screen.getByRole("button", { name: "DM drafter@box2" }));
    expect(openConversation).toHaveBeenCalledWith("dm", "drafter@box2");
    fireEvent.click(screen.getByRole("button", { name: "Open agent drafter@box2" }));
    expect(updateParams).toHaveBeenCalledWith(expect.objectContaining({
      mode: "dm", target: "drafter@box2", agentId: "agent-drafter",
      sessionId: "s_drafter0001", gatewayUrl: "http://gateway-a", node: "box2",
    }), { title: "\u2709 drafter@box2" });

    fireEvent.click(screen.getByRole("button", { name: "Open agent drafter" }));
    expect(updateParams).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: "session", target: "drafter", agentId: "agent-drafter",
      sessionId: "s_drafter0001", gatewayUrl: "http://gateway-a", node: null,
    }), { title: "drafter" });

    fireEvent.click(screen.getByRole("button", { name: "Open thread #egregore-lens" }));
    expect(updateParams).toHaveBeenLastCalledWith(expect.objectContaining({
      mode: "thread", target: "egregore-lens", node: null,
    }), { title: "# egregore-lens" });
  });

  it("renders the selected chat inside the Nexus pane when params carry a target", () => {
    const { ui } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(
      <Pane {...props} params={{ mode: "thread", target: "egregore-lens" }} />,
    );

    expect(screen.getByTestId("chat-label").textContent).toBe(
      "thread:egregore-lens",
    );
    expect(
      screen.queryByRole("button", { name: /Open thread #egregore-lens/i }),
    ).toBeNull();
  });

  it("launches explicitly but requires human selection when the result lacks exact authority", async () => {
    const updateParams = vi.fn();
    const invoke = vi
      .fn()
      .mockResolvedValue({ name: "sender", sessionId: "s_sender" });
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
      target: { value: "sender" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Launch$/i }));

    await screen.findByRole("button", { name: /Launch agent/i });
    expect(invoke).toHaveBeenCalledWith("agent_launch", {
      kind: "claude",
      name: "sender",
      initialPrompt: "Load skills: lens-projects, nexus-bus, lens-commands",
    });
    expect(refresh).toHaveBeenCalled();
    expect(updateParams).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("Select the agent");
    expect(screen.queryByTestId("mock-side-chat")).toBeNull();
  });
});

describe("chooser exact session authority", () => {
  const exact = { mode: "session", target: "drafter", agentId: "agent-drafter", sessionId: "s_drafter0001", gatewayUrl: "http://gateway-a" };
  it.each(["agentId", "sessionId", "gatewayUrl"])("fails closed when restored %s is missing, despite a matching name", (missing) => {
    const { ui } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} params={{ ...exact, [missing]: undefined }} />);
    expect(screen.queryByTestId("mock-side-chat")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Select the agent");
  });
  it("never auto-selects the suggested name", () => {
    const { ui } = makeUi();
    const Pane = makeNexusContextPane(ui);
    const updateParams = vi.fn();
    render(<Pane {...props} updateParams={updateParams} params={{ suggestedName: "drafter" }} />);
    expect(screen.getByText("Suggested: drafter")).toBeTruthy();
    expect(updateParams).not.toHaveBeenCalled();
    expect(screen.queryByTestId("mock-side-chat")).toBeNull();
  });
  it("captures the clicked duplicate name's exact tuple, never the first matching name", () => {
    const duplicate = { ...snapshot.members[0], agentId: "other-agent", sessionId: "other-session" };
    const { ui } = makeUi({ store: { getSnapshot: () => ({ ...snapshot, members: [snapshot.members[0], duplicate] }), subscribe: () => () => {} } } as never);
    // useSyncExternalStore requires a stable snapshot.
    const duplicateSnapshot = ui.store.getSnapshot();
    vi.spyOn(ui.store, "getSnapshot").mockReturnValue(duplicateSnapshot);
    const Pane = makeNexusContextPane(ui);
    const updateParams = vi.fn();
    render(<Pane {...props} updateParams={updateParams} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Open agent drafter" })[1]);
    expect(updateParams).toHaveBeenCalledWith({ ...exact, agentId: "other-agent", sessionId: "other-session", node: null, me: null, suggestedName: null }, { title: "drafter" });
  });
  it("keeps the restored exact tuple when a name has been reused", () => {
    const { ui } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} params={{ ...exact, agentId: "original-agent", sessionId: "original-session" }} />);
    expect(JSON.parse(screen.getByTestId("chat-params").textContent!)).toMatchObject({ agentId: "original-agent", sessionId: "original-session" });
  });
  it("unmounts the session when Gateway changes and only reselects with the new source", () => {
    let current = snapshot;
    const { ui } = makeUi({ store: { getSnapshot: () => current, subscribe: () => () => {} } } as never);
    const Pane = makeNexusContextPane(ui);
    const updateParams = vi.fn();
    const rendered = render(<Pane {...props} params={exact} updateParams={updateParams} />);
    expect(screen.getByTestId("mock-side-chat")).toBeTruthy();
    current = { ...snapshot, status: { ...snapshot.status!, gatewayUrl: "http://gateway-b" } };
    rendered.rerender(<Pane {...props} params={exact} updateParams={updateParams} />);
    expect(screen.queryByTestId("mock-side-chat")).toBeNull();
    expect(updateParams).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open agent drafter" }));
    expect(updateParams).toHaveBeenCalledWith({ ...exact, gatewayUrl: "http://gateway-b", node: null, me: null, suggestedName: null }, { title: "drafter" });
  });
  it.each(["agentId", "sessionId", "gatewayUrl"])("does not select a roster entry without %s", (missing) => {
    const incomplete = { ...snapshot, status: { ...snapshot.status!, ...(missing === "gatewayUrl" ? { gatewayUrl: undefined } : {}) }, members: [{ ...snapshot.members[0], ...(missing !== "gatewayUrl" ? { [missing]: "" } : {}) }] };
    const { ui } = makeUi({ store: { getSnapshot: () => incomplete, subscribe: () => () => {} } } as never);
    const Pane = makeNexusContextPane(ui);
    const updateParams = vi.fn();
    render(<Pane {...props} updateParams={updateParams} />);
    fireEvent.click(screen.getByRole("button", { name: "Open agent drafter" }));
    expect(updateParams).not.toHaveBeenCalled();
  });
  it("keeps ordinary DM restoration unchanged", () => {
    const { ui } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} params={{ mode: "dm", target: "drafter", me: "human" }} />);
    expect(JSON.parse(screen.getByTestId("chat-params").textContent!)).toEqual({ mode: "dm", target: "drafter", me: "human" });
  });
});

describe("visible DM entry", () => {
  it("each agent row offers a DM action that opens the dm conversation", () => {
    const openConversation = vi.fn();
    const { ui } = makeUi({ openConversation } as Partial<NexusUi>);
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} />);

    fireEvent.click(screen.getByRole("button", { name: "DM drafter" }));
    expect(openConversation).toHaveBeenCalledWith("dm", "drafter");
  });
});

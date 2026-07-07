// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeNexusContextPane } from "./NexusContextPane";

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
    expect(screen.getByRole("button", { name: /Open thread #egregore-lens/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Open thread #Nexus-lens/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Open agent dexter/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Open agent internal/i })).toBeNull();
    expect(screen.queryByText(/Spawned from/i)).toBeNull();
  });

  it("opens the selected thread as a Nexus chat pane", () => {
    const { ui, openSideChat } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} />);

    fireEvent.click(screen.getByRole("button", { name: /Open thread #egregore-lens/i }));

    expect(openSideChat).toHaveBeenCalledTimes(1);
    expect(openSideChat.mock.calls[0]?.slice(0, 2)).toEqual([
      "thread",
      "egregore-lens",
    ]);
  });

  it("opens the selected agent session as a Nexus chat pane", () => {
    const { ui, openSideChat } = makeUi();
    const Pane = makeNexusContextPane(ui);
    render(<Pane {...props} />);

    fireEvent.click(screen.getByRole("button", { name: /Open agent dexter/i }));

    expect(openSideChat).toHaveBeenCalledTimes(1);
    expect(openSideChat.mock.calls[0]?.slice(0, 2)).toEqual([
      "session",
      "dexter",
    ]);
  });
});

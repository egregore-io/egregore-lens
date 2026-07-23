// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./index";
import { ChannelMessageTurn } from "./channelMessage";
import type {
  PluginContext,
  RailRender,
  SurfaceHeaderControls,
  SurfaceRender,
} from "./plugin-api";
import type { NexusRuntime } from "./model";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { resolveChatPaneBinding } from "@/ui/workbench/protocol";

const { mockListProviders } = vi.hoisted(() => ({
  mockListProviders: vi.fn(async () => ({ groups: [] })),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: mockListProviders,
  }),
}));

afterEach(() => {
  plugin.deactivate?.();
  cleanup();
  document.body.innerHTML = "";
  mockListProviders.mockClear();
});

// jsdom lacks ResizeObserver; the REAL Lens chat view (which conversation now
// renders through) observes content size.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as Record<string, unknown>).ResizeObserver ??= ResizeObserverStub;

function fakeCtx(
  overrides: {
    responses?: Record<string, unknown>;
    identity?: { name: string } | null;
    chatPlane?: PluginContext["chatPlane"] | null;
  } = {},
) {
  const bound = {
    surfaces: new Map<string, SurfaceRender>(),
    surfaceOptions: new Map<string, unknown>(),
    rail: new Map<string, unknown>(),
    commands: new Map<string, unknown>(),
    projectIntegrations: new Map<string, unknown>(),
  };
  const kv = new Map<string, unknown>();
  const eventHandlers = new Map<string, Set<(event: unknown) => void>>();
  const eventUnsubscribers: ReturnType<typeof vi.fn>[] = [];
  if (overrides.identity !== undefined && overrides.identity !== null) {
    kv.set("identity", overrides.identity);
  }
  const invoke = vi.fn(async (verb: string, _args?: unknown) => {
    const canned = overrides.responses?.[verb];
    if (canned instanceof Error) throw canned;
    if (typeof canned === "function") return canned(_args);
    if (canned !== undefined) return canned;
    if (verb === "thread_metadata") return { metadata: {} };
    if (
      verb === "add_thread_member" ||
      verb === "remove_thread_member" ||
      verb === "delete_thread" ||
      verb === "set_thread_description" ||
      verb === "rename_thread"
    ) {
      return { ok: true };
    }
    throw new Error(`unexpected verb ${verb}`);
  });
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: {
      bind: (id: string, r: SurfaceRender, options?: unknown) => {
        bound.surfaces.set(id, r);
        if (options) bound.surfaceOptions.set(id, options);
      },
    },
    rail: { bind: (id: string, r: unknown) => bound.rail.set(id, r) },
    commands: { bind: (id: string, r: unknown) => bound.commands.set(id, r) },
    projectIntegrations: {
      bind: (id: string, contribution: unknown) =>
        bound.projectIntegrations.set(id, contribution),
    },
    nav: { openSurface: vi.fn() },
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
        const unsubscribe = vi.fn(() => handlers.delete(handler));
        eventUnsubscribers.push(unsubscribe);
        return unsubscribe;
      },
    },
    terminal: { open: vi.fn(), registerProvider: vi.fn(() => vi.fn()) },
    fail: vi.fn(),
    chatPlane:
      overrides.chatPlane === null
        ? undefined
        : (overrides.chatPlane ?? createChatPlaneContract()),
  } as unknown as PluginContext;
  return {
    ctx,
    bound,
    invoke,
    kv,
    eventUnsubscribers,
    emitEvent: (stream: string, event: unknown) => {
      for (const handler of eventHandlers.get(stream) ?? []) handler(event);
    },
  };
}

const CONNECTED = {
  status: {
    configured: true,
    connected: true,
    gatewayUrl: "http://g",
    writeAuthenticated: true,
  },
  threads: {
    threads: [{ name: "core-leads", members: ["owner", "harbor"], lastAt: null }],
  },
  members: {
    members: [
      {
        agentId: "a1",
        name: "harbor",
        sessionId: "s_475",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: "deploy",
      },
      {
        agentId: "a2",
        name: "atlas",
        sessionId: "e_51",
        agent: "egregore",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ],
  },
  runtimes: {
    runtimes: [
      { name: "harbor", transport: "pty", presence: "online", harness: "claude" },
    ],
  },
};

function channelMessageMetadata(surfaceRole: "main" | "side") {
  return {
    author: {
      id: "s_harbor",
      name: "harbor",
      kind: "agent",
      harness: "claude",
      model: "claude-opus-4.8",
      currentWork: "deploy",
      summary: "deploy",
      presence: "online",
      lastSeen: Date.now(),
      sessionId: "s_harbor",
    },
    nexus: {
      mode: "thread",
      target: "egregore-lens",
      messageId: "m_123",
      surfaceRole,
    },
  };
}

function boundConversationHeader(bound: {
  surfaceOptions: Map<string, unknown>;
}): SurfaceHeaderControls {
  const HeaderRightControls = (
    bound.surfaceOptions.get("nexus-conversation") as
      | {
          HeaderRightControls?: SurfaceHeaderControls;
        }
      | undefined
  )?.HeaderRightControls;
  expect(HeaderRightControls).toBeTypeOf("function");
  return HeaderRightControls!;
}

function expectedExactConversationIdentity(
  gateway: string,
  agentId: string,
  sessionId: string,
) {
  const lane = JSON.stringify([gateway, agentId, sessionId]);
  return {
    chatId: `nexus:session:v1:${lane}`,
    sessionId,
    agentId,
    surfaceId: `nexus-conversation:v1:${lane}`,
  };
}

function exactIntegratorStreamMutation<T extends Record<string, unknown>>(
  mutation: T,
): T & {
  session: "harbor";
  gateway: "http://g";
  agentId: "a1";
  runtimeSessionId: "s_475";
} {
  return {
    session: "harbor",
    gateway: "http://g",
    agentId: "a1",
    runtimeSessionId: "s_475",
    ...mutation,
  };
}

describe("activate", () => {
  it("disposes fleet, session-stream, and PACT subscriptions on deactivate", () => {
    const { ctx, eventUnsubscribers } = fakeCtx();
    plugin.activate(ctx);

    expect(eventUnsubscribers).toHaveLength(3);
    plugin.deactivate?.();
    expect(
      eventUnsubscribers.every(
        (unsubscribe) => unsubscribe.mock.calls.length === 1,
      ),
    ).toBe(true);
  });

  it("requires the kernel:chat-plane capability before binding surfaces", () => {
    const { ctx, bound } = fakeCtx({ chatPlane: null });
    expect(() => plugin.activate(ctx)).toThrow(
      'Declare capability "kernel:chat-plane"',
    );
    expect(bound.surfaces.size).toBe(0);
  });

  it("binds every manifest-declared contribution", () => {
    const { ctx, bound } = fakeCtx();
    plugin.activate(ctx);
    expect([...bound.surfaces.keys()].sort()).toEqual(
      [
        "nexus",
        "nexus-agent-brief",
        "nexus-archived-threads",
        "nexus-context",
        "nexus-conversation",
        "nexus-pane",
        "nexus-side-chat",
        "nexus-thread-brief",
      ].sort(),
    );
    expect([...bound.rail.keys()]).toEqual(["nexus-section"]);
    expect([...bound.commands.keys()]).toEqual(["open-dashboard"]);
  });

  it("binds the conversation header controls through the header-right seat", () => {
    const { ctx, bound } = fakeCtx();
    plugin.activate(ctx);

    boundConversationHeader(bound);
  });

  it("restores one exact resolver identity from current Gateway, agent, and session params", async () => {
    const member = {
      agentId: "a_two",
      name: "duplicate",
      sessionId: "s_two",
      agent: "codex",
      presence: "online",
      currentWork: null,
    };
    const { ctx, bound } = fakeCtx({
      responses: { ...CONNECTED, members: { members: [member] } },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active={false} />);
    await screen.findByText("Gateway: http://g");

    expect(
      resolveChatPaneBinding({
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          target: "duplicate",
          agentId: "a_two",
          sessionId: "s_two",
        },
      }),
    ).toMatchObject({
      chatId: expectedExactConversationIdentity("http://g", "a_two", "s_two")
        .chatId,
      sessionId: "s_two",
      agentId: "a_two",
      title: "duplicate",
    });
  });

  it("fails closed for an ambiguous legacy name and keeps explicit duplicate-name lanes distinct", async () => {
    const members = [
      {
        agentId: "a_one",
        name: "duplicate",
        sessionId: "s_one",
        agent: "claude",
        presence: "online",
        currentWork: null,
      },
      {
        agentId: "a_two",
        name: "duplicate",
        sessionId: "s_two",
        agent: "codex",
        presence: "online",
        currentWork: null,
      },
    ];
    const { ctx, bound } = fakeCtx({
      responses: { ...CONNECTED, members: { members } },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active={false} />);
    await screen.findByText("Gateway: http://g");

    const legacy = resolveChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: { mode: "session", target: "duplicate" },
    });
    const first = resolveChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: {
        mode: "session",
        target: "duplicate",
        agentId: "a_one",
        sessionId: "s_one",
      },
    });
    const second = resolveChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: {
        mode: "session",
        target: "duplicate",
        agentId: "a_two",
        sessionId: "s_two",
      },
    });

    expect(legacy).toBeNull();
    expect(first).toMatchObject({
      chatId: expectedExactConversationIdentity("http://g", "a_one", "s_one")
        .chatId,
      sessionId: "s_one",
      agentId: "a_one",
    });
    expect(second).toMatchObject({
      chatId: expectedExactConversationIdentity("http://g", "a_two", "s_two")
        .chatId,
      sessionId: "s_two",
      agentId: "a_two",
    });
    expect(first?.chatId).not.toBe(second?.chatId);
  });

  it("opens side chats with resolver-owned conversation bindings", () => {
    const { ctx } = fakeCtx();
    const retargets: unknown[] = [];
    const onRetarget = (event: Event) => {
      if (event instanceof CustomEvent) retargets.push(event.detail);
    };
    window.addEventListener("lens:nexus-side-chat-params", onRetarget);
    try {
      plugin.activate(ctx);

      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-lane", {
          detail: { mode: "thread", target: "ops" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-lane", {
          detail: { mode: "session", target: "harbor" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-lane", {
          detail: { mode: "session", target: "atlas", placement: "split" },
        }),
      );

      expect(ctx.nav.openSurface).toHaveBeenCalledWith(
        "nexus-side-chat",
        { mode: "thread", target: "ops" },
        {
          title: "# ops",
          chatBinding: {
            resolverId: "lens.nexus.conversation",
            target: { mode: "thread", target: "ops" },
            bindingRef: {
              subject: {
                kind: "lens.plugins.nexus.thread",
                id: "ops",
                label: "#ops",
              },
              title: "# ops",
            },
            metadata: { mode: "thread", source: "nexus" },
          },
        },
      );
      expect(ctx.nav.openSurface).toHaveBeenCalledWith(
        "nexus-side-chat",
        { mode: "session", target: "harbor" },
        {
          title: "harbor",
          chatBinding: {
            resolverId: "lens.nexus.conversation",
            target: { mode: "session", target: "harbor" },
            bindingRef: {
              subject: {
                kind: "lens.plugins.nexus.agent",
                id: "harbor",
                label: "harbor",
              },
              title: "harbor",
            },
            metadata: { mode: "session", source: "nexus" },
          },
        },
      );
      expect(ctx.nav.openSurface).toHaveBeenCalledWith(
        "nexus-side-chat",
        { mode: "session", target: "atlas" },
        expect.objectContaining({
          title: "atlas",
          placement: "split",
          chatBinding: expect.objectContaining({
            resolverId: "lens.nexus.conversation",
            target: { mode: "session", target: "atlas" },
          }),
        }),
      );
      expect(retargets).toEqual([]);
    } finally {
      window.removeEventListener("lens:nexus-side-chat-params", onRetarget);
    }
  });

  it("routes side-chat author hovercards to a separate pane through plugin nav", async () => {
    const { ctx } = fakeCtx();
    plugin.activate(ctx);

    render(
      <ChannelMessageTurn
        content="deploying"
        role="assistant"
        metadata={channelMessageMetadata("side")}
      />,
    );

    fireEvent.pointerEnter(screen.getByText("harbor"), {
      pointerType: "mouse",
    });
    await waitFor(() =>
      expect(document.querySelector(".nx-hovercard")).toBeTruthy(),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open in separate pane" }),
    );

    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-side-chat",
      { mode: "session", target: "harbor" },
      expect.objectContaining({
        title: "harbor",
        placement: "split",
        chatBinding: expect.objectContaining({
          resolverId: "lens.nexus.conversation",
          target: { mode: "session", target: "harbor" },
        }),
      }),
    );
  });
});

describe("rail", () => {
  it("filters the agents rail live from the funnel menu", async () => {
    const withAgents = {
      ...CONNECTED,
      members: {
        members: [
          ...CONNECTED.members.members,
          {
            agentId: "a3",
            name: "warden",
            sessionId: "s_wren12345",
            agent: "codex",
            role: null,
            presence: "online",
            currentWork: "archive review",
          },
          {
            agentId: "a4",
            name: "dean",
            sessionId: "s_dean12345",
            agent: "opencode",
            role: null,
            presence: "offline",
            currentWork: null,
          },
        ],
      },
    };
    const { ctx, bound } = fakeCtx({
      responses: withAgents,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Rail = bound.rail.get("nexus-section") as RailRender;
    render(<Rail />);

    await screen.findByText("harbor");
    expect(screen.getByText("warden")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Filter agents" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "codex" }));

    expect(screen.queryByText("harbor")).toBeNull();
    expect(screen.getByText("warden")).toBeTruthy();
    expect(screen.getByText("archive review")).toBeTruthy();
  });

  it("renames a channel from the context menu inline input", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Rail = bound.rail.get("nexus-section") as RailRender;
    render(<Rail />);

    await screen.findByText("core-leads");
    const row = screen.getByText("core-leads").closest("button");
    expect(row).toBeTruthy();
    fireEvent.contextMenu(row!, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename channel" }));
    const input = screen.getByLabelText("Rename core-leads");
    fireEvent.change(input, { target: { value: "ops-room" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("rename_thread", {
        name: "core-leads",
        newName: "ops-room",
      }),
    );
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      { mode: "thread", target: "ops-room" },
      { title: "# ops-room" },
      // C16: openConversation now self-declares its own context (4th arg).
      {
        subject: {
          kind: "lens.plugins.nexus.thread",
          id: "ops-room",
          label: "ops-room",
        },
        purpose: "lens.auxiliary",
      },
    );
  });

  it("deletes a channel from the context menu after confirmation and refreshes the registry", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Rail = bound.rail.get("nexus-section") as RailRender;
    render(<Rail />);

    await screen.findByText("core-leads");
    const row = screen.getByText("core-leads").closest("button");
    expect(row).toBeTruthy();
    fireEvent.contextMenu(row!, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete channel" }));
    expect(screen.getByRole("dialog").textContent).toContain(
      "Delete #core-leads?",
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete channel" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("delete_thread", {
        name: "core-leads",
      }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "threads"),
      ).toHaveLength(2),
    );
  });

  it("archives a channel only in the Lens rail projection without adding rail navigation", async () => {
    const responses = {
      ...CONNECTED,
      threads: {
        threads: [
          { name: "core-leads", members: ["owner", "harbor"], lastAt: null },
          { name: "standup", members: ["owner"], lastAt: null },
        ],
      },
    };
    const { ctx, bound, invoke, kv } = fakeCtx({
      responses,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Rail = bound.rail.get("nexus-section") as RailRender;
    render(<Rail />);

    await screen.findByText("core-leads");
    expect(screen.getByText("standup")).toBeTruthy();
    const row = screen.getByText("core-leads").closest("button");
    expect(row).toBeTruthy();
    fireEvent.contextMenu(row!, { clientX: 80, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive channel" }));

    expect(kv.get("archivedThreads")).toEqual(["core-leads"]);
    expect(screen.queryByText("core-leads")).toBeNull();
    expect(screen.getByText("standup")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith("delete_thread", expect.anything());
    expect(
      screen.queryByRole("button", { name: "Open archived threads" }),
    ).toBeNull();
  });
});

describe("dashboard", () => {
  it("renders tiles from live reads and hides internal egregore agents", async () => {
    const { ctx, bound } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    await waitFor(() =>
      expect(screen.getByText("1 on the bus · 1 online")).toBeTruthy(),
    );
    expect(screen.getByText("Channels")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull(); // identity set → no wizard
  });

  it("offers sign-in when connected but not write-authenticated, even with a stored renderer identity", async () => {
    // Owner's candidate repro (thread m_dce1533b): the gateway's member list
    // shows the same human and the renderer identity echo looks signed-in,
    // but THIS backend holds no cookie+csrf pair for THIS gateway — the
    // composer send would die at the socket. The dashboard must surface a
    // reachable sign-in affordance keyed off status.writeAuthenticated,
    // never off the renderer identity key.
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: {
          configured: true,
          connected: true,
          gatewayUrl: "http://g",
          writeAuthenticated: false,
        },
        login: { ok: true, name: "Operator" },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);

    const banner = await screen.findByTestId("nexus-signin");
    expect(banner.textContent).toMatch(/sign in/i);
    // No auto-modal: the affordance is a button, the wizard opens on demand
    // (the modal must never hold the app hostage — Owner, 2026-07-05).
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Your name"), {
      target: { value: "Operator" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("login", {
        name: "Operator",
        password: "hunter2",
      }),
    );
  });

  it("shows no sign-in affordance once the backend is write-authenticated", async () => {
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: {
          configured: true,
          connected: true,
          gatewayUrl: "http://g",
          writeAuthenticated: true,
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    await waitFor(() =>
      expect(screen.getByText("1 on the bus · 1 online")).toBeTruthy(),
    );
    expect(screen.queryByTestId("nexus-signin")).toBeNull();
  });

  it("first boot: wizard LOGS IN (name+password) and stores the identity", async () => {
    const { ctx, bound, invoke, kv } = fakeCtx({
      responses: { ...CONNECTED, login: { ok: true, name: "Operator" } },
      identity: null,
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Your name"), {
      target: { value: "Operator" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("login", {
        name: "Operator",
        password: "hunter2",
      }),
    );
    expect(kv.get("identity")).toEqual({ name: "Operator", registered: true });
  });

  it("gateway down renders the loud banner, never a silent empty", async () => {
    const { ctx, bound } = fakeCtx({
      responses: {
        status: {
          configured: true,
          connected: false,
          gatewayUrl: "http://g",
          error: "unreachable",
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("unreachable");
    expect(screen.getByText("Retry connection")).toBeTruthy();
  });

  it("launches an agent from the Agents view and opens its terminal", async () => {
    const responses = {
      ...CONNECTED,
      agent_launch: { name: "alpha", sessionId: "s_alpha" },
    };
    const { ctx, bound, invoke } = fakeCtx({
      responses,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(
      <Dashboard params={{ view: "agents" }} updateParams={() => {}} active />,
    );

    await screen.findByTestId("nexus-agents");
    fireEvent.change(screen.getByLabelText("Harness"), {
      target: { value: "codex" },
    });
    fireEvent.change(screen.getByLabelText("Agent name"), {
      target: { value: "alpha" },
    });
    fireEvent.change(screen.getByLabelText("Role"), {
      target: { value: "reviewer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: "codex",
        name: "alpha",
        role: "reviewer",
      }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "members"),
      ).toHaveLength(2),
    );
    expect(ctx.terminal?.open).toHaveBeenCalledWith(
      {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "alpha",
          title: "alpha",
          writable: true,
          resizePty: true,
        },
      },
      { title: "alpha — shared terminal", placement: "split" },
    );
  });

  it("renders launch errors loudly in the Agents view", async () => {
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        agent_launch: new Error("name already taken"),
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(
      <Dashboard params={{ view: "agents" }} updateParams={() => {}} active />,
    );

    await screen.findByTestId("nexus-agents");
    fireEvent.change(screen.getByLabelText("Agent name"), {
      target: { value: "alpha" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("name already taken");
    expect(ctx.fail).toHaveBeenCalledWith(
      "nexus.agent_launch",
      expect.any(Error),
    );
  });
});

describe("conversation", () => {
  it("thread mode: renders history and posts through nexus.post", async () => {
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: {
          entries: [
            { from: "harbor", when: 1000, summary: null, body: "deploying" },
            { from: "Operator", when: 2000, summary: null, body: "good" },
          ],
        },
        post: { ok: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const intervalSpy = vi.spyOn(window, "setInterval");
    render(
      <Conversation
        params={{ mode: "thread", target: "core-leads" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByText("deploying");
    expect(screen.getByText("good")).toBeTruthy();
    expect(
      document.querySelectorAll('[data-testid="channel-message"]'),
    ).toHaveLength(2);
    // Reported state only: there is no model-switch command, so no model
    // chip/picker affordance may render at all — a picker writing local
    // storage would fabricate state the runtime never acknowledged.
    expect(
      screen.queryByTitle("No model selected. Click to pick one."),
    ).toBeNull();
    expect(intervalSpy.mock.calls.some(([, delay]) => delay === 2000)).toBe(
      false,
    );
    const initialReads = invoke.mock.calls.filter(
      ([verb]) => verb === "thread_history",
    ).length;
    emitEvent("fleet", { kind: "message", thread: "core-leads" });
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "thread_history"),
      ).toHaveLength(initialReads + 1),
    );
    const readsAfterSinglePush = invoke.mock.calls.filter(
      ([verb]) => verb === "thread_history",
    ).length;
    emitEvent("fleet", { kind: "message", thread: "core-leads" });
    emitEvent("fleet", { kind: "message", thread: "core-leads" });
    emitEvent("fleet", { kind: "message", thread: "core-leads" });
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "thread_history"),
      ).toHaveLength(readsAfterSinglePush + 1),
    );
    fireEvent.change(screen.getByPlaceholderText("Message # core-leads…"), {
      target: { value: "onward" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("post", {
        thread: "core-leads",
        message: "onward",
      }),
    );
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "thread_history"),
    ).toHaveLength(readsAfterSinglePush + 1);
    intervalSpy.mockRestore();
  });

  it("keeps a visible main thread hydrated when a side pane takes focus", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: {
          entries: [
            { from: "harbor", when: 1000, summary: null, body: "stay visible" },
          ],
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const view = render(
      <Conversation
        params={{ mode: "thread", target: "core-leads" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByText("stay visible");
    const reads = invoke.mock.calls.filter(
      ([verb]) => verb === "thread_history",
    ).length;

    view.rerender(
      <Conversation
        params={{ mode: "thread", target: "core-leads" }}
        updateParams={() => {}}
        active={false}
      />,
    );

    expect(screen.getByText("stay visible")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "thread_history"),
    ).toHaveLength(reads);
  });

  it("DM mode refreshes from pushed message facts without polling or posting", async () => {
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        dm_history: {
          entries: [
            { from: "prism", when: 1000, summary: null, body: "incoming" },
          ],
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const intervalSpy = vi.spyOn(window, "setInterval");
    render(
      <Conversation
        params={{ mode: "dm", target: "prism" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByText("incoming");
    const initialReads = invoke.mock.calls.filter(
      ([verb]) => verb === "dm_history",
    ).length;
    emitEvent("fleet", { kind: "message", dm: "prism" });
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "dm_history"),
      ).toHaveLength(initialReads + 1),
    );
    expect(intervalSpy.mock.calls.some(([, delay]) => delay === 2000)).toBe(
      false,
    );
    // The authenticated human DM lane KEEPS its composer (only synthetic
    // agent-viewpoint lanes are read-only) — the refresh above must come
    // from the push fact, never from posting.
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    intervalSpy.mockRestore();
  });

  it("human DM mode submits through the shared composer", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        dm_history: { entries: [] },
        dm: { ok: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "dm", target: "prism" }}
        updateParams={() => {}}
        active
      />,
    );

    fireEvent.change(await screen.findByPlaceholderText("DM prism…"), {
      target: { value: "hello over the wire" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("dm", {
        name: "prism",
        message: "hello over the wire",
      }),
    );
  });

  it("session surface offers sign-in in place and keeps the composer draft", async () => {
    // The exact Owner click path (Prism, dm m_4079e6ae + m_20c9ea5a): blocked
    // IN the conversation, pressing Send while signed out must make ZERO
    // prompt/send calls, keep the draft, and open the visible sign-in; after
    // login flips readiness, the banner/dialog retire, the SAME draft
    // remains, and one click yields exactly one prompt.
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      status: {
        configured: true,
        connected: true,
        gatewayUrl: "http://g",
        writeAuthenticated: false,
      },
      observe_tail: { events: [], live: true },
      login: { ok: true, name: "Operator" },
      prompt: { ok: true },
    };
    const { ctx, bound, invoke } = fakeCtx({
      responses,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "harbor",
          agentId: "a1",
          sessionId: "s_475",
          view: "chat",
        }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByTestId("nexus-signin");
    const input = screen.getByPlaceholderText(
      "Prompt session — injects a turn into harbor's session…",
    ) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "hello candidate" } });

    // Signed-out Send: zero backend sends, draft kept, sign-in opens.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "prompt" || verb === "dm"),
    ).toHaveLength(0);
    expect(
      (
        screen.getByPlaceholderText(
          "Prompt session — injects a turn into harbor's session…",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("hello candidate");

    // Login rotates readiness: the NEXT status read reports send-ready.
    responses.status = {
      configured: true,
      connected: true,
      gatewayUrl: "http://g",
      writeAuthenticated: true,
    };
    fireEvent.change(screen.getByLabelText("Your name"), {
      target: { value: "Operator" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("login", {
        name: "Operator",
        password: "hunter2",
      }),
    );

    // Affordances retire themselves; the SAME draft remains.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByTestId("nexus-signin")).toBeNull();
    const after = screen.getByPlaceholderText(
      "Prompt session — injects a turn into harbor's session…",
    ) as HTMLTextAreaElement;
    expect(after.value).toBe("hello candidate");

    // One click -> exactly one prompt.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1),
    );
    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({ name: "harbor", message: "hello candidate" }),
    );
  });

  it("disconnected status never sends and keeps the draft", async () => {
    // A chat mutation must never race ahead of authoritative write
    // readiness (Prism, dm m_b8b8ecc5): with status unknown (read failed) or
    // disconnected, Send makes zero calls, keeps the draft, and does NOT
    // open the wizard — the gateway affordances stay the visible signal.
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: {
          configured: true,
          connected: false,
          gatewayUrl: "http://g",
          writeAuthenticated: false,
          error: "gateway unreachable",
        },
        observe_tail: { events: [], live: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "harbor",
          agentId: "a1",
          sessionId: "s_475",
          view: "chat",
        }}
        updateParams={() => {}}
        active
      />,
    );

    const input = (await screen.findByPlaceholderText(
      "Prompt session — injects a turn into harbor's session…",
    )) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "racing send" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "prompt" || verb === "dm"),
    ).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      (
        screen.getByPlaceholderText(
          "Prompt session — injects a turn into harbor's session…",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("racing send");
  });

  it("disconnected gateway never sends even when writeAuthenticated is stale-true", async () => {
    // Bravo's blocker 1: send-ready = connected===true AND
    // writeAuthenticated===true. A stale-true auth flag on a disconnected
    // status must not reach ui.send.
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: {
          configured: true,
          connected: false,
          gatewayUrl: "http://g",
          writeAuthenticated: true,
          error: "gateway down",
        },
        observe_tail: { events: [], live: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "harbor",
          agentId: "a1",
          sessionId: "s_475",
          view: "chat",
        }}
        updateParams={() => {}}
        active
      />,
    );

    const input = (await screen.findByPlaceholderText(
      "Prompt session — injects a turn into harbor's session…",
    )) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "stale ready" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      invoke.mock.calls.filter(
        ([verb]) => verb === "prompt" || verb === "dm" || verb === "steer",
      ),
    ).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      (
        screen.getByPlaceholderText(
          "Prompt session — injects a turn into harbor's session…",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("stale ready");
  });

  it("active-turn steer path honors the same readiness guard", async () => {
    // Bravo's blocker 2: the auto-steer composer path must not bypass the
    // auth guard — signed-out steer opens sign-in, sends nothing, keeps
    // the draft.
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: {
          configured: true,
          connected: true,
          gatewayUrl: "http://g",
          writeAuthenticated: false,
        },
        observe_tail: {
          events: [],
          live: true,
          turnActive: false,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 3,
            revision: 3,
            commands: [],
          },
        },
        steer: { accepted: true, delivery: "native_steer", turnId: "turn_1" },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    const input = await screen.findByRole("textbox");
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: true,
        sourceEventId: "ws-tool-loop-active",
      }),
    );
    await screen.findByRole("button", { name: "Stop" });
    fireEvent.change(input, { target: { value: "steer while signed out" } });
    fireEvent.click(
      await screen.findByRole("button", { name: "Steer message" }),
    );

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(
        ([verb]) => verb === "steer" || verb === "prompt" || verb === "dm",
      ),
    ).toHaveLength(0);
    expect((input as HTMLTextAreaElement).value).toBe("steer while signed out");
  });

  it("visible session Stop interrupts the active turn exactly once (LP11)", async () => {
    // Prism m_50144b46: the Stop control died in the chat-plane stop() no-op.
    // One visible Stop must produce exactly one backend interrupt carrying a
    // clientMessageId; thread/DM surfaces must not gain the wired stop.
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          turnActive: false,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "interrupt_and_send",
            seq: 3,
            revision: 3,
            commands: [],
          },
        },
        interrupt: {
          interrupted: true,
          commandId: "cmd_9",
          state: "completed",
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByRole("textbox");
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: true,
        sourceEventId: "ws-turn-active",
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));

    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "interrupt"),
      ).toHaveLength(1),
    );
    const [, args] = invoke.mock.calls.find(([verb]) => verb === "interrupt")!;
    expect((args as { name: string }).name).toBe("harbor");
    const clientMessageId = (args as { clientMessageId?: unknown })
      .clientMessageId;
    expect(typeof clientMessageId).toBe("string");
    expect((clientMessageId as string).length).toBeGreaterThan(0);
  });

  it("thread surface paints no wired Stop (LP11 scope guard)", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: { ...CONNECTED },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "thread", target: "core-leads", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByRole("textbox");
    // No active-turn Stop affordance exists on a thread lane, and no
    // interrupt verb can ever be produced from it.
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "interrupt"),
    ).toHaveLength(0);
  });

  it("agent-viewpoint DM mode (params.me) stays read-only", async () => {
    // A synthetic agent<->agent DM lane is a READ view — a composer there
    // would impersonate (Owner, 2026-07-05). Only that lane hides it.
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        dm_history: {
          entries: [{ from: "harbor", when: 1, summary: null, body: "yo" }],
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "dm", target: "prism", me: "harbor" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByText("yo");
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.queryByPlaceholderText("DM prism…")).toBeNull();
  });

  it("edits only the thread description from the hero", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: { entries: [] },
        thread_metadata: { metadata: { description: "Launch room" } },
        set_thread_description: { ok: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "thread", target: "core-leads" }}
        updateParams={() => {}}
        active
      />,
    );

    // Description renders on the intro hero row with the member count joined
    // (#41): "Launch room · 2 members".
    await screen.findByText(/Launch room/);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const textarea = screen.getByPlaceholderText(
      "Add a description for #core-leads… (Enter to save, Esc to cancel)",
    );
    fireEvent.change(textarea, { target: { value: "Night ops" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("set_thread_description", {
        name: "core-leads",
        description: "Night ops",
      }),
    );
    expect(screen.getByText(/Night ops/)).toBeTruthy();
  });

  it("renders channel extras through the header-right controls seat", async () => {
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: { entries: [] },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const HeaderRightControls = boundConversationHeader(bound);
    render(
      <HeaderRightControls
        active
        pane={
          {
            active: true,
            params: { mode: "thread", target: "core-leads" },
          } as never
        }
        updateParams={() => {}}
      />,
    );

    await waitFor(() => expect(screen.getByText("◇ 2 members")).toBeTruthy());
    expect(document.querySelector("[data-nxw-extras]")).toBeTruthy();
  });

  it("adds a registered non-member from the active thread header and refreshes the registry", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        members: {
          members: [
            ...CONNECTED.members.members,
            {
              agentId: "a3",
              name: "liv",
              sessionId: "s_liv",
              agent: "codex",
              role: null,
              presence: "online",
              currentWork: "reviewing",
            },
          ],
        },
        thread_history: { entries: [] },
        add_thread_member: { ok: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const HeaderRightControls = boundConversationHeader(bound);
    render(
      <HeaderRightControls
        active
        pane={
          {
            active: true,
            params: { mode: "thread", target: "core-leads" },
          } as never
        }
        updateParams={() => {}}
      />,
    );

    await screen.findByRole("button", { name: "Add member" });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect(screen.getByRole("dialog", { name: "Add members" })).toBeTruthy();
    expect(screen.queryByLabelText("Channel name")).toBeNull();
    expect(screen.queryByRole("option", { name: /hugo/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "liv" }));
    fireEvent.click(screen.getByRole("button", { name: "Add members" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("add_thread_member", {
        name: "core-leads",
        member: "liv",
      }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "threads"),
      ).toHaveLength(2),
    );
  });

  it("removes an existing member from the active thread header and refreshes the registry", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: { entries: [] },
        remove_thread_member: { ok: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const HeaderRightControls = boundConversationHeader(bound);
    render(
      <HeaderRightControls
        active
        pane={
          {
            active: true,
            params: { mode: "thread", target: "core-leads" },
          } as never
        }
        updateParams={() => {}}
      />,
    );

    await screen.findByRole("button", { name: "Remove member" });
    fireEvent.click(screen.getByRole("button", { name: "Remove member" }));
    expect(screen.getByRole("dialog", { name: "Remove members" })).toBeTruthy();
    expect(screen.queryByLabelText("Channel name")).toBeNull();
    expect(screen.getByRole("option", { name: "harbor" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "atlas" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "harbor" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove members" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("remove_thread_member", {
        name: "core-leads",
        member: "harbor",
      }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "threads"),
      ).toHaveLength(2),
    );
  });

  it("thread history failures surface visibly instead of rendering a silent empty transcript", async () => {
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: new Error("thread_history boom"),
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "thread", target: "core-leads" }}
        updateParams={() => {}}
        active
      />,
    );

    await waitFor(() =>
      expect(ctx.fail).toHaveBeenCalledWith(
        "nexus.history(core-leads)",
        expect.any(Error),
      ),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load #core-leads");
    expect(alert.textContent).toContain("thread_history boom");
    expect(
      document.querySelectorAll('[data-testid="channel-message"]'),
    ).toHaveLength(0);
  });

  it("session mode opens ON the transcript (the brief rides the right rail, not the main lane)", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: { events: [], live: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const intervalSpy = vi.spyOn(window, "setInterval");
    render(
      <Conversation
        params={{ mode: "session", target: "harbor" }}
        updateParams={() => {}}
        active
      />,
    );
    // Messages/history stay visible in main: no brief takeover here — the
    // brief opens separately in the right rail (openAgentSession).
    await screen.findByTestId("nexus-conversation");
    expect(screen.queryByTestId("nexus-conversation-brief")).toBeNull();
    expect(intervalSpy.mock.calls.some(([, delay]) => delay === 2000)).toBe(
      false,
    );
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "observe_tail"),
    ).toHaveLength(1);
    intervalSpy.mockRestore();
  });

  it("supplies the exact-session catalog to the shared picker and changes only desired state in flight", async () => {
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: true,
            steerCapability: "native_steer",
            seq: 1,
            revision: 1,
            commands: [],
          },
        },
        models: {
          agentId: "a1",
          sessionId: "s_475",
          runtimeId: "runtime-harbor",
          adapterGeneration: "adapter-1",
          catalogRevision: "catalog-1",
          availability: "selectable",
          models: [
            {
              id: "target-model",
              displayName: "Target Model",
              providerId: "target-provider",
            },
          ],
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    const trigger = await screen.findByTitle(
      "No model selected. Click to pick one.",
    );
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    const target = await screen.findByRole("menuitemcheckbox", {
      name: /Target Model/,
    });
    expect(invoke).toHaveBeenCalledWith("models", {
      name: "harbor",
      agentId: "a1",
      sessionId: "s_475",
    });
    expect(mockListProviders).not.toHaveBeenCalled();
    expect(target.getAttribute("data-disabled")).toBeNull();

    fireEvent.click(target);
    await screen.findByTitle(
      "Selected target-model for the next turn. No model is reported as running. Click to switch model.",
    );
    expect(
      screen.queryByTitle("Running target-model. Click to switch model."),
    ).toBeNull();
    expect(invoke.mock.calls.some(([verb]) => verb === "prompt")).toBe(false);

    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "queue_snapshot",
        commands: [],
        queueRevision: 1,
        queueSequence: 1,
        turnActive: true,
      }),
    );
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "command_receipt",
        commandKind: "harness.prompt",
        commandId: "cmd-model-1",
        clientId: "client-model-1",
        sessionId: "s_475",
        state: "completed",
        revision: 2,
        seq: 2,
        callerId: "s_operator",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_operator",
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "target-model",
            runtimeId: "runtime-harbor",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-ack-1",
          },
        },
      }),
    );
    await screen.findByTitle("Running target-model. Click to switch model.");
  });

  it("submits one frozen configured prompt and retries its exact failed selection under a fresh id", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 1,
            revision: 1,
            commands: [],
          },
        },
        models: {
          agentId: "a1",
          sessionId: "s_475",
          runtimeId: "runtime-harbor",
          adapterGeneration: "adapter-1",
          catalogRevision: "catalog-1",
          availability: "selectable",
          models: [
            { id: "model-one", displayName: "Model One" },
            { id: "model-two", displayName: "Model Two" },
          ],
        },
        prompt: (args: unknown) => {
          const prompt = args as Record<string, unknown>;
          promptCalls.push(prompt);
          return {
            commandId: `cmd-${promptCalls.length}`,
            clientMessageId: prompt.clientMessageId,
            sessionId: "s_475",
            state: "queued",
            revision: promptCalls.length,
            seq: promptCalls.length,
          };
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    const modelTrigger = await screen.findByTitle(
      "No model selected. Click to pick one.",
    );
    fireEvent.pointerDown(modelTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(modelTrigger);
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: /Model One/ }),
    );

    const input = screen.getByPlaceholderText(
      "Prompt session — injects a turn into harbor's session…",
    );
    fireEvent.change(input, { target: { value: "same configured text" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(promptCalls).toHaveLength(1));
    const first = promptCalls[0];
    expect(first).toMatchObject({
      name: "harbor",
      agentId: "a1",
      sessionId: "s_475",
      message: "same configured text",
      clientMessageId: expect.stringMatching(/^lens:nexus:hugo:/),
      modelSelection: {
        catalogRevision: "catalog-1",
        modelId: "model-one",
        expectedSessionId: "s_475",
        expectedRuntimeId: "runtime-harbor",
        expectedAdapterGeneration: "adapter-1",
      },
    });
    expect(
      screen.queryByTitle("Running model-one. Click to switch model."),
    ).toBeNull();

    const firstClientId = first.clientMessageId as string;
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "command_receipt",
        commandKind: "harness.prompt",
        commandId: "cmd-1",
        clientId: firstClientId,
        sessionId: "s_475",
        state: "failed",
        revision: 2,
        seq: 2,
        callerId: "s_operator",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_operator",
        error: { code: -32001, message: "model apply failed" },
      }),
    );
    const retry = await screen.findByRole("button", {
      name: "Retry exact prompt",
    });

    const selectedTrigger = screen.getByTitle(
      "Selected model-one for the next turn. No model is reported as running. Click to switch model.",
    );
    fireEvent.pointerDown(selectedTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(selectedTrigger);
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: /Model Two/ }),
    );
    fireEvent.click(retry);

    await waitFor(() => expect(promptCalls).toHaveLength(2));
    const second = promptCalls[1];
    expect(second).toMatchObject({
      message: "same configured text",
      modelSelection: {
        catalogRevision: "catalog-1",
        modelId: "model-one",
        expectedSessionId: "s_475",
        expectedRuntimeId: "runtime-harbor",
        expectedAdapterGeneration: "adapter-1",
      },
    });
    expect(second.clientMessageId).not.toBe(firstClientId);
    expect(
      screen.queryByRole("button", { name: "Retry exact prompt" }),
    ).toBeNull();
    expect(
      screen.queryByTitle("Running model-one. Click to switch model."),
    ).toBeNull();

    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "command_receipt",
        commandKind: "harness.prompt",
        commandId: "cmd-2",
        clientId: second.clientMessageId,
        sessionId: "s_475",
        state: "completed",
        revision: 3,
        seq: 3,
        callerId: "s_operator",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_operator",
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "model-one",
            runtimeId: "runtime-harbor",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-retry",
          },
        },
      }),
    );
    await screen.findByTitle(
      "Selected model-two for the next turn. Running model-one. Click to switch model.",
    );
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "prompt"),
    ).toHaveLength(2);
  });

  it("hydrates a mounted session pane even while a side pane owns focus", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        session_transcript: {
          events: [
            {
              id: "mounted-history",
              messageId: "mounted-history",
              role: "operator",
              when: 1,
              text: "mounted history stays visible",
            },
          ],
          has_before: false,
          has_after: false,
          cursors: {
            before: { row_id: "turn-1", seq: 0 },
            after: { row_id: "turn-1", seq: 0 },
          },
          head: { root_id: "root-1", revision: 1 },
        },
        observe_tail: { events: [], live: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const view = render(
      <Conversation
        params={{ mode: "session", target: "harbor" }}
        updateParams={() => {}}
        active={false}
      />,
    );

    await screen.findByText("mounted history stays visible");

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "observe_tail"),
    ).toHaveLength(1);
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(1);

    view.rerender(
      <Conversation
        params={{ mode: "session", target: "harbor" }}
        updateParams={() => {}}
        active
      />,
    );

    expect(screen.getByText("mounted history stays visible")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "observe_tail"),
    ).toHaveLength(1);
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(1);
  });

  it("keeps two mounted exact-session panes on independent live projections", async () => {
    const members = [
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_old",
        agent: "codex",
        presence: "online",
        currentWork: null,
      },
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_new",
        agent: "codex",
        presence: "online",
        currentWork: null,
      },
    ];
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        members: { members },
        queue_snapshot: (args: unknown) => ({
          target: "worker",
          sessionId: (args as { sessionId: string }).sessionId,
          turnActive: false,
          steerCapability: "native_steer",
          seq: 0,
          revision: 0,
          commands: [],
        }),
        observe_tail: (args: unknown) => {
          const sessionId = (args as { sessionId: string }).sessionId;
          return {
            events: [
              {
                id: `row:${sessionId}`,
                messageId: `row:${sessionId}`,
                role: "agent",
                when: sessionId === "s_old" ? 1 : 2,
                text: `live:${sessionId}`,
              },
            ],
            live: true,
            queue: {
              target: "worker",
              sessionId,
              turnActive: false,
              steerCapability: "native_steer",
              seq: 0,
              revision: 0,
              commands: [],
            },
          };
        },
        session_transcript: {
          events: [],
          has_before: false,
          has_after: false,
          cursors: { before: null, after: null },
          head: { root_id: "root-shared", revision: 1 },
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;

    render(
      <>
        <Conversation
          params={{
            mode: "session",
            target: "worker",
            agentId: "a_shared",
            sessionId: "s_old",
          }}
          updateParams={() => {}}
          active={false}
        />
        <Conversation
          params={{
            mode: "session",
            target: "worker",
            agentId: "a_shared",
            sessionId: "s_new",
          }}
          updateParams={() => {}}
          active={false}
        />
      </>,
    );

    await screen.findByText("live:s_old");
    await screen.findByText("live:s_new");
    const chatIds = [
      ...document.querySelectorAll<HTMLElement>("[data-chat-id]"),
    ].map((node) => node.dataset.chatId);
    expect(chatIds).toEqual(
      expect.arrayContaining([
        expectedExactConversationIdentity("http://g", "a_shared", "s_old")
          .chatId,
        expectedExactConversationIdentity("http://g", "a_shared", "s_new")
          .chatId,
      ]),
    );
    expect(new Set(chatIds)).toHaveLength(2);
    const observeCalls = invoke.mock.calls.filter(
      ([verb]) => verb === "observe_tail",
    );
    expect(observeCalls).toEqual(
      expect.arrayContaining([
        [
          "observe_tail",
          { name: "worker", agentId: "a_shared", sessionId: "s_old" },
        ],
        [
          "observe_tail",
          { name: "worker", agentId: "a_shared", sessionId: "s_new" },
        ],
      ]),
    );
  });

  it("rebinds one mounted exact-session pane when the connected Gateway changes", async () => {
    let gatewayUrl = "http://gateway-a";
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: () => ({
          ...CONNECTED.status,
          gatewayUrl,
        }),
        set_gateway_url: (args: unknown) => {
          gatewayUrl = (args as { url: string }).url;
          return { ok: true };
        },
        queue_snapshot: {
          target: "harbor",
          sessionId: "s_475",
          turnActive: false,
          steerCapability: "native_steer",
          seq: 0,
          revision: 0,
          commands: [],
        },
        observe_tail: () => ({
          events: [
            {
              id: `live:${gatewayUrl}`,
              messageId: `live:${gatewayUrl}`,
              role: "agent",
              when: gatewayUrl.endsWith("-a") ? 1 : 2,
              text: `live:${gatewayUrl}`,
            },
          ],
          live: true,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 0,
            revision: 0,
            commands: [],
          },
        }),
        session_transcript: {
          events: [],
          has_before: false,
          has_after: false,
          cursors: { before: null, after: null },
          head: { root_id: "root-harbor", revision: 1 },
        },
        observe_stop: { ok: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    const Conversation = bound.surfaces.get("nexus-conversation")!;

    render(<Dashboard params={{}} updateParams={() => {}} active={false} />);
    await screen.findByText("Gateway: http://gateway-a");
    render(
      <Conversation
        params={{
          mode: "session",
          target: "harbor",
          agentId: "a1",
          sessionId: "s_475",
        }}
        updateParams={() => {}}
        active
      />,
    );

    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "observe_tail"),
      ).toHaveLength(1),
    );
    const restored = resolveChatPaneBinding({
      resolverId: "lens.nexus.conversation",
      target: {
        mode: "session",
        target: "harbor",
        agentId: "a1",
        sessionId: "s_475",
      },
    });
    const initialChatId = document
      .querySelector<HTMLElement>("[data-chat-id]")
      ?.getAttribute("data-chat-id");
    expect(initialChatId).toBe(restored?.chatId);
    fireEvent.change(
      screen.getByPlaceholderText(
        "Prompt session — injects a turn into harbor's session…",
      ),
      { target: { value: "gateway-a draft" } },
    );
    fireEvent.change(screen.getByLabelText("Gateway URL"), {
      target: { value: "http://gateway-b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "observe_tail"),
      ).toHaveLength(2),
    );
    const rotatedIdentity = expectedExactConversationIdentity(
      "http://gateway-b",
      "a1",
      "s_475",
    );
    await waitFor(() =>
      expect(
        document
          .querySelector<HTMLElement>("[data-chat-id]")
          ?.getAttribute("data-chat-id"),
      ).toBe(rotatedIdentity.chatId),
    );
    expect(rotatedIdentity.chatId).not.toBe(initialChatId);
    expect(
      (
        screen.getByPlaceholderText(
          "Prompt session — injects a turn into harbor's session…",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("");
    expect(invoke).toHaveBeenCalledWith("observe_stop", {
      name: "harbor",
      agentId: "a1",
      sessionId: "s_475",
      gateway: "http://gateway-a",
    });
    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "observe_tail" || verb === "observe_stop")
        .map(([verb]) => verb),
    ).toEqual(["observe_tail", "observe_stop", "observe_tail"]);
  });

  it("session mode: observe rows + the inject-a-turn composer", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [
            { role: "operator", from: null, when: 1, text: "status?" },
            { role: "agent", from: null, when: 2, text: "deploying now" },
          ],
          live: true,
        },
        prompt: { ok: true },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByText("deploying now");
    // Owner's ruling: session lanes are REGULAR chats — no nexus chrome,
    // no mode tag, no identity chip.
    expect(document.querySelector(".nx-thread-header")).toBeNull();
    expect(document.querySelector(".lens-composer-custom-chip")).toBeNull();
    fireEvent.change(
      screen.getByPlaceholderText(
        "Prompt session — injects a turn into harbor's session…",
      ),
      { target: { value: "carry on" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("prompt", {
        name: "harbor",
        agentId: "a1",
        sessionId: "s_475",
        message: "carry on",
        clientMessageId: expect.stringMatching(/^lens:nexus:hugo:/),
      }),
    );
  });

  it("withholds an accepted canonical row until the queue starts without fabricating one", async () => {
    let acceptPrompt!: (value: {
      commandId: string;
      clientMessageId: string;
      sessionId: string;
      state: "started";
      revision: number;
      seq: number;
    }) => void;
    const prompt = new Promise<{
      commandId: string;
      clientMessageId: string;
      sessionId: string;
      state: "started";
      revision: number;
      seq: number;
    }>((resolve) => {
      acceptPrompt = resolve;
    });
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      observe_tail: { events: [], live: true },
      prompt,
    };
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );
    const input = await screen.findByPlaceholderText(
      "Prompt session — injects a turn into harbor's session…",
    );
    fireEvent.change(input, { target: { value: "carry on" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await screen.findByTestId("durable-command-queue");
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);
    const promptCall = invoke.mock.calls.find(([verb]) => verb === "prompt");
    const clientMessageId = (promptCall?.[1] as { clientMessageId: string })
      .clientMessageId;

    // The live gateway can echo the operator row as soon as it accepts the
    // durable command. Queue state still wins until execution actually starts.
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "upsert",
        row: {
          id: clientMessageId,
          messageId: clientMessageId,
          streamEventId: "cursor-accepted",
          role: "operator",
          from: null,
          when: Date.now(),
          text: "carry on",
        },
      }),
    );
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);

    const transition = (
      state: "queued" | "claimed" | "started",
      sequence: number,
    ) => {
      emitEvent(
        "session-stream",
        exactIntegratorStreamMutation({
          op: "queue_transition",
          command: {
            commandId: "cmd-1",
            clientMessageId,
            sessionId: "s_475",
            text: "carry on",
            state,
            createdAt: Date.now(),
            revision: sequence,
            sequence,
          },
          queueRevision: sequence,
          queueSequence: sequence,
        }),
      );
    };

    transition("queued", 1);
    await screen.findByLabelText("Queue state: Queued");
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);

    transition("claimed", 2);
    await screen.findByLabelText("Queue state: Queued");
    expect(screen.queryByText(/\bclaimed\b/iu)).toBeNull();
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);

    transition("started", 3);
    await screen.findByLabelText("Queue state: Sent");
    await waitFor(() => {
      expect(document.querySelector(".lens-chat-user-text")?.textContent).toBe(
        "carry on",
      );
    });

    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "upsert",
        row: {
          id: clientMessageId,
          messageId: clientMessageId,
          streamEventId: "cursor-pending",
          role: "operator",
          from: null,
          when: Date.now(),
          text: "carry on",
        },
      }),
    );
    acceptPrompt({
      commandId: "cmd-1",
      clientMessageId,
      sessionId: "s_475",
      state: "started",
      revision: 3,
      seq: 3,
    });

    await waitFor(() => {
      expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(1);
    });

    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "queue_transition",
        command: {
          commandId: "cmd-1",
          clientMessageId,
          sessionId: "s_475",
          text: "carry on",
          state: "completed",
          createdAt: Date.now(),
          revision: 4,
          sequence: 4,
        },
        queueRevision: 4,
        queueSequence: 4,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("durable-command-queue")).toBeNull(),
    );
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(1);
  });

  it("shows a fail-loud queue-authority banner while degraded and clears it on restore", async () => {
    // Bravo/Prism queue wire contract: a typed recoverable queue.err must be
    // VISIBLE to the human (queued sends may be stale), and the affordance
    // must clear only when authority is restored — never silently.
    const { ctx, bound, emitEvent } = fakeCtx({
      responses: { ...CONNECTED, observe_tail: { events: [], live: true } },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByTestId("nexus-conversation");
    expect(screen.queryByTestId("queue-authority-banner")).toBeNull();

    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "queue_authority",
        available: false,
        error: "event page poll failed",
        phase: "events",
      }),
    );
    const banner = await screen.findByTestId("queue-authority-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain("queue");
    expect(banner.textContent).toContain("event page poll failed");

    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "queue_authority",
        available: true,
        seq: 7,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("queue-authority-banner")).toBeNull(),
    );
  });

  it("never projects terminal queue ledger commands as transcript bubbles", async () => {
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 2,
            revision: 2,
            commands: [
              {
                commandId: "cmd-failed",
                clientMessageId: "client-failed",
                sessionId: "s_475",
                text: "failed draft",
                state: "failed",
                createdAt: 1,
                revision: 1,
                seq: 1,
                error: "rejected",
              },
              {
                commandId: "cmd-cancelled",
                clientMessageId: "client-cancelled",
                sessionId: "s_475",
                text: "cancelled draft",
                state: "cancelled",
                createdAt: 2,
                revision: 2,
                seq: 2,
              },
              {
                commandId: "cmd-completed",
                clientMessageId: "client-completed",
                sessionId: "s_475",
                text: "historical completed command",
                state: "completed",
                createdAt: 3,
                revision: 3,
                seq: 3,
              },
            ],
          },
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByLabelText("Queue state: Failed");
    expect(screen.getByText("failed draft")).toBeTruthy();
    expect(screen.queryByText("cancelled draft")).toBeNull();
    expect(screen.queryByText("historical completed command")).toBeNull();
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);
  });

  it("uses WebSocket active-turn state to auto-steer without submit-time polling", async () => {
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          turnActive: false,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 3,
            revision: 3,
            commands: [],
          },
        },
        steer: {
          accepted: true,
          delivery: "native_steer",
          turnId: "turn_1",
        },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    const input = await screen.findByRole("textbox");
    const observeCallsBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "observe_tail",
    ).length;
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: true,
        sourceEventId: "ws-tool-loop-active",
      }),
    );
    await screen.findByRole("button", { name: "Stop" });
    fireEvent.change(input, { target: { value: "look here next" } });
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    fireEvent.click(
      await screen.findByRole("button", { name: "Steer message" }),
    );

    await waitFor(() => {
      const call = invoke.mock.calls.find(([verb]) => verb === "steer");
      expect(call).toEqual([
        "steer",
        {
          name: "harbor",
          agentId: "a1",
          sessionId: "s_475",
          message: "look here next",
          clientMessageId: expect.stringMatching(/^lens:nexus:hugo:/),
        },
      ]);
      expect(screen.queryByTestId("durable-command-queue")).toBeNull();
    });
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "observe_tail").length,
    ).toBe(observeCallsBefore);
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);

    const steerCall = invoke.mock.calls.find(([verb]) => verb === "steer");
    const clientMessageId = (steerCall?.[1] as { clientMessageId: string })
      .clientMessageId;
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "upsert",
        row: {
          id: clientMessageId,
          messageId: clientMessageId,
          streamEventId: "cursor-steer",
          role: "operator",
          from: null,
          when: Date.now(),
          text: "look here next",
        },
      }),
    );
    await waitFor(() =>
      expect(document.querySelector(".lens-chat-user-text")?.textContent).toBe(
        "look here next",
      ),
    );
  });

  it("does not present local prompt acceptance as an active agent turn", async () => {
    let resolvePrompt!: (value: unknown) => void;
    const promptPending = new Promise((resolve) => {
      resolvePrompt = resolve;
    });
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          turnActive: false,
          queue: {
            target: "harbor",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 3,
            revision: 3,
            commands: [],
          },
        },
        prompt: promptPending,
      },
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "first durable prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1),
    );

    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Steer message" })).toBeNull();
    fireEvent.change(input, { target: { value: "draft the next prompt" } });
    expect((input as HTMLTextAreaElement).disabled).toBe(false);
    expect((input as HTMLTextAreaElement).value).toBe("draft the next prompt");

    resolvePrompt({ ok: true });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Send" })).toBeTruthy(),
    );
  });
});

describe("identity prefill", () => {
  it("prefills the wizard name from the single registered human (still asks)", async () => {
    const withHuman = {
      ...CONNECTED,
      members: {
        members: [
          ...CONNECTED.members.members,
          {
            agentId: "h1",
            name: "Operator",
            sessionId: "s_h",
            agent: "other",
            kind: "human",
            role: null,
            presence: "offline",
            currentWork: null,
          },
        ],
      },
    };
    const { ctx, bound } = fakeCtx({ responses: withHuman, identity: null });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    // wizard still shows (login needs a password); name is prefilled
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Your name") as HTMLInputElement).value,
      ).toBe("Operator"),
    );
  });
});

describe("harnesses", () => {
  it("adds the Harnesses section with harness marks only on harness cards", async () => {
    const { ctx, bound } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(
      <Dashboard
        params={{ view: "harnesses" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByText("Harnesses");
    await waitFor(() =>
      expect(
        document.querySelector('[data-nxh="claude"]')?.textContent,
      ).toContain("1agents"),
    );
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(
      document.querySelector(".nx-harness-card .nx-harness-mark .nx-logo"),
    ).toBeTruthy();
  });

  it("renders harness status with agent identicons, not harness logos", async () => {
    const { ctx, bound } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Operator" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(
      <Dashboard
        params={{ view: "harness-status", harness: "claude" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByText("Claude status");
    expect(await screen.findByText("harbor")).toBeTruthy();
    expect(
      document.querySelector(".nx-admin-agent .nx-agent-av .nx-identicon"),
    ).toBeTruthy();
    expect(document.querySelector(".nx-admin-agent .nx-logo")).toBeNull();
  });
});

describe("session inspect claims (thread lane)", () => {
  function activateWithThread() {
    const fixture = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: { entries: [] },
      },
      identity: { name: "Operator" },
    });
    plugin.activate(fixture.ctx);
    return fixture;
  }

  it("claims session inspect for an active thread lane and opens the thread brief", async () => {
    const { ctx, bound } = activateWithThread();
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "thread", target: "core-leads" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByPlaceholderText("Message # core-leads…");

    const event = new CustomEvent("lens:session-inspect", {
      cancelable: true,
      detail: { mainContributionId: "nexus-conversation" },
    });
    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(
      (ctx as unknown as { nav: { openSurface: ReturnType<typeof vi.fn> } }).nav
        .openSurface,
    ).toHaveBeenCalledWith(
      "nexus-thread-brief",
      { target: "core-leads" },
      { title: "#core-leads" },
    );
  });

  it("keeps agent session inspect opening the agent brief", async () => {
    const { ctx, bound } = activateWithThread();
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "harbor" }}
        updateParams={() => {}}
        active
      />,
    );
    await waitFor(() => {
      const event = new CustomEvent("lens:session-inspect", {
        cancelable: true,
        detail: { mainContributionId: "nexus-conversation" },
      });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
    expect(
      (ctx as unknown as { nav: { openSurface: ReturnType<typeof vi.fn> } }).nav
        .openSurface,
    ).toHaveBeenCalledWith(
      "nexus-agent-brief",
      { target: "harbor" },
      { title: "harbor" },
    );
  });

  it("does not claim session inspect when main is not nexus-conversation", () => {
    const { ctx } = activateWithThread();
    const event = new CustomEvent("lens:session-inspect", {
      cancelable: true,
      detail: { mainContributionId: "session_brief" },
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(
      (ctx as unknown as { nav: { openSurface: ReturnType<typeof vi.fn> } }).nav
        .openSurface,
    ).not.toHaveBeenCalledWith(
      "nexus-thread-brief",
      expect.anything(),
      expect.anything(),
    );
  });
});

describe("agentModel (reported-state truth)", () => {
  it('reports live runtime telemetry only — a locally stored pick is not "the model"', async () => {
    const { agentModel } = await import("./agentBrief");
    // A stale local selection sits in storage; nothing real ever applied it.
    const ui = {
      ctx: { storage: { get: () => "codex:gpt-5.5" } },
    } as never;
    const member = { name: "osprey" } as never;
    // No runtime telemetry => honest null ("not reported"), never the local pick.
    expect(agentModel(ui, member, null)).toBeNull();
    // Real telemetry wins and is passed through verbatim — typed wire row,
    // no cast bypass: `model` is a first-class NexusRuntime field.
    const reported: NexusRuntime = {
      presence: "online",
      harness: "claude",
      model: "claude-opus-4.8",
    };
    expect(agentModel(ui, member, reported)).toBe("claude-opus-4.8");
    // A row that reports no model stays honest: null, not the stored pick.
    const unreported: NexusRuntime = { presence: "online", harness: "claude" };
    expect(agentModel(ui, member, unreported)).toBeNull();
  });
});

describe("selectRuntime (active-row authority)", () => {
  it("prefers the active row over a stale live-presence sibling", async () => {
    const { selectRuntime } = await import("./agentBrief");
    const stale: NexusRuntime = {
      runtimeId: "r_stale",
      presence: "online",
      harness: "claude",
      transport: "pty",
      model: "claude-sonnet-5",
      cwd: "/stale/checkout",
    };
    const active: NexusRuntime = {
      runtimeId: "r_active",
      active: true,
      presence: "online",
      harness: "claude",
      transport: "ws",
      model: "claude-opus-4.8",
      cwd: "/real/worktree",
    };
    // Stale row listed first — ordering must not matter.
    expect(selectRuntime([stale, active])).toBe(active);
    expect(selectRuntime([stale, active])?.model).toBe("claude-opus-4.8");
  });

  it("legacy gateways without `active`: live presence wins, then first row", async () => {
    const { selectRuntime } = await import("./agentBrief");
    const offline: NexusRuntime = { presence: "offline", harness: "claude" };
    const live: NexusRuntime = { presence: "online", harness: "claude" };
    expect(selectRuntime([offline, live])).toBe(live);
    expect(selectRuntime([offline])).toBe(offline);
    expect(selectRuntime([])).toBeNull();
    expect(selectRuntime(null)).toBeNull();
  });
});

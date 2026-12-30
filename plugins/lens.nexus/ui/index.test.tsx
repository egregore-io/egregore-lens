// @vitest-environment jsdom
import { showWaiting } from "@/testing/composerDesigns";
import { fleetLanesFrom } from "./nexusLanes.testShim";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./index";
import { ChannelMessageTurn } from "./channelMessage";
import { makeConversation } from "./components/Conversation";
import { makeDashboard } from "./components/Dashboard";
import { NexusUi } from "./runtime";
import type {
  PluginContext,
  RailRender,
  SurfaceHeaderControls,
  SurfaceRender,
} from "./plugin-api";
import type { NexusRuntime } from "./model";
import type { WaitingAgentSource } from "@/ports/attention";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { chatPaneBindingSurfaceId, resolveChatPaneBinding } from "@/ui/workbench/protocol";
import { exactAgentSideChatTarget } from "./exactAgentSideChat";
import promptDispositions from "../tests/fixtures/prompt_dispositions.json";
import telemetryFixture from "../tests/fixtures/runtime.telemetry.json";
import recordingGapFixture from "../tests/fixtures/recording_gap.json";
import { retireIdleRuntimeWatchesForTests } from "./runtimeWatchHub";

// While a turn runs the redesign composer shows Stop twice: the send button
// turns into Stop, and the auxiliary bar has its own. Both use one stop
// coordinator; these tests press the send-position Stop.
async function composerStop(): Promise<HTMLElement> {
  const stops = await screen.findAllByRole("button", { name: "Stop" });
  return stops.find((el) => el.classList.contains("lens-composer-send")) ?? stops[0]!;
}

const { mockListProviders } = vi.hoisted(() => ({
  mockListProviders: vi.fn(async () => ({ groups: [] })),
}));
const attachmentRuntime = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => attachmentRuntime.current,
}));
vi.mock("@/ui/features/chat/attachments/imageCompression", () => ({
  compressImageForAttachment: async (file: File) => ({
    blob: { arrayBuffer: async () => new ArrayBuffer(1) },
    bytes: 1,
    originalBytes: 1,
    compressed: false,
    mimeType: file.type,
    name: file.name,
  }),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: mockListProviders,
  }),
}));

afterEach(() => {
  plugin.deactivate?.();
  cleanup();
  vi.useRealTimers();
  document.body.innerHTML = "";
  mockListProviders.mockClear();
  attachmentRuntime.current = null;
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
    runtimeListenerReady?: boolean;
    hookListenerReady?: boolean | Promise<void>;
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
    if (verb === "channel_roster") return overrides.responses?.members ?? { members: [] };
    if (
      verb === "add_thread_member" ||
      verb === "remove_thread_member" ||
      verb === "delete_thread" ||
      verb === "set_thread_description"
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
    plugins: { bind: vi.fn(async () => {}) },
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
        if ((stream === "runtime-snapshot" && overrides.runtimeListenerReady) ||
            (stream === "hook-requests" && overrides.hookListenerReady)) {
          Object.assign(unsubscribe, { ready: stream === "hook-requests" && overrides.hookListenerReady instanceof Promise ? overrides.hookListenerReady : Promise.resolve() });
        }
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
  // B1: fleet events arrive through ctx.lanes; the shim feeds the agents lane from "fleet".
  (ctx as { lanes?: unknown }).lanes = fleetLanesFrom(ctx.events as never);
  return {
    ctx,
    bound,
    invoke,
    kv,
    eventUnsubscribers,
    eventStreams: () => [...eventHandlers.keys()],
    emitEvent: (stream: string, event: unknown) => {
      for (const handler of eventHandlers.get(stream) ?? []) handler(event);
    },
  };
}

describe("Nexus public chat interface", () => {
  it("binds one navigation-only operation and acknowledges only a request", async () => {
    const { ctx, invoke } = fakeCtx();
    await plugin.activate(ctx);
    expect(ctx.plugins.bind).toHaveBeenCalledWith("lens.nexus.chat", 1, "open", expect.any(Function));
    const handler = vi.mocked(ctx.plugins.bind).mock.calls[0][3];
    invoke.mockClear();
    await expect(handler({ suggestedName: "sender" }, { callerPluginId: "test.consumer", signal: new AbortController().signal, deadlineMs: 1000 })).resolves.toEqual({ status: "requested" });
    expect(ctx.nav.openSurface).toHaveBeenCalledExactlyOnceWith("nexus-context", { suggestedName: "sender" }, { title: "Nexus" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does not navigate an aborted request or forward supplied identity fields", async () => {
    const { ctx } = fakeCtx();
    await plugin.activate(ctx);
    expect(ctx.plugins.bind).toHaveBeenCalledTimes(5);
    const handler = vi.mocked(ctx.plugins.bind).mock.calls[0][3];
    await expect(handler({}, { callerPluginId: "test.consumer", signal: AbortSignal.abort(), deadlineMs: 1000 })).rejects.toThrow();
    expect(ctx.nav.openSurface).not.toHaveBeenCalled();
    await handler({ agentId: "forged", sessionId: "forged", gatewayUrl: "http://other", target: "sender", chatBinding: {} }, { callerPluginId: "test.consumer", signal: new AbortController().signal, deadlineMs: 1000 });
    expect(ctx.nav.openSurface).toHaveBeenCalledExactlyOnceWith("nexus-context", {}, { title: "Nexus" });
  });
});

const CONNECTED = {
  status: {
    configured: true,
    connected: true,
    gatewayUrl: "http://g",
    writeAuthenticated: true,
    recordingMode: "gateway",
  },
  threads: {
    threads: [{ name: "core-leads", members: ["principal", "integrator"], lastAt: null }],
  },
  members: {
    members: [
      {
        agentId: "a1",
        name: "integrator",
        sessionId: "s_475",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: "deploy",
      },
      {
        agentId: "a2",
        name: "surveyor",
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
      { name: "integrator", transport: "pty", presence: "online", harness: "claude" },
    ],
  },
};

function channelMessageMetadata(surfaceRole: "main" | "side") {
  return {
    author: {
      id: "s_integrator",
      name: "integrator",
      kind: "agent",
      harness: "claude",
      model: "claude-opus-4.8",
      currentWork: "deploy",
      summary: "deploy",
      presence: "online",
      lastSeen: Date.now(),
      sessionId: "s_integrator",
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
  session: "integrator";
  gateway: "http://g";
  agentId: "a1";
  runtimeSessionId: "s_475";
} {
  return {
    session: "integrator",
    gateway: "http://g",
    agentId: "a1",
    runtimeSessionId: "s_475",
    ...mutation,
  };
}

describe("activate", () => {
  it("disposes fleet, session and request subscriptions on deactivate", async () => {
    const { ctx, eventUnsubscribers, eventStreams } = fakeCtx();
    plugin.activate(ctx);
    await Promise.resolve();

    expect(eventStreams().sort()).toEqual(["fleet", "hook-requests", "session-stream"]);
    expect(eventUnsubscribers).toHaveLength(3);
    plugin.deactivate?.();
    await Promise.resolve();
    expect(
      eventUnsubscribers.every(
        (unsubscribe) => unsubscribe.mock.calls.length === 1,
      ),
    ).toBe(true);
  });

  it("loads the desktop roster while hook registration is pending but waits to publish permissions", async () => {
    let ready!: () => void;
    const { ctx, invoke } = fakeCtx({
      hookListenerReady: new Promise<void>(resolve => { ready = resolve; }),
      responses: {
        status: { configured: true, connected: true, gatewayUrl: "http://g", writeAuthenticated: true },
        members: { members: [] }, threads: { threads: [] }, hook_requests_global: { items: [] },
      },
    });
    vi.stubGlobal("lensElectron", {});
    try {
      plugin.activate(ctx);
      const calls = () => invoke.mock.calls.map(([verb]) => verb);
      await waitFor(() => expect(calls()).toContain("members"));
      expect(calls()).not.toContain("hook_requests_global");
      ready();
      await waitFor(() => expect(calls()).toContain("hook_requests_global"));
      expect(calls().filter(verb => verb === "status")).toHaveLength(1);
    } finally {
      plugin.deactivate?.();
      vi.unstubAllGlobals();
    }
  });

  it("observes an active agy lane at startup before any Nexus surface opens", async () => {
    const { ctx, invoke, emitEvent } = fakeCtx({
      hookListenerReady: true,
      responses: {
        status: { configured: true, connected: true, gatewayUrl: "http://g", writeAuthenticated: true },
        members: { members: [{ name: "one", presence: "busy", agent: "agy", agentId: "a1", sessionId: "s1" }] },
        threads: { threads: [] },
        hook_requests_watch: { ok: true },
        hook_requests_unwatch: { ok: true },
      },
    });
    const bind = vi.fn<(source: WaitingAgentSource) => void>();
    ctx.waitingAgentRequests = { bind };
    await plugin.activate(ctx);
    await waitFor(() => expect(ctx.backend.invoke).toHaveBeenCalledWith("hook_requests_watch", {
      gatewayUrl: "http://g", agentId: "a1", sessionId: "s1", watchId: expect.any(String),
    }, { read: true }));
    const [, watch] = invoke.mock.calls.find(([verb]) => verb === "hook_requests_watch")!;
    const lane = { agentId: "a1", sessionId: "s1", runtimeId: "r1" };
    emitEvent("hook-requests", {
      ...(watch as object),
      kind: "frame",
      frame: {
        ...lane, streamIncarnation: "inc", t: "acp.requests.snapshot", seq: 0,
        items: [{
          ...lane, requestId: "ask", method: "elicitation/create", harness: "agy", createdAtMs: 123,
          params: { mode: "form", message: "Choose an environment", requestedSchema: { type: "object" } },
        }],
      },
    });
    const [waiting] = bind.mock.calls[0];
    expect(waiting.getSnapshot()).toMatchObject([{ title: "Choose an environment", agent: { name: "one" } }]);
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
        "nexus-agents",
        "nexus-archived-threads",
        "nexus-context",
        "nexus-conversation",
        "nexus-jobs",
        "nexus-mcps",
        "nexus-pane",
        // Settings › Nexus (Memory, Devices, Gateway, Voice).
        "nexus-settings",
        "nexus-skills",
        "nexus-thread-brief",
      ].sort(),
    );
    expect([...bound.rail.keys()]).toEqual(["nexus-section", "nexus-usage-strip"]);
    expect([...bound.commands.keys()]).toEqual(["open-dashboard", "open-links", "open-manager"]);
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
    await screen.findByText("Connected · g");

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
    await screen.findByText("Connected · g");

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

  it("opens side chats with resolver-owned conversation bindings", async () => {
    const { ctx, bound } = fakeCtx({ responses: CONNECTED });
    const retargets: unknown[] = [];
    const onRetarget = (event: Event) => {
      if (event instanceof CustomEvent) retargets.push(event.detail);
    };
    window.addEventListener("lens:nexus-side-chat-params", onRetarget);
    try {
      plugin.activate(ctx);
      const Dashboard = bound.surfaces.get("nexus")!;
      render(<Dashboard params={{}} updateParams={() => {}} active={false} />);
      await screen.findByText("Connected · g");

      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-lane", {
          detail: { mode: "thread", target: "ops" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-lane", {
          detail: { mode: "session", target: "integrator" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("lens:nexus-open-lane", {
          detail: { mode: "session", target: "surveyor", placement: "split" },
        }),
      );

      expect(ctx.nav.openSurface).toHaveBeenCalledWith(
        "nexus-conversation",
        { mode: "thread", target: "ops", gatewayUrl: "http://g" },
        {
          title: "# ops",
          regionAffinity: "right",
          chatBinding: {
            resolverId: "lens.nexus.conversation",
            target: { mode: "thread", gatewayUrl: "http://g", target: "ops" },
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
        "nexus-conversation",
        { mode: "session", target: "integrator", gatewayUrl: "http://g", agentId: "a1", sessionId: "s_475" },
        {
          title: "integrator",
          regionAffinity: "right",
          chatBinding: {
            resolverId: "lens.nexus.conversation",
            target: { mode: "session", gatewayUrl: "http://g", agentId: "a1", sessionId: "s_475" },
            bindingRef: {
              subject: {
                kind: "lens.plugins.nexus.agent",
                id: "a1",
                label: "integrator",
              },
              title: "integrator",
            },
            metadata: { mode: "session", source: "nexus" },
          },
        },
      );
      expect(ctx.nav.openSurface).toHaveBeenCalledWith(
        "nexus-conversation",
        { mode: "session", target: "surveyor", gatewayUrl: "http://g", agentId: "a2", sessionId: "e_51" },
        expect.objectContaining({
          title: "surveyor",
          placement: "split",
          regionAffinity: "right",
          chatBinding: expect.objectContaining({
            resolverId: "lens.nexus.conversation",
            target: { mode: "session", gatewayUrl: "http://g", agentId: "a2", sessionId: "e_51" },
          }),
        }),
      );
      expect(retargets).toEqual([]);
    } finally {
      window.removeEventListener("lens:nexus-side-chat-params", onRetarget);
    }
  });

  it("a channel message author has no hover peek with the real plugin's agent kind; its click still opens the lane", async () => {
    const { ReferenceScope } = await import("@/ui/features/references/ReferenceLink");
    const { registerScopedReferenceKind } = await import("@/ui/features/references/references");
    const { ctx, bound } = fakeCtx({ responses: CONNECTED });
    const disposers: Array<() => void> = [];
    ctx.references = {
      bind: (id, provider) => {
        if (id === "agent") {
          disposers.push(
            registerScopedReferenceKind({
              id: "lens.nexus/agent",
              grammar: { type: "sigil-name", sigil: "@" },
              provider,
              open: () => true,
            }),
          );
        }
        return () => undefined;
      },
    };
    try {
      plugin.activate(ctx);
      const Dashboard = bound.surfaces.get("nexus")!;
      const dashboard = render(<Dashboard params={{}} updateParams={() => {}} active={false} />);
      await screen.findByText("Connected · g");
      dashboard.unmount();

      render(
        <ReferenceScope value={{ gateway: "http://g" }}>
          <ChannelMessageTurn
            content="deploying"
            role="assistant"
            metadata={channelMessageMetadata("side")}
          />
        </ReferenceScope>,
      );

      const trigger = screen.getByRole("button", { name: "Open integrator’s lane" });
      expect(trigger.getAttribute("title")).toBe("integrator");
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
      fireEvent.pointerMove(trigger, { pointerType: "mouse" });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.querySelector(".lens-agent-peek")).toBeNull();
      expect(document.querySelector(".nx-hovercard")).toBeNull();
    } finally {
      for (const dispose of disposers) dispose();
    }
  });

  it("openSideChat and exactAgentSideChatTarget produce identical chatPaneBindingSurfaceIds", async () => {
    const { ctx } = fakeCtx({ responses: CONNECTED });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    ui.openSideChat("session", "integrator");
    const openCall = (ctx.nav.openSurface as ReturnType<typeof vi.fn>).mock.calls.find(
      ([surfaceId]) => surfaceId === "nexus-conversation",
    );
    expect(openCall).toBeTruthy();
    const openBinding = (openCall![2] as { chatBinding: Parameters<typeof chatPaneBindingSurfaceId>[1] }).chatBinding;
    const projectTarget = exactAgentSideChatTarget(
      { gatewayUrl: "http://g", agentId: "a1", sessionId: "s_475" },
      "integrator",
    );
    const baseSurfaceId = "extension:lens.nexus:nexus-conversation:right";
    expect(chatPaneBindingSurfaceId(baseSurfaceId, openBinding)).toBe(
      chatPaneBindingSurfaceId(baseSurfaceId, projectTarget.chatBinding!),
    );
    ui.dispose();
  });

  it("resolves exact agent bindings without target on lens.nexus.conversation", async () => {
    const { ctx, bound } = fakeCtx({ responses: CONNECTED });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active={false} />);
    await screen.findByText("Connected · g");

    const projectTarget = exactAgentSideChatTarget(
      { gatewayUrl: "http://g", agentId: "a1", sessionId: "s_475" },
      "integrator",
    );
    expect(resolveChatPaneBinding(projectTarget.chatBinding)).toMatchObject({
      chatId: expectedExactConversationIdentity("http://g", "a1", "s_475").chatId,
      agentId: "a1",
      sessionId: "s_475",
      title: "integrator",
    });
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
            name: "publisher",
            sessionId: "s_publisher12345",
            agent: "codex",
            role: null,
            presence: "online",
            currentWork: "archive review",
          },
          {
            agentId: "a4",
            name: "dealer",
            sessionId: "s_dealer12345",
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Rail = bound.rail.get("nexus-section") as RailRender;
    render(<Rail />);

    await screen.findByText("integrator");
    expect(screen.getByText("publisher")).toBeTruthy();
    // the rail's filter button opens the Filter agents page, which
    // shares the rail's live filter.
    fireEvent.click(screen.getByRole("button", { name: "Filter agents" }));
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "filters" }, { title: "Nexus" });
    const Dashboard = bound.surfaces.get("nexus")!;
    const page = render(<Dashboard params={{ view: "filters" }} updateParams={() => {}} active />);
    fireEvent.change(await within(page.container).findByLabelText("Harness"), { target: { value: "codex" } });
    page.unmount();

    expect(screen.queryByText("integrator")).toBeNull();
    expect(screen.getByText("publisher")).toBeTruthy();
    expect(screen.getByText("archive review")).toBeTruthy();
  });

  it("keeps the original channel when renaming from the context menu", async (test) => {
    const rename = vi.fn(async () => ({ state: "refused", reason: "Channel replaced" }));
    const capture = vi.spyOn(NexusUi.prototype, "captureThread").mockReturnValue(
      { id: "original", name: "core-leads", rename } as unknown as ReturnType<NexusUi["captureThread"]>,
    );
    test.onTestFinished(() => capture.mockRestore());
    const { ctx, bound, invoke } = fakeCtx({
      responses: { ...CONNECTED, threads: { threads: [{ ...CONNECTED.threads.threads[0], threadId: "original" }] } },
      identity: { name: "Principal One" },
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
    expect(capture).toHaveBeenCalledWith("core-leads", "original");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(rename).toHaveBeenCalledWith("ops-room"));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith("rename_thread", expect.anything());
    expect(ctx.nav.openSurface).not.toHaveBeenCalled();
  });

  it("keeps remote create and post on the Gateway without independent local identity", async () => {
    const { ctx, invoke } = fakeCtx({ responses: { ...CONNECTED, status: { ...CONNECTED.status, nodeId: "remote" },
      create_thread: {}, post: {} } });
    const ui = new NexusUi(ctx);
    const { BRIDGE_SWITCH_KEYS: keys } = await import("./bridgeSwitches");
    const previous = localStorage.getItem(keys.send);
    try {
      await ui.store.refresh();
      localStorage.setItem(keys.send, "1");
      vi.spyOn(ui.bridgeChannels, "isActive").mockReturnValue(true);
      vi.spyOn(ui.bridgeChannels, "canSend").mockReturnValue(true);
      vi.spyOn(ui.bridgeCommands, "isAvailable").mockReturnValue(true);
      const create = vi.spyOn(ui.bridgeChannels, "createThread");
      const post = vi.spyOn(ui.bridgeChannels, "postMessage");
      const send = vi.spyOn(ui.bridgeCommands, "sendChat");
      await ui.createThread("team", [], { open: false });
      await ui.send("thread", "team", "hello");
      expect(create).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledWith("create_thread", expect.objectContaining({ name: "team" }));
      expect(invoke).toHaveBeenCalledWith("post", expect.objectContaining({ thread: "team" }));
    } finally {
      if (previous === null) localStorage.removeItem(keys.send); else localStorage.setItem(keys.send, previous);
      ui.dispose();
    }
  });

  it("times an early rename completion independently and retires the other window's grant", async () => {
    const { nexusObjects } = await import("@/plugin/lensTransport");
    const { Thread } = await import("@egregore/nexus-sdk/objects");
    const { BRIDGE_SWITCH_KEYS: keys } = await import("./bridgeSwitches");
    const { ctx } = fakeCtx({ responses: CONNECTED });
    let receive!: (value: unknown) => void;
    let time = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => time);
    vi.stubGlobal("lensElectron", {
      bridgeLive: { onEvent: () => () => {} },
      observeNexus: (_: string, __: string, callback: typeof receive) => { receive = callback; return () => {}; },
      openNexus: async (_: string, bytes: Uint8Array) => {
        const { callId } = JSON.parse(new TextDecoder().decode(bytes)).params;
        const receipt = { callId, generation: "boot", target: "original" };
        time = 2;
        receive({ ...receipt, event: "command.done", result: null });
        time = 123;
        return new TextEncoder().encode(JSON.stringify({ ...receipt, accepted: true }));
      },
    });
    const nexus = nexusObjects()!;
    vi.unstubAllGlobals();
    const renamed = vi.spyOn(nexus, "renamed").mockImplementation(() => {});
    Object.assign(ctx, { nexus });
    const ui = new NexusUi(ctx);
    const saved = [keys.agents, keys.send].map(k => [k, localStorage.getItem(k)] as const);
    try {
      await ui.store.refresh();
      const snap = ui.store.getSnapshot();
      const row = { ...CONNECTED.threads.threads[0], threadId: "original" };
      vi.spyOn(ui.store, "getSnapshot").mockImplementation(() => ({
        ...snap, status: { ...snap.status!, recordingMode: "bridge" }, threads: [row],
      }));
      vi.spyOn(ui.bridgeChannels, "binding", "get").mockReturnValue({
        generation: "grant", daemonBootId: "boot", nodeId: "local", capabilities: [Thread.renameCapability],
      });
      vi.spyOn(ui.bridgeChannels, "isActive").mockReturnValue(true);
      vi.spyOn(ui.bridgeChannels, "canSend").mockReturnValue(true);
      vi.spyOn(ui.bridgeCommands, "isAvailable").mockReturnValue(true);
      vi.spyOn(ui.bridgeAgents, "nodeId").mockReturnValue("local");
      vi.spyOn(ui.bridgeChannels, "refresh").mockImplementation(async () => { time = 500; row.name = "ops"; });
      for (const [key] of saved) localStorage.setItem(key, "1");
      const thread = ui.captureThread(row.name, row.threadId)!;
      await ui.renameThread(thread, "ops");
      expect(renamed).toHaveBeenCalledWith("ops", 123, 2);
      for (const [key] of saved) {
        const captured = ui.captureThread(row.name, row.threadId)!;
        localStorage.removeItem(key);
        expect(captured.isCurrent()).toBe(false);
        expect(ui.captureThread(row.name, row.threadId)).toBeUndefined();
        window.dispatchEvent(new StorageEvent("storage", { key, oldValue: "1", newValue: null }));
        localStorage.setItem(key, "1");
        expect(captured.isCurrent()).toBe(false);
      }
    } finally {
      clock.mockRestore();
      for (const [k, v] of saved) if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
      ui.dispose();
    }
  });

  it.each(["stable", "epoch", "node", "grant"])("checks the channel source after completion (%s)", async change => {
    const { ctx } = fakeCtx({ responses: CONNECTED });
    const { BRIDGE_SWITCH_KEYS } = await import("./bridgeSwitches");
    const key = BRIDGE_SWITCH_KEYS.send, previous = localStorage.getItem(key);
    const agents = BRIDGE_SWITCH_KEYS.agents, before = localStorage.getItem(agents);
    let finish!: () => void;
    const completion = new Promise(resolve => { finish = () => resolve({ state: "done" }); });
    const renamed = vi.fn();
    const rename = vi.fn(async () => ({ state: "accepted", completion }));
    Object.assign(ctx, { nexus: {
      renamed, completedAt: () => performance.now(), retire: vi.fn(),
      thread: (_: unknown, row: { threadId: string }, current: () => boolean) =>
        ({ id: row.threadId, rename, isCurrent: current }),
    } });
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      let node = "node", generation = "grant", epoch = 1;
      vi.spyOn(ui.bridgeChannels, "binding", "get").mockImplementation(() => ({
        generation, daemonBootId: "boot", nodeId: "node", capabilities: [],
      }));
      vi.spyOn(ui.bridgeChannels, "isActive").mockReturnValue(true);
      vi.spyOn(ui.bridgeChannels, "canSend").mockReturnValue(true);
      vi.spyOn(ui.bridgeCommands, "isAvailable").mockReturnValue(true);
      vi.spyOn(ui.bridgeAgents, "nodeId").mockImplementation(() => node);
      const snapshot = ui.store.getSnapshot();
      const row = { ...CONNECTED.threads.threads[0], threadId: "original" };
      vi.spyOn(ui.store, "getSnapshot").mockImplementation(() => ({
        ...snapshot, sourceEpoch: epoch, status: { ...snapshot.status!, recordingMode: "bridge" }, threads: [row],
      }));
      localStorage.setItem(agents, "1");
      localStorage.setItem(key, "0");
      expect(ui.captureThread(row.name, row.threadId)).toBeUndefined();
      localStorage.setItem(key, "1");
      const thread = ui.captureThread(row.name, row.threadId);
      expect(thread).toBeDefined();
      vi.spyOn(ui.bridgeChannels, "refresh").mockImplementation(async () => {
        row.name = "ops-room";
        if (change === "epoch") epoch++;
        if (change === "node") node = "replacement";
        if (change === "grant") generation = "replacement";
      });
      const result = ui.renameThread(thread, "ops-room");
      await Promise.resolve();
      expect(ctx.nav.openSurface).not.toHaveBeenCalled();
      expect(renamed).not.toHaveBeenCalled();
      finish();
      if (change !== "stable") {
        await expect(result).rejects.toThrow("channel changed");
        expect(renamed).not.toHaveBeenCalled();
        expect(ctx.nav.openSurface).not.toHaveBeenCalled();
        return;
      }
      await expect(result).resolves.toBe("ops-room");
      expect(renamed).toHaveBeenCalledWith("ops-room", expect.any(Number), expect.any(Number));
      expect(renamed.mock.calls[0][2]).toBeGreaterThanOrEqual(renamed.mock.calls[0][1]);
      expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-conversation",
        expect.objectContaining({ mode: "thread", target: "ops-room" }), expect.anything(), expect.anything());
    } finally {
      if (before === null) localStorage.removeItem(agents); else localStorage.setItem(agents, before);
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
      ui.dispose();
    }
  });

  it("deletes a channel from the context menu after confirmation and refreshes the registry", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Principal One" },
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
          { name: "core-leads", members: ["principal", "integrator"], lastAt: null },
          { name: "standup", members: ["principal"], lastAt: null },
        ],
      },
    };
    const { ctx, bound, invoke, kv } = fakeCtx({
      responses,
      identity: { name: "Principal One" },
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
  it("opens the dashboard inbox and preserves manager and channel destinations", async () => {
    const {ctx,bound}=fakeCtx({
      identity:{name:"Principal"},
      responses:{...CONNECTED,threads:{threads:[{name:"core-leads",members:["principal","integrator"],lastAt:123}]}}
    });
    plugin.activate(ctx);
    const Dashboard=bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={()=>{}} active />);
    await screen.findByRole("button", { name: /^Online\s*1$/ });
    fireEvent.click(screen.getByRole("button",{name:"Open inbox"}));
    expect(screen.getByRole("region",{name:"Unread conversations"})).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"Close inbox"}));
    expect(screen.queryByRole("region",{name:"Unread conversations"})).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:/^Manager/}));
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus",{view:"manager"},{title:"Nexus"});
    fireEvent.click(screen.getByRole("button",{name:/core-leads/}));
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-conversation",
      expect.objectContaining({mode:"thread",target:"core-leads"}),expect.anything(),expect.anything());
  });

  it("opens the global Loops view from the dashboard and the Nexus rail", async () => {
    const { ctx, bound } = fakeCtx({ identity: { name: "Principal" }, responses: { ...CONNECTED,
      loops_list: { loops: [], candidates: [], scheduler: "systemd", companion_ready: false },
    } });
    plugin.activate(ctx);
    const updateParams = vi.fn();
    const Dashboard = bound.surfaces.get("nexus")!;
    const { rerender } = render(<Dashboard params={{}} updateParams={updateParams} active />);
    fireEvent.click(await screen.findByRole("button", { name: /^Active jobs/ }));
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "loops" }, { title: "Nexus" });
    rerender(<Dashboard params={{ view: "loops" }} updateParams={updateParams} active />);
    expect(await screen.findByRole("button", { name: "New job" })).toBeTruthy();
    const Rail = bound.rail.get("nexus-section") as RailRender;
    rerender(<Rail />);
    expect(await screen.findByText(/^Agents · \d+$/)).toBeTruthy();
    expect(await screen.findByText(/^Channels · \d+$/)).toBeTruthy();
  });

  it("opens a fresh local-operator profile without a sign-in modal or credential copy", async () => {
    const { ctx, bound, invoke, kv } = fakeCtx({ identity: null, responses: {
      ...CONNECTED, status: { ...CONNECTED.status, writeAuthenticated: true,
        localOperatorName: "Principal One", localOperatorProject: "default" },
    } });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    expect(screen.queryByRole("dialog")).toBeNull();
    await screen.findByRole("button", { name: /^Online\s*1$/ });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("nexus-signin")).toBeNull();
    expect(invoke.mock.calls.some(([verb]) => verb === "login")).toBe(false);
    expect(kv.get("identity")).toBeFalsy();
  });

  it("renders tiles from live reads and hides internal egregore agents", async () => {
    const { ctx, bound } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Online\s*1$/ })).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: /^Channels\s*\d+$/ })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull(); // identity set → no wizard
  });

  it("offers sign-in when connected but not write-authenticated, even with a stored renderer identity", async () => {
    // Operator's candidate repro (thread m_dce1533b): the gateway's member list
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
        login: { ok: true, name: "Principal One" },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);

    // read-only home: "Sign in to send messages" with Sign in / Keep reading.
    const page = await screen.findByTestId("nexus-home-read-only");
    expect(page.textContent).toContain("Sign in to send messages");
    // No auto-modal: the affordance is a button, the wizard opens on demand
    // (the modal must never hold the app hostage — ).
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Your name"), {
      target: { value: "Principal One" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("login", {
        name: "Principal One",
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Online\s*1$/ })).toBeTruthy(),
    );
    expect(screen.queryByTestId("nexus-signin")).toBeNull();
  });

  it("first boot: wizard LOGS IN (name+password) and stores the identity", async () => {
    const { ctx, bound, invoke, kv } = fakeCtx({
      responses: { ...CONNECTED, login: { ok: true, name: "Principal One" } },
      identity: null,
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Your name"), {
      target: { value: "Principal One" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("login", {
        name: "Principal One",
        password: "hunter2",
      }),
    );
    expect(kv.get("identity")).toEqual({ name: "Principal One", registered: true });
  });

  it("keeps the verified roster and channel navigation available while its Gateway is offline", async () => {
    let online = true;
    const { ctx } = fakeCtx({ responses: {
      ...CONNECTED,
      status: () => online
        ? { ...CONNECTED.status, localOperatorName: "Principal One", localOperatorProject: "default" }
        : { configured: false, connected: false, offlineGatewayUrl: "http://g", error: "no healthy nexus gateway" },
    } });
    const ui = new NexusUi(ctx);
    const Dashboard = makeDashboard(ui);
    const view = render(<Dashboard params={{}} updateParams={() => {}} active />);
    try {
      await screen.findByRole("button", { name: /^Online\s*1$/ });
      online = false;
      await act(async () => { await ui.store.refresh(); });
      expect(screen.getByText("Gateway offline")).toBeTruthy();
      expect(screen.getByRole("button", { name: /^Online\s*—$/ })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByLabelText("Gateway URL")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /Channels\s*1/ }));
      expect(ctx.nav.openSurface).toHaveBeenCalledWith("nexus-conversation",
        expect.objectContaining({ mode: "thread", target: "core-leads" }), expect.anything(), expect.anything());
      online = true;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByRole("button", { name: /^Online\s*1$/ });
      expect(screen.queryByText("Gateway offline")).toBeNull();
    } finally {
      view.unmount();
      ui.dispose();
    }
  });

  it("gateway down with nothing saved shows the v5 Nexus is offline page, never a silent empty", async () => {
    let up = false;
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: () => up
          ? CONNECTED.status
          : { configured: true, connected: false, gatewayUrl: "http://g", error: "unreachable" },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    render(<Dashboard params={{}} updateParams={() => {}} active />);
    expect((await screen.findByRole("heading", { level: 1, name: "Nexus is offline" }))).toBeTruthy();
    expect(screen.getByText(/Your previous conversations are available/)).toBeTruthy();
    // Try again re-reads the Gateway status and recovers to the dashboard.
    up = true;
    const before = invoke.mock.calls.filter(([verb]) => verb === "status").length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(invoke.mock.calls.filter(([verb]) => verb === "status").length).toBeGreaterThan(before),
    );
    expect(await screen.findByTestId("nexus-dashboard")).toBeTruthy();
  });

  it("launches an agent from the Agents view and opens its chat", async () => {
    let launched = false;
    const responses = {
      ...CONNECTED,
      status: { ...CONNECTED.status, sourceGeneration: "first-chat" },
      harness_availability: {
        checkedAtMs: 1,
        harnesses: ["claude", "codex"].map(kind => ({
          kind, installed: true, version: null, signedInState: "unknown",
          launchable: { headed: true, headless: true },
        })),
      },
      members: () => launched ? { members: [...CONNECTED.members.members, {
        agentId: "a_sender", name: "sender", sessionId: "s_sender", agent: "codex", presence: "online",
      }] } : CONNECTED.members,
      agent_launch: () => {
        launched = true;
        return { name: "sender", sessionId: "s_sender" };
      },
    };
    const { ctx, bound, invoke } = fakeCtx({
      responses,
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    const view = render(
      <Dashboard params={{ view: "agents" }} updateParams={() => {}} active />,
    );

    await screen.findByTestId("nexus-agents");
    fireEvent.click(screen.getByRole("button", { name: "New agent" }));
    // New agent is its own page, opened through the canonical nav.
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      { view: "new-agent" },
      { title: "Nexus" },
    );
    view.rerender(
      <Dashboard params={{ view: "new-agent" }} updateParams={() => {}} active />,
    );
    const message = await screen.findByLabelText("Message");
    fireEvent.keyDown(screen.getByLabelText("Harness"), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Codex/ }));
    fireEvent.click(screen.getByLabelText(/^Edit agent name/));
    const name = screen.getByLabelText("Agent name");
    fireEvent.change(name, { target: { value: "sender" } });
    fireEvent.blur(name);
    fireEvent.change(message, { target: { value: "Hello, sender!" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("agent_launch", {
        kind: "codex",
        name: "sender",
        initialPrompt: "Hello, sender!",
        headless: true,
        expectedGatewayUrl: CONNECTED.status.gatewayUrl,
        expectedSourceGeneration: "first-chat",
      }),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "members"),
      ).toHaveLength(2),
    );
    await waitFor(() => expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      expect.objectContaining({ target: "sender" }),
      expect.objectContaining({ moveToRegion: true }),
      expect.anything(),
    ));
  });

  it("renders launch errors loudly in the Agents view", async () => {
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        harness_availability: null,
        agent_launch: new Error("name already taken"),
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    const view = render(
      <Dashboard params={{ view: "agents" }} updateParams={() => {}} active />,
    );

    await screen.findByTestId("nexus-agents");
    fireEvent.click(screen.getByRole("button", { name: "New agent" }));
    view.rerender(
      <Dashboard params={{ view: "new-agent" }} updateParams={() => {}} active />,
    );
    const message = await screen.findByLabelText("Message");
    fireEvent.click(screen.getByLabelText(/^Edit agent name/));
    const name = screen.getByLabelText("Agent name");
    fireEvent.change(name, { target: { value: "sender" } });
    fireEvent.blur(name);
    fireEvent.change(message, { target: { value: "Hello, sender!" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("name already taken");
    expect((message as HTMLTextAreaElement).value).toBe("Hello, sender!");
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
            { from: "integrator", when: 1000, summary: null, body: "deploying" },
            { from: "Principal One", when: 2000, summary: null, body: "good" },
          ],
        },
        post: { ok: true },
      },
      identity: { name: "Principal One" },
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
      expect(invoke).toHaveBeenCalledWith(
        "post",
        expect.objectContaining({
          thread: "core-leads",
          message: "onward",
        }),
      ),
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
            { from: "integrator", when: 1000, summary: null, body: "stay visible" },
          ],
        },
      },
      identity: { name: "Principal One" },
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
            { from: "inspector", when: 1000, summary: null, body: "incoming" },
          ],
        },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const intervalSpy = vi.spyOn(window, "setInterval");
    render(
      <Conversation
        params={{ mode: "dm", target: "inspector" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByText("incoming");
    const initialReads = invoke.mock.calls.filter(
      ([verb]) => verb === "dm_history",
    ).length;
    emitEvent("fleet", { kind: "message", dm: "inspector" });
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "dm", target: "inspector" }}
        updateParams={() => {}}
        active
      />,
    );

    fireEvent.change(await screen.findByPlaceholderText("DM inspector…"), {
      target: { value: "hello over the wire" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("dm", {
        name: "inspector",
        message: "hello over the wire",
      }),
    );
  });

  it("session surface offers sign-in in place and keeps the composer draft", async () => {
    // The exact Operator click path (Maintainer, dm m_4079e6ae + m_20c9ea5a): blocked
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
      login: { ok: true, name: "Principal One" },
      prompt: { ok: true },
    };
    const { ctx, bound, invoke } = fakeCtx({
      responses,
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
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
      "Message integrator… · / for commands",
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
          "Message integrator… · / for commands",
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
      target: { value: "Principal One" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "hunter2" },
    });
    fireEvent.click(screen.getByText("Continue"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("login", {
        name: "Principal One",
        password: "hunter2",
      }),
    );

    // Affordances retire themselves; the SAME draft remains.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByTestId("nexus-signin")).toBeNull();
    const after = screen.getByPlaceholderText(
      "Message integrator… · / for commands",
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
      expect.objectContaining({ name: "integrator", message: "hello candidate" }),
    );
  });

  it("disconnected status never sends and keeps the draft", async () => {
    // A chat mutation must never race ahead of authoritative write
    // readiness (Maintainer, dm m_b8b8ecc5): with status unknown (read failed) or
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
          agentId: "a1",
          sessionId: "s_475",
          view: "chat",
        }}
        updateParams={() => {}}
        active
      />,
    );

    const input = (await screen.findByPlaceholderText(
      "Message integrator… · / for commands",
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
          "Message integrator… · / for commands",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("racing send");
  });

  it("disconnected gateway never sends even when writeAuthenticated is stale-true", async () => {
    // Reviewer's blocker 1: send-ready = connected===true AND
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
          agentId: "a1",
          sessionId: "s_475",
          view: "chat",
        }}
        updateParams={() => {}}
        active
      />,
    );

    const input = (await screen.findByPlaceholderText(
      "Message integrator… · / for commands",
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
          "Message integrator… · / for commands",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("stale ready");
  });

  it("active-turn steer path honors the same readiness guard", async () => {
    // Explicit steering and ordinary Send both honor authentication.
    const chatPlane = createChatPlaneContract();
    const builds = vi.spyOn(chatPlane, "buildConversation");
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      chatPlane,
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
          activityLive: true,
          turnActive: false,
          queue: {
            target: "integrator",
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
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
    await composerStop();
    fireEvent.change(input, { target: { value: "steer while signed out" } });
    await act(async () => {
      await expect(
        builds.mock.results.at(-1)!.value.core.composer.steer!({
          text: "explicit while signed out",
        }),
      ).rejects.toThrow();
    });
    fireEvent.click(await screen.findByRole("button", { name: "Steer message" }));

    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(
      invoke.mock.calls.filter(
        ([verb]) => verb === "steer" || verb === "prompt" || verb === "dm",
      ),
    ).toHaveLength(0);
    expect((input as HTMLTextAreaElement).value).toBe("steer while signed out");
  });

  it("visible session Stop interrupts the active turn exactly once (LP11)", async () => {
    // Maintainer m_50144b46: the Stop control died in the chat-plane stop no-op.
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
            target: "integrator",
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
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
    fireEvent.click(await composerStop());

    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "interrupt"),
      ).toHaveLength(1),
    );
    const [, args] = invoke.mock.calls.find(([verb]) => verb === "interrupt")!;
    expect((args as { name: string }).name).toBe("integrator");
    const clientMessageId = (args as { clientMessageId?: unknown })
      .clientMessageId;
    expect(typeof clientMessageId).toBe("string");
    expect((clientMessageId as string).length).toBeGreaterThan(0);
  });

  it("switches the single session Stop/Send button with a draft, sends fresh interrupt IDs when empty, and queues on Send", async () => {
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          turnActive: false,
          queue: {
            target: "integrator",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "interrupt_and_send",
            seq: 3,
            revision: 3,
            commands: [],
          },
        },
        interrupt: {
          sessionId: "s_475",
          interrupted: true,
          commandId: "cmd_9",
          state: "completed",
        },
        prompt: { ok: true },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: true,
        sourceEventId: "ws-turn-active",
      }),
    );
    const stop = await composerStop();
    expect(stop.classList.contains("lens-composer-send")).toBe(true);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    fireEvent.click(stop);
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "interrupt"),
      ).toHaveLength(1),
    );
    expect(invoke.mock.calls.find(([verb]) => verb === "interrupt")).toEqual([
      "interrupt",
      {
        name: "integrator",
        agentId: "a1",
        sessionId: "s_475",
        expectedGatewayUrl: "http://g",
        clientMessageId: expect.any(String),
        clientClickedAtMs: expect.any(Number),
      },
    ]);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toHaveLength(0);

    // Confirmed: there is nothing more to stop, also before the turn's end is reported.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());

    // Once the stopped turn ends and a brand-new turn starts, Stop sends a fresh clientMessageId.
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: false,
        sourceEventId: "ws-turn-ended-1",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(),
    );
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: true,
        sourceEventId: "ws-turn-active-2",
      }),
    );
    fireEvent.click(await composerStop());
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "interrupt"),
      ).toHaveLength(2),
    );
    const stopIds = invoke.mock.calls
      .filter(([verb]) => verb === "interrupt")
      .map(([, args]) => (args as { clientMessageId: string }).clientMessageId);
    expect(new Set(stopIds).size).toBe(2);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull());
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({ op: "turn_active", turnActive: true, sourceEventId: "ws-turn-active-3" }),
    );
    await composerStop();

    // Typing a draft switches the single slot from Stop to Send (no second button).
    fireEvent.change(input, { target: { value: "pasted next input" } });
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1),
    );
    expect(invoke.mock.calls.find(([verb]) => verb === "prompt")).toEqual([
      "prompt",
      {
        name: "integrator",
        agentId: "a1",
        sessionId: "s_475",
        message: "pasted next input",
        expectedGatewayUrl: "http://g",
        clientMessageId: expect.stringMatching(/^lens:nexus:integrator:/),
      },
    ]);
    expect(
      invoke.mock.calls.filter(
        ([verb]) => verb === "steer" || verb === "interrupt",
      ),
    ).toHaveLength(2);
    expect(input.value).toBe("");
    // Once cleared while still working, Stop returns in the single slot.
    await composerStop();
  });

  it("thread surface paints no wired Stop (LP11 scope guard)", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: { ...CONNECTED },
      identity: { name: "Principal One" },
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
    // would impersonate. Only that lane hides it.
    const { ctx, bound } = fakeCtx({
      responses: {
        ...CONNECTED,
        dm_history: {
          entries: [{ from: "integrator", when: 1, summary: null, body: "yo" }],
        },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "dm", target: "inspector", me: "integrator" }}
        updateParams={() => {}}
        active
      />,
    );

    await screen.findByText("yo");
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.queryByPlaceholderText("DM inspector…")).toBeNull();
  });

  it("edits only the thread description from the hero", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: { entries: [] },
        thread_metadata: { metadata: { description: "Launch room" } },
        set_thread_description: { ok: true },
      },
      identity: { name: "Principal One" },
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
      identity: { name: "Principal One" },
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

    await waitFor(() => expect(screen.getByRole("button", { name: "Members (2)" })).toBeTruthy());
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
              name: "lookout",
              sessionId: "s_lookout",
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
      identity: { name: "Principal One" },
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

    fireEvent.keyDown(await screen.findByRole("button", { name: "Members (2)" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Add member" }));
    expect(await screen.findByRole("dialog", { name: "Add members" })).toBeTruthy();
    expect(screen.queryByLabelText("Channel name")).toBeNull();
    expect(screen.queryByRole("option", { name: /integrator/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "lookout" }));
    fireEvent.click(screen.getByRole("button", { name: "Add members" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("add_thread_member", {
        name: "core-leads",
        member: "lookout",
        expectedGatewayUrl: "http://g",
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
      identity: { name: "Principal One" },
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

    fireEvent.keyDown(await screen.findByRole("button", { name: "Members (2)" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove integrator" }));
    expect(await screen.findByRole("dialog", { name: "Remove members" })).toBeTruthy();
    expect(screen.queryByLabelText("Channel name")).toBeNull();
    // Chosen from integrator's Remove, so integrator starts selected.
    expect(screen.getByRole("option", { name: "integrator" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("option", { name: "surveyor" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove members" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("remove_thread_member", {
        name: "core-leads",
        member: "integrator",
        expectedGatewayUrl: "http://g",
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
      identity: { name: "Principal One" },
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

  it.each([false, true])(
    "surfaces failed durable history with usable live sending (live=%s)",
    async (hasLive) => {
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        session_transcript: new Error("durable history unavailable"),
        observe_tail: {
          events: hasLive
            ? [
                {
                  id: "live",
                  role: "agent",
                  when: 1,
                  text: "live reply remains readable",
                },
              ]
            : [],
          turnActive: false,
        },
        prompt: { ok: true },
        observe_stop: { ok: true },
      };
      const { ctx, bound, invoke } = fakeCtx({
        responses,
        identity: { name: "Principal One" },
      });
      plugin.activate(ctx);
      const Conversation = bound.surfaces.get("nexus-conversation")!;
      render(
        <Conversation
          params={{ mode: "session", target: "integrator" }}
          updateParams={() => {}}
          active
        />,
      );

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Could not load history for integrator");
      expect(alert.textContent).toContain("durable history unavailable");
      expect(ctx.fail).toHaveBeenCalledWith(
        "nexus.history(integrator)",
        expect.any(Error),
      );
      if (hasLive)
        expect(screen.getByText("live reply remains readable")).toBeTruthy();
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "continue live work" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith(
          "prompt",
          expect.objectContaining({ message: "continue live work" }),
        ),
      );
      expect(screen.getByRole("alert").textContent).toContain(
        "durable history unavailable",
      );

      responses.session_transcript = {
        events: [
          {
            id: "recovered",
            role: "agent",
            when: 2,
            text: "recovered durable history",
          },
        ],
      };
      fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
      await screen.findByText("recovered durable history");
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("does not leak a stale history failure into a replacement exact session", async () => {
    let rejectOld!: (error: Error) => void;
    const oldRead = new Promise((_, reject) => {
      rejectOld = reject;
    });
    let reads = 0;
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        session_transcript: () =>
          ++reads === 1
            ? oldRead
            : {
                events: [
                  {
                    id: "new",
                    role: "agent",
                    when: 2,
                    text: "replacement history",
                  },
                ],
              },
        observe_tail: (args: unknown) => {
          if ((args as { name: string }).name === "integrator")
            throw new Error("old observer unavailable");
          return { events: [], turnActive: false };
        },
        observe_stop: { ok: true },
      },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const view = render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
          agentId: "a1",
          sessionId: "s_475",
        }}
        updateParams={() => {}}
        active
      />,
    );
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "session_transcript",
        expect.anything(), { read: true },
      ),
    );
    view.rerender(
      <Conversation
        params={{
          mode: "session",
          target: "surveyor",
          agentId: "a2",
          sessionId: "e_51",
        }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByText("replacement history");
    await act(async () => rejectOld(new Error("old lane history failure")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(ctx.fail).not.toHaveBeenCalledWith(
      "nexus.history(integrator)",
      expect.any(Error),
    );
    expect(screen.getByText("replacement history")).toBeTruthy();
  });

  it("keeps verified history visible when a mounted lane reload fails", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        events: [
          {
            id: "verified",
            role: "agent",
            when: 1,
            text: "verified history remains readable",
          },
        ],
      },
      observe_tail: { events: [], turnActive: false },
      observe_stop: { ok: true },
    };
    const { ctx, bound } = fakeCtx({ responses });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const view = render(
      <Conversation
        key="first"
        params={{ mode: "session", target: "integrator" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByText("verified history remains readable");
    responses.session_transcript = new Error("history reload failed");
    view.rerender(
      <Conversation
        key="return"
        params={{ mode: "session", target: "integrator" }}
        updateParams={() => {}}
        active
      />,
    );
    expect(screen.getByText("verified history remains readable")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "history reload failed",
    );
    expect(screen.getByText("verified history remains readable")).toBeTruthy();
  });

  it("does not surface an old Gateway history rejection after replacement", async () => {
    let rejectOld!: (error: Error) => void;
    const oldRead = new Promise((_, reject) => {
      rejectOld = reject;
    });
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: () => oldRead,
      observe_tail: new Error("old Gateway observer unavailable"),
      observe_stop: { ok: true },
    };
    const { ctx, invoke } = fakeCtx({ responses });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const view = render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
          agentId: "a1",
          sessionId: "s_475",
        }}
        updateParams={() => {}}
        active
      />,
    );
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "session_transcript",
        expect.anything(), { read: true },
      ),
    );
    responses.status = {
      ...CONNECTED.status,
      gatewayUrl: "http://replacement",
    };
    responses.session_transcript = {
      events: [
        {
          id: "new-gateway",
          role: "agent",
          when: 2,
          text: "new Gateway history",
        },
      ],
    };
    responses.observe_tail = { events: [], turnActive: false };
    await act(() => ui.store.refresh());
    await screen.findByText("new Gateway history");
    await act(async () => rejectOld(new Error("old Gateway history failure")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(ctx.fail).not.toHaveBeenCalledWith(
      "nexus.history(integrator)",
      expect.any(Error),
    );
    view.unmount();
    ui.dispose();
  });

  it("shows saved history with a recording warning across remount and clears only explicit healthy evidence", async () => {
    const saved = { events: [{ id: "saved", role: "agent", when: 1, text: "readable saved history" }] };
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: { ...saved, recording_warning: "retained predecessor" },
      observe_tail: { events: [], live: true },
      observe_stop: { ok: true },
    };
    const { ctx, emitEvent } = fakeCtx({ responses });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const mount = () => render(<Conversation params={{ mode: "session", target: "integrator", agentId: "a1", sessionId: "s_475" }} updateParams={() => {}} active />);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let view!: ReturnType<typeof mount>;
    await act(async () => { view = mount(); });
    expect(screen.getByText("readable saved history")).toBeTruthy();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("Recording paused");
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("retained predecessor");
    expect(screen.queryByText("Could not load history for integrator")).toBeNull();
    expect(ctx.fail).not.toHaveBeenCalled();
    view.unmount();
    responses.session_transcript = saved;
    let remounted!: ReturnType<typeof mount>;
    await act(async () => { remounted = mount(); });
    expect(screen.getByText("readable saved history")).toBeTruthy();
    expect(screen.getByTestId("recording-warning-banner")).toBeTruthy();
    responses.session_transcript = { ...saved, recording_warning: null };
    await act(async () => {
      emitEvent("session-stream", {
        session: "integrator",
        gateway: "http://g",
        agentId: "a1",
        runtimeSessionId: "s_475",
        op: "transcript_updated",
        latestSeq: 2,
      });
      await vi.advanceTimersByTimeAsync(32);
    });
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    expect(screen.getByText("readable saved history")).toBeTruthy();
    remounted.unmount();
    ui.dispose();
  });

  it("shows a committed restart gap briefly without reporting recording paused", async () => {
    const { ctx } = fakeCtx({ responses: {
      ...CONNECTED,
      session_transcript: { events: [{
        id: "after-restart", role: "agent", when: 1, text: "new saved reply",
        recordingGap: recordingGapFixture,
      }], recording_warning: null },
      observe_tail: { events: [], live: true }, observe_stop: { ok: true },
    } });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const view = render(<Conversation params={{ mode: "session", target: "integrator",
      agentId: "a1", sessionId: "s_475" }} updateParams={() => {}} active />);
    await screen.findByText("new saved reply");
    expect((await screen.findByTestId("recording-gap-banner")).textContent).toContain("Some earlier output may be missing");
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    expect(ctx.fail).not.toHaveBeenCalled();
    // The full conversation expires too; precise clock boundaries live in the component test.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 8_100)); });
    await waitFor(() => expect(screen.queryByTestId("recording-gap-banner")).toBeNull());
    expect(screen.getByText("new saved reply")).toBeTruthy();
    view.unmount();
    ui.dispose();
  }, 15_000);

  it("does not repeat a committed restart gap after a fresh UI with persisted storage and rename", async () => {
    const responses = {
      ...CONNECTED,
      session_transcript: { events: [{
        id: "after-restart", role: "agent", when: 1, text: "persisted saved reply",
        recordingGap: recordingGapFixture,
      }], recording_warning: null },
      observe_tail: { events: [], live: true }, observe_stop: { ok: true },
    };
    const first = fakeCtx({ responses });
    const ui = new NexusUi(first.ctx);
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const props = { params: { mode: "session", target: "integrator", agentId: "a1", sessionId: "s_475" }, updateParams: () => {}, active: true };
    const view = render(<Conversation {...props} />);
    await screen.findByText("persisted saved reply");
    expect(screen.getByTestId("recording-gap-banner")).toBeTruthy();
    view.unmount();
    ui.dispose();
    const second = fakeCtx({ responses: { ...responses, members: {
      members: CONNECTED.members.members.map((member) => member.agentId === "a1"
        ? { ...member, name: "renamed-agent" } : member),
    } } });
    for (const [key, value] of first.kv) second.kv.set(key, value);
    const freshUi = new NexusUi(second.ctx);
    await freshUi.store.refresh();
    const FreshConversation = makeConversation(freshUi);
    const freshView = render(<FreshConversation {...props} params={{ ...props.params, target: "renamed-agent" }} />);
    await screen.findByText("persisted saved reply");
    expect(screen.queryByTestId("recording-gap-banner")).toBeNull();
    freshView.unmount();
    freshUi.dispose();
  });

  it.each(["inactive", "brief"] as const)(
    "does not consume a committed restart gap in an %s-only conversation", async (hidden) => {
      const saved = { id: "saved-gap", role: "agent", when: 1, text: "visible gap history", recordingGap: recordingGapFixture };
      const { ctx, kv } = fakeCtx({ responses: {
        ...CONNECTED,
        session_transcript: { events: [saved], recording_warning: null },
        observe_tail: { events: [], live: true }, observe_stop: { ok: true },
        agent_runtimes: { runtimes: [] }, session_artifacts: { groups: [], total: 0 },
      } });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      const authority = { agentId: "a1", sessionId: "s_475" };
      const key = ui.sessionLaneKey("integrator", authority);
      ui.sessionStream.seed(key, [saved], false, 0, {
        hasBefore: false, beforeCursor: null, headRootId: "root", headRevision: 1,
      });
      const Conversation = makeConversation(ui);
      const params = { mode: "session", target: "integrator", ...authority };
      const view = render(<Conversation params={{ ...params, ...(hidden === "brief" ? { view: "brief" } : {}) }}
        updateParams={() => {}} active={hidden !== "inactive"} />);
      await act(async () => {});
      expect(screen.queryByTestId("recording-gap-banner")).toBeNull();
      expect([...kv.keys()].filter((storageKey) => storageKey.startsWith("recordingGapSeen:"))).toEqual([]);
      view.rerender(<Conversation params={params} updateParams={() => {}} active />);
      await screen.findByText("visible gap history");
      expect(screen.getByTestId("recording-gap-banner")).toBeTruthy();
      expect(ui.sessionStream.hasRecordingGap(key)).toBe(true);
      view.unmount();
      ui.dispose();
    },
  );

  it("keeps a committed restart gap separate from a later recording failure and another lane", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: { events: [{
        id: "after-restart", role: "agent", when: 1, text: "saved after restart",
        recordingGap: recordingGapFixture,
      }], recording_warning: "later write failed" },
      observe_tail: { events: [], live: true }, observe_stop: { ok: true },
    };
    const { ctx } = fakeCtx({ responses });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const view = render(<Conversation params={{ mode: "session", target: "integrator",
      agentId: "a1", sessionId: "s_475" }} updateParams={() => {}} active />);
    await screen.findByText("saved after restart");
    expect(screen.getByTestId("recording-gap-banner")).toBeTruthy();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("later write failed");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss history gap notice" }));
    expect(screen.queryByTestId("recording-gap-banner")).toBeNull();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("later write failed");
    responses.session_transcript = { events: [{
      id: "other-lane", role: "agent", when: 2, text: "other saved history",
    }], recording_warning: null };
    view.rerender(<Conversation params={{ mode: "session", target: "surveyor",
      agentId: "a2", sessionId: "e_51" }} updateParams={() => {}} active />);
    await screen.findByText("other saved history");
    expect(screen.queryByTestId("recording-gap-banner")).toBeNull();
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    view.unmount();
    ui.dispose();
  });

  it.each([false, true])(
    "surfaces and clears background durable history failures (indexed=%s)",
    async (indexed) => {
      const page = {
        events: [
          {
            id: "verified",
            role: "agent",
            when: 1,
            text: "verified background history",
          },
        ],
        ...(indexed
          ? {
              head: { root_id: "root", revision: 1 },
              cursors: {
                before: { row_id: "verified", seq: 1 },
                after: { row_id: "verified", seq: 1 },
              },
              has_before: false,
              has_after: false,
            }
          : {}),
      };
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        session_transcript: page,
        observe_tail: { events: [], turnActive: false },
        observe_stop: { ok: true },
      };
      const { ctx, invoke, emitEvent } = fakeCtx({ responses });
      const pushTranscript = (latestSeq: number) =>
        emitEvent("session-stream", {
          session: "integrator",
          gateway: "http://g",
          agentId: "a1",
          runtimeSessionId: "s_475",
          op: "transcript_updated",
          latestSeq,
        });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      const Conversation = makeConversation(ui);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let view!: ReturnType<typeof render>;
      await act(async () => { view = render(
        <Conversation
          params={{ mode: "session", target: "integrator", agentId: "a1", sessionId: "s_475" }}
          updateParams={() => {}}
          active
        />,
      ); });
      expect(screen.getByText("verified background history")).toBeTruthy();

      responses.session_transcript = new Error("background history failed");
      await act(async () => {
        pushTranscript(2);
        await vi.advanceTimersByTimeAsync(32);
      });
      expect(screen.getByRole("alert").textContent).toContain(
        "background history failed",
      );
      expect(screen.getByText("verified background history")).toBeTruthy();

      const reads = invoke.mock.calls.filter(
        ([verb]) => verb === "session_transcript",
      ).length;
      responses.session_transcript = indexed
        ? { ...page, events: [], cursors: {} }
        : page;
      await act(async () => {
        pushTranscript(3);
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry history" })); });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads + 1);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("verified background history")).toBeTruthy();
      await act(async () => {
        pushTranscript(4);
        await vi.advanceTimersByTimeAsync(32);
      });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads + 2);
      view.unmount();
      ui.dispose();
    },
  );

  it("retries an empty mounted lane through explicit history recovery", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: new Error("empty lane history unavailable"),
      observe_tail: { events: [], turnActive: false },
      observe_stop: { ok: true },
    };
    const { ctx, bound, invoke } = fakeCtx({ responses });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByRole("alert");
    responses.session_transcript = { events: [] };
    fireEvent.click(screen.getByRole("button", { name: "Retry history" }));
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
      ).toHaveLength(2),
    );
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it.each([false, true])(
    "serializes background history behind pending bootstrap or explicit retry (retry=%s)",
    async (retry) => {
      let resolveOld!: (value: unknown) => void;
      const oldRead = new Promise((resolve) => {
        resolveOld = resolve;
      });
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        session_transcript: retry
          ? new Error("initial history failure")
          : () => oldRead,
        observe_tail: { events: [], turnActive: false },
        observe_stop: { ok: true },
      };
      const { ctx, invoke, emitEvent } = fakeCtx({ responses });
      const pushTranscript = (latestSeq: number) =>
        emitEvent("session-stream", {
          session: "integrator",
          gateway: "http://g",
          agentId: "a1",
          runtimeSessionId: "s_475",
          op: "transcript_updated",
          latestSeq,
        });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      const Conversation = makeConversation(ui);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let view!: ReturnType<typeof render>;
      await act(async () => { view = render(
        <Conversation
          params={{ mode: "session", target: "integrator", agentId: "a1", sessionId: "s_475" }}
          updateParams={() => {}}
          active
        />,
      ); });
      if (retry) {
        expect(screen.getByRole("alert").textContent).toContain("initial history failure");
        responses.session_transcript = () => oldRead;
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry history" })); });
      }
      const reads = retry ? 2 : 1;
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads);
      responses.session_transcript = new Error("newer background failure");
      await act(async () => {
        pushTranscript(2);
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads);
      await act(async () => {
        resolveOld({ events: [] });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads + 1);
      expect(screen.getByRole("alert").textContent).toContain(
        "newer background failure",
      );
      view.unmount();
      ui.dispose();
    },
  );

  it.each([false, true])(
    "ignores old exact-lane background outcomes after replacement (oldSucceeds=%s)",
    async (oldSucceeds) => {
      let resolveOld!: (value: unknown) => void;
      let rejectOld!: (error: Error) => void;
      const oldRead = new Promise((resolve, reject) => {
        resolveOld = resolve;
        rejectOld = reject;
      });
      const page = {
        events: [
          {
            id: "verified",
            role: "agent",
            when: 1,
            text: "verified concurrent history",
          },
        ],
      };
      const responses: Record<string, unknown> = {
        ...CONNECTED,
        session_transcript: page,
        observe_tail: { events: [], turnActive: false },
        observe_stop: { ok: true },
      };
      const { ctx, invoke, emitEvent } = fakeCtx({ responses });
      const pushTranscript = (latestSeq: number) =>
        emitEvent("session-stream", {
          session: "integrator",
          gateway: "http://g",
          agentId: "a1",
          runtimeSessionId: "s_475",
          op: "transcript_updated",
          latestSeq,
        });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      // Both exact lanes already have verified history before either read races.
      await ui.bootstrapSession("surveyor", "e_51", true, { agentId: "a2", sessionId: "e_51" });
      const Conversation = makeConversation(ui);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let view!: ReturnType<typeof render>;
      await act(async () => { view = render(
        <Conversation
          params={{ mode: "session", target: "integrator", agentId: "a1", sessionId: "s_475" }}
          updateParams={() => {}}
          active
        />,
      ); });
      expect(screen.getByText("verified concurrent history")).toBeTruthy();
      const reads = invoke.mock.calls.filter(([verb]) => verb === "session_transcript").length;
      responses.session_transcript = () => oldRead;
      await act(async () => {
        pushTranscript(2);
        await vi.advanceTimersByTimeAsync(32);
      });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads + 1);
      await act(async () => {
        pushTranscript(3);
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads + 1);
      responses.session_transcript = oldSucceeds
        ? new Error("current background failure")
        : page;
      await act(async () => { view.rerender(
        <Conversation
          params={{ mode: "session", target: "surveyor", agentId: "a2", sessionId: "e_51" }}
          updateParams={() => {}}
          active
        />,
      ); });
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript")).toHaveLength(reads + 2);
      // The replaced lane's reader is parked on release (observe_park), so
      // check the latest transcript read rather than the latest call.
      expect(invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1)).toEqual([
        "session_transcript",
        expect.objectContaining({ expectedGatewayUrl: "http://g", agentId: "a2", sessionId: "e_51" }),
        { read: true },
      ]);
      if (oldSucceeds) expect(screen.getByRole("alert")).toBeTruthy();
      await act(async () => {
        if (oldSucceeds) resolveOld(page);
        else rejectOld(new Error("stale background failure"));
      });
      if (oldSucceeds)
        expect(screen.getByRole("alert").textContent).toContain(
          "current background failure",
        );
      else expect(screen.queryByRole("alert")).toBeNull();
      expect(ctx.fail).not.toHaveBeenCalledWith(
        "nexus.session_transcript(integrator)",
        new Error("stale background failure"),
      );
      expect(screen.getByText("verified concurrent history")).toBeTruthy();
      view.unmount();
      ui.dispose();
    },
  );

  it("session mode opens ON the transcript (the brief rides the right rail, not the main lane)", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: { events: [], live: true },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const intervalSpy = vi.spyOn(window, "setInterval");
    render(
      <Conversation
        params={{ mode: "session", target: "integrator" }}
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

  it("supplies the exact-session catalog without treating a completed apply receipt as a live model report", async () => {
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          sourceGeneration: "fixture-source",
          events: [],
          live: true,
          queue: {
            target: "integrator",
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
          runtimeId: "runtime-integrator",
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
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
      name: "integrator",
      agentId: "a1",
      sessionId: "s_475",
    }, { read: true });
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

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "queue_snapshot",
        sourceGeneration: "fixture-source",
        commands: [
          {
            commandId: "cmd-model-1",
            clientMessageId: "client-model-1",
            sessionId: "s_475",
            state: "queued",
            text: "configured",
            createdAt: 1,
            revision: 1,
            sequence: 1,
            correlationOwned: true,
          },
        ],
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
        sourceGeneration: "fixture-source",
        clientId: "client-model-1",
        sessionId: "s_475",
        state: "completed",
        revision: 2,
        seq: 2,
        callerId: "s_operator",
        callerKind: "human",
        callerName: "Principal One",
        callerSessionId: "s_operator",
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "target-model",
            runtimeId: "runtime-integrator",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-ack-1",
          },
        },
      }),
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(30); });
    expect(screen.queryByTitle("Running target-model. Click to switch model.")).toBeNull();
    expect(screen.getByTitle(
      "Selected target-model for the next turn. No model is reported as running. Click to switch model.",
    )).toBeTruthy();
  });

  it.each([
    "ack_pending_uncertain",
    "terminal_uncertain",
    "failed_before_ack",
    "completed_before_ack",
    "sparse_failed_then_terminal",
  ] as const)(
    "handles %s with one frozen configured submission and preserves newer work",
    async (branch) => {
      attachmentRuntime.current = {
        windows: {
          getPathForFile: (file: File) => `/tmp/${file.name}`,
          writeImageAttachment: async () => "/tmp/thumbnail.png",
        },
      };
      const promptCalls: Array<Record<string, unknown>> = [];
      let finishPrompt!: (value: unknown) => void;
      const pendingPrompt = new Promise((resolve) => {
        finishPrompt = resolve;
      });
      const { ctx, bound, emitEvent, invoke } = fakeCtx({
        responses: {
          ...CONNECTED,
          observe_tail: {
            ...(branch === "sparse_failed_then_terminal"
              ? { sourceGeneration: "fixture-source" }
              : {}),
            events: [],
            live: true,
            queue: {
              target: "integrator",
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
            runtimeId: "runtime-integrator",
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
            return pendingPrompt;
          },
        },
        identity: { name: "Principal One" },
      });
      plugin.activate(ctx);
      const Conversation = bound.surfaces.get("nexus-conversation")!;
      render(
        <Conversation
          params={{ mode: "session", target: "integrator", view: "chat" }}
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
        "Message integrator… · / for commands",
      );
      emitEvent(
        "session-stream",
        exactIntegratorStreamMutation({
          op: "turn_active",
          turnActive: true,
          sourceEventId: "configured-active",
        }),
      );
      await composerStop();
      fireEvent.change(input, { target: { value: "same configured text" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));

      await waitFor(() => expect(promptCalls).toHaveLength(1));
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "steer"),
      ).toHaveLength(0);
      const first = promptCalls[0];
      expect(first).toMatchObject({
        name: "integrator",
        agentId: "a1",
        sessionId: "s_475",
        message: "same configured text",
        clientMessageId: expect.stringMatching(/^lens:nexus:integrator:/),
        modelSelection: {
          catalogRevision: "catalog-1",
          modelId: "model-one",
          expectedSessionId: "s_475",
          expectedRuntimeId: "runtime-integrator",
          expectedAdapterGeneration: "adapter-1",
        },
      });
      expect(
        screen.queryByTitle("Running model-one. Click to switch model."),
      ).toBeNull();

      const firstClientId = first.clientMessageId as string;
      fireEvent.change(input, { target: { value: "newer unrelated text" } });
      fireEvent.change(screen.getByLabelText("Choose attachment"), {
        target: {
          files: [new File(["new image"], "newer.png", { type: "image/png" })],
        },
      });
      await screen.findByText("newer.png");
      const selectedTrigger = screen.getByTitle(
        "Selected model-one for the next turn. No model is reported as running. Click to switch model.",
      );
      fireEvent.pointerDown(selectedTrigger, { button: 0, ctrlKey: false });
      fireEvent.click(selectedTrigger);
      fireEvent.click(
        await screen.findByRole("menuitemcheckbox", { name: /Model Two/ }),
      );
      const outcome = JSON.parse(
        JSON.stringify(
          promptDispositions[
            branch === "sparse_failed_then_terminal"
              ? "ack_pending_uncertain"
              : branch
          ],
        )
          .replaceAll("s_organizer", "s_475")
          .replaceAll("cm_original", firstClientId),
      );
      if (branch === "sparse_failed_then_terminal") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        outcome.sourceGeneration = "fixture-source";
      }
      await act(async () => finishPrompt(outcome));
      if (branch === "sparse_failed_then_terminal") {
        const terminal = JSON.parse(
          JSON.stringify(promptDispositions.terminal_uncertain.terminal)
            .replaceAll("s_organizer", "s_475")
            .replaceAll("cm_original", firstClientId),
        );
        {
          emitEvent(
            "session-stream",
            exactIntegratorStreamMutation({
              sourceGeneration: "fixture-source",
              op: "queue_authority",
              available: false,
              error: "failed snapshot refresh unavailable",
            }),
          );
          emitEvent(
            "session-stream",
            exactIntegratorStreamMutation({
              sourceGeneration: "fixture-source",
              op: "queue_transition",
              command: {
                commandId: terminal.commandId,
                clientMessageId: firstClientId,
                sessionId: "s_475",
                text: "same configured text",
                state: "failed",
                createdAt: 1,
                sequence: terminal.seq,
                revision: terminal.revision,
                correlationOwned: true,
              },
            }),
          );
          await act(async () => {
            await vi.advanceTimersByTimeAsync(30);
          });
          expect(
            screen.getByLabelText("Queue state: Reconnecting"),
          ).toBeTruthy();
          emitEvent(
            "session-stream",
            exactIntegratorStreamMutation({
              ...terminal,
              sourceGeneration: "fixture-source",
              op: "command_receipt",
            }),
          );
          await act(async () => {
            await vi.advanceTimersByTimeAsync(78_000);
          });
          expect(
            screen.getByLabelText("Queue state: Unconfirmed"),
          ).toBeTruthy();
          expect(screen.getByTestId("durable-command-queue")).toBeTruthy();
        }
        vi.useRealTimers();
      }
      expect(promptCalls).toHaveLength(1);
      expect((input as HTMLTextAreaElement).value).toBe("newer unrelated text");
      expect(screen.getByText("newer.png")).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Retry exact prompt" }),
      ).toBeNull();
      expect(
        screen.queryByTitle("Running model-one. Click to switch model."),
      ).toBeNull();

      await screen.findByTitle(
        "Selected model-two for the next turn. No model is reported as running. Click to switch model.",
      );
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1);
    },
    10_000,
  );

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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const view = render(
      <Conversation
        params={{ mode: "session", target: "integrator" }}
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
        params={{ mode: "session", target: "integrator" }}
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
      identity: { name: "Principal One" },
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
          expect.objectContaining({ name: "worker", agentId: "a_shared", sessionId: "s_old" }),
          { read: true },
        ],
        [
          "observe_tail",
          expect.objectContaining({ name: "worker", agentId: "a_shared", sessionId: "s_new" }),
          { read: true },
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
          target: "integrator",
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
            target: "integrator",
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
          head: { root_id: "root-integrator", revision: 1 },
        },
        observe_stop: { ok: true },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Dashboard = bound.surfaces.get("nexus")!;
    const Conversation = bound.surfaces.get("nexus-conversation")!;

    let dashParams: Record<string, unknown> = {};
    // The Gateway chip navigates through the canonical nav event
    // (ctx.nav.openSurface); the host reopens the Nexus surface with them.
    (ctx as unknown as { nav: { openSurface: ReturnType<typeof vi.fn> } }).nav.openSurface.mockImplementation(
      (surfaceId: string, next: Record<string, unknown>) => {
        if (surfaceId !== "nexus") return;
        dashParams = { ...next };
        dashView.rerender(
          <Dashboard params={dashParams} updateParams={() => {}} active={false} />,
        );
      },
    );
    const dashView = render(
      <Dashboard
        params={dashParams}
        updateParams={(next) => {
          dashParams = { ...dashParams, ...next };
          dashView.rerender(
            <Dashboard params={dashParams} updateParams={() => {}} active={false} />,
          );
        }}
        active={false}
      />,
    );
    await screen.findByText("Connected · gateway-a");
    fireEvent.click(screen.getByTestId("gateway-settings"));
    render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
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
        target: "integrator",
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
        "Message integrator… · / for commands",
      ),
      { target: { value: "gateway-a draft" } },
    );
    fireEvent.change(screen.getByLabelText("Discovery"), {
      target: { value: "custom" },
    });
    fireEvent.change(screen.getByLabelText("Gateway address"), {
      target: { value: "http://gateway-b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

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
          "Message integrator… · / for commands",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("");
    expect(invoke).toHaveBeenCalledWith("observe_stop", {
      name: "integrator",
      agentId: "a1",
      sessionId: "s_475",
      gateway: "http://gateway-a",
      observerEpoch: 1,
    }, { cleanup: expect.anything() });
    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "observe_tail" || verb === "observe_stop")
        .map(([verb]) => verb),
    ).toEqual(["observe_tail", "observe_stop", "observe_tail"]);
  });

  it("seats exact runtime status in the existing composer ring and clears disconnected values", async () => {
    const { ctx, bound, invoke, emitEvent } = fakeCtx({
      runtimeListenerReady: true,
      responses: { ...CONNECTED, observe_tail: { events: [], live: true }, observe_stop: { ok: true },
        accounts_list: { providerAvailable: true, accounts: [{
          id: "acc_work", harness: "codex", label: "work", expectedHandle: "hello@example.org",
          status: "active", attachedIdentities: [{ agentId: "a1" }],
        }] },
        runtime_watch: { ok: true }, runtime_unwatch: { ok: true } },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    const view = render(<Conversation params={{ mode: "session", target: "integrator", view: "chat", agentId: "a1", sessionId: "s_475" }} updateParams={() => {}} active />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.objectContaining({ agentId: "a1", gatewayUrl: "http://g" }), { read: true }));
    const args = invoke.mock.calls.find(([verb]) => verb === "runtime_watch")![1] as { watchId: string };
    const base = { gatewayUrl: "http://g", agentId: "a1", watchId: args.watchId, subscriptionId: "telemetry", connectionGeneration: 1 };
    const runtime = { ...structuredClone(telemetryFixture), agentId: "a1", runtimeId: "s_475" };
    act(() => {
      emitEvent("runtime-snapshot", { ...base, kind: "connecting" });
      emitEvent("runtime-snapshot", { ...base, kind: "frame", frame: { t: "runtime.snapshot", subscriptionId: "telemetry", agentId: "a1", sequence: 1, runtimes: [runtime] } });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Context remaining · 75% · Live" }));
    const usageLimits = await screen.findByText("Usage limits");
    expect(document.getElementById(usageLimits.getAttribute("aria-describedby")!)?.textContent).toContain(
      "Account limits · opaque/provider · non-secret/account",
    );
    expect(await screen.findByText("Set to work · hello@example.org")).toBeTruthy();
    expect(screen.getByText("Running account not reported")).toBeTruthy();
    expect(screen.getByText("89.5%")).toBeTruthy();
    expect(screen.queryByText("120 tokens · session cumulative")).toBeNull();
    act(() => emitEvent("runtime-snapshot", { ...base, kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "telemetry", agentId: "a1", sequence: 2,
      runtimes: [{ ...runtime, accountLoginHandle: "personal@example.org" }],
    } }));
    expect(await screen.findByText("Running as personal@example.org")).toBeTruthy();
    expect(await screen.findByText("Set to work, running as personal@example.org")).toBeTruthy();
    // A successful switch arrives on the existing watch while the popover stays open.
    const switched = { ...structuredClone(runtime), accountLoginHandle: "hello@example.org" };
    switched.modelReport.reportRevision++;
    const { context, quota } = switched.modelReport.telemetry;
    context.observation.remainingPercent.value = 65;
    quota.observation.accountId = "acc_work";
    quota.observation.windows[0]!.usedPercent = 30;
    act(() => emitEvent("runtime-snapshot", { ...base, kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "telemetry", agentId: "a1", sequence: 3,
      runtimes: [switched],
    } }));
    expect(await screen.findByText("Running as work · hello@example.org")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Context remaining · 65% · Live" })).toBeTruthy();
    expect(screen.getByText("70%")).toBeTruthy();
    expect(screen.queryByText(/personal@example.org|89.5%/)).toBeNull();
    expect(invoke.mock.calls.filter(([verb]) => verb === "runtime_watch")).toHaveLength(1);
    act(() => emitEvent("runtime-snapshot", { ...base, kind: "disconnected" }));
    expect(screen.getByRole("button", { name: "Context remaining · Disconnected" })).toBeTruthy();
    expect(screen.queryByText("89.5%")).toBeNull();
    expect(screen.queryByText(/hello@example.org|personal@example.org/)).toBeNull();
    expect(screen.queryByText("Running account not reported")).toBeNull();
    view.unmount();
    // story 2 r2: the lane's shared watch lingers briefly for the next
    // consumer, then stops and unwatches.
    expect(invoke).not.toHaveBeenCalledWith("runtime_unwatch", { watchId: args.watchId }, { cleanup: expect.anything() });
    retireIdleRuntimeWatchesForTests(ctx);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_unwatch", { watchId: args.watchId }, { cleanup: expect.anything() }));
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
        prompt: (args: unknown) => ({
          commandId: "cmd-carry-on",
          clientMessageId: (args as { clientMessageId: string })
            .clientMessageId,
          sessionId: "s_475",
          state: "queued",
          revision: 1,
          seq: 1,
        }),
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByText("deploying now");
    // Operator's ruling: session lanes are REGULAR chats — no nexus chrome,
    // no mode tag, no identity chip.
    expect(document.querySelector(".nx-thread-header")).toBeNull();
    expect(document.querySelector(".lens-composer-custom-chip")).toBeNull();
    fireEvent.change(
      screen.getByPlaceholderText(
        "Message integrator… · / for commands",
      ),
      { target: { value: "carry on" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("prompt", {
        name: "integrator",
        agentId: "a1",
        sessionId: "s_475",
        message: "carry on",
        expectedGatewayUrl: "http://g",
        clientMessageId: expect.stringMatching(/^lens:nexus:integrator:/),
      }),
    );
  });

  it("keeps Unconfirmed visible and surfaces a durable dismissal failure", async () => {
    const failure = new Error("dismissal storage unavailable");
    const { ctx, invoke } = fakeCtx({ responses: {
      ...CONNECTED,
      queue_snapshot: { sessionId: "s_475", sourceGeneration: "source", commands: [], seq: 1 },
      queue_dismiss: failure,
      observe_tail: { events: [], live: true },
      session_transcript: { events: [] },
      observe_stop: { ok: true },
    }, identity: { name: "Principal One" } });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const authority = { agentId: "a1", sessionId: "s_475" };
    await ui.bootstrapSession("integrator", authority.sessionId, true, authority);
    const key = ui.sessionLaneKey("integrator", authority);
    const Conversation = makeConversation(ui);
    const view = render(<Conversation params={{ mode: "session", target: "integrator", view: "chat", ...authority }} updateParams={() => {}} active />);
    await screen.findByRole("textbox");
    act(() => ui.sessionStream.apply({ session: key, op: "queue_transition", command: {
      commandId: "original", clientMessageId: "original", sessionId: "s_475",
      text: "still unconfirmed", state: "saving", createdAt: 1,
      deliveryEvidence: "ack_pending_uncertain",
    } }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss queue message" }));
    await waitFor(() => expect(ctx.fail).toHaveBeenCalledWith("nexus.queue_dismiss(integrator)", failure));
    expect(screen.getByTestId("durable-command-queue").textContent).toContain("still unconfirmed");
    expect(invoke.mock.calls.filter(([verb]) => ["prompt", "steer", "queue_mutate"].includes(verb))).toEqual([]);
    view.unmount();
    ui.dispose();
  });

  it.each([
    { state: "claimed" as const, timer: false },
    { state: "failed" as const, timer: false },
    { state: "failed" as const, timer: true },
  ])(
    "dismisses status without exposing canonical unsent input (%j)",
    async ({ state, timer }) => {
      const { ctx, invoke } = fakeCtx({
        responses: {
          ...CONNECTED,
          queue_snapshot: { sessionId: "s_475", sourceGeneration: "source", commands: [], seq: 0 },
          queue_dismiss: (args: { commandId: string; clientMessageId?: string }) => ({
            sourceGeneration: "source", sessionId: "s_475",
            dismissed: [{ commandId: args.commandId, clientMessageId: args.clientMessageId ?? null }],
          }),
          observe_tail: { events: [], live: true },
          session_transcript: { events: [] },
          observe_stop: { ok: true },
        },
        identity: { name: "Principal One" },
      });
      const ui = new NexusUi(ctx);
      await ui.store.refresh();
      const authority = { agentId: "a1", sessionId: "s_475" };
      await ui.bootstrapSession("integrator", authority.sessionId, true, authority);
      const key = ui.sessionLaneKey("integrator", authority);
      const Conversation = makeConversation(ui);
      const view = render(
        <Conversation
          params={{
            mode: "session",
            target: "integrator",
            view: "chat",
            ...authority,
          }}
          updateParams={() => {}}
          active
        />,
      );
      await screen.findByRole("textbox");
      vi.useFakeTimers();
      try {
        const command = {
          commandId: "cmd-hidden",
          clientMessageId: "client-hidden",
          sessionId: authority.sessionId,
          text: "not delivered",
          state,
          createdAt: 1,
          revision: 1,
          sequence: 1,
        };
        const canonical = {
          id: "client-hidden",
          messageId: "client-hidden",
          role: "operator",
          when: 1,
          text: "not delivered",
        };
        await act(async () =>
          ui.sessionStream.applyBatch([
            { session: key, op: "queue_transition", command },
            { session: key, op: "upsert", row: canonical },
          ]),
        );
        expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(
          0,
        );
        showWaiting();
        if (timer) {
          // Confirmed-failed rows with a Retry action stay visible past the
          // auto-dismiss window so the operator can retry, and still never
          // expose the withheld canonical unsent input until explicitly dismissed.
          await act(async () => vi.advanceTimersByTimeAsync(5_000));
          await act(async () => vi.advanceTimersByTimeAsync(180));
          expect(screen.getByTestId("durable-command-queue")).toBeTruthy();
          expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
          expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(
            0,
          );
          await act(async () => fireEvent.click(
            screen.getByRole("button", { name: "Dismiss queue message" }),
          ));
        } else
          await act(async () => fireEvent.click(
            screen.getByRole("button", { name: "Dismiss queue message" }),
          ));
        expect(screen.queryByTestId("durable-command-queue")).toBeNull();
        expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(
          0,
        );
        await act(async () =>
          ui.sessionStream.apply({
            session: key,
            op: "upsert",
            row: canonical,
          }),
        );
        expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(
          0,
        );
        await act(async () =>
          ui.sessionStream.apply({
            session: key,
            op: "queue_snapshot",
            queueSequence: 2,
            commands: [],
          }),
        );
        expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(
          0,
        );
        await act(async () =>
          ui.sessionStream.apply({
            session: key,
            op: "queue_snapshot",
            queueSequence: 3,
            commands: [command],
          }),
        );
        expect(screen.queryByTestId("durable-command-queue")).toBeNull();
        expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(
          0,
        );
        await act(async () =>
          ui.sessionStream.applyBatch([
            {
              session: key,
              op: "queue_transition",
              command: {
                ...command,
                state: state === "claimed" ? "started" : "cancelled",
                sequence: 4,
                revision: 4,
              },
            },
            { session: key, op: "upsert", row: canonical },
          ]),
        );
        // While still `started` (Dispatching), the canonical echo stays
        // withheld until Nexus actually completes delivery (`completed` below).
        expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(
          0,
        );
        expect(screen.queryByTestId("durable-command-queue")).toBeNull();
        if (state === "claimed") {
          await act(async () =>
            ui.sessionStream.applyBatch([
              {
                session: key,
                op: "queue_transition",
                command: {
                  ...command,
                  state: "completed",
                  sequence: 5,
                  revision: 5,
                },
              },
              {
                session: key,
                op: "queue_transition",
                command: {
                  ...command,
                  commandId: "no-echo",
                  clientMessageId: "no-echo-client",
                  state: "completed",
                  sequence: 6,
                  revision: 6,
                },
              },
            ]),
          );
          expect(
            document.querySelectorAll(".lens-chat-user-text"),
          ).toHaveLength(1);
        }
        expect(
          invoke.mock.calls.filter(([verb]) =>
            /prompt|steer|interrupt|cancel/iu.test(verb),
          ),
        ).toEqual([]);
      } finally {
        vi.useRealTimers();
        view.unmount();
        ui.dispose();
      }
    },
  );

  it.each(["claude", "agy", "codex"].flatMap((harness) => ["idle", "busy"].map((activity) => ({ harness, activity }))))(
    "keeps the session send in one transcript bubble before ACK and through confirmation ($harness, $activity)", async ({ harness, activity }) => {
    let acceptPrompt!: (value: unknown) => void;
    const prompt = new Promise<unknown>((resolve) => {
      acceptPrompt = resolve;
    });
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      members: { members: CONNECTED.members.members.map((member) => member.name === "integrator"
        ? { ...member, agent: harness }
        : member) },
      observe_tail: {
        events: [],
        live: true,
        sourceGeneration: "fixture-source",
      },
      prompt,
    };
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses,
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );
    const input = await screen.findByPlaceholderText(
      "Message integrator… · / for commands",
    );
    if (activity === "busy") {
      await act(async () => emitEvent("session-stream", exactIntegratorStreamMutation({
        op: "turn_active", turnActive: true,
      })));
    }
    fireEvent.change(input, { target: { value: "carry on" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    // while pending ("sending"), the message lives ONLY in the composer aux bar,
    // never as a transcript bubble (preventing posted + queued duplication).
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);
    expect(screen.getByTestId("durable-command-queue").textContent).toContain("carry on");
    const promptCall = invoke.mock.calls.find(([verb]) => verb === "prompt");
    const clientMessageId = (promptCall?.[1] as { clientMessageId: string })
      .clientMessageId;
    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "upsert", row: { id: "reply", role: "agent", from: "integrator", when: Date.now() + 1,
        text: "streaming independently", settled: false },
    }));
    const independentReply = await screen.findByText("streaming independently");
    const independentTurn = independentReply.closest(".lens-chat-turn-assistant");
    expect(independentTurn).not.toBeNull();

    // Gateway can echo a message before execution starts. While still pending/queued,
    // it stays in the aux bar and must not also appear as a transcript bubble.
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
          sourceGeneration: "fixture-source",
          command: {
            commandId: "cmd-1",
            correlationOwned: true,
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
    // Dispatching ("started") does NOT mean delivery; the message stays
    // in the pending area as Dispatching and must NOT enter the transcript yet.
    await screen.findByLabelText("Queue state: Dispatching");
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);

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
      disposition: "acknowledged",
      sourceGeneration: "fixture-source",
      sessionId: "s_475",
      clientMessageId,
      receipt: {
        commandId: "cmd-1",
        clientMessageId,
        sessionId: "s_475",
        state: "started",
        revision: 3,
        seq: 3,
      },
    });

    await screen.findByLabelText("Queue state: Dispatching");
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);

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
    const bubble = await waitFor(() => {
      const displayed = document.querySelectorAll(".lens-chat-user-text");
      expect(displayed).toHaveLength(1);
      return displayed[0]!;
    });
    expect(bubble.textContent).toBe("carry on");
    const expectSameBubble = () => {
      const displayed = document.querySelectorAll(".lens-chat-user-text");
      expect(displayed).toHaveLength(1);
      expect(displayed[0]).toBe(bubble);
    };
    const sentMark = screen.getByLabelText("Sent");
    expect(sentMark.textContent?.trim()).toBe("✓");
    expect(screen.queryByText("Delivered")).toBeNull();

    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "upsert",
      row: {
        id: "recording-user-input", role: "operator", from: null, when: Date.now() + 100,
        text: "carry on", evidence: {
          binding: { gateway: "http://g", agentId: "a1", sessionId: "s_475" },
          recordingId: "recording", nativeVersion: { fileIdentity: "file", branchId: "branch", revision: 1 },
          entry: { revision: 1, ordinal: 1, branch_id: "branch", record: {
            schema: "nexus.recording.hook.v1", payload: { event: { document: {
              kind: "user_input", data: { clientMessageId, text: "carry on" },
            } } },
          } }, kind: "user_input", label: "Harness input",
        },
      },
    }));
    await screen.findByLabelText("In context");
    expectSameBubble();
    expect(screen.getByText("streaming independently").closest(".lens-chat-turn-assistant")).toBe(independentTurn);
  });

  it("retries a proved session rejection inside the same outgoing row without sending the newer draft", async () => {
    const prompt = vi.fn().mockImplementationOnce((args) => ({
      disposition: "rejected_before_submission", sessionId: "s_475", clientMessageId: args.clientMessageId,
      error: "Runtime not ready",
    })).mockImplementationOnce((args) => ({
      disposition: "acknowledged", sessionId: "s_475", sourceGeneration: "fixture-source", clientMessageId: args.clientMessageId,
      receipt: { commandId: "retry-command", sessionId: "s_475", clientMessageId: args.clientMessageId,
        state: "queued", revision: 1, seq: 1 },
    }));
    const { ctx, bound } = fakeCtx({ responses: { ...CONNECTED, prompt,
      observe_tail: { events: [], live: true, sourceGeneration: "fixture-source" },
    }, identity: { name: "Principal One" } });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(<Conversation params={{ mode: "session", target: "integrator", view: "chat" }} updateParams={() => {}} active />);
    const input = await screen.findByPlaceholderText(/Message integrator/u);
    fireEvent.change(input, { target: { value: "original message" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    const bubble = document.querySelector(".lens-chat-user-text");
    expect(bubble?.textContent).toBe("original message");
    await waitFor(() => expect(input).toHaveProperty("value", ""));
    fireEvent.change(input, { target: { value: "next draft stays" } });
    fireEvent.click(retry);
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(prompt.mock.calls[1]?.[0]).toMatchObject({ message: "original message", sessionId: "s_475" });
    expect(prompt.mock.calls[1]?.[0].clientMessageId).not.toBe(prompt.mock.calls[0]?.[0].clientMessageId);
    expect(input).toHaveProperty("value", "next draft stays");
    // once retried and queued, the pending item lives in the aux bar rather than
    // duplicating as a transcript bubble.
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);
    expect(screen.getByTestId("durable-command-queue").textContent).toContain("original message");
  });

  it("shows the native queue until the matching input is delivered", async () => {
    const { ctx, bound, emitEvent } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: { events: [], live: true, sourceGeneration: "fixture-source" },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(<Conversation params={{ mode: "session", target: "integrator", view: "chat" }}
      updateParams={() => {}} active />);
    await screen.findByPlaceholderText(/Message integrator/u);

    const clientMessageId = "native-queue-client";
    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "queue_snapshot",
      sourceGeneration: "fixture-source",
      queueRevision: 4,
      queueSequence: 4,
      correlationCurrent: true,
      commands: [{
        commandId: "native-queue-command",
        clientMessageId,
        sessionId: "s_475",
        correlationOwned: true,
        text: "native queue test",
        state: "completed",
        nativeQueued: true,
        mode: "queue",
        revision: 4,
        sequence: 4,
      }],
    }));
    await screen.findByLabelText("Queue state: Queued");
    expect(screen.queryByRole("button", { name: "Cancel queued message" })).toBeNull();
    expect(document.querySelector(".lens-chat-user-text")).toBeNull();

    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "upsert",
      row: {
        id: "unrelated",
        messageId: "unrelated",
        streamEventId: "unrelated-native-hook",
        role: "operator",
        when: Date.now(),
        text: "native queue test",
      },
    }));
    expect(screen.getByLabelText("Queue state: Queued")).toBeTruthy();

    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "upsert",
      row: {
        id: clientMessageId,
        messageId: clientMessageId,
        streamEventId: "exact-native-hook",
        role: "operator",
        when: Date.now(),
        text: "native queue test",
      },
    }));
    await waitFor(() => {
      expect(screen.queryByLabelText("Queue state: Queued")).toBeNull();
      expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(2);
    });
  });

  it("sends the native queue on its exact lane and retires each row on its own input", async () => {
    let release!: (value: unknown) => void;
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: { ...CONNECTED.status, sendNowAvailable: true },
        observe_tail: { events: [], live: true, sourceGeneration: "fixture-source" },
        send_now: () => new Promise((resolve) => { release = resolve; }),
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(<Conversation params={{ mode: "session", target: "integrator", view: "chat" }}
      updateParams={() => {}} active />);
    await screen.findByPlaceholderText(/Message integrator/u);

    const commands = ["first native message", "second native message"].map((text, index) => ({
      commandId: `native-send-now-command-${index}`,
      clientMessageId: `native-send-now-client-${index}`,
      sessionId: "s_475",
      correlationOwned: true,
      text,
      state: "completed" as const,
      nativeQueued: true,
      mode: "queue" as const,
      createdAt: Date.now(),
      revision: index + 4,
      sequence: index + 4,
    }));
    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "queue_snapshot",
      sourceGeneration: "fixture-source",
      queueRevision: 5,
      queueSequence: 5,
      correlationCurrent: true,
      commands,
    }));
    expect(await screen.findAllByLabelText("Queue state: Queued")).toHaveLength(2);
    expect(screen.getAllByLabelText(/^Waiting \d+s$/u)).toHaveLength(2);

    showWaiting();
    fireEvent.click(screen.getByRole("button", { name: "Send queued now" }));
    await screen.findByRole("button", { name: "Sending…" });
    const calls = invoke.mock.calls.filter(([verb]) => verb === "send_now");
    expect(calls).toEqual([["send_now", {
      name: "integrator", agentId: "a1", sessionId: "s_475", expectedGatewayUrl: "http://g",
    }]]);
    await act(async () => { release({ ok: true }); });
    await screen.findByRole("button", { name: "Send queued now" });
    expect(screen.getAllByLabelText("Queue state: Queued")).toHaveLength(2);
    expect(document.querySelector(".lens-chat-user-text")).toBeNull();

    const observeInput = ({ clientMessageId, text }: (typeof commands)[number]) =>
      emitEvent("session-stream", exactIntegratorStreamMutation({
        op: "upsert",
        row: {
          id: clientMessageId,
          messageId: clientMessageId,
          streamEventId: `native-hook:${clientMessageId}`,
          role: "operator",
          when: Date.now(),
          text,
        },
      }));
    observeInput(commands[0]!);
    await screen.findByLabelText("Queue state: Queued");
    expect(screen.getByRole("button", { name: "Send queued now" })).toBeTruthy();
    expect(screen.getByTestId("durable-command-queue").textContent).toContain(commands[1]!.text);
    observeInput(commands[1]!);
    await waitFor(() => {
      expect(screen.queryByLabelText("Queue state: Queued")).toBeNull();
      expect(screen.queryByRole("button", { name: "Send queued now" })).toBeNull();
    });
  });

  it.each([true, false])("gates Send queued now while keeping the native row visible (daemon support %s)", async (daemonAvailable) => {
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        status: { ...CONNECTED.status, sendNowAvailable: daemonAvailable },
        observe_tail: { events: [], live: true, sourceGeneration: "fixture-source" },
        send_now: { ok: true },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(<Conversation params={{ mode: "session", target: "integrator", view: "chat" }}
      updateParams={() => {}} active />);
    await screen.findByPlaceholderText(/Message integrator/u);
    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "queue_snapshot",
      sourceGeneration: "fixture-source",
      queueRevision: 4,
      queueSequence: 4,
      correlationCurrent: true,
      commands: [{
        commandId: "native-queued-no-authority",
        clientMessageId: "native-client-no-authority",
        sessionId: "s_475",
        correlationOwned: true,
        text: "waiting in the agent queue",
        state: "completed",
        nativeQueued: true,
        mode: "queue",
        revision: 4,
        sequence: 4,
      }],
    }));
    await screen.findByLabelText("Queue state: Queued");
    showWaiting();
    const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Send queued now" });
    if (!daemonAvailable) {
      expect(button.disabled).toBe(true);
      expect(button.title).toBe("Send queued now is unavailable on this Nexus daemon");
      expect(screen.getByLabelText("Queue state: Queued")).toBeTruthy();
      fireEvent.click(button);
      expect(invoke.mock.calls.filter(([verb]) => verb === "send_now")).toHaveLength(0);
      return;
    }
    expect(button.disabled).toBe(false);

    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "queue_authority",
      available: false,
      phase: "events",
      error: "queue projection lost",
    }));
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(button.title).toBe("Queue state unavailable");
    expect(screen.getByLabelText("Queue state: Queued")).toBeTruthy();
    fireEvent.click(button);
    expect(invoke.mock.calls.filter(([verb]) => verb === "send_now")).toHaveLength(0);

    emitEvent("session-stream", exactIntegratorStreamMutation({
      op: "queue_authority",
      available: true,
      seq: 4,
    }));
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("shows a fail-loud queue-authority banner while degraded and clears it on restore", async () => {
    // Reviewer/Maintainer queue wire contract: a typed recoverable queue.err must be
    // VISIBLE to the human (queued sends may be stale), and the affordance
    // must clear only when authority is restored — never silently.
    const { ctx, bound, emitEvent } = fakeCtx({
      responses: { ...CONNECTED, observe_tail: { events: [], live: true } },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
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
          activityLive: true,
          queue: {
            target: "integrator",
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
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

  it.each([undefined, "none", "native_steer", "interrupt_and_send"])(
    "submits once across active-to-idle without inferred auto support (%s)",
    async (steerCapability) => {
      let nativeActive = true;
      const { ctx, bound, emitEvent, invoke } = fakeCtx({
        identity: { name: "Principal One" },
        responses: {
          ...CONNECTED,
          session_transcript: { events: [] },
          observe_stop: { ok: true },
          observe_tail: {
            events: [],
            live: true,
            turnActive: false,
            queue: {
              target: "integrator",
              sessionId: "s_475",
              turnActive: false,
              ...(steerCapability ? { steerCapability } : {}),
              seq: 3,
              revision: 3,
              commands: [],
            },
          },
          steer: () => {
            if (!nativeActive) throw new Error("no active turn to steer");
            return { accepted: true };
          },
          prompt: (args: unknown) => {
            expect(nativeActive).toBe(false);
            return {
              commandId: "cmd-boundary",
              clientMessageId: (args as { clientMessageId: string })
                .clientMessageId,
              sessionId: "s_475",
              state: "queued",
              revision: 4,
              seq: 4,
            };
          },
        },
      });
      plugin.activate(ctx);
      const Conversation = bound.surfaces.get("nexus-conversation")!;
      render(
        <Conversation
          params={{
            mode: "session",
            target: "integrator",
            agentId: "a1",
            sessionId: "s_475",
            view: "chat",
          }}
          updateParams={() => {}}
          active
        />,
      );
      const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
      emitEvent(
        "session-stream",
        exactIntegratorStreamMutation({
          op: "turn_active",
          turnActive: true,
          sourceEventId: "native-active",
        }),
      );
      await composerStop();
      fireEvent.change(input, {
        target: { value: "send across the turn boundary" },
      });
      const pollsBefore = invoke.mock.calls.filter(
        ([verb]) => verb === "observe_tail" || verb === "queue_snapshot",
      ).length;
      nativeActive = false; // Completion is deliberately not projected before Enter.
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(
          invoke.mock.calls.filter(([verb]) => verb === "prompt"),
        ).toHaveLength(1),
      );
      expect(invoke.mock.calls.find(([verb]) => verb === "prompt")).toEqual([
        "prompt",
        {
          name: "integrator",
          agentId: "a1",
          sessionId: "s_475",
          message: "send across the turn boundary",
          expectedGatewayUrl: "http://g",
          clientMessageId: expect.stringMatching(/^lens:nexus:integrator:/),
        },
      ]);
      expect(
        invoke.mock.calls.filter(
          ([verb]) => verb === "steer" || verb === "interrupt",
        ),
      ).toHaveLength(0);
      expect(
        invoke.mock.calls.filter(
          ([verb]) => verb === "observe_tail" || verb === "queue_snapshot",
        ),
      ).toHaveLength(pollsBefore);
      expect(input.value).toBe("");
      expect(ctx.fail).not.toHaveBeenCalled();
    },
  );

  it("keeps native steering acknowledgement reconciling without submit-time activity polling", async () => {
    const chatPlane = createChatPlaneContract();
    const builds = vi.spyOn(chatPlane, "buildConversation");
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      chatPlane,
      responses: {
        ...CONNECTED,
        observe_tail: {
          sourceGeneration: "fixture-source",
          events: [],
          live: true,
          activityLive: true,
          turnActive: false,
          queue: {
            target: "integrator",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 3,
            revision: 3,
            commands: [],
          },
        },
        steer: { accepted: true, delivery: "native_steer", turnId: "turn_1", sessionId: "s_475" },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
        updateParams={() => {}}
        active
      />,
    );

    const input = await screen.findByRole("textbox");
    const observeCallsBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "observe_tail",
    ).length;
    const queueReadsBefore = invoke.mock.calls.filter(
      ([verb]) => verb === "queue_snapshot",
    ).length;
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: true,
        sourceEventId: "ws-tool-loop-active",
      }),
    );
    await composerStop();
    fireEvent.change(input, { target: { value: "look here next" } });
    expect(
      screen.queryByRole("group", { name: "Staged message delivery" }),
    ).toBeNull();
    await act(async () => {
      await builds.mock.results.at(-1)!.value.core.composer.steer!({
        text: "look here next",
      });
    });

    await waitFor(() => {
      const call = invoke.mock.calls.find(([verb]) => verb === "steer");
      expect(call).toEqual([
        "steer",
        {
          name: "integrator",
          agentId: "a1",
          sessionId: "s_475",
          message: "look here next",
          expectedGatewayUrl: "http://g",
          clientMessageId: expect.stringMatching(/^lens:nexus:integrator:/),
        },
      ]);
      expect(screen.getByLabelText("Queue state: Reconnecting")).toBeTruthy();
    });
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "observe_tail").length,
    ).toBe(observeCallsBefore);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt" || verb === "interrupt")).toEqual([]);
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
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);
    // Nexus's own event settles it. Nobody asks.
    emitEvent("session-stream", exactIntegratorStreamMutation({ op: "queue_transition", sourceGeneration: "fixture-source", queueSequence: 4, command: {
      commandId: "cmd-steer-1", clientMessageId, sessionId: "s_475",
      state: "completed", mode: "redirect", text: "look here next", createdAt: 1,
      sequence: 4, revision: 4, correlationOwned: true,
    } }));
    await waitFor(() =>
      expect(document.querySelector(".lens-chat-user-text")?.textContent).toBe(
        "look here next",
      ),
    );
    expect(invoke.mock.calls.filter(([verb]) => verb === "steer")).toHaveLength(1);
    expect(invoke.mock.calls.filter(([verb]) => verb === "submission_recovery")).toEqual([]);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt" || verb === "interrupt")).toEqual([]);
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_tail")).toHaveLength(observeCallsBefore);
    expect(invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot")).toHaveLength(queueReadsBefore);
  });

  it.each([true, false])("only restores a stale-steer rejection with exact pre-submission proof (proved=%s)", async (proved) => {
    const chatPlane = createChatPlaneContract();
    const builds = vi.spyOn(chatPlane, "buildConversation");
    const { ctx, bound, emitEvent, invoke } = fakeCtx({
      chatPlane,
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          activityLive: true,
          turnActive: false,
          queue: {
            target: "integrator",
            sessionId: "s_475",
            turnActive: false,
            steerCapability: "native_steer",
            seq: 3,
            revision: 3,
            commands: [],
          },
        },
        steer: proved
          ? (args: unknown) => ({
              disposition: "refused_no_turn",
              clientMessageId: (args as { clientMessageId: string }).clientMessageId,
              sessionId: "s_475",
            })
          : new Error("nexus.steer: no active turn to steer"),
        queue_snapshot: {
          target: "integrator",
          sessionId: "s_475",
          turnActive: true,
          steerCapability: "native_steer",
          seq: 4,
          revision: 4,
          commands: [],
        },
        prompt: (args: unknown) => {
          const prompt = args as Record<string, unknown>;
          return {
            commandId: "cmd-recovered",
            clientMessageId: prompt.clientMessageId,
            sessionId: "s_475",
            state: "queued",
            revision: 5,
            seq: 5,
          };
        },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
          agentId: "a1",
          sessionId: "s_475",
          view: "chat",
        }}
        updateParams={() => {}}
        active
      />,
    );

    const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    emitEvent(
      "session-stream",
      exactIntegratorStreamMutation({
        op: "turn_active",
        turnActive: true,
        sourceEventId: "ws-stale-active",
      }),
    );
    await composerStop();
    fireEvent.change(input, { target: { value: "send this from Lens" } });
    await act(async () => {
      const steering = builds.mock.results.at(-1)!.value.core.composer.steer!({
        text: "send this from Lens",
      });
      await expect(steering).resolves.toBeUndefined();
    });

    if (!proved) {
      expect(screen.getByLabelText("Queue state: Reconnecting")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Retry exact prompt" })).toBeNull();
      expect(invoke.mock.calls.filter(([verb]) => verb === "steer")).toHaveLength(1);
      expect(invoke.mock.calls.filter(([verb]) => verb === "prompt" || verb === "interrupt")).toEqual([]);
      expect(document.querySelectorAll(".lens-chat-user-text")).toHaveLength(0);
      return;
    }

    // Proved ACTIVE_TURN_REQUIRED clears stale busy state and immediately sends the
    // message as a normal new prompt with a fresh clientMessageId and zero error toast.
    const steerCall = invoke.mock.calls.find(([verb]) => verb === "steer");
    expect(steerCall).toBeTruthy();
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1),
    );
    const promptCall = invoke.mock.calls.find(([verb]) => verb === "prompt");
    expect(promptCall).toEqual([
      "prompt",
      expect.objectContaining({
        name: "integrator",
        agentId: "a1",
        sessionId: "s_475",
        message: "send this from Lens",
        clientMessageId: expect.stringMatching(/^lens:nexus:integrator:/),
      }),
    ]);
    expect(
      (promptCall?.[1] as { clientMessageId: string }).clientMessageId,
    ).toBe(`${(steerCall?.[1] as { clientMessageId: string }).clientMessageId}:prompt`);
  });

  it("does not let a queue-only busy bit turn an idle composer into Steer", async () => {
    const { ctx, bound, invoke } = fakeCtx({
      responses: {
        ...CONNECTED,
        observe_tail: {
          events: [],
          live: true,
          turnActive: false,
          queue: {
            target: "integrator",
            sessionId: "s_475",
            turnActive: true,
            steerCapability: "native_steer",
            seq: 12,
            revision: 12,
            commands: [],
          },
        },
        queue_snapshot: {
          target: "integrator",
          sessionId: "s_475",
          turnActive: true,
          steerCapability: "native_steer",
          seq: 11,
          revision: 11,
          commands: [],
        },
        prompt: (args: unknown) => {
          const prompt = args as Record<string, unknown>;
          return {
            commandId: "cmd-idle-send",
            clientMessageId: prompt.clientMessageId,
            sessionId: "s_475",
            state: "queued",
            revision: 13,
            seq: 13,
          };
        },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "integrator",
          agentId: "a1",
          sessionId: "s_475",
          view: "chat",
        }}
        updateParams={() => {}}
        active
      />,
    );

    const input = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "observe_tail"),
      ).toHaveLength(1),
    );
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "queue_snapshot").length,
      ).toBeGreaterThanOrEqual(1),
    );
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    fireEvent.change(input, { target: { value: "ordinary Lens send" } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "prompt"),
      ).toHaveLength(1),
    );
    expect(invoke.mock.calls.filter(([verb]) => verb === "steer")).toEqual([]);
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
          activityLive: true,
          turnActive: false,
          queue: {
            target: "integrator",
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
      identity: { name: "Principal One" },
    });
    plugin.activate(ctx);
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator", view: "chat" }}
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
            name: "Principal One",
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
      ).toBe("Principal One"),
    );
  });
});

describe("harnesses", () => {
  it("adds the Harnesses section with harness marks only on harness cards", async () => {
    const { ctx, bound } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Principal One" },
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

    await screen.findByRole("heading", { level: 1, name: "Harnesses" });
    const card = () => document.querySelector<HTMLElement>('[data-nxh="claude"]')!;
    await waitFor(() =>
      expect(within(card()).getByText("Agents").nextSibling?.textContent).toBe("1"),
    );
    expect(within(card()).getByText("Claude Code")).toBeTruthy();
    expect(card().querySelector(".nx-panel-head .nx-logo")).toBeTruthy();
    expect(within(card()).getByRole("button", { name: "View status" })).toBeTruthy();
  });

  it("renders harness status with agent identicons, not harness logos", async () => {
    const { ctx, bound } = fakeCtx({
      responses: CONNECTED,
      identity: { name: "Principal One" },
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

    await screen.findByText("Harness status · Local");
    const row = (await screen.findByText("integrator")).closest(".nx-list-row")!;
    expect(row.querySelector(".nx-list-lead .nx-agent-av .nx-identicon")).toBeTruthy();
    expect(row.querySelector(".nx-logo")).toBeNull();
  });
});

describe("session inspect claims (thread lane)", () => {
  function activateWithThread() {
    const fixture = fakeCtx({
      responses: {
        ...CONNECTED,
        thread_history: { entries: [] },
      },
      identity: { name: "Principal One" },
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

    // The kernel names the main pane the gesture is for (its id and params).
    const event = new CustomEvent("lens:session-inspect", {
      cancelable: true,
      detail: {
        mainContributionId: "nexus-conversation",
        mainSurfaceId: "main-core-leads",
        mainSurfaceParams: { mode: "thread", target: "core-leads" },
      },
    });
    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(
      (ctx as unknown as { nav: { openSurface: ReturnType<typeof vi.fn> } }).nav
        .openSurface,
    ).toHaveBeenCalledWith(
      "nexus-thread-brief",
      { target: "core-leads", gatewayUrl: "http://g" },
      { title: "#core-leads" },
    );
  });

  it("keeps agent session inspect opening the agent brief", async () => {
    const { ctx, bound } = activateWithThread();
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{ mode: "session", target: "integrator" }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByPlaceholderText(/Message integrator/u);
    await waitFor(() => {
      const event = new CustomEvent("lens:session-inspect", {
        cancelable: true,
        detail: {
          mainContributionId: "nexus-conversation",
          mainSurfaceId: "main-integrator",
          mainSurfaceParams: { mode: "session", target: "integrator" },
        },
      });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
    expect(
      (ctx as unknown as { nav: { openSurface: ReturnType<typeof vi.fn> } }).nav
        .openSurface,
    ).toHaveBeenCalledWith(
      "nexus-agent-brief",
      { target: "integrator", gatewayUrl: "http://g", agentId: "a1", sessionId: "s_475" },
      { title: "integrator" },
    );
  });

  it("carries peer node on session inspect for a remote owner-linked agent", async () => {
    const fixture = fakeCtx({
      responses: {
        ...CONNECTED,
        members: {
          members: [
            ...CONNECTED.members.members,
            {
              name: "RemoteAgent@builder-1",
              agentId: "a_codex",
              sessionId: "s_codex",
              agent: "codex",
              kind: "trusted.agent",
              presence: "online",
              remote: true,
              node: "builder-1",
              remoteName: "RemoteAgent",
            },
          ],
        },
        links_list: {
          links: [
            {
              node: "builder-1",
              status: "connected",
              mode: "owner",
            },
          ],
        },
        thread_history: { entries: [] },
      },
      identity: { name: "Principal One" },
    });
    plugin.activate(fixture.ctx);
    const Conversation = fixture.bound.surfaces.get("nexus-conversation")!;
    render(
      <Conversation
        params={{
          mode: "session",
          target: "RemoteAgent@builder-1",
          agentId: "a_codex",
          sessionId: "s_codex",
          node: "builder-1",
          gatewayUrl: "http://g",
        }}
        updateParams={() => {}}
        active
      />,
    );
    await screen.findByPlaceholderText(/Message RemoteAgent@builder-1/u);
    await waitFor(() => {
      const event = new CustomEvent("lens:session-inspect", {
        cancelable: true,
        detail: {
          mainContributionId: "nexus-conversation",
          mainExtensionId: "lens.nexus",
          mainSurfaceId: "main-codex",
          mainSurfaceParams: {
            mode: "session",
            target: "RemoteAgent@builder-1",
            agentId: "a_codex",
            sessionId: "s_codex",
            node: "builder-1",
            gatewayUrl: "http://g",
          },
        },
      });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });
    expect(
      (fixture.ctx as unknown as { nav: { openSurface: ReturnType<typeof vi.fn> } }).nav
        .openSurface,
    ).toHaveBeenCalledWith(
      "nexus-agent-brief",
      {
        target: "RemoteAgent@builder-1",
        gatewayUrl: "http://g",
        agentId: "a_codex",
        sessionId: "s_codex",
        node: "builder-1",
      },
      { title: "RemoteAgent@builder-1" },
    );
  });

  it("opens the main thread brief even with a different side chat focused", async () => {
    const { ctx, bound } = activateWithThread();
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(<>
      <Conversation params={{ mode: "thread", target: "core-leads" }} updateParams={() => {}} active={false} />
      <Conversation params={{ mode: "session", target: "integrator" }} updateParams={() => {}} active />
    </>);
    await screen.findByPlaceholderText(/Message integrator/u);
    // The kernel stamps the MAIN pane's identity (AppHeader); the focused side
    // chat (integrator) must not answer for it.
    const event = new CustomEvent("lens:session-inspect", {
      cancelable: true,
      detail: {
        mainContributionId: "nexus-conversation",
        mainPanePresentation: null,
        mainSurfaceId: "main-core-leads",
        mainSurfaceParams: { mode: "thread", target: "core-leads" },
      },
    });
    window.dispatchEvent(event);
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-thread-brief", { target: "core-leads", gatewayUrl: "http://g" }, { title: "#core-leads" },
    );
    expect(ctx.nav.openSurface).not.toHaveBeenCalledWith("nexus-agent-brief", expect.anything(), expect.anything());
  });

  it("does not claim the gesture without the main pane's identity (no global last-active lane)", async () => {
    const { ctx, bound } = activateWithThread();
    const Conversation = bound.surfaces.get("nexus-conversation")!;
    render(<Conversation params={{ mode: "session", target: "integrator" }} updateParams={() => {}} active />);
    await screen.findByPlaceholderText(/Message integrator/u);
    const event = new CustomEvent("lens:session-inspect", {
      cancelable: true,
      detail: { mainContributionId: "nexus-conversation" },
    });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(ctx.nav.openSurface).not.toHaveBeenCalledWith("nexus-agent-brief", expect.anything(), expect.anything());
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
    const member = { name: "organizer" } as never;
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

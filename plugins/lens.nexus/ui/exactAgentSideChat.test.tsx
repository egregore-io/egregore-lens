// @vitest-environment jsdom
// An agent's chat opened from a project as its own right-panel tab: one
// exact identity (Gateway + agent + session) for binding and params, tuple
// agreement on open and restore, live retitle without identity change, and
// the tab-inspect gesture scoped to the exact tab.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  copyBoundedChatBinding,
  PROJECT_SIDE_BINDING_MAX_BYTES,
} from "@/plugin/projectIntegrationSideOpen";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { makeConversation } from "./components/Conversation";
import {
  classifySideChatBinding,
  exactAgentParamsAgree,
  exactAgentSideChatBinding,
  exactAgentSideChatTarget,
  exactThreadSideChatBinding,
  normalizeNexusChatBindingTarget,
} from "./exactAgentSideChat";
import { NexusUi } from "./runtime";
import type { ChatPaneBinding, PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GATEWAY = "http://127.0.0.1:7777";
const AGENT_SESSION = { gatewayUrl: GATEWAY, agentId: "a_sender", sessionId: "s_1" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
});
afterEach(async () => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  // TanStack can leave its 150 ms scroll-idle debounce pending after unmount.
  // Let that callback settle before Vitest tears down the jsdom window.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  vi.unstubAllGlobals();
});

type Member = { name: string; agentId: string; sessionId: string; agent: string; presence: string };

async function harness(members: Member[] = [
  { name: "sender", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" },
], gatewayUrl = GATEWAY, says: Record<string, unknown> = {}) {
  const roster = { members };
  const invoke = vi.fn(async (verb: string, _args?: Record<string, unknown>) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway", ...says };
    }
    if (verb === "members") return roster;
    if (verb === "threads") return { threads: [] };
    if (verb === "observe_tail") return { events: [], turnActive: false };
    if (verb === "session_transcript") return { events: [], recording_warning: null };
    return {};
  });
  const ctx = {
    backend: { invoke },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  return { ui, invoke, roster };
}

function sessionReads(invoke: ReturnType<typeof vi.fn>) {
  return invoke.mock.calls
    .filter(([verb]) => verb === "session_transcript" || verb === "observe_tail")
    .map(([, args]) => args as Record<string, unknown>);
}

describe("exact agent side chat: identity", () => {
  it("builds one identity: a name-free binding, the same tuple in params, the name only for display", () => {
    const target = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
    expect(target).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { mode: "session", target: "sender", ...AGENT_SESSION, projectId: "project-7" },
      title: "sender",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "session", ...AGENT_SESSION },
        bindingRef: { subject: { kind: "lens.plugins.nexus.agent", id: "a_sender", label: "sender" }, title: "sender" },
      },
    });
    // A rename changes no identity field.
    expect(exactAgentSideChatBinding(AGENT_SESSION, "sender-2").target).toEqual(target.chatBinding!.target);
    expect(exactAgentParamsAgree(AGENT_SESSION, target.params)).toBe(true);
  });

  it("stays inside the host's 2 KiB cap at the longest Gateway and title the providers allow", () => {
    const longest = exactAgentSideChatBinding(
      { gatewayUrl: `http://127.0.0.1:7777/${"g".repeat(490)}`, agentId: "a_".padEnd(128, "x"), sessionId: "s_".padEnd(128, "y") },
      "n".repeat(120),
    );
    expect(new TextEncoder().encode(JSON.stringify(longest)).length).toBeLessThan(PROJECT_SIDE_BINDING_MAX_BYTES);
    expect(copyBoundedChatBinding(longest)).toEqual({ ok: true, binding: longest });
  });

  it("names only params the manifest's unified conversation surface restores (projectId included)", async () => {
    const manifest = (await import("../lens-plugin.json")).default as {
      contributes: { surfaces: Array<{ id: string; slot: string; presentation?: string; restorableParams?: string[] }> };
    };
    const surface = manifest.contributes.surfaces.find((candidate) => candidate.id === "nexus-conversation")!;
    expect(surface.slot).toBe("main");
    expect(surface.presentation).toBe("chat");
    const params = Object.keys(exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7").params);
    expect(params.every((key) => surface.restorableParams!.includes(key))).toBe(true);
    expect(surface.restorableParams).toContain("projectId");
  });

  it("classifies exact, older name-bearing and malformed bindings", () => {
    const exact = exactAgentSideChatBinding(AGENT_SESSION, "sender");
    expect(classifySideChatBinding(exact)).toEqual({ kind: "exact", identity: AGENT_SESSION });
    expect(classifySideChatBinding(undefined)).toEqual({ kind: "other" });
    expect(classifySideChatBinding({ ...exact, resolverId: "egregore.session" })).toEqual({ kind: "other" });
    expect(
      classifySideChatBinding({ resolverId: "lens.nexus.conversation", target: { mode: "thread", target: "ops" } }),
    ).toEqual({ kind: "other" });
    for (const target of [
      { mode: "session", gatewayUrl: GATEWAY, agentId: "a_sender" },
      { mode: "dm", ...AGENT_SESSION },
      { mode: "session", ...AGENT_SESSION, extra: "x" },
      { mode: "session", ...AGENT_SESSION, sessionId: "" },
    ]) {
      expect(classifySideChatBinding({ ...exact, target } as ChatPaneBinding)).toEqual({ kind: "malformed" });
    }
  });

  it("agrees only on the exact tuple; display and provenance params are not identity", () => {
    const params = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7").params;
    expect(exactAgentParamsAgree(AGENT_SESSION, { ...params, target: "renamed", view: "brief", projectId: "other" })).toBe(true);
    for (const change of [
      { gatewayUrl: "http://localhost:7777" },
      { agentId: "a_implementer" },
      { sessionId: "s_2" },
      { mode: "dm" },
      { me: "sender" },
    ]) {
      expect(exactAgentParamsAgree(AGENT_SESSION, { ...params, ...change })).toBe(false);
    }
  });
});

describe("exact agent side chat: render, restore and rename", () => {
  it("restores after a restart onto the exact captured identity", async () => {
    const first = await harness();
    const opened = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
    first.ui.dispose();
    // A fresh plugin instance renders the persisted params and binding.
    const { ui, invoke } = await harness();
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={() => {}} />);
    await act(async () => {});

    expect(screen.getByTestId("nexus-conversation")).toBeTruthy();
    const reads = sessionReads(invoke);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((args) => args.agentId === "a_sender" && args.sessionId === "s_1")).toBe(true);
  });

  const BRIDGE = "bridge://local";
  const overBridge = (localGatewayUrl: string | null) => ({ gatewayUrl: BRIDGE, localGatewayUrl, recordingMode: "bridge", nodeId: "node_here" });
  let liveSeq = 0;
  /** What the bridge tells once Lens has asked for its state. */
  const tellsRoster = (ui: NexusUi, members: Member[]) => ui.store.applyBridgeRoster({
    bootId: "boot_here", liveSeq: ++liveSeq, runtimes: [], openQuestionsByAgent: {},
    viewer: { nodeId: "node_here", localOperatorName: "operator", localOperatorProject: "default" },
    members: members.map((member) => ({ kind: "agent" as const, role: null, currentWork: null, ...member })),
  });
  const SENDER = { name: "sender", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" };

  it.each(["agent", "channel"])("a first %s chat stays open when the Gateway of this computer comes up after it, and after a restart", async (kind) => {
    const says: Record<string, unknown> = overBridge(null);
    const first = await harness(undefined, BRIDGE, says);
    tellsRoster(first.ui, [SENDER]);
    const made = first.ui.buildConversationOpenSpec(kind === "agent" ? "session" : "thread", kind === "agent" ? "sender" : "ops");
    expect([made.params.gatewayUrl, made.chatBinding.target.gatewayUrl]).toEqual([BRIDGE, BRIDGE]);
    const SideChat = makeConversation(first.ui);
    render(<SideChat params={made.params} chatBinding={made.chatBinding} active updateParams={() => {}} />);
    await act(async () => {});
    const opens = () => {
      expect(screen.queryByTestId("nexus-side-chat-unavailable")).toBeNull();
      expect(screen.queryByTestId("nexus-linked-source-unavailable")).toBeNull();
      expect(screen.getByTestId("nexus-conversation")).toBeTruthy();
    };
    opens();
    says.localGatewayUrl = GATEWAY;
    await act(async () => { await first.ui.store.refresh(); tellsRoster(first.ui, [SENDER]); });
    expect(first.ui.store.getSnapshot().status?.localGatewayUrl).toBe(GATEWAY);
    opens();
    // The agent has ended by the time Lens is opened again. Its tab may have been saved by either address.
    for (const gatewayUrl of [BRIDGE, GATEWAY]) {
      cleanup();
      const again = await harness([], BRIDGE, says);
      tellsRoster(again.ui, [{ ...SENDER, presence: "offline" }]);
      window.localStorage.setItem("lens.bridge.history", "1");
      vi.spyOn(again.ui.bridgeAgents, "nodeId").mockReturnValue("node_here");
      vi.spyOn(again.ui.bridgeHistory, "isActive").mockReturnValue(true);
      const read = vi.spyOn(again.ui.bridgeHistory, "ensureLoaded").mockResolvedValue(undefined as never);
      const Restored = makeConversation(again.ui);
      render(<Restored params={{ ...made.params, gatewayUrl }} chatBinding={made.chatBinding} active updateParams={() => {}} />);
      await act(async () => {});
      opens();
      if (kind === "agent") expect(read).toHaveBeenCalledWith("a_sender", "s_1");
    }
  });

  it.each([
    ["this computer by its address and by the bridge", {}, GATEWAY, true],
    ["another computer", {}, "https://harbour.example", false],
    ["another Gateway of this computer", {}, "http://127.0.0.1:8888", false],
    ["another agent", { agentId: "a_implementer" }, GATEWAY, false],
    ["another session", { sessionId: "s_2" }, GATEWAY, false],
    ["the same names on another node", { node: "box2" }, GATEWAY, false],
  ])("tells %s apart while the bridge is used", async (_name, change, gatewayUrl, opens) => {
    const { ui } = await harness(undefined, BRIDGE, overBridge(GATEWAY));
    tellsRoster(ui, [SENDER]);
    const opened = exactAgentSideChatTarget({ ...AGENT_SESSION, gatewayUrl: BRIDGE }, "sender", "project-7");
    const SideChat = makeConversation(ui);
    render(<SideChat params={{ ...opened.params, ...change, gatewayUrl }} chatBinding={opened.chatBinding} active updateParams={() => {}} />);
    await act(async () => {});
    expect(!screen.queryByTestId("nexus-side-chat-unavailable")).toBe(opens);
  });

  it.each([
    ["another session", { sessionId: "s_2" }],
    ["another agent", { agentId: "a_implementer" }],
    ["another Gateway", { gatewayUrl: "http://localhost:7777" }],
    ["an agent-viewpoint lane", { me: "sender" }],
  ])("refuses restored params naming %s than the binding: nothing loads", async (_label, change) => {
    const { ui, invoke } = await harness();
    const opened = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
    invoke.mockClear();
    const SideChat = makeConversation(ui);
    render(
      <SideChat params={{ ...opened.params, ...change }} chatBinding={opened.chatBinding} active updateParams={() => {}} />,
    );
    await act(async () => {});

    expect(screen.getByTestId("nexus-side-chat-unavailable").textContent).toContain("Unavailable");
    expect(screen.queryByTestId("nexus-conversation")).toBeNull();
    expect(sessionReads(invoke)).toEqual([]);
  });

  it("refuses a malformed Nexus binding the same way", async () => {
    const { ui, invoke } = await harness();
    const opened = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
    invoke.mockClear();
    const SideChat = makeConversation(ui);
    render(
      <SideChat
        params={opened.params}
        chatBinding={{ ...opened.chatBinding!, target: { ...opened.chatBinding!.target, extra: "x" } }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    expect(screen.getByTestId("nexus-side-chat-unavailable")).toBeTruthy();
    expect(sessionReads(invoke)).toEqual([]);
  });

  it("retitles the tab to the agent's current name; identity and reads stay exact", async () => {
    const { ui, invoke, roster } = await harness();
    const opened = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
    const updateParams = vi.fn();
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await act(async () => {});
    expect(updateParams).not.toHaveBeenCalled();

    roster.members = [{ name: "sender-2", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" }];
    await act(async () => {
      await ui.store.refresh();
    });

    expect(updateParams).toHaveBeenCalledWith({ target: "sender-2" }, { title: "sender-2" });
    expect(sessionReads(invoke).every((args) => args.agentId === "a_sender" && args.sessionId === "s_1")).toBe(true);
  });

  it("produces a mode:dm target for remote agents and never retitles a remote session to a local agent with the same IDs", async () => {
    const local = { name: "sender-local", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" };
    const remote = { ...local, name: "sender@box2", node: "box2", remote: true };
    const { ui, invoke, roster } = await harness([local, remote]);
    const opened = exactAgentSideChatTarget({ ...AGENT_SESSION, node: "box2" }, "sender@box2", "project-7");
    expect(opened.params.mode).toBe("dm");
    expect(opened.params.node).toBe("box2");
    expect(opened.title).toBe("\u2709 sender@box2");
    expect(opened.chatBinding?.target).toMatchObject({ mode: "dm", target: "sender@box2", node: "box2" });

    const remoteIdentity = { ...AGENT_SESSION, node: "box2" };
    const sessionBinding = exactAgentSideChatBinding(remoteIdentity, "sender@box2");
    const sessionParams = { mode: "session", target: "sender@box2", ...remoteIdentity, projectId: "project-7" };
    const updateParams = vi.fn();
    const SideChat = makeConversation(ui);
    render(<SideChat params={sessionParams} chatBinding={sessionBinding} active updateParams={updateParams} />);
    await act(async () => {});

    expect(updateParams).not.toHaveBeenCalled();
    expect(sessionReads(invoke).some((args) => args.node === "box2")).toBe(true);
    expect(sessionReads(invoke).every((args) => args.node === "box2")).toBe(true);

    roster.members = [local, { ...remote, name: "sender-renamed@box2" } as typeof remote];
    await act(async () => { await ui.store.refresh(); });
    expect(updateParams).toHaveBeenCalledWith({ target: "sender-renamed@box2" }, { title: "sender-renamed@box2" });
  });

  it("never retitles a local session to a remote peer with the same IDs", async () => {
    const local = { name: "sender", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" };
    const remote = { ...local, name: "sender@box2", node: "box2", remote: true };
    const { ui, roster } = await harness([local, remote]);
    const opened = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
    const updateParams = vi.fn();
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await act(async () => {});
    expect(updateParams).not.toHaveBeenCalled();

    roster.members = [remote];
    await act(async () => { await ui.store.refresh(); });
    expect(updateParams).not.toHaveBeenCalled();
  });

  it("never retitles from a roster of another Gateway or another session", async () => {
    const { ui } = await harness(
      [{ name: "sender-2", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" }],
      "http://localhost:7777",
    );
    const opened = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
    const updateParams = vi.fn();
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await act(async () => {});
    expect(updateParams).not.toHaveBeenCalled();
    cleanup();

    const other = await harness([
      { name: "sender-2", agentId: "a_sender", sessionId: "s_2", agent: "claude", presence: "online" },
    ]);
    const SideChatOther = makeConversation(other.ui);
    render(<SideChatOther params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await act(async () => {});
    expect(updateParams).not.toHaveBeenCalled();
  });

  it("normalizes complete pre-upgrade session targets while refusing name-only or distinct identities", () => {
    const exact = exactAgentSideChatBinding(AGENT_SESSION, "sender").target;
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "sender",
        gatewayUrl: GATEWAY,
        agentId: "a_sender",
        sessionId: "s_1",
      }),
    ).toEqual(exact);

    // Negative control: name-only pre-upgrade target must NEVER be promoted.
    expect(normalizeNexusChatBindingTarget({ mode: "session", target: "sender" })).toEqual({
      mode: "session",
      target: "sender",
    });
    // Malformed empty display target or padded IDs stay untouched (not laundered).
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "",
        gatewayUrl: GATEWAY,
        agentId: "a_sender",
        sessionId: "s_1",
      }),
    ).toEqual({
      mode: "session",
      target: "",
      gatewayUrl: GATEWAY,
      agentId: "a_sender",
      sessionId: "s_1",
    });
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "sender",
        gatewayUrl: ` ${GATEWAY} `,
        agentId: "a_sender",
        sessionId: "s_1",
      }),
    ).toEqual({
      mode: "session",
      target: "sender",
      gatewayUrl: ` ${GATEWAY} `,
      agentId: "a_sender",
      sessionId: "s_1",
    });
    // Missing any required ID stays untouched.
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "sender",
        agentId: "a_sender",
        sessionId: "s_1",
      }),
    ).toEqual({
      mode: "session",
      target: "sender",
      agentId: "a_sender",
      sessionId: "s_1",
    });
    // Extra selector (e.g. me) stays untouched.
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "sender",
        gatewayUrl: GATEWAY,
        agentId: "a_sender",
        sessionId: "s_1",
        me: "implementer",
      }),
    ).toEqual({
      mode: "session",
      target: "sender",
      gatewayUrl: GATEWAY,
      agentId: "a_sender",
      sessionId: "s_1",
      me: "implementer",
    });
    // Distinct Gateway/session/agent never collapses.
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "sender",
        gatewayUrl: "http://127.0.0.1:4200",
        agentId: "a_sender",
        sessionId: "s_1",
      }),
    ).not.toEqual(exact);
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "sender",
        gatewayUrl: GATEWAY,
        agentId: "a_sender",
        sessionId: "s_2",
      }),
    ).not.toEqual(exact);
  });

  it("keeps the unsent channel draft when its bound surface moves from main to right without leaking to another channel", async () => {
    const { ui, invoke } = await harness();
    const previousInvoke = invoke.getMockImplementation()!;
    invoke.mockImplementation((async (verb, args) => verb === "threads"
      ? {
          threads: [
            { name: "ops", threadId: "t_ops", project: "default", members: [] },
            { name: "other", threadId: "t_other", project: "default", members: [] },
          ],
        }
      : previousInvoke(verb, args)) as typeof previousInvoke);
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    const params = { mode: "thread", target: "ops", gatewayUrl: GATEWAY, threadId: "t_ops" };
    const chatBinding = exactThreadSideChatBinding({ gatewayUrl: GATEWAY, thread: "ops", threadId: "t_ops" });
    const conversation = (placement: "main" | "rail") => (
      <SurfaceFrameContext.Provider value={{ key: "ops-surface", placement, underAppHeader: placement === "main" }}>
        <Conversation params={params} chatBinding={chatBinding} updateParams={() => {}} active />
      </SurfaceFrameContext.Provider>
    );
    // The layout handoff changes React parents, but the bound surface ID is unchanged.
    const panel = (moved: boolean) => <>
      <section data-region="main">{!moved && conversation("main")}</section>
      <section data-region="right">{moved && conversation("rail")}</section>
    </>;
    const view = render(panel(false));
    const main = await screen.findByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(main, { target: { value: "unsent channel draft" } });
    expect(main.value).toBe("unsent channel draft");
    view.rerender(panel(true));
    const right = await screen.findByRole("textbox") as HTMLTextAreaElement;
    expect(right.closest('[data-region="right"]')).not.toBeNull();
    expect(right.value).toBe("unsent channel draft");

    // Another channel must never inherit #ops's draft even on the same surface key.
    const otherParams = { mode: "thread", target: "other", gatewayUrl: GATEWAY, threadId: "t_other" };
    const otherBinding = exactThreadSideChatBinding({ gatewayUrl: GATEWAY, thread: "other", threadId: "t_other" });
    view.rerender(
      <section data-region="right">
        <SurfaceFrameContext.Provider value={{ key: "ops-surface", placement: "rail", underAppHeader: false }}>
          <Conversation params={otherParams} chatBinding={otherBinding} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>
      </section>,
    );
    const otherBox = await screen.findByRole("textbox") as HTMLTextAreaElement;
    expect(otherBox.value).toBe("");
  });

  it("keys active session drafts by surfaceId so moving one split transfers only its own draft and leaves concurrent splits intact", async () => {
    const { ui } = await harness();
    const Conversation = makeConversation(ui);
    const SideChat = makeConversation(ui);
    const sharedParams = { mode: "session", target: "sender", ...AGENT_SESSION };

    const view = render(
      <>
        <SurfaceFrameContext.Provider key="main-split-1" value={{ key: "main-split-1", placement: "main", underAppHeader: true }}>
          <Conversation params={sharedParams} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>
        <SurfaceFrameContext.Provider key="main-split-2" value={{ key: "main-split-2", placement: "split", underAppHeader: false }}>
          <Conversation params={sharedParams} updateParams={() => {}} active={false} />
        </SurfaceFrameContext.Provider>
      </>,
    );

    const boxes = screen.getAllByRole("textbox") as HTMLTextAreaElement[];
    expect(boxes).toHaveLength(2);
    fireEvent.change(boxes[0]!, { target: { value: "draft from split 1" } });
    fireEvent.change(boxes[1]!, { target: { value: "draft from split 2" } });

    // Simulate moving split 1 (NOT split 2!) into the right rail:
    ui.markDraftTransferForSession(AGENT_SESSION);
    view.rerender(
      <>
        <SurfaceFrameContext.Provider key="main-split-2" value={{ key: "main-split-2", placement: "split", underAppHeader: false }}>
          <Conversation params={sharedParams} updateParams={() => {}} active />
        </SurfaceFrameContext.Provider>
        <SurfaceFrameContext.Provider key="right-tab-sender" value={{ key: "right-tab-sender", placement: "rail", underAppHeader: false }}>
          <SideChat
            params={{ ...sharedParams, sourceSurfaceId: "main-split-1" }}
            chatBinding={exactAgentSideChatBinding(AGENT_SESSION, "sender")}
            updateParams={() => {}}
            active
          />
        </SurfaceFrameContext.Provider>
      </>,
    );

    const afterBoxes = screen.getAllByRole("textbox") as HTMLTextAreaElement[];
    expect(afterBoxes).toHaveLength(2);
    expect(afterBoxes[0]!.value).toBe("draft from split 2");
    expect(afterBoxes[1]!.value).toBe("draft from split 1");
  });

  it.each([true, false])("shows a quiet 410 notice with Close (ghost still in roster: %s)", async (ghostInRoster) => {
    vi.useFakeTimers();
    try {
      const members: Member[] = [
        { name: "sender", agentId: "a_sender_live", sessionId: "s_2", agent: "claude", presence: "online" },
      ];
      if (ghostInRoster) {
        members.unshift({ name: "sender", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" });
      }
      const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: GATEWAY,
            recordingMode: "gateway",
            sourceGeneration: "gen-1",
          };
        }
        if (verb === "members") return { members };
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: [] };
        if (verb === "queue_snapshot") {
          if (args?.sessionId === "s_1") {
            return {
              target: "sender",
              sessionId: "s_1",
              sourceGeneration: "gen-1",
              turnActive: false,
              steerCapability: "none",
              seq: 0,
              revision: 0,
              commands: [],
              sessionNotRetained: true,
              retiredReason: "session_not_retained",
            };
          }
          return { sessionId: args?.sessionId, sourceGeneration: "gen-1", commands: [] };
        }
        if (verb === "observe_tail") return { events: [], turnActive: false, sourceGeneration: "gen-1" };
        if (verb === "session_transcript") return { events: [], recording_warning: null };
        if (verb === "observe_stop") return { ok: true };
        return {};
      });
      const fail = vi.fn();
      const listeners = new Map<string, (payload: unknown) => void>();
      const ctx = {
        backend: { invoke },
        events: {
          on: (stream: string, listener: (payload: unknown) => void) => {
            listeners.set(stream, listener);
            return () => { listeners.delete(stream); };
          },
        },
        storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
        fail,
        chatPlane: createChatPlaneContract(),
      } as unknown as PluginContext;
      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      await ui.store.refresh();

      const ghostTarget = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
      const liveIdentity = { gatewayUrl: GATEWAY, agentId: "a_sender_live", sessionId: "s_2" };
      const liveTarget = exactAgentSideChatTarget(liveIdentity, "sender", "project-7");
      const closeGhost = vi.fn();
      const closeLive = vi.fn();
      const SideChat = makeConversation(ui);

      render(
        <>
          <SideChat
            params={ghostTarget.params}
            chatBinding={ghostTarget.chatBinding}
            active
            updateParams={() => {}}
            close={closeGhost}
          />
          <SideChat
            params={liveTarget.params}
            chatBinding={liveTarget.chatBinding}
            active={false}
            updateParams={() => {}}
            close={closeLive}
          />
        </>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const notice = screen.getByTestId("nexus-session-not-retained");
      expect(notice.textContent).toContain("This session no longer exists");
      const closeBtn = notice.querySelector("button");
      expect(closeBtn?.textContent).toBe("Close");
      expect(ui.store.getSnapshot().gatewayOffline).toBeFalsy();
      expect(fail).not.toHaveBeenCalled();

      const ghostSnapshots = () =>
        invoke.mock.calls.filter(
          ([verb, args]) => verb === "queue_snapshot" && (args as { sessionId?: string })?.sessionId === "s_1",
        ).length;
      const ghostTranscripts = () =>
        invoke.mock.calls.filter(
          ([verb, args]) => verb === "session_transcript" && (args as { sessionId?: string })?.sessionId === "s_1",
        ).length;
      const liveTranscripts = () =>
        invoke.mock.calls.filter(
          ([verb, args]) => verb === "session_transcript" && (args as { sessionId?: string })?.sessionId === "s_2",
        ).length;

      const sCount = ghostSnapshots();
      const tCount = ghostTranscripts();
      const lCount = liveTranscripts();

      await act(async () => {
        listeners.get("session-stream")?.({
          session: "sender",
          gateway: GATEWAY,
          agentId: "a_sender",
          runtimeSessionId: "s_1",
          op: "transcript_updated",
          latestSeq: 1,
        });
        listeners.get("session-stream")?.({
          session: "sender",
          gateway: GATEWAY,
          agentId: "a_sender_live",
          runtimeSessionId: "s_2",
          op: "transcript_updated",
          latestSeq: 1,
        });
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(ghostSnapshots()).toBe(sCount);
      expect(ghostTranscripts()).toBe(tCount);
      expect(liveTranscripts()).toBeGreaterThan(lCount);
      expect(ui.store.getSnapshot().gatewayOffline).toBeFalsy();
      expect(fail).not.toHaveBeenCalled();

      fireEvent.click(closeBtn!);
      expect(closeGhost).toHaveBeenCalledTimes(1);
      expect(closeLive).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { label: "generic 404 error", mode: "error" as const, error: new Error("HTTP 404 Not Found") },
    { label: "502 error", mode: "error" as const, error: new Error("HTTP 502 Bad Gateway") },
    { label: "200 active queue snapshot", mode: "ok" as const },
  ])("does not infer deletion from roster absence when queue_snapshot returns $label", async (scenario) => {
    vi.useFakeTimers();
    try {
      const members: Member[] = [
        { name: "sender", agentId: "a_sender_live", sessionId: "s_2", agent: "claude", presence: "online" },
      ];
      const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: GATEWAY,
            recordingMode: "gateway",
            sourceGeneration: "gen-1",
          };
        }
        if (verb === "members") return { members };
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: [] };
        if (verb === "queue_snapshot") {
          if (args?.sessionId === "s_1") {
            if (scenario.mode === "error") {
              throw scenario.error;
            }
            return {
              target: "sender",
              sessionId: "s_1",
              sourceGeneration: "gen-1",
              turnActive: false,
              steerCapability: "none",
              seq: 0,
              revision: 0,
              commands: [],
            };
          }
          return { sessionId: args?.sessionId, sourceGeneration: "gen-1", commands: [] };
        }
        if (verb === "observe_tail") return { events: [], turnActive: false, sourceGeneration: "gen-1" };
        if (verb === "session_transcript") return { events: [], recording_warning: null };
        if (verb === "observe_stop") return { ok: true };
        return {};
      });
      const fail = vi.fn();
      const ctx = {
        backend: { invoke },
        events: { on: () => () => {} },
        storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
        fail,
        chatPlane: createChatPlaneContract(),
      } as unknown as PluginContext;
      const ui = new NexusUi(ctx);
      disposers.push(() => ui.dispose());
      await ui.store.refresh();

      const ghostTarget = exactAgentSideChatTarget(AGENT_SESSION, "sender", "project-7");
      const SideChat = makeConversation(ui);

      render(
        <SideChat
          params={ghostTarget.params}
          chatBinding={ghostTarget.chatBinding}
          active
          updateParams={() => {}}
          close={vi.fn()}
        />,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.queryByTestId("nexus-session-not-retained")).toBeNull();
      expect(ui.isSessionUnretained("sender", AGENT_SESSION)).toBe(false);
      expect(screen.getByText(/Could not load history for sender/i)).toBeTruthy();
      expect(invoke.mock.calls.filter(
        ([verb, args]) => verb === "queue_snapshot" && (args as { sessionId?: string })?.sessionId === "s_1",
      )).toHaveLength(1);
      expect(invoke.mock.calls.some(
        ([verb, args]) => verb === "session_transcript" && (args as { sessionId?: string })?.sessionId === "s_1",
      )).toBe(false);
      expect(invoke.mock.calls.some(
        ([verb, args]) => verb === "observe_tail" && (args as { sessionId?: string })?.sessionId === "s_1",
      )).toBe(false);
      await expect(ui.send("session", "sender", "hello", { sessionAuthority: AGENT_SESSION })).rejects.toThrow();
      expect(invoke.mock.calls.some(([verb]) => verb === "send_agent" || verb === "prompt_session")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

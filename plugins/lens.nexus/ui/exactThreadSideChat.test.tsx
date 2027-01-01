// @vitest-environment jsdom
// A thread's conversation opened from a project as its own right-panel tab:
// one exact identity (Gateway + thread name: the only identifier the Gateway
// exposes) for binding and params, tuple agreement on open and restore, and
// a conversation that reads, posts and subscribes only on that captured
// Gateway, through the backend's source-fenced thread routes.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  copyBoundedChatBinding,
  PROJECT_SIDE_BINDING_MAX_BYTES,
} from "@/plugin/projectIntegrationSideOpen";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import {
  classifySideChatBinding,
  exactThreadParamsAgree,
  exactThreadSideChatBinding,
  exactThreadSideChatTarget,
} from "./exactAgentSideChat";
import { NexusUi } from "./runtime";
import type { ChatPaneBinding, PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";
import { ChannelMessageTurn, NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const A = "http://127.0.0.1:7777";
const B = "http://localhost:7777";
const OPS = { gatewayUrl: A, thread: "ops" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
  disposers.push(registerChatRowRenderer(NEXUS_CHANNEL_MESSAGE_KIND, ChannelMessageTurn));
});
afterEach(async () => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  // TanStack can leave its 150 ms scroll-idle debounce pending after unmount.
  // Let that callback settle before Vitest tears down the jsdom window.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  vi.unstubAllGlobals();
});

async function harness(gatewayUrl = A) {
  const backend = { gatewayUrl };
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: backend.gatewayUrl, recordingMode: "gateway" };
    }
    if (verb === "members") return { members: [] };
    if (verb === "threads") return { threads: [{ name: "ops", members: ["integrator"], lastAt: 1 }] };
    if (verb === "thread_history") {
      if (args?.expectedGatewayUrl !== undefined && args.expectedGatewayUrl !== backend.gatewayUrl) {
        throw new Error("thread gateway no longer matches the captured gateway");
      }
      return { entries: [{ messageId: "m_1", from: "integrator", when: 1, summary: null, body: `from ${backend.gatewayUrl}` }] };
    }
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
  return { ui, invoke, backend };
}

// The thread's chat is mounted and its history was read. Row bodies render
// through the asynchronous markdown renderer, so the read itself (and its
// captured Gateway) is the deterministic evidence, not the rendered text.
function seeHistoryRead(invoke: ReturnType<typeof vi.fn>) {
  return waitFor(() => {
    expect(calls(invoke, "thread_history").length).toBeGreaterThan(0);
    expect(document.querySelector('[data-chat-id="nexus:thread:ops"]')).not.toBeNull();
  });
}

function calls(invoke: ReturnType<typeof vi.fn>, verb: string) {
  return invoke.mock.calls.filter(([name]) => name === verb).map(([, args]) => args as Record<string, unknown>);
}

describe("exact thread side chat: identity", () => {
  it("builds one identity: the Gateway and the exact name in the binding, the same pair in params", () => {
    const target = exactThreadSideChatTarget(OPS, "project-7");
    expect(target).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { mode: "thread", target: "ops", gatewayUrl: A, projectId: "project-7" },
      title: "# ops",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", gatewayUrl: A, target: "ops" },
        bindingRef: { subject: { kind: "lens.plugins.nexus.thread", id: "ops", label: "#ops" }, title: "# ops" },
      },
    });
    expect(exactThreadParamsAgree(OPS, target.params)).toBe(true);
    // Another Gateway is another identity, so another tab.
    expect(exactThreadSideChatBinding({ gatewayUrl: B, thread: "ops" }).target).not.toEqual(target.chatBinding!.target);
  });

  it("stays inside the host's 2 KiB cap at the longest Gateway and a 300-character name", () => {
    const longest = exactThreadSideChatBinding({
      gatewayUrl: `http://127.0.0.1:7777/${"g".repeat(490)}`,
      thread: "t".repeat(300),
    });
    expect(new TextEncoder().encode(JSON.stringify(longest)).length).toBeLessThan(PROJECT_SIDE_BINDING_MAX_BYTES);
    expect(copyBoundedChatBinding(longest)).toEqual({ ok: true, binding: longest });
  });

  it("names only params the manifest's unified conversation surface restores", async () => {
    const manifest = (await import("../lens-plugin.json")).default as {
      contributes: { surfaces: Array<{ id: string; slot: string; presentation?: string; restorableParams?: string[] }> };
    };
    const surface = manifest.contributes.surfaces.find((candidate) => candidate.id === "nexus-conversation")!;
    expect(surface.slot).toBe("main");
    expect(surface.presentation).toBe("chat");
    const params = Object.keys(exactThreadSideChatTarget(OPS, "project-7").params);
    expect(params.every((key) => surface.restorableParams!.includes(key))).toBe(true);
  });

  it("classifies exact thread bindings apart from the older name-only thread binding", () => {
    const exact = exactThreadSideChatBinding(OPS);
    expect(classifySideChatBinding(exact)).toEqual({ kind: "exact-thread", identity: OPS });
    // The older thread side chat (no Gateway) is unchanged.
    expect(
      classifySideChatBinding({ resolverId: "lens.nexus.conversation", target: { mode: "thread", target: "ops" } }),
    ).toEqual({ kind: "other" });
    for (const target of [
      { mode: "thread", gatewayUrl: A },
      { mode: "thread", gatewayUrl: "", target: "ops" },
      { mode: "thread", gatewayUrl: A, target: "" },
      { mode: "thread", gatewayUrl: A, target: "ops", me: "integrator" },
      { mode: "thread", gatewayUrl: A, target: "ops", agentId: "a_x" },
    ]) {
      expect(classifySideChatBinding({ ...exact, target } as ChatPaneBinding)).toEqual({ kind: "malformed" });
    }
  });

  it("agrees only on the exact pair; the project is provenance, not identity", () => {
    const params = exactThreadSideChatTarget(OPS, "project-7").params;
    expect(exactThreadParamsAgree(OPS, { ...params, projectId: "other" })).toBe(true);
    for (const change of [
      { gatewayUrl: B },
      { target: "ops-2" },
      { mode: "session" },
      { me: "integrator" },
      { agentId: "a_x" },
      { sessionId: "s_x" },
    ]) {
      expect(exactThreadParamsAgree(OPS, { ...params, ...change })).toBe(false);
    }
    // One of this computer, saved by the bridge, and read by the address of its Gateway.
    const saved = { ...OPS, gatewayUrl: "bridge://local", threadId: "t_ops" };
    const read = { ...params, threadId: "t_ops" };
    expect(exactThreadParamsAgree(saved, read, A)).toBe(true);
    for (const change of [{ gatewayUrl: "http://127.0.0.1:8888" }, { threadId: "t_other" }, { target: "ops-2" }]) {
      expect(exactThreadParamsAgree(saved, { ...read, ...change }, A)).toBe(false);
    }
    expect(exactThreadParamsAgree(saved, read, null)).toBe(false);
  });
});

describe("exact thread side chat: the conversation on its captured Gateway", () => {
  it("reads the thread's history with its captured Gateway", async () => {
    const { ui, invoke } = await harness();
    const opened = exactThreadSideChatTarget(OPS, "project-7");
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={() => {}} />);
    await seeHistoryRead(invoke);

    const reads = calls(invoke, "thread_history");
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((args) => args.name === "ops" && args.expectedGatewayUrl === A)).toBe(true);
  });

  it("posts with the captured Gateway", async () => {
    const { ui, invoke } = await harness();
    const opened = exactThreadSideChatTarget(OPS, "project-7");
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={() => {}} />);
    await seeHistoryRead(invoke);

    fireEvent.change(await screen.findByPlaceholderText("Message # ops…"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls(invoke, "post")).toHaveLength(1));
    expect(calls(invoke, "post")[0]).toEqual({
      thread: "ops", message: "hello", expectedGatewayUrl: A, clientMessageId: expect.any(String),
    });
  });

  it("renders nothing from another Gateway: no history, no composer; reconnecting reloads", async () => {
    const { ui, invoke, backend } = await harness(B);
    const opened = exactThreadSideChatTarget(OPS, "project-7");
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={() => {}} />);
    await act(async () => {});

    expect(screen.getByTestId("nexus-linked-source-unavailable").textContent).toContain("another Nexus on this computer");
    expect(screen.queryByPlaceholderText("Message # ops…")).toBeNull();
    expect(calls(invoke, "thread_history")).toEqual([]);

    backend.gatewayUrl = A;
    await act(async () => {
      await ui.store.refresh();
    });
    await seeHistoryRead(invoke);
    expect(screen.queryByTestId("nexus-linked-source-unavailable")).toBeNull();
    expect(calls(invoke, "thread_history").every((args) => args.expectedGatewayUrl === A)).toBe(true);
  });

  it("drops the composer and the rows when the connected Gateway moves away", async () => {
    const { ui, invoke, backend } = await harness();
    const opened = exactThreadSideChatTarget(OPS, "project-7");
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={() => {}} />);
    await seeHistoryRead(invoke);

    backend.gatewayUrl = B;
    await act(async () => {
      await ui.store.refresh();
    });
    expect(screen.getByTestId("nexus-linked-source-unavailable")).toBeTruthy();
    expect(document.querySelector("[data-chat-id]")).toBeNull();
    expect(screen.queryByPlaceholderText("Message # ops…")).toBeNull();
    expect(calls(invoke, "thread_history").every((args) => args.expectedGatewayUrl === A)).toBe(true);
  });

  it.each([
    ["another Gateway", { gatewayUrl: B }],
    ["another thread", { target: "ops-2" }],
    ["an agent-viewpoint lane", { me: "integrator" }],
  ])("refuses restored params naming %s than the binding: nothing loads", async (_label, change) => {
    const { ui, invoke } = await harness();
    const opened = exactThreadSideChatTarget(OPS, "project-7");
    invoke.mockClear();
    const SideChat = makeConversation(ui);
    render(
      <SideChat params={{ ...opened.params, ...change }} chatBinding={opened.chatBinding} active updateParams={() => {}} />,
    );
    await act(async () => {});
    expect(screen.getByTestId("nexus-side-chat-unavailable").textContent).toContain("Unavailable");
    expect(screen.queryByTestId("nexus-conversation")).toBeNull();
    expect(calls(invoke, "thread_history")).toEqual([]);
  });

  it("never retitles a thread tab: the name is its identity", async () => {
    const { ui, invoke } = await harness();
    const opened = exactThreadSideChatTarget(OPS, "project-7");
    const updateParams = vi.fn();
    const SideChat = makeConversation(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await seeHistoryRead(invoke);
    expect(updateParams).not.toHaveBeenCalled();
  });
});

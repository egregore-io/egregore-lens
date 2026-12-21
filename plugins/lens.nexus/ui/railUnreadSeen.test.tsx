// @vitest-environment jsdom
// Opening a conversation clears its rail mark: once it is on screen in an
// attended Lens window and its newest message has been shown, the real
// conversation surface records that message (a channel) or the saved-history
// head it showed (an agent's chat) for the rail. Not attended, not shown, or
// read from another Gateway: nothing is recorded.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { exactAgentSideChatTarget, exactThreadSideChatTarget } from "./exactAgentSideChat";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GATEWAY = "http://127.0.0.1:7777";
const disposers: Array<() => void> = [];
let focused = true;

beforeEach(() => {
  focused = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Entry = { messageId: string; from: string; when: number; body: string };
const DEFAULT_ENTRIES: Entry[] = [
  { messageId: "m_1", from: "helper", when: 1_000, body: "first" },
  { messageId: "m_2", from: "helper", when: 2_000, body: "second" },
];

async function harness(options: {
  operator?: string | null; head?: { root_id: string; revision: number }; entries?: Entry[];
} = {}) {
  const operator = options.operator === undefined ? "Human Supervisor" : options.operator;
  const invoke = vi.fn(async (verb: string, _args?: Record<string, unknown>) => {
    if (verb === "status") {
      return {
        configured: true, connected: true, writeAuthenticated: true, gatewayUrl: GATEWAY, recordingMode: "gateway",
        localOperatorName: operator, localOperatorProject: operator ? "default" : null,
      };
    }
    if (verb === "members") {
      return { members: [{ name: "helper", agentId: "a_helper", sessionId: "s_1", agent: "claude", presence: "online" }] };
    }
    if (verb === "threads") return { threads: [{ name: "Nexus", members: ["Human Supervisor", "helper"], lastAt: 2_000 }] };
    if (verb === "thread_history") return { entries: options.entries ?? DEFAULT_ENTRIES };
    if (verb === "channel_roster") return { members: [{ name: "helper", kind: "agent", sessionId: "s_1", presence: "online" }] };
    if (verb === "observe_tail") return { events: [], turnActive: false };
    if (verb === "session_transcript") {
      return { events: [], has_before: false, has_after: false, cursors: { before: null, after: null },
        head: options.head ?? null, recording_mode: "gateway", recording_warning: null };
    }
    if (verb === "rail_seen") return { recorded: true };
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
  return { ui, invoke };
}

function seen(invoke: ReturnType<typeof vi.fn>) {
  return invoke.mock.calls.filter(([verb]) => verb === "rail_seen").map(([, args]) => args);
}

async function wait(ms = 500) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function openThread(ui: NexusUi) {
  const target = exactThreadSideChatTarget({ gatewayUrl: GATEWAY, thread: "Nexus" }, "project-7");
  const SideChat = makeConversation(ui);
  return render(<SideChat params={target.params} chatBinding={target.chatBinding} active updateParams={() => {}} />);
}

it("records the newest shown channel message for the rail once it is on screen", async () => {
  const { ui, invoke } = await harness();
  openThread(ui);
  await vi.waitFor(() => expect(seen(invoke)).toEqual([
    { expectedGatewayUrl: GATEWAY, kind: "thread", name: "Nexus", messageId: "m_2", when: 2_000 },
  ]), { timeout: 3_000 });
  await wait();
  expect(seen(invoke)).toHaveLength(1);
});

// Review M1: the later of two same-millisecond messages, by page order.
it("records the later of two channel messages shown in the same millisecond", async () => {
  const { ui, invoke } = await harness({ entries: [
    { messageId: "m_ffff1111", from: "helper", when: 3_000, body: "first" },
    { messageId: "m_00012222", from: "helper", when: 3_000, body: "second" },
  ] });
  openThread(ui);
  await vi.waitFor(() => expect(seen(invoke)).toEqual([
    { expectedGatewayUrl: GATEWAY, kind: "thread", name: "Nexus", messageId: "m_00012222", when: 3_000 },
  ]), { timeout: 3_000 });
});

it("records nothing while Lens is not attended, and records when the window comes back", async () => {
  focused = false;
  const { ui, invoke } = await harness();
  openThread(ui);
  await wait();
  expect(seen(invoke)).toEqual([]);
  focused = true;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await vi.waitFor(() => expect(seen(invoke)).toEqual([
    { expectedGatewayUrl: GATEWAY, kind: "thread", name: "Nexus", messageId: "m_2", when: 2_000 },
  ]), { timeout: 3_000 });
});

it("records nothing when the operator is not proved", async () => {
  const { ui, invoke } = await harness({ operator: null });
  openThread(ui);
  await wait();
  expect(seen(invoke)).toEqual([]);
});

it("records the saved-history head an agent's chat has shown", async () => {
  const { ui, invoke } = await harness({ head: { root_id: "root_1", revision: 7 } });
  const target = exactAgentSideChatTarget({ gatewayUrl: GATEWAY, agentId: "a_helper", sessionId: "s_1" }, "helper", "project-7");
  const SideChat = makeConversation(ui);
  render(<SideChat params={target.params} chatBinding={target.chatBinding} active updateParams={() => {}} />);
  await vi.waitFor(() => expect(seen(invoke)).toEqual([
    { expectedGatewayUrl: GATEWAY, kind: "agent", agentId: "a_helper", sessionId: "s_1", rootId: "root_1", revision: 7 },
  ]), { timeout: 3_000 });
});

it("records the saved-history head when the operator leaves a live agent chat", async () => {
  const { ui, invoke } = await harness({ head: { root_id: "root_1", revision: 7 } });
  const target = exactAgentSideChatTarget({ gatewayUrl: GATEWAY, agentId: "a_helper", sessionId: "s_1" }, "helper", "project-7");
  const SideChat = makeConversation(ui);
  const view = render(<SideChat params={target.params} chatBinding={target.chatBinding} active updateParams={() => {}} />);
  await vi.waitFor(() => expect(seen(invoke)).toHaveLength(1), { timeout: 3_000 });
  view.unmount();
  await vi.waitFor(() => expect(seen(invoke)[1]).toEqual(
    { expectedGatewayUrl: GATEWAY, kind: "agent", agentId: "a_helper", sessionId: "s_1", atHead: true },
  ), { timeout: 3_000 });
});

it("records nothing for an agent's chat that has shown no saved history", async () => {
  const { ui, invoke } = await harness();
  const target = exactAgentSideChatTarget({ gatewayUrl: GATEWAY, agentId: "a_helper", sessionId: "s_1" }, "helper", "project-7");
  const SideChat = makeConversation(ui);
  render(<SideChat params={target.params} chatBinding={target.chatBinding} active updateParams={() => {}} />);
  await wait();
  expect(seen(invoke)).toEqual([]);
});

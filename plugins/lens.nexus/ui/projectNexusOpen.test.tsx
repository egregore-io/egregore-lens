// @vitest-environment jsdom
// Receiver check for the project integration's agent-link open: the target
// it returns is rendered by the real conversation surface (same harness
// shape as conversationProvenance.test.tsx) and must read exactly the
// captured {gateway, agentId, sessionId}.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { NexusUi } from "./runtime";
import type { PluginContext, ProjectIntegrationRuntimeLink } from "./plugin-api";
import { createProjectNexusIntegrationBinding } from "./ProjectNexusIntegration";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GATEWAY = "http://127.0.0.1:7777";
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

const link: ProjectIntegrationRuntimeLink = {
  id: "link-sender",
  project_id: "project-7",
  kind: "nexus-agent",
  source: GATEWAY,
  target_id: "a_sender",
  role: "related",
  created_at: 1,
  updated_at: 1,
  metadata: { label: "sender" },
  provider_id: "lens.nexus",
  integration_id: "nexus",
};

async function harness() {
  const roster = { members: [{ name: "sender", agentId: "a_sender", sessionId: "s_1", agent: "claude", presence: "online" }] };
  const invoke = vi.fn(async (verb: string, _args?: Record<string, unknown>) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: GATEWAY, recordingMode: "gateway" };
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
  return { ui, invoke, roster, binding: createProjectNexusIntegrationBinding(ui) };
}

function transcriptReads(invoke: ReturnType<typeof vi.fn>) {
  return invoke.mock.calls
    .filter(([verb]) => verb === "session_transcript")
    .map(([, args]) => {
      const { agentId, sessionId, expectedGatewayUrl } = args as Record<string, unknown>;
      return { agentId, sessionId, expectedGatewayUrl };
    });
}

it("renders the opened agent link on the exact captured gateway, agent and session", async () => {
  const { ui, invoke, binding } = await harness();
  const target = binding.open({ projectId: "project-7", selectedId: "link-sender", runtimeLinks: [link] });
  // unified nexus-conversation surface opens in the right region via regionAffinity.
  expect(target.surfaceId).toBe("nexus-conversation");

  const SideChat = makeConversation(ui);
  render(
    <SideChat params={target.params} chatBinding={target.chatBinding} active updateParams={() => {}} />,
  );
  await act(async () => {});

  const reads = transcriptReads(invoke);
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((read) =>
    read.agentId === "a_sender" && read.sessionId === "s_1" && read.expectedGatewayUrl === GATEWAY,
  )).toBe(true);
});

it("rebinds an open S1 pane to its unambiguous successor S2 without mutating first params, while a new open captures S2", async () => {
  const { ui, invoke, roster, binding } = await harness();
  const first = binding.open({ projectId: "project-7", selectedId: "link-sender", runtimeLinks: [link] });
  const SideChat = makeConversation(ui);
  render(
    <SideChat params={first.params} chatBinding={first.chatBinding} active updateParams={() => {}} />,
  );
  await act(async () => {});
  expect(transcriptReads(invoke).every((read) => read.sessionId === "s_1")).toBe(true);

  roster.members = [{ name: "sender", agentId: "a_sender", sessionId: "s_2", agent: "claude", presence: "online" }];
  await act(async () => {
    await ui.store.refresh();
  });

  // Unambiguous successor s_2 on the same (gateway, agentId) rebinds live reads without mutating first.params.
  expect(transcriptReads(invoke).some((read) => read.sessionId === "s_2")).toBe(true);
  const second = binding.open({ projectId: "project-7", selectedId: "link-sender", runtimeLinks: [link] });
  expect(second.params).toMatchObject({ agentId: "a_sender", sessionId: "s_2", gatewayUrl: GATEWAY });
  expect(first.params.sessionId).toBe("s_1");
  // S2 is another identity, so another tab (another binding).
  expect(second.chatBinding?.target).toEqual({ mode: "session", gatewayUrl: GATEWAY, agentId: "a_sender", sessionId: "s_2" });
  expect(first.chatBinding?.target).toMatchObject({ sessionId: "s_1" });
});

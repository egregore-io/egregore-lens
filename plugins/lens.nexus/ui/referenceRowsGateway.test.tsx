// @vitest-environment jsdom
// Reviewer hold R3: a DM or channel pane bound to no Gateway follows the
// connected one. When the store switches from Gateway A to B, the pane's rows
// are still A's until B's read returns; A's message ids must never become
// linkable under B. Harness as in conversationSource.test.tsx: fake backend
// invoke, real NexusUi, real makeConversation.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { makeConversation } from "./components/Conversation";
import { loadedMessagesOf } from "./nexusReferences";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const A = "http://127.0.0.1:7777";
const B = "http://127.0.0.1:8888";
const ID_A = "m_" + "a".repeat(32);
const ID_B = "m_" + "b".repeat(32);
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

async function harness() {
  const backend = { gateway: A, hold: false };
  const held: Array<() => void> = [];
  const page = () => {
    const id = backend.gateway === A ? ID_A : ID_B;
    return { entries: [{ messageId: id, from: "planner", when: 1, summary: null, body: `from ${backend.gateway}` }] };
  };
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: backend.gateway, recordingMode: "gateway" };
    }
    if (verb === "members") return { members: [{ name: "planner", agentId: "a_t", sessionId: "s_t", agent: "claude", presence: "online" }] };
    if (verb === "threads") return { threads: [{ name: "lens", members: ["planner"], lastAt: 1 }] };
    if (verb === "channel_roster") return { members: [{ name: "planner", kind: "agent" }] };
    if (verb === "thread_history" || verb === "dm_history") {
      const result = page();
      if (backend.hold) return new Promise((resolve) => held.push(() => resolve(result)));
      return result;
    }
    return {};
  });
  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const switchTo = async (gateway: string) => {
    backend.gateway = gateway;
    backend.hold = true;
    await act(async () => {
      await ui.store.refresh();
    });
  };
  return { ui, switchTo, held };
}

const ids = (ui: NexusUi, gateway: string) => [...loadedMessagesOf(ui).forGateway(gateway).keys()];

// A channel reads its history again for the new Gateway (its rows then link
// under B); a DM pane keeps the rows it has until its next read, linking none.
describe.each([
  ["a channel", { mode: "thread", target: "lens" }, true],
  ["a direct message", { mode: "dm", target: "planner" }, false],
] as const)("%s pane bound to no Gateway", (_label, params, rereads) => {
  it("never lists the old Gateway's message ids under the new one", async () => {
    const { ui, switchTo, held } = await harness();
    const Conversation = makeConversation(ui);
    render(<Conversation params={params} active updateParams={() => {}} />);
    await waitFor(() => expect(ids(ui, A)).toEqual([ID_A]));
    await switchTo(B);
    await act(async () => {});
    // B's read is held: the rows on screen are still A's.
    expect(ids(ui, B)).toEqual([]);
    for (const release of held.splice(0)) release();
    await act(async () => {});
    if (rereads) await waitFor(() => expect(ids(ui, B)).toEqual([ID_B]));
    expect(ids(ui, B)).not.toContain(ID_A);
  });
});

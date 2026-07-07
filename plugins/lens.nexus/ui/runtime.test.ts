import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

function fakeCtx(
  responses: Record<string, unknown>,
): { ctx: PluginContext; invoke: ReturnType<typeof vi.fn> } {
  const kv = new Map<string, unknown>();
  const invoke = vi.fn(async (verb: string, _args?: unknown) => {
    const canned = responses[verb];
    if (canned instanceof Error) throw canned;
    if (canned !== undefined) return canned;
    throw new Error(`unexpected verb ${verb}`);
  });
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: { on: () => () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, invoke };
}

const CONNECTED = {
  status: { configured: true, connected: true, gatewayUrl: "http://g" },
  threads: { threads: [] },
  members: {
    members: [
      {
        agentId: "a_hugo",
        name: "hugo",
        sessionId: "s_hugo",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ],
  },
};

describe("NexusUi session runtime contract", () => {
  it("keys session observe rows by stable AG-UI message ids", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "m_aaaaaaaaaaaaaaaa",
            messageId: "m_aaaaaaaaaaaaaaaa",
            streamEventId: "cursor-1",
            role: "operator",
            from: null,
            when: 1,
            text: "status?",
          },
          {
            id: "m_bbbbbbbbbbbbbbbb",
            messageId: "m_bbbbbbbbbbbbbbbb",
            streamEventId: "cursor-2",
            role: "agent",
            from: null,
            when: 2,
            text: "deploying now",
          },
        ],
        live: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const rows = await ui.conversationRows("session", "hugo");

    expect(rows.map((row) => row.key)).toEqual([
      "m_aaaaaaaaaaaaaaaa",
      "m_bbbbbbbbbbbbbbbb",
    ]);
  });

  it("sends session prompts with stable agent identity and client message id", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      prompt: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "hugo", "carry on");

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "hugo",
      agentId: "a_hugo",
      message: "carry on",
      clientMessageId: expect.stringMatching(/^lens:nexus:hugo:/),
    });
  });
});

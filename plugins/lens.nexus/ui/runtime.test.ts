import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { nexusPaneContextFromParams } from "./nexusPaneContext";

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
        agentId: "a_harbor",
        name: "harbor",
        sessionId: "s_harbor",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ],
  },
};

describe("NexusUi session runtime contract", () => {
  it("keys session observe rows by stable AG-UI stream ids", async () => {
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

    const rows = await ui.conversationRows("session", "harbor");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-1:m_aaaaaaaaaaaaaaaa",
      "cursor-2:m_bbbbbbbbbbbbbbbb",
    ]);
  });

  it("gives distinct observe rows unique keys even when a stream id is reused", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "s_harbor:msg:1",
            messageId: "s_harbor:msg:1",
            streamEventId: "cursor-shared",
            role: "agent",
            from: null,
            when: 1,
            text: "First response.",
          },
          {
            id: "s_harbor:msg:2",
            messageId: "s_harbor:msg:2",
            streamEventId: "cursor-shared",
            role: "agent",
            from: null,
            when: 2,
            text: "Second response.",
          },
        ],
        live: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const rows = await ui.conversationRows("session", "harbor");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-shared:s_harbor:msg:1",
      "cursor-shared:s_harbor:msg:2",
    ]);
  });

  it("dedupes repeated operator input rows with the same stream id and text", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "s_harbor:user:1",
            messageId: "s_harbor:user:1",
            streamEventId: "cursor-input",
            role: "operator",
            from: null,
            when: 1,
            text: "tell me what was the hardest part and a postmortem",
          },
          {
            id: "s_harbor:user:3",
            messageId: "s_harbor:user:3",
            streamEventId: "cursor-input",
            role: "operator",
            from: null,
            when: 2,
            text: "tell me what was the hardest part and a postmortem",
          },
          {
            id: "s_harbor:msg:2",
            messageId: "s_harbor:msg:2",
            streamEventId: "cursor-answer",
            role: "agent",
            from: null,
            when: 3,
            text: "The hardest part was separating three layers.",
          },
        ],
        live: true,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const rows = await ui.conversationRows("session", "harbor");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-input:s_harbor:user:1",
      "cursor-answer:s_harbor:msg:2",
    ]);
    expect(rows.filter((row) => row.mine)).toHaveLength(1);
  });

  it("sends session prompts with stable agent identity and client message id", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      prompt: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "harbor", "carry on");

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "harbor",
      agentId: "a_harbor",
      message: "carry on",
      clientMessageId: expect.stringMatching(/^lens:nexus:hugo:/),
    });
  });

  it("openConversation self-declares paneContextBinding from its own {mode,target} params (C16 B4, params-only)", () => {
    const { ctx } = fakeCtx({});
    const ui = new NexusUi(ctx);
    ui.openConversation("thread", "t1");
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      { mode: "thread", target: "t1" },
      expect.anything(),
      nexusPaneContextFromParams({ mode: "thread", target: "t1" }),
    );
  });
});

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

    const rows = await ui.conversationRows("session", "hugo");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-1:m_aaaaaaaaaaaaaaaa",
      "cursor-2:m_bbbbbbbbbbbbbbbb",
    ]);
    expect(rows.map((row) => row.messageId)).toEqual([
      "m_aaaaaaaaaaaaaaaa",
      "m_bbbbbbbbbbbbbbbb",
    ]);
  });

  it("gives distinct observe rows unique keys even when a stream id is reused", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "s_hugo:msg:1",
            messageId: "s_hugo:msg:1",
            streamEventId: "cursor-shared",
            role: "agent",
            from: null,
            when: 1,
            text: "First response.",
          },
          {
            id: "s_hugo:msg:2",
            messageId: "s_hugo:msg:2",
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

    const rows = await ui.conversationRows("session", "hugo");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-shared:s_hugo:msg:1",
      "cursor-shared:s_hugo:msg:2",
    ]);
  });

  it("dedupes repeated operator input rows with the same stream id and text", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_tail: {
        events: [
          {
            id: "s_hugo:user:1",
            messageId: "s_hugo:user:1",
            streamEventId: "cursor-input",
            role: "operator",
            from: null,
            when: 1,
            text: "tell me what was the hardest part and a postmortem",
          },
          {
            id: "s_hugo:user:3",
            messageId: "s_hugo:user:3",
            streamEventId: "cursor-input",
            role: "operator",
            from: null,
            when: 2,
            text: "tell me what was the hardest part and a postmortem",
          },
          {
            id: "s_hugo:msg:2",
            messageId: "s_hugo:msg:2",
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

    const rows = await ui.conversationRows("session", "hugo");

    expect(rows.map((row) => row.key)).toEqual([
      "cursor-input:s_hugo:user:1",
      "cursor-answer:s_hugo:msg:2",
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

    await ui.send("session", "hugo", "carry on");

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "hugo",
      agentId: "a_hugo",
      message: "carry on",
      clientMessageId: expect.stringMatching(/^lens:nexus:hugo:/),
    });
  });

  it("preserves a caller-provided optimistic message id on the prompt envelope", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      prompt: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "hugo", "carry on", {
      clientMessageId: "lens:nexus:hugo:pending-1",
    });

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "hugo",
      agentId: "a_hugo",
      message: "carry on",
      clientMessageId: "lens:nexus:hugo:pending-1",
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

import { routeComposerText, type NexusCommandCatalog } from "./runtime";

const CLAUDE_CATALOG: NexusCommandCatalog = {
  harness: "claude",
  catalogVersion: "v1",
  commands: [
    {
      name: "compact",
      class: "gateway",
      invocation: "structured",
      needsTurn: true,
      args: [],
    },
    {
      name: "model",
      class: "harness",
      invocation: "structured",
      needsTurn: false,
      args: [{ name: "model", type: "string", required: true, enum: null }],
    },
    {
      name: "clear",
      class: "harness",
      invocation: "structured",
      needsTurn: false,
      args: [],
    },
  ],
};

describe("composer command routing (SPEC-ws-full-command-access v1)", () => {
  it("routes catalog commands as ONE command envelope and nothing else", () => {
    expect(routeComposerText(CLAUDE_CATALOG, "/compact")).toEqual({
      kind: "command",
      name: "compact",
      args: {},
    });
    expect(routeComposerText(CLAUDE_CATALOG, "/model opus-4-8")).toEqual({
      kind: "command",
      name: "model",
      args: { model: "opus-4-8" },
    });
  });

  it("passes everything unroutable through as plain input", () => {
    // No catalog yet (§13.6 pre-catalog window).
    expect(routeComposerText(null, "/compact")).toEqual({ kind: "input" });
    // Not slash text.
    expect(routeComposerText(CLAUDE_CATALOG, "hello")).toEqual({ kind: "input" });
    // Unknown command → the harness interprets it.
    expect(routeComposerText(CLAUDE_CATALOG, "/status")).toEqual({ kind: "input" });
    // More tokens than params → unmappable, let the harness parse it.
    expect(routeComposerText(CLAUDE_CATALOG, "/compact focus on the api")).toEqual({
      kind: "input",
    });
    // Missing required arg → the harness gives its own UX (claude picker).
    expect(routeComposerText(CLAUDE_CATALOG, "/model")).toEqual({ kind: "input" });
  });

  it("sends a structured slash command via nexus.command, never prompt", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      commands: CLAUDE_CATALOG,
      command: { ok: true },
      prompt: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.ensureCommandCatalog("hugo");
    await vi.waitFor(() => {
      expect(ui.commandCatalogFor("hugo")).not.toBeNull();
    });

    await ui.send("session", "hugo", "/model opus-4-8");

    expect(invoke).toHaveBeenCalledWith("command", {
      name: "hugo",
      command: "model",
      args: { model: "opus-4-8" },
      clientCommandId: expect.stringMatching(/^lens:nexuscmd:hugo:/),
    });
    const promptCalls = invoke.mock.calls.filter(([verb]) => verb === "prompt");
    expect(promptCalls).toHaveLength(0);
  });

  it("falls back to passthrough prompt before the catalog has loaded", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      commands: new Error("gateway predates the command surface"),
      prompt: { ok: true },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "hugo", "/model opus-4-8");

    expect(invoke).toHaveBeenCalledWith("prompt", expect.objectContaining({
      name: "hugo",
      message: "/model opus-4-8",
    }));
    const commandCalls = invoke.mock.calls.filter(([verb]) => verb === "command");
    expect(commandCalls).toHaveLength(0);
    // Discovery WAS fired (fire-and-forget) even though routing stayed input.
    expect(invoke).toHaveBeenCalledWith("commands", { name: "hugo" });
  });
});

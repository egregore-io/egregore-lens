import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";
import { nexusPaneContextFromParams } from "./nexusPaneContext";

function fakeCtx(responses: Record<string, unknown>): {
  ctx: PluginContext;
  invoke: ReturnType<typeof vi.fn>;
  emit: (stream: string, payload: unknown) => void;
} {
  const kv = new Map<string, unknown>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const invoke = vi.fn(async (verb: string, _args?: unknown) => {
    const canned = responses[verb];
    if (canned instanceof Error) throw canned;
    if (typeof canned === "function") return canned(_args);
    if (canned !== undefined) return canned;
    if (verb === "session_transcript") return { events: [], total: 0 };
    throw new Error(`unexpected verb ${verb}`);
  });
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        const group = listeners.get(stream) ?? new Set();
        group.add(listener);
        listeners.set(stream, group);
        return () => group.delete(listener);
      },
    },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return {
    ctx,
    invoke,
    emit: (stream, payload) => {
      for (const listener of listeners.get(stream) ?? []) listener(payload);
    },
  };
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
  it("renames an agent through the stable-id backend boundary", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      rename_agent: {
        agentId: "a_hugo",
        sessionId: "s_hugo",
        name: "apollo",
        previous: "hugo",
      },
    });
    const ui = new NexusUi(ctx);

    const renamed = await ui.renameAgent("a_hugo", "hugo", "apollo");

    expect(renamed).toBe("apollo");
    expect(invoke).toHaveBeenCalledWith("rename_agent", {
      source: "a_hugo",
      newName: "apollo",
    });
  });

  it("retargets only an already-active renamed session lane", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      rename_agent: {
        agentId: "a_hugo",
        sessionId: "s_hugo",
        name: "apollo",
        previous: "hugo",
      },
    });
    const ui = new NexusUi(ctx);
    ui.openConversation("session", "hugo");
    const openRenamed = vi
      .spyOn(ui, "openAgentSession")
      .mockImplementation(() => {});

    await ui.renameAgent("a_hugo", "hugo", "apollo");

    expect(openRenamed).toHaveBeenCalledOnce();
    expect(openRenamed).toHaveBeenCalledWith("apollo");
  });

  it("kills a runtime through the stable-id backend boundary", async () => {
    let membersRead = 0;
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      kill_agent: { ok: true },
      members: () => ({
        members: [
          {
            ...CONNECTED.members.members[0],
            presence: membersRead++ === 0 ? "online" : "offline",
          },
        ],
      }),
    });
    const ui = new NexusUi(ctx);

    await ui.killAgent("a_hugo");

    expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_hugo" });
    expect(membersRead).toBe(2);
    expect(ctx.nav.openSurface).not.toHaveBeenCalled();
  });

  it("deletes through stable identity and clears only its active lane", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      delete_agent: { ok: true },
      observe_stop: { ok: true },
      members: { members: [] },
    });
    const ui = new NexusUi(ctx);
    ui.openConversation("session", "hugo");
    vi.mocked(ctx.nav.openSurface).mockClear();

    await ui.deleteAgent("a_hugo", "hugo");

    expect(invoke).toHaveBeenCalledWith("delete_agent", { name: "a_hugo" });
    expect(invoke).toHaveBeenCalledWith("observe_stop", { name: "hugo" });
    expect(ui.activeLane()).toBeNull();
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus",
      {},
      { title: "Nexus" },
    );
  });

  it("keeps an unrelated lane open when another agent is deleted", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      delete_agent: { ok: true },
      observe_stop: { ok: true },
      members: { members: [] },
    });
    const ui = new NexusUi(ctx);
    ui.openConversation("session", "other");
    vi.mocked(ctx.nav.openSurface).mockClear();

    await ui.deleteAgent("a_hugo", "hugo");

    expect(ui.activeLane()).toEqual({ mode: "session", target: "other" });
    expect(ctx.nav.openSurface).not.toHaveBeenCalled();
  });

  it("discards a deleted identity's live transcript and queue projection", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      delete_agent: { ok: true },
      observe_stop: { ok: true },
      members: { members: [] },
    });
    const ui = new NexusUi(ctx);
    ui.sessionStream.seed(
      "hugo",
      [{ id: "m1", role: "agent", when: 1, text: "stale" }],
      true,
    );

    await ui.deleteAgent("a_hugo", "hugo");

    expect(ui.sessionStream.getSnapshot("hugo").rows.size).toBe(0);
    expect(ui.sessionStream.getSnapshot("hugo").turnActive).toBe(false);
  });

  it("preserves same-content history rows with distinct canonical message ids", async () => {
    const { ctx } = fakeCtx({
      thread_history: {
        entries: [
          {
            messageId: "m_1",
            from: "hugo",
            when: 1,
            summary: "same",
            body: "Same body",
          },
          {
            messageId: "m_2",
            from: "hugo",
            when: 1,
            summary: "same",
            body: "Same body",
          },
        ],
      },
    });
    const ui = new NexusUi(ctx);

    const rows = await ui.conversationRows("thread", "core-leads");

    expect(rows.map((row) => row.key)).toEqual(["message:m_1", "message:m_2"]);
  });

  it("dedupes replay carrying the same canonical message id", async () => {
    const entry = {
      messageId: "m_replayed",
      from: "hugo",
      when: 1,
      summary: "same",
      body: "Same body",
    };
    const { ctx } = fakeCtx({
      thread_history: { entries: [entry, { ...entry }] },
    });
    const ui = new NexusUi(ctx);

    const rows = await ui.conversationRows("thread", "core-leads");

    expect(rows.map((row) => row.key)).toEqual(["message:m_replayed"]);
  });

  it("keys gateway history by stable content and dedupes replay across reordering", async () => {
    const responses: Record<string, unknown> = {
      thread_history: {
        entries: [
          { from: "hugo", when: 1, summary: "one", body: "First" },
          { from: "hugo", when: 1, summary: "one", body: "First" },
          { from: "hugo", when: 1, summary: "two", body: "Second" },
        ],
      },
    };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);

    const first = await ui.conversationRows("thread", "core-leads");
    responses.thread_history = {
      entries: [
        { from: "hugo", when: 1, summary: "two", body: "Second" },
        { from: "hugo", when: 1, summary: "one", body: "First" },
        { from: "hugo", when: 1, summary: "one", body: "First" },
      ],
    };
    const replay = await ui.conversationRows("thread", "core-leads");

    expect(first).toHaveLength(2);
    expect(replay).toHaveLength(2);
    expect(Object.fromEntries(first.map((row) => [row.body, row.key]))).toEqual(
      Object.fromEntries(replay.map((row) => [row.body, row.key])),
    );
    expect(new Set(first.map((row) => row.key)).size).toBe(2);
  });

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

  it("preserves distinct stable message ids even when stream id and text match", async () => {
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
      "cursor-input:s_hugo:user:3",
      "cursor-answer:s_hugo:msg:2",
    ]);
    expect(rows.filter((row) => row.mine)).toHaveLength(2);
  });

  it("hydrates settled PACT history and overlays the live WebStream tail by stable id", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      session_transcript: {
        total: 2,
        events: [
          {
            id: "old",
            messageId: "old",
            role: "operator",
            when: 1,
            text: "durable history",
          },
          {
            id: "shared",
            messageId: "shared",
            role: "agent",
            when: 2,
            text: "partial durable",
            sourceSeq: "10",
          },
        ],
      },
      observe_tail: {
        events: [
          {
            id: "shared",
            messageId: "shared",
            role: "agent",
            when: 2,
            text: "complete live redraw",
            sourceSeq: "11",
          },
          {
            id: "new",
            messageId: "new",
            role: "agent",
            when: 3,
            text: "in flight",
          },
        ],
        live: true,
        turnActive: true,
      },
    });
    const ui = new NexusUi(ctx);

    await ui.bootstrapSession("hugo");

    expect(ui.sessionConversationRows("hugo").map((row) => row.body)).toEqual([
      "durable history",
      "complete live redraw",
      "in flight",
    ]);
    expect(ui.sessionStream.getSnapshot("hugo").turnActive).toBe(true);
  });

  it("reuses cached PACT rows and revalidates only after the tail cursor", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        total: 1,
        events: [
          { id: "m1", messageId: "m1", role: "agent", when: 1, text: "one" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-1", seq: 1 },
          after: { row_id: "turn-1", seq: 1 },
        },
        head: { root_id: "root-1", revision: 1 },
      },
      observe_tail: { events: [], live: true },
    };
    const { ctx, invoke, emit } = fakeCtx(responses);
    const ui = new NexusUi(ctx);

    await ui.bootstrapSession("hugo");
    responses.session_transcript = {
      total: 1,
      events: [],
      has_before: false,
      has_after: false,
      cursors: {},
      head: { root_id: "root-1", revision: 1 },
    };
    await ui.bootstrapSession("hugo");
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript").at(-1),
    ).toEqual([
      "session_transcript",
      {
        name: "hugo",
        anchorRowId: "turn-1",
        anchorSeq: 1,
        direction: "after",
        limit: 80,
      },
    ]);

    responses.session_transcript = {
      total: 2,
      events: [
        { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
      ],
      has_before: true,
      has_after: false,
      cursors: {
        before: { row_id: "turn-2", seq: 2 },
        after: { row_id: "turn-2", seq: 2 },
      },
      head: { root_id: "root-1", revision: 2 },
    };
    emit("pact", { session: "hugo" });
    await vi.waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
      ).toHaveLength(3),
    );
    responses.session_transcript = {
      total: 2,
      events: [],
      has_before: true,
      has_after: false,
      cursors: {},
      head: { root_id: "root-1", revision: 2 },
    };
    await ui.bootstrapSession("hugo");

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(3);
    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .map(([, args]) => (args as { direction?: string }).direction),
    ).toEqual(["before", "after", "after"]);
    expect(ui.sessionConversationRows("hugo").map((row) => row.body)).toEqual([
      "one",
      "two",
    ]);
  });

  it("pages older PACT history once per cursor and prepends it", async () => {
    let resolveOlder!: (value: unknown) => void;
    const older = new Promise((resolve) => {
      resolveOlder = resolve;
    });
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        total: 3,
        events: [
          { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
          { id: "m3", messageId: "m3", role: "agent", when: 3, text: "three" },
        ],
        has_before: true,
        has_after: false,
        cursors: {
          before: { row_id: "turn-2", seq: 2 },
          after: { row_id: "turn-3", seq: 3 },
        },
        head: { root_id: "root-1", revision: 4 },
      },
      observe_tail: { events: [], live: true },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.bootstrapSession("hugo");
    responses.session_transcript = older;

    const first = ui.loadEarlierSessionPage("hugo");
    const second = ui.loadEarlierSessionPage("hugo");
    expect(first).toBe(second);
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
    expect(invoke).toHaveBeenLastCalledWith("session_transcript", {
      name: "hugo",
      anchorRowId: "turn-2",
      anchorSeq: 2,
      direction: "before",
      limit: 80,
    });

    resolveOlder({
      total: 3,
      events: [
        { id: "m1", messageId: "m1", role: "agent", when: 1, text: "one" },
      ],
      has_before: false,
      has_after: true,
      cursors: {
        before: { row_id: "turn-1", seq: 1 },
        after: { row_id: "turn-1", seq: 1 },
      },
      head: { root_id: "root-1", revision: 4 },
    });
    await first;

    expect(ui.sessionConversationRows("hugo").map((row) => row.body)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(ui.sessionStream.getSnapshot("hugo").hasBefore).toBe(false);
  });

  it("blocks a legacy before page whose cursor does not advance", async () => {
    const responses: Record<string, unknown> = {
      ...CONNECTED,
      session_transcript: {
        total: 2,
        events: [
          { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
        ],
        has_before: true,
        has_after: false,
        cursors: {
          before: { row_id: "turn-2", seq: 2 },
          after: { row_id: "turn-2", seq: 2 },
        },
        head: { root_id: "root-1", revision: 2 },
      },
      observe_tail: { events: [], live: true },
    };
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.bootstrapSession("hugo");
    responses.session_transcript = {
      total: 2,
      events: [
        { id: "m2", messageId: "m2", role: "agent", when: 2, text: "two" },
      ],
      has_before: true,
      has_after: true,
      cursors: {
        before: { row_id: "turn-2", seq: 2 },
        after: { row_id: "turn-2", seq: 2 },
      },
      head: { root_id: "root-1", revision: 2 },
    };

    await expect(ui.loadEarlierSessionPage("hugo")).rejects.toThrow(
      /before cursor did not advance/,
    );
    await ui.loadEarlierSessionPage("hugo");

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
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
      prompt: {
        commandId: "cmd-1",
        clientMessageId: "lens:nexus:hugo:pending-1",
        sessionId: "s_hugo",
        state: "queued",
        revision: 1,
        seq: 7,
      },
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
    expect(ui.queueProjection("hugo").messages).toEqual([
      expect.objectContaining({
        commandId: "cmd-1",
        clientMessageId: "lens:nexus:hugo:pending-1",
        state: "queued",
        content: "carry on",
      }),
    ]);
  });

  it("reconciles a successful redirect receipt before another queue action", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      queue_mutate: {
        clientMutationId: "mutation-1",
        commandId: "cmd-1",
        sessionId: "s_hugo",
        state: "queued",
        steerCapability: "native_steer",
        revision: 2,
        seq: 2,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.apply({
      session: "hugo",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "cmd-1",
          clientMessageId: "client-1",
          sessionId: "s_hugo",
          text: "redirect this",
          state: "queued",
          mode: "queue",
          createdAt: 1,
          revision: 1,
          sequence: 1,
        },
      ],
      queueRevision: 1,
      queueSequence: 1,
      redirectMode: "native_steer",
    });

    await ui.mutateQueue("hugo", "redirect_now", {
      commandId: "cmd-1",
      expectedRevision: 1,
    });

    expect(invoke).toHaveBeenCalledWith(
      "queue_mutate",
      expect.objectContaining({
        name: "hugo",
        agentId: "a_hugo",
        action: "redirect_now",
        commandId: "cmd-1",
        expectedRevision: 1,
      }),
    );
    expect(ui.queueProjection("hugo").messages[0]).toMatchObject({
      commandId: "cmd-1",
      mode: "redirect",
      state: "queued",
      revision: 2,
      sequence: 2,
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
    expect(routeComposerText(CLAUDE_CATALOG, "hello")).toEqual({
      kind: "input",
    });
    // Unknown command → the harness interprets it.
    expect(routeComposerText(CLAUDE_CATALOG, "/status")).toEqual({
      kind: "input",
    });
    // More tokens than params → unmappable, let the harness parse it.
    expect(
      routeComposerText(CLAUDE_CATALOG, "/compact focus on the api"),
    ).toEqual({
      kind: "input",
    });
    // Missing required arg → the harness gives its own UX (claude picker).
    expect(routeComposerText(CLAUDE_CATALOG, "/model")).toEqual({
      kind: "input",
    });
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

    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({
        name: "hugo",
        message: "/model opus-4-8",
      }),
    );
    const commandCalls = invoke.mock.calls.filter(
      ([verb]) => verb === "command",
    );
    expect(commandCalls).toHaveLength(0);
    // Discovery WAS fired (fire-and-forget) even though routing stayed input.
    expect(invoke).toHaveBeenCalledWith("commands", { name: "hugo" });
  });
});

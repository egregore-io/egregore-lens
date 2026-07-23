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

function completedModelReceiptMutation(
  session: string,
  runtimeSessionId: string,
  clientId: string,
  catalogRevision: string,
  modelId: string,
  nativeAckId: string,
) {
  return {
    session,
    gateway: "http://g",
    agentId: "a_shared",
    runtimeSessionId,
    op: "command_receipt" as const,
    commandKind: "harness.prompt",
    commandId: `cmd:${clientId}`,
    clientId,
    sessionId: runtimeSessionId,
    state: "completed" as const,
    revision: 2,
    seq: 2,
    callerId: "s_operator",
    callerKind: "local.human",
    callerName: "Operator",
    callerSessionId: "s_operator",
    result: {
      delivered: true,
      appliedModel: {
        catalogRevision,
        modelId,
        runtimeId: `runtime:${runtimeSessionId}`,
        adapterGeneration: `adapter:${runtimeSessionId}`,
        nativeAckId,
      },
    },
  };
}

describe("NexusUi session runtime contract", () => {
  it("renames an agent through the stable-id backend boundary", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      rename_agent: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        name: "apollo",
        previous: "harbor",
      },
    });
    const ui = new NexusUi(ctx);

    const renamed = await ui.renameAgent("a_harbor", "harbor", "apollo");

    expect(renamed).toBe("apollo");
    expect(invoke).toHaveBeenCalledWith("rename_agent", {
      source: "a_harbor",
      newName: "apollo",
    });
  });

  it("retargets only an already-active renamed session lane", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      rename_agent: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        name: "apollo",
        previous: "harbor",
      },
    });
    const ui = new NexusUi(ctx);
    ui.openConversation("session", "harbor");
    const openRenamed = vi
      .spyOn(ui, "openAgentSession")
      .mockImplementation(() => {});

    await ui.renameAgent("a_harbor", "harbor", "apollo");

    expect(openRenamed).toHaveBeenCalledOnce();
    expect(openRenamed).toHaveBeenCalledWith("apollo", {
      agentId: "a_harbor",
      sessionId: "s_harbor",
    });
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

    await ui.killAgent("a_harbor");

    expect(invoke).toHaveBeenCalledWith("kill_agent", { name: "a_harbor" });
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
    ui.openConversation("session", "harbor");
    vi.mocked(ctx.nav.openSurface).mockClear();

    await ui.deleteAgent("a_harbor", "harbor");

    expect(invoke).toHaveBeenCalledWith("delete_agent", { name: "a_harbor" });
    expect(invoke).toHaveBeenCalledWith("observe_stop", { name: "harbor" });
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

    await ui.deleteAgent("a_harbor", "harbor");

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
      "harbor",
      [{ id: "m1", role: "agent", when: 1, text: "stale" }],
      true,
    );

    await ui.deleteAgent("a_harbor", "harbor");

    expect(ui.sessionStream.getSnapshot("harbor").rows.size).toBe(0);
    expect(ui.sessionStream.getSnapshot("harbor").turnActive).toBe(false);
  });

  it("preserves same-content history rows with distinct canonical message ids", async () => {
    const { ctx } = fakeCtx({
      thread_history: {
        entries: [
          {
            messageId: "m_1",
            from: "harbor",
            when: 1,
            summary: "same",
            body: "Same body",
          },
          {
            messageId: "m_2",
            from: "harbor",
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
      from: "harbor",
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
          { from: "harbor", when: 1, summary: "one", body: "First" },
          { from: "harbor", when: 1, summary: "one", body: "First" },
          { from: "harbor", when: 1, summary: "two", body: "Second" },
        ],
      },
    };
    const { ctx } = fakeCtx(responses);
    const ui = new NexusUi(ctx);

    const first = await ui.conversationRows("thread", "core-leads");
    responses.thread_history = {
      entries: [
        { from: "harbor", when: 1, summary: "two", body: "Second" },
        { from: "harbor", when: 1, summary: "one", body: "First" },
        { from: "harbor", when: 1, summary: "one", body: "First" },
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

    const rows = await ui.conversationRows("session", "harbor");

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

  it("preserves distinct stable message ids even when stream id and text match", async () => {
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
      "cursor-input:s_harbor:user:3",
      "cursor-answer:s_harbor:msg:2",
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
        queue: {
          target: "harbor",
          sessionId: "s_harbor",
          turnActive: false,
          steerCapability: "native_steer",
          seq: 1,
          revision: 1,
          commands: [],
        },
      },
    });
    const ui = new NexusUi(ctx);

    await ui.bootstrapSession("harbor");

    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "durable history",
      "complete live redraw",
      "in flight",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor").turnActive).toBe(true);
    expect(ui.sessionStream.getSnapshot("harbor").redirectMode).toBe(
      "native_steer",
    );
  });

  it("keeps the live WebStream usable when the temporary PACT limit rejects hydration", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      session_transcript: new Error(
        "session.pact exceeds the temporary PACT safety limit",
      ),
      observe_tail: {
        events: [
          {
            id: "live",
            messageId: "live",
            role: "agent",
            when: 3,
            text: "current live answer",
          },
        ],
        live: true,
        turnActive: true,
      },
    });
    const ui = new NexusUi(ctx);

    await ui.bootstrapSession("harbor");

    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "current live answer",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor").turnActive).toBe(true);
  });

  it("evicts settled WebStream replay absent from the latest PACT page while retaining concurrent open rows", async () => {
    let resolvePact!: (value: unknown) => void;
    const pact = new Promise((resolve) => {
      resolvePact = resolve;
    });
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => pact,
      observe_tail: { events: [], live: true, turnActive: false },
    });
    const ui = new NexusUi(ctx);
    ui.sessionStream.seed(
      "harbor",
      [
        {
          id: "stale-replay",
          messageId: "stale-replay",
          role: "operator",
          when: 1,
          text: "historical replay",
        },
      ],
      false,
    );

    const bootstrap = ui.bootstrapSession("harbor");
    await vi.waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
      ).toHaveLength(1),
    );
    ui.sessionStream.apply({
      session: "harbor",
      op: "upsert",
      row: {
        id: "live-tool",
        messageId: "live-tool",
        role: "agent",
        when: 3,
        text: "",
        tool: {
          id: "live-tool",
          name: "shell",
          status: "running",
          args: "{}",
          result: "",
        },
      },
      sourceEventId: "live-event",
      sourceSeq: "3",
    });
    resolvePact({
      total: 1,
      events: [
        {
          id: "canonical",
          messageId: "canonical",
          role: "agent",
          when: 2,
          text: "canonical latest row",
        },
      ],
      has_before: false,
      has_after: false,
      cursors: {
        before: { row_id: "canonical", seq: 2 },
        after: { row_id: "canonical", seq: 2 },
      },
      head: { root_id: "root-latest", revision: 2 },
    });
    await bootstrap;

    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "canonical latest row",
      "",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor")).toMatchObject({
      pactRootId: "root-latest",
      hasBefore: false,
    });
    expect(ui.sessionStream.getSnapshot("harbor").rows.has("stale-replay")).toBe(
      false,
    );
    expect(
      ui.sessionStream.getSnapshot("harbor").openRowIds.has("live-tool"),
    ).toBe(true);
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

    await ui.bootstrapSession("harbor");
    responses.session_transcript = {
      total: 1,
      events: [],
      has_before: false,
      has_after: false,
      cursors: {},
      head: { root_id: "root-1", revision: 1 },
    };
    await ui.bootstrapSession("harbor");
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .at(-1),
    ).toEqual([
      "session_transcript",
      {
        name: "harbor",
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
    emit("pact", { session: "harbor" });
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
    await ui.bootstrapSession("harbor");

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(4);
    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .map(([, args]) => (args as { direction?: string }).direction),
    ).toEqual(["before", "after", "after", "after"]);
    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "one",
      "two",
    ]);
  });

  it("keeps cached rows mounted while one stale tail anchor rebases to latest", async () => {
    let resolveLatest!: (value: unknown) => void;
    const latest = new Promise((resolve) => {
      resolveLatest = resolve;
    });
    const transcriptResponses: unknown[] = [
      {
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
      new Error(
        "PactInvalidInput: stale message stream anchor node:turn-1: seq 1 does not match immutable order 2",
      ),
      latest,
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.bootstrapSession("harbor");

    const refreshing = ui.bootstrapSession("harbor");
    await vi.waitFor(() =>
      expect(
        invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
      ).toHaveLength(3),
    );

    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "one",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor")).toMatchObject({
      beforeCursor: null,
      afterCursor: null,
    });

    resolveLatest({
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
    });
    await refreshing;

    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .map(([, args]) => [
          (args as { direction?: string }).direction,
          (args as { anchorRowId?: string }).anchorRowId ?? null,
        ]),
    ).toEqual([
      ["before", null],
      ["after", "turn-1"],
      ["before", null],
    ]);
    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "two",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor")).toMatchObject({
      afterCursor: { rowId: "turn-2", seq: 2 },
      pactRevision: 2,
    });
  });

  it("rebases a missing history anchor once and clears its loading state", async () => {
    const transcriptResponses: unknown[] = [
      {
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
      new Error(
        "PactNotFound: message stream anchor row not found: node:turn-2",
      ),
      {
        total: 1,
        events: [
          { id: "m3", messageId: "m3", role: "agent", when: 3, text: "three" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-3", seq: 3 },
          after: { row_id: "turn-3", seq: 3 },
        },
        head: { root_id: "root-2", revision: 1 },
      },
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.bootstrapSession("harbor");

    await ui.loadEarlierSessionPage("harbor");

    expect(
      invoke.mock.calls
        .filter(([verb]) => verb === "session_transcript")
        .map(([, args]) => (args as { direction?: string }).direction),
    ).toEqual(["before", "before", "before"]);
    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "three",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor")).toMatchObject({
      loadingBefore: false,
      pactRootId: "root-2",
      afterCursor: { rowId: "turn-3", seq: 3 },
    });
  });

  it("does not apply an older in-flight history page after a tail rebase", async () => {
    let resolveOlder!: (value: unknown) => void;
    const older = new Promise((resolve) => {
      resolveOlder = resolve;
    });
    const transcriptResponses: unknown[] = [
      {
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
      older,
      new Error(
        "PactInvalidInput: stale message stream anchor node:turn-2: seq 2 does not match immutable order 3",
      ),
      {
        events: [
          { id: "new", messageId: "new", role: "agent", when: 3, text: "new" },
        ],
        has_before: false,
        has_after: false,
        cursors: {
          before: { row_id: "turn-3", seq: 3 },
          after: { row_id: "turn-3", seq: 3 },
        },
        head: { root_id: "root-2", revision: 1 },
      },
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.bootstrapSession("harbor");

    const oldHistory = ui.loadEarlierSessionPage("harbor");
    await ui.bootstrapSession("harbor");
    resolveOlder({
      events: [
        { id: "old", messageId: "old", role: "agent", when: 1, text: "old" },
      ],
      has_before: false,
      has_after: true,
      cursors: {
        before: { row_id: "turn-1", seq: 1 },
        after: { row_id: "turn-1", seq: 1 },
      },
      head: { root_id: "root-1", revision: 2 },
    });
    await oldHistory;

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(4);
    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "new",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor")).toMatchObject({
      pactRootId: "root-2",
      afterCursor: { rowId: "turn-3", seq: 3 },
    });
  });

  it("keeps verified Nexus rows when the stale-anchor replacement page fails", async () => {
    const transcriptResponses: unknown[] = [
      {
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
      new Error("PactNotFound: message stream anchor seq not found: 1"),
      new Error("latest PACT page unavailable"),
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: () => {
        const next = transcriptResponses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      observe_tail: { events: [], live: true },
    });
    const ui = new NexusUi(ctx);
    await ui.bootstrapSession("harbor");

    await expect(ui.bootstrapSession("harbor")).rejects.toThrow(
      "latest PACT page unavailable",
    );

    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(3);
    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "one",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor")).toMatchObject({
      beforeCursor: null,
      afterCursor: null,
    });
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
    await ui.bootstrapSession("harbor");
    responses.session_transcript = older;

    const first = ui.loadEarlierSessionPage("harbor");
    const second = ui.loadEarlierSessionPage("harbor");
    expect(first).toBe(second);
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "session_transcript"),
    ).toHaveLength(2);
    expect(invoke).toHaveBeenLastCalledWith("session_transcript", {
      name: "harbor",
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

    expect(ui.sessionConversationRows("harbor").map((row) => row.body)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(ui.sessionStream.getSnapshot("harbor").hasBefore).toBe(false);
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
    await ui.bootstrapSession("harbor");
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

    await expect(ui.loadEarlierSessionPage("harbor")).rejects.toThrow(
      /before cursor did not advance/,
    );
    await ui.loadEarlierSessionPage("harbor");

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

    await ui.send("session", "harbor", "carry on");

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
      message: "carry on",
      clientMessageId: expect.stringMatching(/^lens:nexus:hugo:/),
    });
  });

  it("preserves a caller-provided optimistic message id on the prompt envelope", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      prompt: {
        commandId: "cmd-1",
        clientMessageId: "lens:nexus:harbor:pending-1",
        sessionId: "s_harbor",
        state: "queued",
        revision: 1,
        seq: 7,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.send("session", "harbor", "carry on", {
      clientMessageId: "lens:nexus:harbor:pending-1",
    });

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
      message: "carry on",
      clientMessageId: "lens:nexus:harbor:pending-1",
    });
    expect(ui.queueProjection("harbor").messages).toEqual([
      expect.objectContaining({
        commandId: "cmd-1",
        clientMessageId: "lens:nexus:harbor:pending-1",
        state: "queued",
        content: "carry on",
      }),
    ]);
  });

  it("sends one configured prompt with the exact frozen selection and leaves active unproven", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      prompt: {
        commandId: "cmd-configured-1",
        clientMessageId: "client-configured-1",
        sessionId: "s_harbor",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");
    ui.setDesiredSessionModel("harbor", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    const frozen = ui.freezeSessionModelPrompt("harbor", {
      clientMessageId: "client-configured-1",
      text: "configured once",
    });
    expect(frozen).not.toBeNull();

    await ui.send("session", "harbor", "configured once", {
      clientMessageId: "client-configured-1",
      modelPrompt: frozen!,
    });

    expect(invoke).toHaveBeenCalledWith("prompt", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
      message: "configured once",
      clientMessageId: "client-configured-1",
      modelSelection: {
        catalogRevision: "catalog-1",
        modelId: "model-1",
        expectedSessionId: "s_harbor",
        expectedRuntimeId: "runtime-harbor",
        expectedAdapterGeneration: "adapter-1",
      },
    });
    expect(ui.sessionModelSnapshot("harbor").reportedActive).toBeNull();
  });

  it("correlates same-text configured prompts to the selection frozen for each client id", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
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
        return {
          commandId: `cmd-${promptCalls.length}`,
          clientMessageId: prompt.clientMessageId,
          sessionId: "s_harbor",
          state: "queued",
          revision: promptCalls.length,
          seq: promptCalls.length,
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");

    ui.setDesiredSessionModel("harbor", {
      catalogRevision: "catalog-1",
      modelId: "model-one",
    });
    const first = ui.freezeSessionModelPrompt("harbor", {
      clientMessageId: "client-one",
      text: "same text",
    });
    await ui.send("session", "harbor", "same text", {
      clientMessageId: "client-one",
      modelPrompt: first!,
    });

    ui.setDesiredSessionModel("harbor", {
      catalogRevision: "catalog-1",
      modelId: "model-two",
    });
    const second = ui.freezeSessionModelPrompt("harbor", {
      clientMessageId: "client-two",
      text: "same text",
    });
    await ui.send("session", "harbor", "same text", {
      clientMessageId: "client-two",
      modelPrompt: second!,
    });

    expect(
      promptCalls.map((call) => ({
        clientMessageId: call.clientMessageId,
        modelSelection: call.modelSelection,
      })),
    ).toEqual([
      {
        clientMessageId: "client-one",
        modelSelection: expect.objectContaining({ modelId: "model-one" }),
      },
      {
        clientMessageId: "client-two",
        modelSelection: expect.objectContaining({ modelId: "model-two" }),
      },
    ]);
    expect(ui.sessionModelSnapshot("harbor").reportedActive).toBeNull();
  });

  it("rejects a configured prompt after catalog drift without invoking prompt", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");
    ui.setDesiredSessionModel("harbor", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    const frozen = ui.freezeSessionModelPrompt("harbor", {
      clientMessageId: "client-stale",
      text: "stale configured",
    });
    ui.sessionModels.replaceCatalog(
      { gateway: "http://g", agentId: "a_harbor", sessionId: "s_harbor" },
      {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-2",
        catalogRevision: "catalog-2",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    );

    await expect(
      ui.send("session", "harbor", "stale configured", {
        clientMessageId: "client-stale",
        modelPrompt: frozen!,
      }),
    ).rejects.toThrow(/no longer matches the exact bound session catalog/);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toEqual([]);
  });

  it("rolls back retry correlation after an immediate queue rejection", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      prompt: new Error("queue rejected"),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");
    ui.setDesiredSessionModel("harbor", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    ui.freezeSessionModelPrompt("harbor", {
      clientMessageId: "client-failed",
      text: "retry exactly",
    });
    ui.sessionModels.acceptReceipt(
      { gateway: "http://g", agentId: "a_harbor", sessionId: "s_harbor" },
      {
        commandKind: "harness.prompt",
        commandId: "cmd-failed",
        clientId: "client-failed",
        sessionId: "s_harbor",
        state: "failed",
        revision: 2,
        seq: 2,
        callerId: "s_operator",
        callerKind: "human",
        callerName: "Operator",
        callerSessionId: "s_operator",
        error: { code: -32001, message: "apply failed" },
      },
    );
    const retryDraft = ui.sessionModelSnapshot("harbor").retryDraft;
    const frozen = ui.freezeSessionModelRetry("harbor", "client-rejected");

    await expect(
      ui.send("session", "harbor", "retry exactly", {
        clientMessageId: "client-rejected",
        modelPrompt: frozen!,
      }),
    ).rejects.toThrow("queue rejected");
    expect(ui.sessionModelSnapshot("harbor").retryDraft).toBe(retryDraft);
    expect(
      ui.freezeSessionModelRetry("harbor", "client-rejected"),
    ).not.toBeNull();
  });

  it.each([
    {
      label: "missing session and client ids",
      receipt: {
        commandId: "cmd-missing-binding",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    },
    {
      label: "foreign session id",
      receipt: {
        commandId: "cmd-foreign-session",
        clientMessageId: "client-bound",
        sessionId: "s_foreign",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    },
    {
      label: "foreign client id",
      receipt: {
        commandId: "cmd-foreign-client",
        clientMessageId: "client-foreign",
        sessionId: "s_harbor",
        state: "queued",
        revision: 1,
        seq: 1,
      },
    },
  ])("rejects a configured queue receipt with $label", async ({ receipt }) => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      prompt: receipt,
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");
    ui.setDesiredSessionModel("harbor", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    const frozen = ui.freezeSessionModelPrompt("harbor", {
      clientMessageId: "client-bound",
      text: "bound configured",
    });

    await expect(
      ui.send("session", "harbor", "bound configured", {
        clientMessageId: "client-bound",
        modelPrompt: frozen!,
      }),
    ).rejects.toThrow(/not durably accepted by the target queue/);
    expect(ui.queueProjection("harbor").messages).toEqual([]);
  });

  it("stores only an exact target-returned model catalog under the gateway binding", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.refreshSessionModelCatalog("harbor");

    expect(invoke).toHaveBeenCalledWith("models", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
    });
    expect(ui.sessionModelSnapshot("harbor").catalog).toEqual(
      expect.objectContaining({
        agentId: "a_harbor",
        sessionId: "s_harbor",
        catalogRevision: "catalog-1",
      }),
    );
  });

  it("fails closed on duplicate display names and binds only an explicitly selected member row", async () => {
    const lanes = [
      {
        agentId: "a_one",
        name: "duplicate",
        sessionId: "s_one",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_two",
        name: "duplicate",
        sessionId: "s_two",
        agent: "claude",
        presence: "online",
      },
    ];
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [{ id: `model:${request.sessionId}`, displayName: "Model" }],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await expect(ui.refreshSessionModelCatalog("duplicate")).rejects.toThrow(
      /stable agent id.*runtime session id/i,
    );
    expect(invoke.mock.calls.filter(([verb]) => verb === "models")).toEqual([]);

    const selected = { agentId: "a_two", sessionId: "s_two" };
    await ui.refreshSessionModelCatalog("duplicate", selected);
    expect(
      ui.sessionModelSnapshot("duplicate", selected).catalog,
    ).toMatchObject({
      agentId: "a_two",
      sessionId: "s_two",
      catalogRevision: "catalog:s_two",
    });
    expect(invoke).toHaveBeenCalledWith("models", {
      name: "duplicate",
      agentId: "a_two",
      sessionId: "s_two",
    });
  });

  it("keeps one stable agent's two runtime-session model lanes distinct", async () => {
    const lanes = [
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_old",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_new",
        agent: "codex",
        presence: "online",
      },
    ];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [
            {
              id: `model:${request.sessionId}`,
              displayName: `Model ${request.sessionId}`,
            },
          ],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const oldLane = { agentId: "a_shared", sessionId: "s_old" };
    const newLane = { agentId: "a_shared", sessionId: "s_new" };

    await ui.refreshSessionModelCatalog("worker", oldLane);
    await ui.refreshSessionModelCatalog("worker", newLane);

    expect(
      ui.sessionModelSnapshot("worker", oldLane).catalog?.catalogRevision,
    ).toBe("catalog:s_old");
    expect(
      ui.sessionModelSnapshot("worker", newLane).catalog?.catalogRevision,
    ).toBe("catalog:s_new");
    expect(
      ui.setDesiredSessionModel(
        "worker",
        {
          catalogRevision: "catalog:s_old",
          modelId: "model:s_old",
        },
        oldLane,
      ),
    ).toBe(true);
    expect(
      ui.setDesiredSessionModel(
        "worker",
        {
          catalogRevision: "catalog:s_new",
          modelId: "model:s_new",
        },
        newLane,
      ),
    ).toBe(true);
    expect(ui.sessionModelSnapshot("worker", oldLane).desired?.modelId).toBe(
      "model:s_old",
    );
    expect(ui.sessionModelSnapshot("worker", newLane).desired?.modelId).toBe(
      "model:s_new",
    );
  });

  it("settles a terminal receipt only into its exact runtime-session lane", async () => {
    const lanes = [
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_old",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_new",
        agent: "codex",
        presence: "online",
      },
    ];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [
            {
              id: `model:${request.sessionId}`,
              displayName: `Model ${request.sessionId}`,
            },
          ],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const oldLane = { agentId: "a_shared", sessionId: "s_old" };
    const newLane = { agentId: "a_shared", sessionId: "s_new" };
    await ui.refreshSessionModelCatalog("worker", oldLane);
    await ui.refreshSessionModelCatalog("worker", newLane);
    ui.setDesiredSessionModel(
      "worker",
      {
        catalogRevision: "catalog:s_old",
        modelId: "model:s_old",
      },
      oldLane,
    );
    ui.setDesiredSessionModel(
      "worker",
      {
        catalogRevision: "catalog:s_new",
        modelId: "model:s_new",
      },
      newLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-old", text: "same text" },
      oldLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-new", text: "same text" },
      newLane,
    );
    ui.sessionStream.bindRuntimeSession("worker", "s_old");

    ui.sessionStream.apply({
      session: "worker",
      runtimeSessionId: "s_old",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-old",
      clientId: "client-old",
      sessionId: "s_old",
      state: "completed",
      revision: 2,
      seq: 2,
      callerId: "s_operator",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_operator",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog:s_old",
          modelId: "model:s_old",
          runtimeId: "runtime:s_old",
          adapterGeneration: "adapter:s_old",
          nativeAckId: "native-old",
        },
      },
    });

    expect(
      ui.sessionModelSnapshot("worker", oldLane).reportedActive?.nativeAckId,
    ).toBe("native-old");
    expect(
      ui.sessionModelSnapshot("worker", newLane).reportedActive,
    ).toBeNull();
  });

  it("keeps two mounted exact-session panes live and settles out-of-order receipts independently", async () => {
    const lanes = [
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_old",
        agent: "codex",
        presence: "online",
      },
      {
        agentId: "a_shared",
        name: "worker",
        sessionId: "s_new",
        agent: "codex",
        presence: "online",
      },
    ];
    const { ctx, emit } = fakeCtx({
      ...CONNECTED,
      members: { members: lanes },
      models: (args: unknown) => {
        const request = args as { agentId: string; sessionId: string };
        return {
          agentId: request.agentId,
          sessionId: request.sessionId,
          runtimeId: `runtime:${request.sessionId}`,
          adapterGeneration: `adapter:${request.sessionId}`,
          catalogRevision: `catalog:${request.sessionId}`,
          availability: "selectable",
          models: [
            {
              id: `model:${request.sessionId}`,
              displayName: `Model ${request.sessionId}`,
            },
          ],
        };
      },
      queue_snapshot: (args: unknown) => {
        const sessionId = (args as { sessionId?: string }).sessionId;
        return {
          target: "worker",
          sessionId,
          turnActive: false,
          steerCapability: "native_steer",
          seq: 1,
          revision: 1,
          commands: [
            {
              commandId: `queued:${sessionId}`,
              clientMessageId: `queued:${sessionId}`,
              sessionId,
              text: `queued for ${sessionId}`,
              state: "queued",
              createdAt: 1,
              revision: 1,
              seq: 1,
            },
          ],
        };
      },
      observe_tail: (args: unknown) => {
        const sessionId = (args as { sessionId?: string }).sessionId;
        return {
          events: [
            {
              id: `live:${sessionId}`,
              messageId: `live:${sessionId}`,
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
            seq: 1,
            revision: 1,
            commands: [
              {
                commandId: `queued:${sessionId}`,
                clientMessageId: `queued:${sessionId}`,
                sessionId,
                text: `queued for ${sessionId}`,
                state: "queued",
                createdAt: 1,
                revision: 1,
                seq: 1,
              },
            ],
          },
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const oldLane = { agentId: "a_shared", sessionId: "s_old" };
    const newLane = { agentId: "a_shared", sessionId: "s_new" };
    await ui.refreshSessionModelCatalog("worker", oldLane);
    await ui.refreshSessionModelCatalog("worker", newLane);
    ui.setDesiredSessionModel(
      "worker",
      { catalogRevision: "catalog:s_old", modelId: "model:s_old" },
      oldLane,
    );
    ui.setDesiredSessionModel(
      "worker",
      { catalogRevision: "catalog:s_new", modelId: "model:s_new" },
      newLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-old-mounted", text: "same text" },
      oldLane,
    );
    ui.freezeSessionModelPrompt(
      "worker",
      { clientMessageId: "client-new-mounted", text: "same text" },
      newLane,
    );

    const exactUi = ui as NexusUi & {
      retainSessionObserver(
        target: string,
        sessionId: string,
        authority: { agentId: string; sessionId: string },
      ): () => void;
      bootstrapSession(
        target: string,
        sessionId: string,
        verifyRuntime: boolean,
        authority: { agentId: string; sessionId: string },
      ): Promise<void>;
    };
    const releaseOld = exactUi.retainSessionObserver(
      "worker",
      "s_old",
      oldLane,
    );
    const releaseNew = exactUi.retainSessionObserver(
      "worker",
      "s_new",
      newLane,
    );
    await exactUi.bootstrapSession("worker", "s_old", true, oldLane);
    await exactUi.bootstrapSession("worker", "s_new", true, newLane);

    expect(
      ui.sessionModelSnapshot("worker", oldLane).catalog?.catalogRevision,
    ).toBe("catalog:s_old");
    expect(
      ui.sessionModelSnapshot("worker", newLane).catalog?.catalogRevision,
    ).toBe("catalog:s_new");
    expect(ui.sessionModelSnapshot("worker", oldLane).desired?.modelId).toBe(
      "model:s_old",
    );
    expect(ui.sessionModelSnapshot("worker", newLane).desired?.modelId).toBe(
      "model:s_new",
    );
    expect(
      ui
        .sessionConversationRows("worker", "Operator", oldLane)
        .map((row) => row.body),
    ).toEqual(["live:s_old"]);
    expect(
      ui
        .sessionConversationRows("worker", "Operator", newLane)
        .map((row) => row.body),
    ).toEqual(["live:s_new"]);
    expect(
      ui
        .queueProjection("worker", oldLane)
        .messages.map((message) => message.commandId),
    ).toEqual(["queued:s_old"]);
    expect(
      ui
        .queueProjection("worker", newLane)
        .messages.map((message) => message.commandId),
    ).toEqual(["queued:s_new"]);

    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    emit(
      "session-stream",
      completedModelReceiptMutation(
        "worker",
        "s_new",
        "client-new-mounted",
        "catalog:s_new",
        "model:s_new",
        "native-new-mounted",
      ),
    );
    emit(
      "session-stream",
      completedModelReceiptMutation(
        "worker",
        "s_old",
        "client-old-mounted",
        "catalog:s_old",
        "model:s_old",
        "native-old-mounted",
      ),
    );

    await vi.waitFor(() => {
      expect(
        ui.sessionModelSnapshot("worker", newLane).reportedActive?.nativeAckId,
      ).toBe("native-new-mounted");
      expect(
        ui.sessionModelSnapshot("worker", oldLane).reportedActive?.nativeAckId,
      ).toBe("native-old-mounted");
    });
    vi.unstubAllGlobals();
    releaseOld();
    releaseNew();
  });

  it("invalidates exact-lane model authority across a connected Gateway switch", async () => {
    let gatewayUrl = "http://gateway-a";
    const lane = { agentId: "a_harbor", sessionId: "s_harbor" };
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: () => ({
        ...CONNECTED.status,
        gatewayUrl,
      }),
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor", lane);
    ui.setDesiredSessionModel(
      "harbor",
      { catalogRevision: "catalog-1", modelId: "model-1" },
      lane,
    );
    const frozen = ui.freezeSessionModelPrompt(
      "harbor",
      { clientMessageId: "client-old-gateway", text: "must not cross" },
      lane,
    );

    gatewayUrl = "http://gateway-b";
    await ui.store.refresh();

    expect(ui.sessionModelSnapshot("harbor", lane)).toMatchObject({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: null,
    });
    await expect(
      ui.send("session", "harbor", "must not cross", {
        clientMessageId: "client-old-gateway",
        modelPrompt: frozen!,
        sessionAuthority: lane,
      }),
    ).rejects.toThrow(/exact bound session catalog/);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toEqual([]);
  });

  it("does not let delayed old-Gateway cleanup discard the new exact model binding", async () => {
    let gatewayUrl = "http://gateway-a";
    const lane = { agentId: "a_harbor", sessionId: "s_harbor" };
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      status: () => ({
        ...CONNECTED.status,
        gatewayUrl,
      }),
      observe_stop: { ok: true },
      models: () => ({
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: gatewayUrl.endsWith("-a") ? "runtime-a" : "runtime-b",
        adapterGeneration: gatewayUrl.endsWith("-a")
          ? "adapter-a"
          : "adapter-b",
        catalogRevision: gatewayUrl.endsWith("-a") ? "catalog-a" : "catalog-b",
        availability: "selectable",
        models: [
          {
            id: gatewayUrl.endsWith("-a") ? "model-a" : "model-b",
            displayName: gatewayUrl.endsWith("-a") ? "Model A" : "Model B",
          },
        ],
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const releaseOld = ui.retainSessionObserver("harbor", "s_harbor", lane);
    await ui.refreshSessionModelCatalog("harbor", lane);

    gatewayUrl = "http://gateway-b";
    await ui.store.refresh();
    const releaseNew = ui.retainSessionObserver("harbor", "s_harbor", lane);
    await ui.refreshSessionModelCatalog("harbor", lane);
    ui.setDesiredSessionModel(
      "harbor",
      { catalogRevision: "catalog-b", modelId: "model-b" },
      lane,
    );
    const frozen = ui.freezeSessionModelPrompt(
      "harbor",
      { clientMessageId: "client-b", text: "stay on gateway b" },
      lane,
    );
    expect(frozen).not.toBeNull();

    releaseOld();
    await Promise.resolve();
    await Promise.resolve();

    expect(ui.sessionModelSnapshot("harbor", lane)).toMatchObject({
      catalog: { catalogRevision: "catalog-b" },
      desired: { catalogRevision: "catalog-b", modelId: "model-b" },
    });
    expect(
      ui.sessionModels.isFrozenPromptPending(
        {
          gateway: "http://gateway-b",
          agentId: "a_harbor",
          sessionId: "s_harbor",
        },
        frozen!,
      ),
    ).toBe(true);
    expect(invoke).toHaveBeenCalledWith("observe_stop", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
      gateway: "http://gateway-a",
    });
    expect(
      invoke.mock.calls.filter(([verb]) => verb === "observe_stop"),
    ).toHaveLength(1);

    releaseNew();
    await Promise.resolve();
  });

  it("does not let an older catalog response overwrite a newer response", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    const older = ui.refreshSessionModelCatalog("harbor");
    const newer = ui.refreshSessionModelCatalog("harbor");
    resolvers[1]({
      agentId: "a_harbor",
      sessionId: "s_harbor",
      runtimeId: "runtime-harbor",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-newer",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await newer;
    resolvers[0]({
      agentId: "a_harbor",
      sessionId: "s_harbor",
      runtimeId: "runtime-harbor",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-older",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await older;

    expect(ui.sessionModelSnapshot("harbor").catalog?.catalogRevision).toBe(
      "catalog-newer",
    );
  });

  it("orders catalog responses by canonical binding across display aliases", async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    vi.spyOn(ui, "memberForAgent").mockImplementation((name) => ({
      ...CONNECTED.members.members[0],
      name,
    }));

    const older = ui.refreshSessionModelCatalog("harbor");
    const newer = ui.refreshSessionModelCatalog("apollo");
    resolvers[1]({
      agentId: "a_harbor",
      sessionId: "s_harbor",
      runtimeId: "runtime-harbor",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-newer",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await newer;
    resolvers[0]({
      agentId: "a_harbor",
      sessionId: "s_harbor",
      runtimeId: "runtime-harbor",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-older",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await older;

    expect(ui.sessionModelSnapshot("apollo").catalog?.catalogRevision).toBe(
      "catalog-newer",
    );
  });

  it("preserves canonical model state across a display-name rename", async () => {
    let renamed = false;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      members: () => ({
        members: [
          {
            ...CONNECTED.members.members[0],
            name: renamed ? "apollo" : "harbor",
          },
        ],
      }),
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");

    renamed = true;
    await ui.store.refresh();

    expect(ui.sessionModelSnapshot("apollo").catalog?.catalogRevision).toBe(
      "catalog-1",
    );
  });

  it("invalidates and does not resurrect model state after disconnect", async () => {
    let connected = true;
    let resolveCatalog: ((value: unknown) => void) | null = null;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      status: () =>
        connected
          ? CONNECTED.status
          : {
              configured: true,
              connected: false,
              gatewayUrl: "http://g",
              error: "unreachable",
            },
      models: () =>
        new Promise((resolve) => {
          resolveCatalog = resolve;
        }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    const pending = ui.refreshSessionModelCatalog("harbor");

    connected = false;
    await ui.store.refresh();
    resolveCatalog!({
      agentId: "a_harbor",
      sessionId: "s_harbor",
      runtimeId: "runtime-harbor",
      adapterGeneration: "adapter-1",
      catalogRevision: "catalog-stale",
      availability: "selectable",
      models: [{ id: "model-1", displayName: "Model 1" }],
    });
    await pending;

    expect(ui.sessionModelSnapshot("harbor")).toMatchObject({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: null,
    });
  });

  it("invalidates model state when the same stable agent rebinds sessions", async () => {
    let queueSessionId = "s_harbor";
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
      queue_snapshot: () => ({
        target: "harbor",
        sessionId: queueSessionId,
        turnActive: false,
        steerCapability: "none",
        seq: 0,
        revision: 0,
        commands: [],
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("harbor", "s_harbor");
    await ui.refreshSessionModelCatalog("harbor");
    expect(ui.sessionModelSnapshot("harbor").catalog).not.toBeNull();

    queueSessionId = "s_rebound";
    await ui.refreshQueueProjection("harbor");

    expect(ui.sessionModelSnapshot("harbor")).toMatchObject({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: null,
    });
  });

  it("feeds only a completed exact-session prompt receipt into reported active", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("harbor", "s_harbor");
    await ui.refreshSessionModelCatalog("harbor");
    ui.setDesiredSessionModel("harbor", {
      catalogRevision: "catalog-1",
      modelId: "model-1",
    });
    ui.freezeSessionModelPrompt("harbor", {
      clientMessageId: "client-1",
      text: "configured",
    });

    ui.sessionStream.apply({
      session: "harbor",
      runtimeSessionId: "s_harbor",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_harbor",
      state: "completed",
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "model-1",
          runtimeId: "runtime-harbor",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-1",
        },
      },
    });

    expect(ui.sessionModelSnapshot("harbor").reportedActive).toEqual({
      catalogRevision: "catalog-1",
      modelId: "model-1",
      runtimeId: "runtime-harbor",
      adapterGeneration: "adapter-1",
      nativeAckId: "native-1",
    });
  });

  it("does not recreate a released binding from a late terminal receipt", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      observe_stop: { ok: true },
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("harbor", "s_harbor");
    await ui.refreshSessionModelCatalog("harbor");
    const release = ui.retainSessionObserver("harbor", "s_harbor");
    release();
    await Promise.resolve();
    await Promise.resolve();
    const replaceBinding = vi.spyOn(ui.sessionModels, "replaceBinding");

    ui.sessionStream.apply({
      session: "harbor",
      runtimeSessionId: "s_harbor",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-late",
      clientId: "client-late",
      sessionId: "s_harbor",
      state: "completed",
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: { delivered: true },
    });

    expect(replaceBinding).not.toHaveBeenCalled();
    expect(
      ui.sessionModels.getSnapshot({
        gateway: "http://g",
        agentId: "a_harbor",
        sessionId: "s_harbor",
      }).catalog,
    ).toBeNull();
    expect(
      (
        ui as unknown as {
          sessionModelCatalogRequests: Map<string, number>;
        }
      ).sessionModelCatalogRequests.size,
    ).toBe(0);
  });

  it("does not let a stale stream receipt replace the current model binding", async () => {
    const { ctx } = fakeCtx({
      ...CONNECTED,
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");
    ui.sessionStream.bindRuntimeSession("harbor", "s_stale");

    ui.sessionStream.apply({
      session: "harbor",
      runtimeSessionId: "s_stale",
      op: "command_receipt",
      commandKind: "harness.prompt",
      commandId: "cmd-stale",
      clientId: "client-stale",
      sessionId: "s_stale",
      state: "completed",
      revision: 2,
      seq: 3,
      callerId: "s_human",
      callerKind: "local.human",
      callerName: "Operator",
      callerSessionId: "s_human",
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "model-1",
          runtimeId: "runtime-harbor",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-stale",
        },
      },
    });

    expect(ui.sessionModelSnapshot("harbor").catalog).toEqual(
      expect.objectContaining({
        sessionId: "s_harbor",
        catalogRevision: "catalog-1",
      }),
    );
    expect(ui.sessionModelSnapshot("harbor").reportedActive).toBeNull();
  });

  it("rebinds observation by runtime session and clears the previous queue projection", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: {
        events: [],
        total: 0,
        has_before: false,
        has_after: false,
        head: { root_id: "root-current", revision: 1 },
      },
      observe_tail: (args: unknown) => ({
        events: [],
        live: true,
        queue: {
          target: "harbor",
          sessionId: (args as { sessionId?: string }).sessionId,
          turnActive: false,
          steerCapability: "native_steer",
          seq: 0,
          revision: 0,
          commands: [],
        },
      }),
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("harbor", "s_previous");
    ui.sessionStream.apply({
      session: "harbor",
      runtimeSessionId: "s_previous",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "stale-command",
          sessionId: "s_previous",
          text: "stale",
          state: "queued",
          createdAt: 1,
          revision: 8,
          sequence: 8,
        },
      ],
      queueRevision: 8,
      queueSequence: 8,
    });

    await ui.bootstrapSession("harbor", "s_current");

    expect(invoke).toHaveBeenCalledWith("observe_tail", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_current",
    });
    expect(ui.sessionStream.getSnapshot("harbor").runtimeSessionId).toBe(
      "s_current",
    );
    expect(ui.queueProjection("harbor").messages).toEqual([]);
  });

  it("uses the daemon queue snapshot to correct a stale roster session on mount", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      session_transcript: { events: [], total: 0 },
      observe_tail: { events: [], live: true },
      queue_snapshot: {
        target: "harbor",
        sessionId: "s_current",
        turnActive: false,
        steerCapability: "native_steer",
        seq: 4,
        revision: 4,
        commands: [],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();

    await ui.bootstrapSession("harbor", "s_stale_roster");

    expect(ui.sessionStream.getSnapshot("harbor").runtimeSessionId).toBe(
      "s_current",
    );
    expect(invoke).toHaveBeenCalledWith("observe_tail", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_current",
    });
  });

  it("reconciles a stale active-turn steer rejection without converting it to a prompt", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      steer: () => {
        throw new Error("nexus.steer: no active turn to steer");
      },
      queue_snapshot: {
        target: "harbor",
        sessionId: "s_harbor",
        turnActive: false,
        steerCapability: "native_steer",
        seq: 9,
        revision: 9,
        commands: [],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("harbor", "s_harbor");
    ui.sessionStream.apply({
      session: "harbor",
      runtimeSessionId: "s_harbor",
      op: "lane_state",
      turnActive: true,
      redirectMode: "native_steer",
      queueRevision: 8,
      queueSequence: 8,
    });

    await expect(
      ui.steerSession("harbor", "follow the corrected direction", "client-1"),
    ).rejects.toThrow("no active turn to steer");

    expect(invoke).toHaveBeenCalledWith("queue_snapshot", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
    });
    expect(ui.sessionStream.getSnapshot("harbor").turnActive).toBe(false);
    expect(invoke.mock.calls.filter(([verb]) => verb === "prompt")).toEqual([]);
  });

  it("stops a session observer only after its final mounted consumer releases it", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      observe_stop: { ok: true },
      models: {
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable",
        models: [{ id: "model-1", displayName: "Model 1" }],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    await ui.refreshSessionModelCatalog("harbor");
    const releaseMain = ui.retainSessionObserver("harbor", "s_harbor");
    const releaseSide = ui.retainSessionObserver("harbor", "s_harbor");

    releaseMain();
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalledWith("observe_stop", expect.anything());

    releaseSide();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith("observe_stop", {
      name: "harbor",
      sessionId: "s_harbor",
      gateway: "http://g",
    });
    expect(ui.sessionModelSnapshot("harbor").catalog).toBeNull();
  });

  it("reconciles an already-settled cancel conflict from the authoritative queue", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      queue_mutate: () => {
        throw new Error("one or more commands are no longer queued");
      },
      queue_snapshot: {
        target: "harbor",
        sessionId: "s_harbor",
        turnActive: false,
        steerCapability: "native_steer",
        seq: 12,
        revision: 12,
        commands: [],
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("harbor", "s_harbor");
    ui.sessionStream.apply({
      session: "harbor",
      runtimeSessionId: "s_harbor",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "stale-command",
          sessionId: "s_harbor",
          text: "already settled",
          state: "queued",
          createdAt: 1,
          revision: 7,
          sequence: 7,
        },
      ],
      queueRevision: 7,
      queueSequence: 7,
    });

    await expect(
      ui.mutateQueue("harbor", "cancel", {
        commandId: "stale-command",
        expectedRevision: 7,
      }),
    ).resolves.toBeUndefined();

    expect(invoke).toHaveBeenCalledWith("queue_snapshot", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
    });
    expect(ui.queueProjection("harbor").messages).toEqual([]);
  });

  it("reconciles a claim that wins the refreshed cancel retry", async () => {
    let snapshotReads = 0;
    const { ctx } = fakeCtx({
      ...CONNECTED,
      queue_mutate: () => {
        throw new Error(
          "command revision changed or command is no longer queued",
        );
      },
      queue_snapshot: () => {
        snapshotReads += 1;
        const claimed = snapshotReads > 1;
        return {
          target: "harbor",
          sessionId: "s_harbor",
          turnActive: claimed,
          steerCapability: "native_steer",
          seq: claimed ? 9 : 8,
          revision: claimed ? 9 : 8,
          commands: [
            {
              commandId: "racing-command",
              sessionId: "s_harbor",
              text: "claim wins",
              state: claimed ? "claimed" : "queued",
              createdAt: 1,
              revision: claimed ? 9 : 8,
              seq: claimed ? 9 : 8,
            },
          ],
        };
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.bindRuntimeSession("harbor", "s_harbor");
    ui.sessionStream.apply({
      session: "harbor",
      runtimeSessionId: "s_harbor",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "racing-command",
          sessionId: "s_harbor",
          text: "claim wins",
          state: "queued",
          createdAt: 1,
          revision: 7,
          sequence: 7,
        },
      ],
      queueRevision: 7,
      queueSequence: 7,
    });

    await expect(
      ui.mutateQueue("harbor", "cancel", {
        commandId: "racing-command",
        expectedRevision: 7,
      }),
    ).resolves.toBeUndefined();

    expect(snapshotReads).toBe(2);
    expect(ui.queueProjection("harbor").messages[0]).toMatchObject({
      commandId: "racing-command",
      state: "claimed",
      revision: 9,
    });
  });

  it("reconciles a successful redirect receipt before another queue action", async () => {
    const { ctx, invoke } = fakeCtx({
      ...CONNECTED,
      queue_mutate: {
        clientMutationId: "mutation-1",
        commandId: "cmd-1",
        sessionId: "s_harbor",
        state: "queued",
        steerCapability: "native_steer",
        revision: 2,
        seq: 2,
      },
    });
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    ui.sessionStream.apply({
      session: "harbor",
      op: "queue_snapshot",
      commands: [
        {
          commandId: "cmd-1",
          clientMessageId: "client-1",
          sessionId: "s_harbor",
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

    await ui.mutateQueue("harbor", "redirect_now", {
      commandId: "cmd-1",
      expectedRevision: 1,
    });

    expect(invoke).toHaveBeenCalledWith(
      "queue_mutate",
      expect.objectContaining({
        name: "harbor",
        agentId: "a_harbor",
        action: "redirect_now",
        commandId: "cmd-1",
        expectedRevision: 1,
      }),
    );
    expect(ui.queueProjection("harbor").messages[0]).toMatchObject({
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

  it("opens an exact session surface with stable lane identity in its durable params", () => {
    const { ctx } = fakeCtx({});
    const ui = new NexusUi(ctx);

    ui.openConversation("session", "duplicate", {
      agentId: "a_two",
      sessionId: "s_two",
    });

    const params = {
      mode: "session" as const,
      target: "duplicate",
      agentId: "a_two",
      sessionId: "s_two",
    };
    expect(ctx.nav.openSurface).toHaveBeenCalledWith(
      "nexus-conversation",
      params,
      { title: "duplicate" },
      nexusPaneContextFromParams(params),
    );
    expect(ui.activeLane()).toEqual(params);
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
    ui.ensureCommandCatalog("harbor");
    await vi.waitFor(() => {
      expect(ui.commandCatalogFor("harbor")).not.toBeNull();
    });

    await ui.send("session", "harbor", "/model opus-4-8");

    expect(invoke).toHaveBeenCalledWith("command", {
      name: "harbor",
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

    await ui.send("session", "harbor", "/model opus-4-8");

    expect(invoke).toHaveBeenCalledWith(
      "prompt",
      expect.objectContaining({
        name: "harbor",
        message: "/model opus-4-8",
      }),
    );
    const commandCalls = invoke.mock.calls.filter(
      ([verb]) => verb === "command",
    );
    expect(commandCalls).toHaveLength(0);
    // Discovery WAS fired (fire-and-forget) even though routing stayed input.
    expect(invoke).toHaveBeenCalledWith("commands", {
      name: "harbor",
      agentId: "a_harbor",
      sessionId: "s_harbor",
    });
  });
});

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
    });
    const ui = new NexusUi(ctx);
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
    });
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

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const GATEWAY = "http://127.0.0.1:4100";
const LANE = { agentId: "a_pa", sessionId: "s_pa" };
const instances: NexusUi[] = [];

afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
});

function savedHookRow(
  revision: number,
  kind: string,
  data: Record<string, unknown>,
  when = revision * 1000,
) {
  const id = `saved-${revision}`;
  return {
    id,
    role: kind === "user_input" ? "operator" : kind === "tool_call" ? "tool" : "agent",
    when,
    text: typeof data.text === "string" ? data.text : "",
    ...(kind === "tool_call"
      ? {
          tool: {
            id: String(data.id ?? id),
            name: String(data.tool ?? "Bash"),
            status: String(data.status ?? "done"),
            args: typeof data.input === "string" ? data.input : "",
            result: typeof data.content === "string" ? data.content : "",
          },
        }
      : {}),
    evidence: {
      source: "gateway" as const,
      binding: {
        gateway: GATEWAY,
        agentId: LANE.agentId,
        sessionId: LANE.sessionId,
      },
      nativeVersion: {
        fileIdentity: "root-pa",
        revision,
      },
      entry: {
        root_id: "root-pa",
        revision,
        record: {
          schema: "nexus.recording.hook.v1",
          payload: {
            event: {
              document: { kind, data },
            },
          },
        },
      },
    },
  };
}

function makeTranscriptPage(events: ReturnType<typeof savedHookRow>[]) {
  const last = events.at(-1);
  return {
    events,
    head: {
      root_id: "root-pa",
      revision: last?.evidence.entry.revision ?? 1,
    },
    cursors: last ? { after: { row_id: last.id } } : {},
    has_before: false,
    has_after: false,
    recording_warning: null,
  };
}

function setup() {
  vi.useFakeTimers();
  let transcript: unknown = makeTranscriptPage([]);
  let tail: unknown = { events: [], turnActive: false, live: true, activityLive: true };
  const listeners = new Map<string, (payload: unknown) => void>();
  const invoke = vi.fn(async (verb: string): Promise<unknown> => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl: GATEWAY,
        recordingMode: "gateway",
      };
    }
    if (verb === "members") {
      return {
        members: [{ name: "PA", ...LANE, agent: "claude", presence: "online" }],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") {
      return { sessionId: LANE.sessionId, commands: [], sourceGeneration: "gen-1" };
    }
    if (verb === "observe_tail") return tail;
    if (verb === "session_transcript") return transcript;
    if (verb === "native_submissions") return { sessionId: LANE.sessionId, matched: [] };
    if (verb === "submission_recovery") {
      return { sessionId: LANE.sessionId, sourceGeneration: "gen-1", entries: [], dismissed: [] };
    }
    return {};
  });
  const ctx = {
    backend: { invoke },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => {
          listeners.delete(stream);
        };
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);

  const emit = (payload: Record<string, unknown>) => {
    listeners.get("session-stream")?.({
      session: "PA",
      gateway: GATEWAY,
      agentId: LANE.agentId,
      runtimeSessionId: LANE.sessionId,
      ...payload,
    });
  };
  const flush = async () => {
    // Flowing-text updates coalesce at 80ms; advance past that window so each step flushes.
    await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  const historyReads = () =>
    invoke.mock.calls.filter(([verb]) => verb === "session_transcript");

  return {
    ui,
    invoke,
    emit,
    flush,
    historyReads,
    setTranscript: (page: unknown) => {
      transcript = page;
    },
    setTail: (nextTail: unknown) => {
      tail = nextTail;
    },
  };
}

describe("automatic Nexus history reconciliation on live stream drift", () => {
  it("review: contiguous lane delivery with interleaved global IDs needs no history read", async () => {
    const { ui, emit, flush, historyReads } = setup();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("PA", LANE.sessionId, LANE);
    await ui.bootstrapSession("PA", LANE.sessionId, true, LANE);
    try {
      expect(historyReads()).toHaveLength(1);
      // The daemon allocates stream_events.id across sessions and the Gateway
      // filters that stream by session without renumbering. The odd IDs belong
      // to another session. This observer received every event for PA.
      for (const seq of [10, 12, 14, 16]) {
        emit({
          op: "upsert",
          sourceSeq: `boot1:${seq}`,
          row: {
            id: "live-pa-text",
            role: "agent",
            when: 2000,
            text: `contiguous lane fragment ${seq}`,
            sourceSeq: `boot1:${seq}`,
          },
        });
        await flush();
      }
      const rows = ui.sessionConversationRows("PA", "me", LANE);
      expect(rows.some(row => row.body.includes("contiguous lane fragment 16"))).toBe(true);
      expect(historyReads()).toHaveLength(1);
    } finally {
      release();
    }
  });

  it("reconciles against Nexus history when a live stream boot-prefix change skips assistant text", async () => {
    const { ui, emit, flush, historyReads, setTranscript } = setup();
    setTranscript(
      makeTranscriptPage([
        savedHookRow(1, "user_input", { text: "apply to all", clientMessageId: "cm-0" }),
      ]),
    );
    await ui.store.refresh();
    const release = ui.retainSessionObserver("PA", LANE.sessionId, LANE);
    await ui.bootstrapSession("PA", LANE.sessionId, true, LANE);
    expect(historyReads()).toHaveLength(1);

    // Live event boot1:10 arrives (tool 1 running).
    emit({
      op: "upsert",
      sourceSeq: "boot1:10",
      row: {
        id: "tool:t1",
        occurrenceId: "occ-t1",
        role: "tool",
        when: 2000,
        text: "",
        sourceSeq: "boot1:10",
        tool: { id: "t1", name: "Bash", status: "running", args: "ls", result: "" },
      },
    });
    await flush();
    expect(historyReads()).toHaveLength(1);

    // Nexus history now has tool 1 done + assistant text across a stream epoch/boot change.
    setTranscript(
      makeTranscriptPage([
        savedHookRow(1, "user_input", { text: "apply to all", clientMessageId: "cm-0" }),
        savedHookRow(2, "tool_call", { id: "t1", tool: "Bash", status: "done", input: "ls", content: "ok" }),
        savedHookRow(3, "text", { text: "I broke your criteria on three LinkedIn applications." }),
      ]),
    );

    // Next live event arrives under a new boot prefix (boot2:1) with no transcript_updated push.
    emit({
      op: "upsert",
      sourceSeq: "boot2:1",
      row: {
        id: "tool:t2",
        occurrenceId: "occ-t2",
        role: "tool",
        when: 4000,
        text: "",
        sourceSeq: "boot2:1",
        tool: { id: "t2", name: "Bash", status: "running", args: "pwd", result: "" },
      },
    });
    await flush();

    expect(historyReads().length).toBeGreaterThanOrEqual(2);
    const rows = ui.sessionConversationRows("PA", "me", LANE);
    expect(
      rows.some((row) =>
        row.body.includes("I broke your criteria on three LinkedIn applications."),
      ),
    ).toBe(true);
    release();
  });

  it("reconciles against Nexus history when live mutations arrive out of order (sourceSeq regression)", async () => {
    const { ui, emit, flush, historyReads, setTranscript } = setup();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("PA", LANE.sessionId, LANE);
    await ui.bootstrapSession("PA", LANE.sessionId, true, LANE);
    expect(historyReads()).toHaveLength(1);

    emit({
      op: "upsert",
      sourceSeq: "boot1:20",
      row: {
        id: "msg-20",
        messageId: "msg-20",
        role: "agent",
        when: 2000,
        text: "later message",
        sourceSeq: "boot1:20",
        settled: true,
      },
    });
    await flush();
    expect(historyReads()).toHaveLength(1);

    setTranscript(
      makeTranscriptPage([
        savedHookRow(1, "text", { text: "earlier message restored from history" }),
        savedHookRow(2, "text", { text: "later message" }),
      ]),
    );

    // Out-of-order live mutation with older sourceSeq 18 arrives after 20.
    emit({
      op: "upsert",
      sourceSeq: "boot1:18",
      row: {
        id: "msg-20",
        messageId: "msg-20",
        role: "agent",
        when: 1800,
        text: "stale fragment",
        sourceSeq: "boot1:18",
      },
    });
    await flush();

    expect(historyReads().length).toBeGreaterThanOrEqual(2);
    const rows = ui.sessionConversationRows("PA", "me", LANE);
    expect(
      rows.some((row) => row.body.includes("earlier message restored from history")),
    ).toBe(true);
    release();
  });

  it("reconciles against Nexus history when a live turn ends while a tool is still running or assistant text was missed", async () => {
    const { ui, emit, flush, historyReads, setTranscript } = setup();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("PA", LANE.sessionId, LANE);
    await ui.bootstrapSession("PA", LANE.sessionId, true, LANE);
    expect(historyReads()).toHaveLength(1);

    emit({ op: "turn_active", turnActive: true, turnEndObserved: true });
    emit({
      op: "upsert",
      sourceSeq: "boot1:1",
      row: {
        id: "tool:t-stuck",
        occurrenceId: "occ-stuck",
        role: "tool",
        when: 2000,
        text: "",
        sourceSeq: "boot1:1",
        tool: { id: "t-stuck", name: "Bash", status: "running", args: "run", result: "" },
      },
    });
    await flush();
    expect(historyReads()).toHaveLength(1);

    // Tool completion + assistant text were dropped on live stream, but exist in Nexus history.
    setTranscript(
      makeTranscriptPage([
        savedHookRow(2, "tool_call", {
          id: "t-stuck",
          tool: "Bash",
          status: "done",
          input: "run",
          content: "finished",
        }),
        savedHookRow(3, "text", { text: "All done after running the command." }),
      ]),
    );

    // Live turn ends without a transcript_updated push.
    emit({ op: "turn_active", turnActive: false, turnEndObserved: true });
    await flush();

    expect(historyReads().length).toBeGreaterThanOrEqual(2);
    const rows = ui.sessionConversationRows("PA", "me", LANE);
    expect(rows.some((row) => row.body.includes("All done after running the command."))).toBe(true);
    const toolRow = rows.find((row) => row.tool?.id === "t-stuck");
    expect(toolRow?.tool?.status).toBe("done");
    release();
  });

  it("reconciles against Nexus history when a completed queue_transition has no rendered user_input row", async () => {
    const { ui, emit, flush, historyReads, setTranscript } = setup();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("PA", LANE.sessionId, LANE);
    await ui.bootstrapSession("PA", LANE.sessionId, true, LANE);
    expect(historyReads()).toHaveLength(1);

    // History has the committed user_input row, but live upsert for it was missed.
    setTranscript(
      makeTranscriptPage([
        savedHookRow(2, "user_input", {
          text: "no apply to all that meet my criteria",
          clientMessageId: "cm-missed",
        }),
      ]),
    );

    emit({
      op: "queue_transition",
      sourceGeneration: "gen-1",
      queueRevision: 2,
      queueSequence: 2,
      command: {
        commandId: "cmd-missed",
        sessionId: LANE.sessionId,
        clientMessageId: "cm-missed",
        text: "no apply to all that meet my criteria",
        state: "completed",
        nativeQueued: true,
        createdAt: 3000,
        correlationOwned: true,
      },
    });
    await flush();

    expect(historyReads().length).toBeGreaterThanOrEqual(2);
    const rows = ui.sessionConversationRows("PA", "me", LANE);
    expect(
      rows.some(
        (row) =>
          row.mine && row.body.includes("no apply to all that meet my criteria"),
      ),
    ).toBe(true);
    release();
  });

  it("does not trigger extra session_transcript reads for normal contiguous in-order live events", async () => {
    const { ui, emit, flush, historyReads } = setup();
    await ui.store.refresh();
    const release = ui.retainSessionObserver("PA", LANE.sessionId, LANE);
    await ui.bootstrapSession("PA", LANE.sessionId, true, LANE);
    expect(historyReads()).toHaveLength(1);

    emit({
      op: "upsert",
      sourceSeq: "boot1:1",
      row: {
        id: "m1",
        messageId: "m1",
        role: "agent",
        when: 1000,
        text: "",
        sourceSeq: "boot1:1",
      },
    });
    // Same sourceSeq (START + CONTENT sharing one update sequence) is normal.
    emit({
      op: "append_text",
      rowId: "m1",
      delta: "Hello",
      sourceSeq: "boot1:1",
    });
    emit({
      op: "append_text",
      rowId: "m1",
      delta: " world",
      sourceSeq: "boot1:2",
    });
    emit({
      op: "upsert",
      sourceSeq: "boot1:3",
      row: {
        id: "m1",
        messageId: "m1",
        role: "agent",
        when: 1000,
        text: "Hello world",
        sourceSeq: "boot1:3",
        settled: true,
      },
    });
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(historyReads()).toHaveLength(1);
    release();
  });
});

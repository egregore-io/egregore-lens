// @vitest-environment jsdom
// Operator's chat for manager's session lost one turn's third tool call and reply
// live, while the Gateway recording held both. The chat draws live rows and fills any live gap
// from the saved history it polls every 2 s per open lane, so a lane whose poll stops never gets
// its lost rows back. These cases keep that poll alive without changing the reviewed pause on a
// real read failure (runtimeHistoryPollingFailure.test.ts): an anchored delta superseded by a
// newer read of the same lane is re-read quietly (an unanchored append still fails visibly), and
// one hung read no longer stops polling for the other lanes.
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const gateway = "http://127.0.0.1:4100";
const primaryAgent = { agentId: "a_s_planner", sessionId: "s_planner" };
const peerAgent = { agentId: "a_s_auditor", sessionId: "s_auditor" };
const instances: NexusUi[] = [];
afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
});

type Doc = { kind: string; data: Record<string, unknown> };

function saved(binding: { agentId: string; sessionId: string }, revision: number, document: Doc, when = 0) {
  const id = `nexus-hook:v1:${binding.sessionId}:${revision}`;
  return {
    id, occurrenceId: id, messageId: null, role: "evidence", when, tool: null,
    text: `Saved evidence · ${document.kind}`,
    evidence: {
      binding: { gateway, ...binding }, recordingId: `rec-${binding.sessionId}`,
      nativeVersion: { fileIdentity: `file-${binding.sessionId}`, branchId: "main", revision },
      kind: document.kind, label: "agent hook observation; Core storage and outcome not inferred",
      entry: {
        revision, ordinal: 0, branch_id: "main",
        record: { schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1",
          record_id: `hook_${binding.sessionId}_${revision}`,
          payload: { version: 1, binding: { gateway, ...binding }, event: { document } } },
      },
    },
  };
}

function page(binding: { agentId: string; sessionId: string }, events: unknown[], revision: number, after: string | null = null) {
  return { events, head: { root_id: `file-${binding.sessionId}`, revision },
    cursors: { before: null, after: after ? { row_id: after } : null }, has_before: false, has_after: false };
}

type Reply = unknown | Error | "hang" | (() => Promise<unknown>);

function setup() {
  const replies = new Map<string, Reply>();
  const reads = new Map<string, number>();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
    if (verb === "members") {
      return { members: [
        { name: "planner", ...primaryAgent, agent: "claude", presence: "online" },
        { name: "auditor", ...peerAgent, agent: "codex", presence: "online" },
      ] };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "queue_snapshot") return { sessionId: args?.sessionId, commands: [] };
    if (verb === "observe_tail") return { live: true, turnActive: false, events: [] };
    if (verb === "session_transcript") {
      const sessionId = String(args?.sessionId ?? "");
      reads.set(sessionId, (reads.get(sessionId) ?? 0) + 1);
      const reply = replies.get(sessionId);
      if (reply === "hang") return new Promise(() => {});
      if (typeof reply === "function") return (reply as () => Promise<unknown>)();
      if (reply instanceof Error) throw reply;
      return reply;
    }
    if (verb === "submission_recovery") return { sessionId: args?.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    return {};
  });
  const fail = vi.fn();
  const listeners = new Map<string, (payload: unknown) => void>();
  const ctx = {
    backend: { invoke },
    events: {
      on: (stream: string, listener: (payload: unknown) => void) => {
        listeners.set(stream, listener);
        return () => { listeners.delete(stream); };
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail,
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);
  let pushSeq = 0;
  const pushTranscript = async (name: string, binding: { agentId: string; sessionId: string }) => {
    listeners.get("session-stream")?.({
      session: name,
      gateway,
      agentId: binding.agentId,
      runtimeSessionId: binding.sessionId,
      op: "transcript_updated",
      latestSeq: ++pushSeq,
    });
    await vi.advanceTimersByTimeAsync(16);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };
  return { ui, fail, replies, invoke, pushTranscript, reads: (sessionId: string) => reads.get(sessionId) ?? 0 };
}

const lostTurn = [
  saved(primaryAgent, 1, { kind: "user_input", data: { clientMessageId: "u-x", text: "yeah in lens I mean" } }, 10),
  saved(primaryAgent, 2, { kind: "tool_call", data: { id: "tool-c", name: "Bash", status: "completed", args: "{}", result: "T-1002" } }, 11),
  saved(primaryAgent, 3, { kind: "text", data: { text: "Lens already has the start of this" } }, 12),
  saved(primaryAgent, 4, { kind: "turn_end", data: {} }, 13),
];

async function openLane(ui: NexusUi, binding: { agentId: string; sessionId: string }, name: string) {
  const release = ui.retainSessionObserver(name, binding.sessionId, binding);
  await ui.bootstrapSession(name, binding.sessionId, true, binding);
  // Settle background submission_recovery so initial sourceGeneration is established.
  await vi.advanceTimersByTimeAsync(0);
  return release;
}

async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
}

const bodies = (ui: NexusUi, name: string, binding: { agentId: string; sessionId: string }) =>
  ui.sessionConversationRows(name, "Supervisor", binding).map((row) => (row.tool ? `tool:${row.tool.id}` : row.body));

it("an anchored delta whose cursor another read moved meanwhile is re-read quietly, not paused", async () => {
  vi.useFakeTimers();
  const { ui, fail, replies, pushTranscript, reads } = setup();
  replies.set(primaryAgent.sessionId, page(primaryAgent, lostTurn.slice(0, 1), 1, "c1"));
  await ui.store.refresh();
  const release = await openLane(ui, primaryAgent, "planner");
  const key = ui.sessionLaneKey("planner", primaryAgent);
  const stream = (ui as unknown as { sessionStream: {
    getSnapshot(key: string): { afterCursor: { rowId: string } | null };
    appendPage(key: string, rows: unknown[], meta: Record<string, unknown>): boolean;
  } }).sessionStream;
  try {
    expect(stream.getSnapshot(key).afterCursor?.rowId).toBe("c1");
    // The push-driven held read was sent from c1 (a valid anchored "after" request)...
    let answer!: (value: unknown) => void;
    replies.set(primaryAgent.sessionId, () => new Promise((resolve) => { answer = resolve; }));
    await pushTranscript("planner", primaryAgent);
    const held = reads(primaryAgent.sessionId);
    // ...while another read of the same lane committed and moved the cursor to c2.
    expect(stream.appendPage(key, lostTurn.slice(1, 2), {
      headRootId: `file-${primaryAgent.sessionId}`, headRevision: 2, afterCursor: { rowId: "c2", seq: null },
      hasAfter: false, hasBefore: false, beforeCursor: null,
    })).toBe(true);
    expect(stream.getSnapshot(key).afterCursor?.rowId).toBe("c2");
    replies.set(primaryAgent.sessionId, page(primaryAgent, lostTurn, 4, "c4"));
    await vi.advanceTimersByTimeAsync(0);
    answer({ ...page(primaryAgent, lostTurn.slice(1, 2), 2, "c2"), mode: "append" });
    await advance(100);

    // Not a failure and not paused: the queued catch-up re-reads and the lost reply lands.
    expect(fail).not.toHaveBeenCalled();
    expect(reads(primaryAgent.sessionId)).toBeGreaterThan(held);
    const shown = bodies(ui, "planner", primaryAgent);
    expect(shown).toContain("tool:tool-c");
    expect(shown).toContain("Lens already has the start of this");
  } finally {
    release();
  }
});

it("an unanchored append is still a visible failure that pauses the lane", async () => {
  vi.useFakeTimers();
  const { ui, fail, replies, pushTranscript, reads } = setup();
  replies.set(primaryAgent.sessionId, page(primaryAgent, [], 0));
  await ui.store.refresh();
  const release = await openLane(ui, primaryAgent, "planner");
  try {
    // The backend answers append only to an anchored request it proved held; this one has none.
    replies.set(primaryAgent.sessionId, { ...page(primaryAgent, lostTurn.slice(1), 4), mode: "append" });
    await pushTranscript("planner", primaryAgent);
    expect(fail).toHaveBeenCalledTimes(1);
    const paused = reads(primaryAgent.sessionId);
    await pushTranscript("planner", primaryAgent);
    await advance(10_000);
    expect(reads(primaryAgent.sessionId)).toBe(paused);
  } finally {
    release();
  }
});

it("one hung saved-history read does not stop push-driven catch-up for the other lanes", async () => {
  vi.useFakeTimers();
  const { ui, replies, pushTranscript, reads } = setup();
  replies.set(primaryAgent.sessionId, page(primaryAgent, [], 0));
  replies.set(peerAgent.sessionId, page(peerAgent, [], 0));
  await ui.store.refresh();
  const releasePrimaryAgent = await openLane(ui, primaryAgent, "planner");
  const releasePeerAgent = await openLane(ui, peerAgent, "auditor");
  try {
    replies.set(primaryAgent.sessionId, "hang");
    await pushTranscript("planner", primaryAgent);
    const primaryAgentReadsWhileHung = reads(primaryAgent.sessionId);
    const peerAgentReadsBefore = reads(peerAgent.sessionId);
    for (let i = 0; i < 3; i += 1) {
      await pushTranscript("planner", primaryAgent);
      await pushTranscript("auditor", peerAgent);
      await vi.advanceTimersByTimeAsync(1_050);
    }
    // Auditor's lane keeps catching up on push; planner's lane is not read again while its own read is pending.
    expect(reads(peerAgent.sessionId)).toBeGreaterThan(peerAgentReadsBefore + 2);
    expect(reads(primaryAgent.sessionId)).toBe(primaryAgentReadsWhileHung);
  } finally {
    releasePrimaryAgent();
    releasePeerAgent();
  }
});

// @vitest-environment jsdom
// T-1003 (2026-12-04): Earl's chat for trisha's session lost one turn's third tool call and reply
// live, while the Gateway recording held both. The chat draws live rows and fills any live gap
// from the saved history it polls every 2 s per open lane, so a lane whose poll stops never gets
// its lost rows back. These cases keep that poll alive without changing the reviewed pause on a
// real read failure (runtimeHistoryPollingFailure.test.ts): a superseded delta is re-read quietly,
// and one hung read stalls neither the other lanes nor, after a bound, its own lane.
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const gateway = "http://127.0.0.1:4100";
const trisha = { agentId: "a_s_trisha", sessionId: "s_trisha" };
const paul = { agentId: "a_s_paul", sessionId: "s_paul" };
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

function page(binding: { agentId: string; sessionId: string }, events: unknown[], revision: number) {
  return { events, head: { root_id: `file-${binding.sessionId}`, revision },
    cursors: { before: null, after: null }, has_before: false, has_after: false };
}

type Reply = unknown | Error | "hang";

function setup() {
  const replies = new Map<string, Reply>();
  const reads = new Map<string, number>();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: gateway, recordingMode: "gateway" };
    if (verb === "members") {
      return { members: [
        { name: "trisha", ...trisha, agent: "claude", presence: "online" },
        { name: "paul", ...paul, agent: "codex", presence: "online" },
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
      if (reply instanceof Error) throw reply;
      return reply;
    }
    if (verb === "submission_recovery") return { sessionId: args?.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    return {};
  });
  const fail = vi.fn();
  const ctx = { backend: { invoke }, events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  instances.push(ui);
  return { ui, fail, replies, invoke, reads: (sessionId: string) => reads.get(sessionId) ?? 0 };
}

const lostTurn = [
  saved(trisha, 1, { kind: "user_input", data: { clientMessageId: "u-x", text: "yeah in lens I mean" } }, 10),
  saved(trisha, 2, { kind: "tool_call", data: { id: "tool-c", name: "Bash", status: "completed", args: "{}", result: "T-1002" } }, 11),
  saved(trisha, 3, { kind: "text", data: { text: "Lens already has the start of this" } }, 12),
  saved(trisha, 4, { kind: "turn_end", data: {} }, 13),
];

async function openLane(ui: NexusUi, binding: { agentId: string; sessionId: string }, name: string) {
  const release = ui.retainSessionObserver(name, binding.sessionId, binding);
  await ui.bootstrapSession(name, binding.sessionId, true, binding);
  return release;
}

async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) await vi.advanceTimersByTimeAsync(Math.min(1_000, left));
}

const bodies = (ui: NexusUi, name: string, binding: { agentId: string; sessionId: string }) =>
  ui.sessionConversationRows(name, "Earl", binding).map((row) => (row.tool ? `tool:${row.tool.id}` : row.body));

it("a saved-history delta that no longer continues the lane is re-read quietly, not paused", async () => {
  vi.useFakeTimers();
  const { ui, fail, replies, reads } = setup();
  replies.set(trisha.sessionId, page(trisha, [], 0));
  await ui.store.refresh();
  const release = await openLane(ui, trisha, "trisha");
  try {
    // Another read moved the lane's cursor: this append reply no longer continues it.
    replies.set(trisha.sessionId, { ...page(trisha, lostTurn.slice(1), 4), mode: "append" });
    await advance(2_500);
    const afterSuperseded = reads(trisha.sessionId);
    expect(afterSuperseded).toBeGreaterThan(1);

    // The lane is not paused: the next poll reads from its current position and the lost turn lands.
    replies.set(trisha.sessionId, page(trisha, lostTurn, 4));
    await advance(4_500);
    expect(reads(trisha.sessionId)).toBeGreaterThan(afterSuperseded);
    const shown = bodies(ui, "trisha", trisha);
    expect(shown).toContain("tool:tool-c");
    expect(shown).toContain("Lens already has the start of this");
    expect(fail).not.toHaveBeenCalled();
  } finally {
    release();
  }
});

it("one hung saved-history read stalls neither the other lanes nor, after a bound, its own lane", async () => {
  vi.useFakeTimers();
  const { ui, replies, reads } = setup();
  replies.set(trisha.sessionId, page(trisha, [], 0));
  replies.set(paul.sessionId, page(paul, [], 0));
  await ui.store.refresh();
  const releaseTrisha = await openLane(ui, trisha, "trisha");
  const releasePaul = await openLane(ui, paul, "paul");
  try {
    replies.set(trisha.sessionId, "hang");
    await advance(2_500);
    const trishaHung = reads(trisha.sessionId);
    const paulBefore = reads(paul.sessionId);

    // Paul's lane keeps polling while trisha's read hangs.
    await advance(10_000);
    expect(reads(paul.sessionId)).toBeGreaterThan(paulBefore);

    // After the bound, trisha's lane is read again and its rows arrive.
    replies.set(trisha.sessionId, page(trisha, lostTurn, 4));
    await advance(65_000);
    expect(reads(trisha.sessionId)).toBeGreaterThan(trishaHung);
    expect(bodies(ui, "trisha", trisha)).toContain("Lens already has the start of this");
  } finally {
    releaseTrisha();
    releasePaul();
  }
});

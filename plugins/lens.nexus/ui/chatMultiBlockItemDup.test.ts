// @vitest-environment jsdom
// A reply's live row and its saved PACT row draw as one row, also when one
// Claude item carries several text blocks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { resetNexusStatusCacheForTest } from "./nexusStatusCache";

const phone = vi.hoisted(() => ({ data: new Map<string, unknown>(), active: false }));
vi.mock("@/lib/phoneCache", () => ({
  phoneRead: async (key: string) => structuredClone(phone.data.get(key)),
  phoneWrite: async (key: string, value: unknown) => { phone.data.set(key, structuredClone(value)); },
  phoneCacheActive: () => phone.active,
  subscribePhoneCacheReset: () => () => undefined,
  phoneStorage: {
    getItem: (key: string) => phone.data.get(key) ?? null,
    setItem: (key: string, value: string) => phone.data.set(key, value),
    removeItem: (key: string) => phone.data.delete(key),
  },
}));

const gateway = "https://node.test";
const lane = { agentId: "a_one", sessionId: "s_one", gatewayUrl: gateway };
const member = { ...lane, name: "one", agent: "claude", role: null, presence: "online", currentWork: null };
const viewer = { gatewayUrl: gateway, localOperatorName: "fixture", localOperatorProject: "default" };

// Live shapes captured from manager (headed Claude, Nexus 8.3.71.1) in the earlier design.
// One Claude item c115173a… recorded two text blocks. PACT keeps both under the
// same itemId (distinct hook ids); the live Gateway stream gives the second
// block the messageId "<itemId>#1". Lens drew each reply twice.
const ITEM = "c115173a-ffdc-4b85-b981-c6068d97eb1b";
const WHEN = 1_797_842_733_347;
const TEXT_A = "The flickering is the bug @Drafter just fixed. It looks OK now.\n\n";
const TEXT_B = "I'd been planning to wait for Nexus 8.3.71.2. Should I go ahead?";
const hookRow = (hash: string, text: string, revision: number, kind = "text") => {
  const id = `nexus-hook:v1:${hash}`;
  const binding = { gateway, agentId: lane.agentId, sessionId: lane.sessionId };
  return {
    id, occurrenceId: id, role: "evidence", messageId: null, tool: null, text, when: WHEN, source: "pact" as const,
    evidence: {
      binding, recordingId: "rec-1", nativeVersion: { fileIdentity: "file", branchId: "main", revision },
      kind, label: "agent hook observation",
      entry: {
        branch_id: "main", revision, ordinal: 0, created_at_ms: WHEN,
        record: {
          schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: `hook_${revision}`,
          content_refs: [], external_refs: [], index_keys: [], created_at_ms: WHEN,
          payload: { version: 1, binding, generation: "gen-1", event: {
            protocol: "nexus.agent-hook/v1", invocationId: `inv_${revision}`,
            binding: { agentId: lane.agentId, runtimeId: lane.sessionId, sessionId: lane.sessionId },
            document: kind === "text" ? { kind: "text", data: { itemId: ITEM, text } }
              : { kind: "user_input", data: { text, messageId: "bus:m_8e751d96" } },
          } },
        },
      },
    },
  };
};
const PROMPT = "I mean the data seems to keep on refreshing";
let withPrompt = false;
const instances: NexusUi[] = [];

function setup(transcript?: unknown[]) {
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") return { ...viewer, connected: true, configured: true, writeAuthenticated: true, recordingMode: "gateway" };
    if (verb === "members") return { members: [member] };
    if (verb === "threads") return { threads: [] };
    if (verb === "session_transcript_cached") return null;
    if (verb === "session_transcript") return {
      mode: "replace",
      events: transcript ?? [
        hookRow("895bbd5d70014ba02c829a0c657407e28e0721bde166655c5db49626e6db8ca6", TEXT_A, 1),
        ...(withPrompt ? [hookRow("77aa", PROMPT, 2, "user_input")] : []),
        hookRow("c8783d6967bf05aac7a7429040c5025e0d078a07d7fe5e19706290afeb301526", TEXT_B, 3),
      ],
      head: { root_id: "file", revision: 2 }, cursors: { after: { row_id: "cursor-1" } },
    };
    if (verb === "observe_tail") return { events: [], live: true };
    if (verb === "queue_snapshot") return { sessionId: lane.sessionId, commands: [] };
    return {};
  });
  const events = new Map<string, (event: unknown) => void>();
  const ui = new NexusUi({
    backend: { invoke }, storage: { get: (_: string, v: unknown) => v }, fail: vi.fn(),
    events: { on(key: string, f: (event: unknown) => void) { events.set(key, f); return () => events.delete(key); } },
  } as unknown as PluginContext);
  instances.push(ui);
  return { ui, emit: (event: unknown) => events.get("session-stream")?.(event) };
}

function emitLive(emit: (event: unknown) => void, seq: number, messageId: string, occ: string, text: string) {
  const id = `nexus-occurrence:v1:${occ}`;
  emit({ gateway, session: member.name, agentId: lane.agentId, runtimeSessionId: lane.sessionId,
    op: "upsert", sourceSeq: String(seq),
    row: { id, occurrenceId: id, messageId, streamEventId: String(seq), sourceSeq: String(seq), role: "agent",
      from: null, when: WHEN + 300, text, tool: null, settled: true, turnEnded: true } });
}

beforeEach(() => {
  withPrompt = false;
  phone.data.clear();
  resetNexusStatusCacheForTest();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
  resetNexusStatusCacheForTest();
});

describe("a Claude item with two text blocks", () => {
  function queuedTranscript() {
    const block = (ordinal: number, text: string, itemId = ITEM) => {
      const row = hookRow("block" + ordinal, text, 1);
      row.evidence.entry.ordinal = ordinal;
      Object.assign(row.evidence.entry.record.payload.event.document.data, { itemId, createdAt: WHEN });
      return row;
    };
    const prompt = hookRow("followup", PROMPT, 1, "user_input");
    prompt.evidence.entry.ordinal = 1;
    Object.assign(prompt.evidence.entry.record.payload.event.document.data, { clientMessageId: "followup" });
    const response = block(3, "Next reply", "next-item");
    return [block(0, TEXT_A), prompt, block(2, TEXT_B), response];
  }

  it.each([{ createdAt: WHEN + 1 }, { turnId: "other" }, { occurrenceId: "different" }])(
    "respects a prompt boundary when a producer ID is reused with %o",
    async (change) => {
      const transcript = queuedTranscript();
      Object.assign(transcript[2]!.evidence.entry.record.payload.event.document.data, change);
      const { ui } = setup(transcript);
      await ui.store.refresh();
      await ui.bootstrapSession("one", lane.sessionId, true, lane);
      expect(ui.sessionConversationRows("one", "fixture", lane).map(row => row.body))
        .toEqual([TEXT_A, PROMPT, TEXT_B, "Next reply"]);
    },
  );

  it("keeps both blocks of an open reply ahead of a queued follow-up live and on reload", async () => {
    const transcript = queuedTranscript();
    const { ui, emit } = setup([]);
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    emitLive(emit, 1, ITEM, "aa01", TEXT_A);
    emit({ gateway, session: member.name, agentId: lane.agentId, runtimeSessionId: lane.sessionId,
      op: "upsert", sourceSeq: "2", row: { id: "op", messageId: "followup", role: "operator",
        when: WHEN - 2300, text: PROMPT, tool: null, settled: true } });
    emitLive(emit, 3, ITEM + "#1", "aa02", TEXT_B);
    await vi.advanceTimersByTimeAsync(200);
    const bodies = (view: NexusUi) => view.sessionConversationRows("one", "fixture", lane).map(r => r.body).join("");
    expect.soft(bodies(ui)).toBe(TEXT_A + TEXT_B + PROMPT);
    const key = ui.sessionLaneKey("one", lane);
    ui.sessionStream.seed(key, transcript, false, ui.sessionStream.getSnapshot(key).revision, {
      canonicalRowIds: transcript.map(event => event.id),
      canonicalContent: transcript,
      headRootId: "file", headRevision: 1, hasBefore: false, beforeCursor: null,
    });
    const live = bodies(ui);
    const reload = setup(transcript).ui;
    await reload.store.refresh();
    await reload.bootstrapSession("one", lane.sessionId, true, lane);
    expect(live).toBe(TEXT_A + TEXT_B + PROMPT + "Next reply");
    expect(bodies(reload)).toBe(live);
  });

  it("still draws a live block whose text the saved item does not hold", async () => {
    const { ui, emit } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    emitLive(emit, 11782401, ITEM, "aa01", TEXT_A);
    emitLive(emit, 11782402, `${ITEM}#1`, "aa02", TEXT_B);
    emitLive(emit, 11782403, `${ITEM}#2`, "aa03", "A third block PACT has not recorded yet.");
    await vi.advanceTimersByTimeAsync(200);
    const all = ui.sessionConversationRows("one", "fixture", lane).map((r) => r.body).join("\n");
    expect(all.split("A third block").length - 1).toBe(1);
    expect(all.split("I'd been planning").length - 1).toBe(1);
  });

  it("draws each block once when the live stream suffixes the second block id", async () => {
    const { ui, emit } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    emitLive(emit, 11782401, ITEM, "aa01", TEXT_A);
    emitLive(emit, 11782402, `${ITEM}#1`, "aa02", TEXT_B);
    await vi.advanceTimersByTimeAsync(200);
    const all = ui.sessionConversationRows("one", "fixture", lane).map((r) => r.body).join("\n");
    expect(all.split("The flickering").length - 1).toBe(1);
    expect(all.split("I'd been planning").length - 1).toBe(1);
  });

  it("draws each block once when the operator's prompt landed between the two blocks", async () => {
    withPrompt = true;
    const { ui, emit } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    emitLive(emit, 11782401, ITEM, "aa01", TEXT_A);
    emitLive(emit, 11782402, `${ITEM}#1`, "aa02", TEXT_B);
    await vi.advanceTimersByTimeAsync(200);
    const rows = ui.sessionConversationRows("one", "fixture", lane);
    const all = rows.map((r) => r.body).join("\n");
    expect(all.split("The flickering").length - 1).toBe(1);
    expect(all.split("I'd been planning").length - 1).toBe(1);
  });

  it("keeps an unsaved short live block that only appears inside a saved block", async () => {
    const { ui, emit } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    emitLive(emit, 11782401, ITEM, "aa01", TEXT_A);
    emitLive(emit, 11782402, `${ITEM}#1`, "aa02", TEXT_B);
    emitLive(emit, 11782403, `${ITEM}#3`, "aa03", "OK");
    await vi.advanceTimersByTimeAsync(200);
    const bodies = ui.sessionConversationRows("one", "fixture", lane).map((r) => r.body);
    expect(bodies.filter((b) => b === "OK")).toHaveLength(1);
    expect(bodies.join("\n").split("I'd been planning").length - 1).toBe(1);
  });

  it("draws each block once when the live stream reuses the bare item id", async () => {
    const { ui, emit } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    emitLive(emit, 11782401, ITEM, "aa01", TEXT_A);
    emitLive(emit, 11782402, ITEM, "aa02", TEXT_B);
    await vi.advanceTimersByTimeAsync(200);
    const all = ui.sessionConversationRows("one", "fixture", lane).map((r) => r.body).join("\n");
    expect(all.split("The flickering").length - 1).toBe(1);
    expect(all.split("I'd been planning").length - 1).toBe(1);
  });
});

// @vitest-environment jsdom
// Chat rows keep the message's own recorded time after a Lens restart. The
// live observe stream re-sends recent frames on reconnect and the Gateway's
// AG-UI frames carry no timestamp, so the replayed live row is stamped with
// the reload time. The saved PACT row's createdAt must win on every path.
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
// 12:47:58 and 12:54:50 PHT in the earlier design; the restart was at 13:39:56.
const SENT_A = 1_797_828_478_176;
const SENT_B = 1_797_828_890_197;
const RELOAD = 1_797_831_604_718;
let savedShape: "plain" | "hook" = "plain";
// The Gateway's saved history: each reply is a recorded agent-hook text
// document whose entry carries the PACT createdAt, under its own hook id.
const hookRow = (itemId: string, when: number, revision: number) => {
  const id = `nexus-hook:v1:${itemId}`;
  const binding = { gateway, agentId: lane.agentId, sessionId: lane.sessionId };
  return {
    id, occurrenceId: id, role: "evidence", messageId: null, tool: null, text: `reply ${itemId}`, when,
    evidence: {
      binding, recordingId: "rec-1", nativeVersion: { fileIdentity: "file", branchId: "main", revision },
      kind: "text", label: "agent hook observation",
      entry: {
        branch_id: "main", revision, ordinal: 0, created_at_ms: when,
        record: {
          schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: `hook_${revision}`,
          content_refs: [], external_refs: [], index_keys: [], created_at_ms: when,
          payload: { version: 1, binding, generation: "gen-1", event: {
            protocol: "nexus.agent-hook/v1", invocationId: `inv_${revision}`,
            binding: { agentId: lane.agentId, runtimeId: lane.sessionId, sessionId: lane.sessionId },
            document: { kind: "text", data: { itemId, text: `reply ${itemId}` } },
          } },
        },
      },
    },
  };
};
const saved = (id: string, when: number) => savedShape === "hook" ? hookRow(id, when, id === "m-a" ? 1 : 2)
  : { id, occurrenceId: id, messageId: id, role: "agent", text: `reply ${id}`, when };
const instances: NexusUi[] = [];

function setup() {
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") return { ...viewer, connected: true, configured: true, writeAuthenticated: true, recordingMode: "gateway" };
    if (verb === "members") return { members: [member] };
    if (verb === "threads") return { threads: [] };
    if (verb === "session_transcript_cached") return null;
    if (verb === "session_transcript") return {
      mode: "replace", events: [saved("m-a", SENT_A), saved("m-b", SENT_B)],
      head: { root_id: "file", revision: 1 }, cursors: { after: { row_id: "cursor-1" } },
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

// The observe reader re-sends both settled replies after the restart. Its rows
// carry the reload time because the frames have no timestamp of their own.
function replayAfterRestart(emit: (event: unknown) => void, texts: Record<string, string> = {}) {
  for (const id of ["m-a", "m-b"]) {
    emit({ gateway, session: member.name, agentId: lane.agentId, runtimeSessionId: lane.sessionId,
      op: "upsert", row: { id, occurrenceId: id, messageId: id, role: "agent", text: texts[id] ?? `reply ${id}`, when: RELOAD, settled: true } });
  }
}

async function settle() {
  await vi.advanceTimersByTimeAsync(200);
}

function times(ui: NexusUi) {
  return ui.sessionConversationRows("one", "fixture", lane)
    .filter((r) => r.body.startsWith("reply"))
    .map((r) => [r.body, r.when]);
}

beforeEach(() => {
  phone.data.clear();
  resetNexusStatusCacheForTest();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
  resetNexusStatusCacheForTest();
  delete document.documentElement.dataset.lensMobile;
  phone.active = false;
});

describe.each([
  ["desktop", "plain", false],
  ["phone", "plain", true],
  ["desktop", "hook", false],
  ["phone", "hook", true],
] as const)("%s, %s saved history: rows replayed after a restart keep their recorded time", (_name, shape, mobile) => {
  beforeEach(() => {
    savedShape = shape;
    phone.active = mobile;
    if (mobile) document.documentElement.dataset.lensMobile = "true";
  });

  it("keeps history-seeded rows at their createdAt when the live stream replays them", async () => {
    const { ui, emit } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    expect(times(ui)).toEqual([["reply m-a", SENT_A], ["reply m-b", SENT_B]]);
    replayAfterRestart(emit);
    await settle();
    expect(times(ui)).toEqual([["reply m-a", SENT_A], ["reply m-b", SENT_B]]);
  });

  it("keeps the saved time when the replayed live row is the longer body", async () => {
    const { ui, emit } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    replayAfterRestart(emit, { "m-a": "reply m-a" + " and more", "m-b": "reply m-b" + " and more" });
    await settle();
    const rows = ui.sessionConversationRows("one", "fixture", lane).filter((r) => r.body.startsWith("reply"));
    expect(rows.map((r) => r.when)).toEqual([SENT_A, SENT_B]);
  });

  it.runIf(mobile)("keeps the recorded time through the phone cache after another reload", async () => {
    const first = setup();
    await first.ui.store.refresh();
    await first.ui.bootstrapSession("one", lane.sessionId, true, lane);
    replayAfterRestart(first.emit);
    await settle();
    expect(phone.data.size).toBeGreaterThan(0);
    const next = setup();
    await next.ui.store.refresh();
    await next.ui.restoreKeptSession("one", lane);
    expect(times(next.ui)).toEqual([["reply m-a", SENT_A], ["reply m-b", SENT_B]]);
    replayAfterRestart(next.emit);
    await settle();
    expect(times(next.ui)).toEqual([["reply m-a", SENT_A], ["reply m-b", SENT_B]]);
  });
});

// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import { BackendTimeoutError } from "@/lib/backendTimeout";
import { flushChatStreamLogsNow } from "./chatStreamLog";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const place = vi.hoisted(() => ({ phone: false }));
vi.mock("@/runtime/mobile", async (original) => ({ ...await original<object>(), hasMobileBridge: () => place.phone }));

const GATEWAY = "http://127.0.0.1:4100";
const LANE = { agentId: "agent", sessionId: "session" };
let ui: NexusUi;
afterEach(() => { ui.dispose(); vi.useRealTimers(); place.phone = false; delete (window as { lensElectron?: unknown }).lensElectron; });

const T0 = 1_797_600_000_000;
const saved = (n: number) => ({ id: `row-${n}`, messageId: `row-${n}`, role: "agent", text: `Text ${n}`, when: T0 + n * 1000, settled: true, sourceSeq: String(n),
  evidence: { binding: { ...LANE, gateway: GATEWAY }, nativeVersion: { fileIdentity: "file", branchId: "main" }, entry: { revision: n, ordinal: 0, branch_id: "main",
    record: { schema: "nexus.recording.hook.v1", payload: { event: { document: { kind: "text", data: { text: `Text ${n}`, itemId: `row-${n}` } } } } } } } });

async function openLongChat() {
  vi.useFakeTimers();
  vi.setSystemTime(T0 + 500_000);
  let count = 400, slow = false, down: string[] = [], live: object[] = [], held: Promise<void> | undefined;
  const listeners = new Map<string, (payload: unknown) => void>();
  const cursor = (n: number) => ({ row_id: `row-${n}`, seq: n });
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    if (verb === "session_transcript" && !args.anchorRowId) await held;
    if (down.includes(verb)) throw slow || verb === "observe_tail" && down.length === 1 ? new BackendTimeoutError(verb, 60_000) : new MobileDisconnect(true);
    switch (verb) {
      case "status": return { configured: true, connected: true, gatewayUrl: GATEWAY, recordingMode: "gateway", sourceGeneration: "g", writeAuthenticated: true, localOperatorName: "Me", localOperatorProject: "p" };
      case "members": return { members: [{ name: "one", ...LANE, agent: "claude", presence: "online" }] };
      case "threads": return { threads: [] };
      case "queue_snapshot": return { sessionId: LANE.sessionId, commands: [], sourceGeneration: "g", seq: 1, revision: 1 };
      case "observe_tail": return { events: live, turnActive: false, live: true, activityLive: true, sourceGeneration: "g" };
      case "session_transcript": {
        const anchor = args.anchorRowId ? Number(String(args.anchorRowId).slice(4)) : null;
        const after = args.direction === "after";
        const last = after || anchor === null ? count : anchor - 1;
        const first = after ? anchor! + 1 : Math.max(1, last - Number(args.limit) + 1);
        const events = Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => saved(first + index));
        return { mode: after ? "append" : "replace", events, head: { root_id: "file", revision: count }, has_before: first > 1, has_after: last < count,
          cursors: { before: cursor(after ? anchor! : first), after: cursor(Math.max(last, anchor ?? 0)) } };
      }
      default: return {};
    }
  });
  ui = new NexusUi({ backend: { invoke }, storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn(),
    events: { on: (stream: string, listener: (payload: unknown) => void) => { listeners.set(stream, listener); return () => listeners.delete(stream); } } } as unknown as PluginContext);
  const later = async (ms = 50) => {
    await vi.advanceTimersByTimeAsync(ms);
    // A large page is drawn in turns of their own, which fake timers do not run.
    for (let turn = 0; turn < 8; turn++) await new Promise<void>((done) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); done(); };
      channel.port2.postMessage(undefined);
    });
  };
  await ui.store.refresh();
  ui.retainSessionObserver("one", LANE.sessionId, LANE);
  await ui.bootstrapSession("one", LANE.sessionId, true, LANE);
  await later();
  const lane = ui.sessionLaneKey("one", LANE);
  const emit = async (payload: object) => {
    listeners.get("session-stream")!({ session: "one", gateway: GATEWAY, agentId: LANE.agentId, runtimeSessionId: LANE.sessionId, sourceGeneration: "g", ...payload });
    await later();
  };
  return { later, lane, emit, state: () => ui.sessionStream.getSnapshot(lane), last: () => [...ui.sessionStream.getSnapshot(lane).rows.keys()].at(-1),
    /** Which answers get lost on the way, and none of them any more once the connection is back. */
    lose: (...verbs: string[]) => { down = verbs; },
    timesOut: (yes: boolean) => { slow = yes; down = yes ? ["session_transcript"] : []; },
    back: async () => { down = []; await ui.store.refresh(); await later(); },
    answersLive: async (row: { id: string }) => { live = [row]; await emit({ op: "upsert", row }); }, writes: (n: number) => { count += n; },
    /** Nexus counts its pushes over all chats: far above the revision of this one. */
    push: (seq: number) => emit({ op: "transcript_updated", latestSeq: seq }),
    reads: (verb: string) => invoke.mock.calls.filter(([name]) => name === verb).length,
    earlier: async () => { await ui.loadEarlierSessionPage("one", LANE); await later(); },
    /** The view is at the end of what is loaded; the result is its reader scrolling up. */
    toEnd: async () => { const leave = ui.returnToSessionEnd("one", LANE); await later(); return leave; },
    /** Holds back the newest page until the result is called. */
    slow: () => { let go = () => {}; held = new Promise(done => { go = done; }); return () => { held = undefined; go(); }; } };
}

/** Far enough back that the newest rows make room. */
async function readFarBack() {
  const f = await openLongChat();
  for (let page = 0; page < 4; page++) await f.earlier();
  expect([f.state().hasAfter, f.last()]).toEqual([true, "row-340"]);
  return f;
}

it("asks again for the newest messages when the way back to the end took too long", async () => {
  const f = await readFarBack();
  f.timesOut(true);
  await f.toEnd();
  expect(f.last()).toBe("row-340");
  f.timesOut(false);
  f.writes(1);
  await f.push(12_877_001);
  await f.later(5_000);
  expect([f.state().hasAfter, f.last()]).toEqual([false, "row-401"]);
});

it("reads the newest page once the connection is back, and hears the chat again", async () => {
  const f = await readFarBack();
  f.lose("session_transcript", "observe_tail");
  await f.toEnd();
  f.writes(2);
  const heard = f.reads("observe_tail");
  await f.back();
  expect([f.state().hasAfter, f.last()]).toEqual([false, "row-402"]);
  expect(f.reads("observe_tail")).toBeGreaterThan(heard);
});

it("does not ask on and on while the connection is gone", async () => {
  const f = await readFarBack();
  f.lose("session_transcript", "observe_tail", "status");
  await f.toEnd();
  const reads = f.reads("session_transcript");
  await f.later(60_000);
  expect(f.reads("session_transcript")).toBe(reads);
});

it("leaves somebody who reads further up where they are", async () => {
  const f = await readFarBack();
  const rows = [...f.state().rows.keys()];
  f.writes(3);
  await f.push(12_877_001);
  await f.back();
  ui.refreshSessionOnReveal("one", LANE);
  await f.later(5_000);
  expect([...f.state().rows.keys()]).toEqual(rows);
});

it("keeps what somebody reads who goes up again before the newest page is there", async () => {
  const f = await readFarBack();
  const rows = [...f.state().rows.keys()];
  const go = f.slow();
  const leave = await f.toEnd();
  leave();
  go();
  await f.later(1_000);
  expect([...f.state().rows.keys()]).toEqual(rows);
  await f.toEnd();
  expect([f.state().hasAfter, f.last()]).toEqual([false, "row-400"]);
});

it("marks the missing messages before a live answer, until they are read", async () => {
  const f = await openLongChat();
  await f.answersLive({ id: "live", role: "agent", text: "Live answer", when: Date.now(), settled: true, sourceSeq: "900" } as never);
  for (let page = 0; page < 4; page++) await f.earlier();
  expect([...f.state().rows.keys()].slice(-2)).toEqual(["row-339", "live"]);
  const marked = () => ui.sessionConversationRows("one", "Me", LANE).filter((row) => row.gapBefore).map((row) => row.body);
  expect(marked()).toEqual(["Live answer"]);
  await f.toEnd();
  expect([...f.state().rows.keys()].slice(-2)).toEqual(["row-400", "live"]);
  expect(marked()).toEqual([]);
});

for (const surface of ["phone", "computer"]) it(`logs a held message with one counter, and that the chat is on the ${surface}`, async () => {
  const f = await readFarBack();
  const invoke = vi.fn(async (_command: string, _args: { entries: { event: string; data?: Record<string, unknown> }[] }) => ({}));
  (window as { lensElectron?: unknown }).lensElectron = { invoke };
  place.phone = surface === "phone";
  await f.push(12_877_001);
  flushChatStreamLogsNow();
  const held = invoke.mock.calls.flatMap(([, { entries }]) => entries).find((entry) => entry.event === "chat.history.push_deferred_detached");
  expect(held?.data).toMatchObject({ surface, pushSeq: 12_877_001, heldRows: 300 });
  expect(held?.data).not.toHaveProperty("shownSeq");
  expect(held?.data).not.toHaveProperty("serverSeq");
});

it("leaves what one pane reads further up alone while another stands at the end", async () => {
  const f = await readFarBack();
  const readerLeaves = ui.readFurtherUp("one", LANE);
  const rows = [...f.state().rows.keys()];
  f.lose("session_transcript");
  await f.toEnd();
  f.lose();
  f.writes(100);
  await f.push(12_877_001);
  await f.back();
  ui.refreshSessionOnReveal("one", LANE);
  await ui.bootstrapSession("one", LANE.sessionId, true, LANE);
  await f.later(5_000);
  expect([...f.state().rows.keys()]).toEqual(rows);
  expect(f.state().readFurtherUp).toBe(true);
  // The one at the end gets there as soon as nobody reads up any more.
  readerLeaves();
  await f.later();
  expect([f.state().hasAfter, f.last()]).toEqual([false, "row-500"]);
});

for (const many of [11, 300]) it(`lets ${many} live messages wait, counted, while somebody reads further up`, async () => {
  const f = await readFarBack();
  ui.readFurtherUp("one", LANE);
  const rows = [...f.state().rows.keys()];
  for (let n = 1; n <= many; n++) await f.answersLive({ id: `live-${n}`, messageId: `live-${n}`, role: "agent", text: `Live ${n}`, when: Date.now(), settled: true, sourceSeq: String(900 + n) } as never);
  expect([...f.state().rows.keys()]).toEqual(rows);
  expect(f.state().waitingMessages).toBe(many);
  // Nothing of it is lost, not even when only the saved part can be read on the way back.
  f.lose("observe_tail");
  ui.returnToSessionEnd("one", LANE, true);
  await f.later(2_000);
  expect(f.state().waitingMessages).toBe(0);
  const last = Math.min(many, 50);
  expect([...f.state().rows.keys()].slice(-last)).toEqual(Array.from({ length: last }, (_, index) => `live-${many - last + index + 1}`));
}, 30_000);

it("puts a waiting answer together from its pieces", async () => {
  const f = await readFarBack();
  await f.emit({ op: "upsert", row: { id: "live", messageId: "live", role: "agent", text: "", when: Date.now() } });
  await f.emit({ op: "append_text", rowId: "live", delta: "Live " });
  await f.emit({ op: "append_text", rowId: "live", delta: "answer" });
  await f.emit({ op: "settle", rowId: "live" });
  expect([f.state().rows.has("live"), f.state().waitingMessages]).toEqual([false, 1]);
  await f.toEnd();
  expect(f.state().rows.get("live")?.text).toBe("Live answer");
});

it("gives a reader who asks by hand the newest messages, also while another reads further up", async () => {
  const f = await readFarBack();
  ui.readFurtherUp("one", LANE);
  await f.toEnd();
  expect(f.state().hasAfter).toBe(true);
  ui.returnToSessionEnd("one", LANE, true);
  await f.later();
  expect([f.state().hasAfter, f.last()]).toEqual([false, "row-400"]);
});

it("hears the chat again after a reconnect while somebody reads further up", async () => {
  const f = await readFarBack();
  ui.readFurtherUp("one", LANE);
  const heard = f.reads("observe_tail"), rows = [...f.state().rows.keys()];
  await f.push(0);
  await f.emit({ op: "cursor_reset" });
  expect(f.reads("observe_tail")).toBeGreaterThan(heard);
  expect([...f.state().rows.keys()]).toEqual(rows);
});

for (const [name, off] of [["5 minutes ahead", 300_000], ["1 ms behind", -459_001], ["5 minutes behind", -800_000]] as const) {
  it(`keeps an answer nobody knows to be saved, from an agent whose clock is ${name}`, async () => {
    const f = await readFarBack();
    await f.answersLive({ id: "late", role: "agent", text: "Unrecorded", when: Date.now() + off, settled: true, sourceSeq: "900" } as never);
    expect(f.state().waitingMessages).toBe(1);
    f.lose("observe_tail");
    f.writes(250);
    await f.toEnd();
    await f.later(1_000);
    expect(f.state().hasAfter).toBe(false);
    expect(f.state().rows.has("late")).toBe(true);
  });
}

it("keeps such an answer at the row limit, and no more than fifty of them", async () => {
  const f = await openLongChat();
  for (let page = 0; page < 3; page++) await f.earlier();
  for (let n = 1; n <= 60; n++) await f.answersLive({ id: `late-${n}`, role: "agent", text: `Late ${n}`, when: T0 + n, settled: true, sourceSeq: String(900 + n) } as never);
  for (let n = 0; n < 60; n++) { f.writes(10); await f.push(12_877_001 + n); await f.later(1_100); }
  const late = [...f.state().rows.keys()].filter((id) => id.startsWith("late"));
  expect(late).toEqual(Array.from({ length: 50 }, (_, index) => `late-${index + 11}`));
  expect(f.state().rows.has("row-1000")).toBe(true);
  expect(f.state().rows.size).toBeLessThanOrEqual(300);
}, 30_000);

it("asks a few times while answers take too long, and then no more", async () => {
  const f = await readFarBack();
  f.timesOut(true);
  const before = f.reads("session_transcript");
  await f.toEnd();
  for (let n = 1; n <= 30; n++) await f.push(12_877_000 + n);
  await f.later(120_000);
  const after = f.reads("session_transcript");
  expect(after - before).toBeLessThanOrEqual(5);
  await f.later(120_000);
  expect(f.reads("session_transcript")).toBe(after);
});

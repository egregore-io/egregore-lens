// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import type { NexusConversationRow } from "./chatContract";
import {
  orderConversationRows,
} from "./conversationOrder";
import { NexusUi } from "./runtime";

/** The copy that a phone keeps of its chats. */
const phone = vi.hoisted(() => ({ on: false, kept: new Map<string, unknown>() }));
vi.mock("@/lib/phoneCache", async (original) => ({ ...await original<object>(), phoneCacheActive: () => phone.on,
  phoneRead: async (key: string) => structuredClone(phone.kept.get(key)), phoneWrite: async (key: string, value: unknown) => { phone.kept.set(key, structuredClone(value)); } }));

const GATEWAY = "http://127.0.0.1:4100";
const LANE = { agentId: "agent", sessionId: "session" };
const BINDING = { gateway: GATEWAY, ...LANE };
const START = 1_797_600_000_000;
let ui: NexusUi;
afterEach(() => { phone.on = false; ui.dispose(); vi.useRealTimers(); });

type Entry = { kind: string; data: Record<string, unknown>; at: number; revision: number; ordinal: number };
type LiveRow = Record<string, unknown> & { id: string };

/** A long chat behind a stand-in Nexus. What happens goes out live at once, and is saved a little later, much of it in one revision. */
async function longChat(turns = 90) {
  vi.useFakeTimers();
  const saved: Entry[] = [];
  let waiting: Omit<Entry, "revision" | "ordinal">[] = [];
  let flush: ReturnType<typeof setTimeout> | null = null;
  let admitted = 1_000, seq = 0, savesAfter = 750;
  const listeners = new Map<string, (payload: unknown) => void>();
  const delivered: object[] = [];
  let untimed = false, refuses = false, lag = 0;
  let asleep = false, noTail: "" | "timed out" | "offline" = "", clock = 0;
  const emit = (payload: object) => asleep ? undefined : listeners.get("session-stream")!({ session: "one", gateway: GATEWAY, agentId: LANE.agentId, runtimeSessionId: LANE.sessionId, sourceGeneration: "g", ...payload });
  const commit = () => {
    flush = null;
    const revision = (saved.at(-1)?.revision ?? 0) + 1;
    saved.push(...waiting.map((entry, ordinal) => ({ ...entry, revision, ordinal })));
    waiting = [];
    emit({ op: "transcript_updated", latestSeq: admitted });
  };
  const save = (kind: string, data: Record<string, unknown>) => {
    admitted++;
    waiting.push({ kind, data: { ...data, createdAt: Date.now() }, at: Date.now() });
    flush ??= setTimeout(commit, savesAfter);
  };
  for (let turn = 1; turn <= turns; turn++) {
    const at = START + turn * 600_000;
    let ordinal = 0;
    const old = (kind: string, data: Record<string, unknown>, after: number) => saved.push({ kind, data: { ...data, createdAt: at + after }, at: at + after, revision: turn, ordinal: ordinal++ });
    old("user_input", { text: `Ask ${turn}`, messageId: `ask-${turn}`, clientMessageId: `ask-${turn}` }, 0);
    for (let k = 1; k <= 5; k++) {
      old("tool_call", { id: `old-${turn}-${k}`, tool: "Bash", title: "Bash", input: { command: `old ${turn} ${k}` }, status: "in_progress" }, k * 1000);
      old("tool_call", { id: `old-${turn}-${k}`, status: "completed", content: "open" }, k * 1000 + 400);
    }
    old("text", { text: `Reply ${turn}`, itemId: `reply-${turn}` }, 9000);
    old("turn_end", {}, 9500);
  }
  vi.setSystemTime(START + (turns + 1) * 600_000);
  const wire = (entry: Entry, head: number) => {
    const id = `nexus-hook:v1:file:${entry.revision}:${entry.ordinal}`;
    return { id, occurrenceId: id, messageId: null, role: "evidence", text: `Saved evidence · ${entry.kind}`, when: entry.at, tool: null,
      evidence: { binding: BINDING, recordingId: "rec", kind: entry.kind, label: "agent hook observation", nativeVersion: { fileIdentity: "file", branchId: "main", revision: head },
        entry: { revision: entry.revision, ordinal: entry.ordinal, branch_id: "main", created_at_ns: `${entry.at}000000`, record: { schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: id,
          payload: { version: 1, binding: BINDING, event: { document: { kind: entry.kind, data: entry.data } } } } } } };
  };
  // The backend keeps the live rows of a chat, and tells a reader who has them only what is new.
  let ring: LiveRow[] = [], ringSize = 200;
  const copies = new Map<string, LiveRow[]>();
  const tail = (held?: string) => {
    const revision = `tail-${seq}`;
    if (held === revision) return { events: [], tailRevision: revision, tailUnchanged: true };
    const before = held ? copies.get(held) : undefined;
    const now = ring.slice(-ringSize);
    copies.set(revision, now);
    if (before) return { events: now.filter(row => !before.includes(row)), tailRevision: revision, tailDelta: true };
    return { events: now, tailRevision: revision, ...(now.length ? { tailOrder: now.map(row => row.id) } : {}) };
  };
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    switch (verb) {
      case "status": return { configured: true, connected: true, gatewayUrl: GATEWAY, recordingMode: "gateway", sourceGeneration: "g", writeAuthenticated: true, localOperatorName: "Me", localOperatorProject: "p" };
      case "members": return { members: [{ name: "one", ...LANE, agent: "claude", presence: "online" }] };
      case "threads": return { threads: [] };
      case "queue_snapshot": return { sessionId: LANE.sessionId, commands: [], sourceGeneration: "g", seq: 1, revision: 1 };
      case "submission_recovery": return { sessionId: LANE.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
      case "prompt": return { sessionId: LANE.sessionId, clientMessageId: args.clientMessageId, commandId: `cmd-${args.clientMessageId}`, sourceGeneration: "g", accepted: true, delivery: "native", disposition: "acknowledged" };
      case "observe_tail": if (lag) await new Promise(done => setTimeout(done, lag * 0.7));
        if (noTail === "timed out") throw new Error("timed out");
        if (noTail) return { events: [], live: false, activityLive: false, turnActive: false, streamError: { closeCode: 1011, closeReason: null, count: 3 }, sourceGeneration: "g" }; return { ...tail(args.ifTailUnchanged as string | undefined), turnActive: false, live: true, activityLive: true, sourceGeneration: "g", ...(untimed ? { deliveryEpoch: "e", deliveryEvents: delivered } : {}) };
      case "session_transcript": {
        if (lag) await new Promise(done => setTimeout(done, lag));
        if (refuses && args.direction === "before" && args.anchorRowId) throw new Error("the page was refused");
        const after = args.direction === "after";
        const [at, began] = args.anchorRowId ? String(args.anchorRowId).split("-").slice(1).map(Number) : [null, 0];
        const newest = saved.at(-1)!.revision;
        const head = args.syncLatest || at === null ? newest : began!;
        const events = saved.filter(entry => entry.revision <= head);
        const limit = Number(args.limit ?? 40);
        const first = after ? at! : Math.max(0, (at ?? events.length) - limit);
        const last = !after ? at ?? events.length : args.syncLatest ? events.length : Math.min(events.length, at! + limit);
        return { mode: after ? "append" : "replace", events: events.slice(first, last).filter(({ kind }) => kind !== "thought").map(entry => wire(entry, head)), head: { root_id: "file", revision: head },
          has_before: first > 0, has_after: last < events.length, cursors: { before: { row_id: `p-${first}-${head}`, seq: null }, after: { row_id: `p-${last}-${head}`, seq: null } } };
      }
      default: return {};
    }
  });
  const open = () => new NexusUi({ backend: { invoke }, storage: { get: (_: string, fallback: unknown) => fallback, set: async () => {} }, fail: vi.fn(),
    events: { on: (stream: string, listener: (payload: unknown) => void) => { listeners.set(stream, listener); return () => listeners.delete(stream); } } } as unknown as PluginContext);
  ui = open();
  const wait = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let turn = 0; turn < 8; turn++) await new Promise<void>((done) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); done(); };
      channel.port2.postMessage(undefined);
    });
  };
  await ui.store.refresh();
  ui.retainSessionObserver("one", LANE.sessionId, LANE);
  await ui.bootstrapSession("one", LANE.sessionId, true, LANE);
  await wait(50);
  const lane = ui.sessionLaneKey("one", LANE);
  const state = () => ui.sessionStream.getSnapshot(lane);
  const live = (row: LiveRow) => {
    seq++;
    const id = `nexus-occurrence:v1:${row.id}`;
    const next = { from: null, tool: null, when: Date.now() + clock, ...row, id, occurrenceId: id, sourceSeq: String(seq), streamEventId: String(seq) } as LiveRow;
    const at = ring.findIndex(held => held.id === id);
    ring = at < 0 ? [...ring, next] : ring.map((held, index) => index === at ? { ...next, when: held.when } : held);
    emit({ op: "upsert", row: next, sourceSeq: String(seq), sourceEventId: String(seq) });
  };
  let steps = 0;
  const step = async (ms: number) => {
    const id = `step-${++steps}`, args = JSON.stringify({ command: `look ${steps}` });
    live({ id, messageId: null, role: "tool", text: "", tool: { id, name: "Bash", status: "running", args, result: "" } });
    save("tool_call", { id, tool: "Bash", title: "Bash", input: { command: `look ${steps}` }, status: "in_progress" });
    live({ id, messageId: null, role: "tool", text: "", tool: { id, name: "Bash", status: "done", args, result: "open" }, settled: true });
    save("tool_call", { id, status: "completed", content: "open" });
    await wait(ms);
  };
  const words = async (item: string, text: string) => {
    live({ id: item, messageId: item, role: "agent", text: "" });
    await wait(20);
    live({ id: item, messageId: item, role: "agent", text, settled: true });
    // An answer is saved in pieces, and a page can begin or end in the middle of it.
    for (const piece of text) save("text", { text: piece, itemId: item });
    save("turn_end", {});
    emit({ op: "turn_active", turnActive: false, turnEndObserved: true });
    await wait(50);
  };
  let commands = 10;
  /** The view of this chat stands at its end. */
  let atEnd = true, going: (() => void) | null = null;
  const look = () => {
    const page = state();
    if (atEnd && page.hasAfter) going ??= ui.returnToSessionEnd?.("one", LANE) ?? (void ui.refreshSessionDelta("one", LANE).catch(() => {}), () => {});
    else { going?.(); going = null; }
  };
  ui.sessionStream.subscribe(() => queueMicrotask(look));
  return {
    wait, state, live, save,
    /** The person's message as the agent takes it, live. */
    takes: (id: string, text: string) => {
      live({ id, messageId: id, role: "operator", text, settled: true });
      emit({ op: "delivery_status", delivery: { kind: "transcript_seen", stage: "in_context", state: "in_context", confirmedBy: "transcript", clientMessageId: id, clientMessageIds: [id], ts: Date.now(), agentId: LANE.agentId, sessionId: LANE.sessionId, deliveredSeq: 1, deliveryEpoch: "e" } });
    },
    /** Lens starts with the copy it kept of the chat from before, and reads the newest page. Of what came live, so many rows are left. */
    savedUpTo: () => saved.at(-1)!.revision,
    startsAgainWith: async (older: number, until = 90, heard = 0) => {
      ui.dispose();
      ui = open();
      await ui.store.refresh();
      ring = heard ? ring.slice(-heard) : [];
      ui.retainSessionObserver("one", LANE.sessionId, LANE);
      const before = saved.filter(({ revision }) => revision <= until).slice(-older);
      const rows = before.map((entry) => wire(entry, until)) as never[];
      ui.sessionStream.seed(lane, rows, false, 0, { canonicalRowIds: before.map((entry) => wire(entry, until).id), hasBefore: true, hasAfter: false, beforeCursor: { rowId: `p-${Math.max(0, until - older)}-${until}`, seq: null }, afterCursor: null, headRootId: "file", headRevision: until });
      await ui.bootstrapSession("one", LANE.sessionId, true, LANE);
      await wait(100);
    },
    reload: async () => {
      ui.dispose();
      ui = open();
      await ui.store.refresh();
      ui.retainSessionObserver("one", LANE.sessionId, LANE);
      if (phone.on) await ui.restoreKeptSession("one", LANE);
      await ui.bootstrapSession("one", LANE.sessionId, true, LANE);
      await wait(100);
    },
    savesAfter: (ms: number) => { savesAfter = ms; },
    /** Nexus says that a message was taken, and not when. */
    untimed: () => { untimed = true; },
    /** So many live rows the backend keeps. */
    keepsLive: (count: number) => { ringSize = count; },
    refusesPages: (yes: boolean) => { refuses = yes; },
    asked: (verb: string) => invoke.mock.calls.filter(([name]) => name === verb).length,
    /** Live rows that nobody was there to hear. */
    dropLive: (from: number, to: number) => { ring = ring.filter((_, index) => index < from || index >= to); },
    /** How long a read is on its way. */
    lag: (ms: number) => { lag = ms; },
    loseTail: (how: typeof noTail) => { noTail = how; },
    /** The agent's clock runs so far ahead. */
    clock: (ms: number) => { clock = ms; },
    /** Nothing that happens meanwhile reaches the page; when it wakes it reads anew. */
    sleep: (yes: boolean) => { asleep = yes; if (!yes) emit({ op: "transcript_updated", latestSeq: admitted }); },
    steps: async (count: number) => { for (let k = 0; k < count; k++) await step(7); },
    /** The agent works on without being asked. */
    speaks: async (n: number, count: number, ms = 200) => { for (let k = 0; k < count; k++) await step(ms); await words(`own-${n}`, `Own ${n}`); },
    /** A person's message from here, or from another place, and its answer. */
    ask: async (n: number, count: number, here = true, ms = 200) => {
      const id = `lens:${n}`, text = `Ask ${n}`;
      const createdAt = Date.now();
      const command = (name: string) => emit({ op: "queue_transition", queueSequence: ++commands, command: { commandId: `cmd-${id}`, clientMessageId: id, sessionId: LANE.sessionId, text, state: name, sequence: 1, revision: commands, createdAt, correlationOwned: here } });
      if (here) await ui.send("session", "one", text, { clientMessageId: id, sessionAuthority: LANE });
      command("queued"); await wait(50); command("started");
      save("user_input", { text, clientMessageId: id });
      live({ id, messageId: id, role: "operator", text, settled: true });
      const seen = { kind: "transcript_seen", stage: "in_context", state: "in_context", confirmedBy: "transcript", clientMessageId: id, clientMessageIds: [id], ...(untimed ? {} : { ts: Date.now() }), agentId: LANE.agentId, sessionId: LANE.sessionId, deliveredSeq: n, deliveryEpoch: "e" };
      delivered.push(seen);
      emit({ op: "delivery_status", delivery: seen });
      await wait(3);
      for (let k = 0; k < count; k++) await step(ms);
      await words(`answer-${id}`, `Reply ${n}`);
      command("completed");
      await wait(50);
    },
    /** Swipes up by so many pages. */
    up: async (pages: number) => { atEnd = false; look(); for (let page = 0; page < pages && state().hasBefore; page++) { await ui.loadEarlierSessionPage("one", LANE); await wait(20); } },
    toEnd: async (ms = 1_000) => { atEnd = true; look(); await wait(ms); },
    /** Every place where what is drawn is not what happened next, unless a divider says so. The newest must be the last. */
    wrong: () => {
      const truth: string[] = [];
      const answers = new Map<string, string>();
      for (const { kind, data } of [...saved, ...waiting]) if (kind === "text") answers.set(String(data.itemId), (answers.get(String(data.itemId)) ?? "") + String(data.text));
      for (const { kind, data } of [...saved, ...waiting]) {
        const id = kind === "text" ? answers.get(String(data.itemId))! : kind === "user_input" ? String(data.text) : String(data.id ?? "");
        if (id && truth.at(-1) !== id && !truth.includes(id)) truth.push(id);
      }
      const out: string[] = [];
      let before: string | null = null, divided = false;
      for (const row of ui.sessionConversationRows("one", "Me", LANE)) {
        divided ||= row.gapBefore === true;
        const id = row.tool?.id ?? row.body;
        if (!truth.includes(id)) continue;
        const step = before === null ? 1 : truth.indexOf(id) - truth.indexOf(before);
        if (divided ? step < 1 : step !== 1) out.push(`${before} > ${id}`);
        before = id;
        divided = false;
      }
      // Up there the newest wait, and are counted.
      if (state().waitingMessages ? !state().hasAfter : before !== truth.at(-1)) out.push(`${before} is last, not ${truth.at(-1)}`);
      return out;
    },
  };
}

/** A message sent from here and answered; swiped far up; two short answers meanwhile. */
async function sentThenSwipedUp() {
  const f = await longChat();
  await f.wait(1500);
  await f.speaks(1, 2); await f.wait(1500);
  await f.speaks(2, 0); await f.wait(1000);
  await f.ask(101, 0); await f.wait(2500);
  await f.up(14);
  await f.speaks(11, 3); await f.wait(1000);
  await f.speaks(12, 3); await f.wait(2500);
  return f;
}

it("keeps a sent message in its place while its reader is far up, and after the way back", async () => {
  const f = await sentThenSwipedUp();
  expect(f.state().hasAfter).toBe(true);
  expect(f.wrong()).toEqual([]);
  await f.toEnd();
  expect(f.state().hasAfter).toBe(false);
  expect(f.wrong()).toEqual([]);
  await f.wait(60_000);
  expect(f.wrong()).toEqual([]);
});

for (const [name, ms] of [["fast", 7], ["slow", 200]] as const) it(`misses nothing between new messages and many ${name} steps after that`, async () => {
  const f = await sentThenSwipedUp();
  await f.up(60);
  await f.speaks(13, 3); await f.speaks(14, 3); await f.wait(1500);
  await f.ask(111, 3); await f.wait(2500);
  expect(f.wrong()).toEqual([]);
  await f.speaks(60, 150, ms); await f.wait(3000);
  expect(f.wrong()).toEqual([]);
  await f.speaks(61, 320, ms); await f.wait(3000);
  expect(f.wrong()).toEqual([]);
  await f.toEnd();
  expect(f.wrong()).toEqual([]);
}, 60_000);

it("shows the newest answer after many steps at the end, and after a sleep", async () => {
  const f = await longChat();
  await f.speaks(1, 2); await f.ask(101, 3);
  await f.speaks(60, 150, 7);
  expect(f.wrong()).toEqual([]);
  await f.wait(3000);
  expect(f.wrong()).toEqual([]);
  await f.speaks(61, 320, 7); await f.wait(3000);
  expect(f.wrong()).toEqual([]);
  f.sleep(true); await f.speaks(65, 400, 7); await f.wait(3000);
  f.sleep(false); await f.wait(3000);
  expect(f.wrong()).toEqual([]);
  await f.ask(160, 3); await f.wait(2000);
  await f.ask(161, 3, false); await f.wait(2000);
  f.sleep(true); await f.ask(163, 3, false); await f.wait(5000);
  f.sleep(false); await f.wait(3000);
  expect(f.wrong()).toEqual([]);
}, 60_000);

it("shows the newest answer on the way back after many steps, and when it wakes after many more", async () => {
  const f = await longChat();
  await f.up(14);
  await f.speaks(64, 330, 7); await f.wait(2000);
  await f.toEnd();
  expect(f.wrong()).toEqual([]);
  f.sleep(true); await f.speaks(65, 400, 7); await f.wait(3000);
  f.sleep(false); await f.wait(3000);
  expect(f.wrong()).toEqual([]);
}, 60_000);

for (const how of ["timed out", "offline"] as const) for (const [name, ms] of [["right", 0], ["5 minutes ahead", 300_000], ["5 minutes behind", -300_000]] as const) {
  it(`keeps an answer that is not saved yet when the live part of the way back is ${how} and the agent's clock is ${name}`, async () => {
    const f = await sentThenSwipedUp();
    f.clock(ms);
    f.loseTail(how);
    await f.speaks(70, 0);
    await f.toEnd(100);
    expect(f.state().hasAfter).toBe(false);
    expect(f.wrong()).toEqual([]);
  });
}

for (const [name, ms] of [["right", 0], ["5 minutes ahead", 300_000], ["5 minutes behind", -300_000]] as const) {
  it(`shows an answer that is saved only a minute later, from an agent whose clock is ${name}`, async () => {
    const f = await sentThenSwipedUp();
    f.clock(ms);
    f.savesAfter(60_000);
    await f.speaks(70, 3);
    expect(f.wrong()).toEqual([]);
    await f.toEnd();
    expect(f.wrong()).toEqual([]);
    await f.wait(30_000);
    expect(f.wrong()).toEqual([]);
    await f.wait(40_000);
    expect(f.wrong()).toEqual([]);
  });
}

for (const late of [false, true]) it(`puts a message sent while the agent works where the recording has it, from the start${late ? ", also when the words before it come late" : ""}`, async () => {
  const f = await longChat(6);
  const order = () => ui.sessionConversationRows("one", "Me", LANE).slice(-4).map((row) => row.tool?.id ?? row.body);
  const words = (id: string, text: string, when: number) => f.live({ id, messageId: id, role: "agent", text, when, settled: true });
  const step = (status: string) => f.live({ id: "step", messageId: null, role: "tool", text: "", tool: { id: "step", name: "Bash", status, args: "{}", result: "" }, ...(status === "done" ? { settled: true } : {}) });
  const began = Date.now();
  if (!late) words("before", "Before", began);
  await f.wait(100);
  step("running");
  f.save("text", { text: "Before", itemId: "before" });
  f.save("tool_call", { id: "step", tool: "Bash", title: "Bash", input: {}, status: "in_progress" });
  await f.wait(200);
  f.takes("lens:mine", "Mine");
  f.save("user_input", { text: "Mine", messageId: "lens:mine", clientMessageId: "lens:mine" });
  if (late) words("before", "Before", began);
  await f.wait(50);
  expect(order().slice(-3)).toEqual(["Before", "step", "Mine"]);
  step("done");
  f.save("tool_call", { id: "step", status: "completed", content: "ok" });
  words("after", "After", Date.now());
  f.save("text", { text: "After", itemId: "after" });
  await f.wait(50);
  const expected = ["Before", "step", "Mine", "After"];
  expect(order()).toEqual(expected);
  await f.wait(2_000);
  expect(order()).toEqual(expected);
  await f.reload();
  expect(order()).toEqual(expected);
});

for (const far of [4, 45]) it(`keeps messages sent from here in their place after ${far} pages up, a way back and many steps, twice over`, async () => {
  const f = await longChat();
  const sentAndUp = async (n: number, pages: number) => {
    await f.speaks(n, 2); await f.speaks(n + 1, 0);
    await f.ask(n + 2, 0); await f.wait(2_500);
    await f.up(pages);
    expect(f.wrong()).toEqual([]);
    await f.speaks(n + 3, 3); await f.wait(1_000);
    await f.speaks(n + 4, 3); await f.wait(2_500);
    await f.toEnd();
    expect(f.wrong()).toEqual([]);
    const shown = ui.sessionConversationRows("one", "Me", LANE).map((row) => row.body);
    expect(shown.indexOf(`Ask ${n + 2}`)).toBe(shown.indexOf(`Reply ${n + 2}`) - 1);
    await f.speaks(n + 5, 150, 7); await f.wait(3_000);
    expect(f.wrong()).toEqual([]);
    await f.speaks(n + 6, 2); await f.wait(2_000);
    expect(f.wrong()).toEqual([]);
  };
  await sentAndUp(400, 4);
  await sentAndUp(407, far);
}, 60_000);

it("shows a sent message nowhere when only its earlier page has been read and is not loaded any more", async () => {
  const f = await longChat();
  await f.ask(500, 0);
  await f.speaks(501, 40, 7); await f.wait(3_000);
  await f.reload();
  const drawn = () => ui.sessionConversationRows("one", "Me", LANE).map((row) => row.body);
  await f.up(10);
  await f.toEnd();
  expect(drawn()).not.toContain("Ask 500");
  expect(f.wrong()).toEqual([]);
}, 60_000);

it("draws an answer once that the newest page cuts in two, and its question only when that is loaded too", async () => {
  const f = await longChat();
  const words = Array.from({ length: 30 }, (_, index) => `${index ? " " : ""}word${index}`);
  f.takes("lens:mine", "Mine");
  f.save("user_input", { text: "Mine", clientMessageId: "lens:mine" });
  for (const text of words) f.save("text", { text, itemId: "long" });
  f.live({ id: "long", messageId: "long", role: "agent", text: words.join(""), settled: true });
  await f.wait(2_000);
  await f.up(5);
  await f.speaks(1, 3); await f.speaks(2, 3); await f.wait(2_000);
  await f.toEnd();
  const drawn = () => ui.sessionConversationRows("one", "Me", LANE).map((row) => row.tool ? "step" : row.body);
  const after = [words.join(""), "step", "step", "step", "Own 1", "step", "step", "step", "Own 2"];
  expect(drawn()).toEqual(after);
  await f.up(1);
  expect(drawn().slice(-10)).toEqual(["Mine", ...after]);
});

it("does not take the opening of the page for the time a message was taken", async () => {
  const f = await longChat();
  f.untimed();
  await f.speaks(1, 2); await f.ask(409, 0); await f.speaks(2, 3); await f.speaks(3, 30, 7); await f.wait(2_000);
  await f.wait(60_000);
  await f.reload();
  expect(f.wrong()).toEqual([]);
  await f.speaks(4, 2); await f.wait(2_000);
  expect(f.wrong()).toEqual([]);
  await f.up(2);
  expect(ui.sessionConversationRows("one", "Me", LANE).map((row) => row.body)).toContain("Ask 409");
  expect(f.wrong()).toEqual([]);
});

const gaps = () => ui.sessionConversationRows("one", "Me", LANE).filter((row) => row.gapBefore).length;
/** The gap stays in sight as long as there is one. */
async function closeGap(f: Awaited<ReturnType<typeof longChat>>, side: "above" | "below") {
  let reads = 0;
  while (gaps() && reads < 30 && await ui.fillGap("one", LANE, side)) { reads++; await f.wait(20); }
  return reads;
}

it("joins the live rows of a followed chat to its newest saved page, with one read for all its views", async () => {
  const f = await longChat();
  await f.ask(501, 5); await f.speaks(502, 4); await f.speaks(503, 30, 7); await f.wait(2_000);
  await f.reload();
  // The live rows reach further back than that page. Nothing proves yet that they lead up to it.
  expect([f.wrong(), gaps()]).toEqual([[], 1]);
  const asked = f.asked("session_transcript");
  await Promise.all([ui.fillGap("one", LANE, "above"), ui.fillGap("one", LANE, "above")]);
  expect(f.asked("session_transcript")).toBe(asked + 1);
  await closeGap(f, "above");
  expect([f.wrong(), gaps(), f.state().hasAfter]).toEqual([[], 0, false]);
});

it("fills a real hole above the window", async () => {
  const f = await longChat();
  await f.speaks(502, 3); await f.speaks(503, 60, 7); await f.wait(2_000);
  f.dropLive(20, 40);
  await f.reload();
  expect([f.wrong(), gaps()]).toEqual([["step-19 > step-40"], 1]);
  await closeGap(f, "above");
  expect([f.wrong(), gaps(), f.state().hasAfter]).toEqual([[], 0, false]);
});

for (const [size, steps, heard] of [["short", 6, 12], ["long", 90, 90], ["very long", 260, 200]] as const) {
  it(`shows the answer from right before a restart to who follows the chat, with a ${size} turn begun by itself since`, async () => {
    const f = await longChat();
    await f.ask(501, 0);
    const kept = f.savedUpTo() - 9 - 1;
    await f.wait(20_000);
    for (let n = 0; n < 30; n++) f.save("thought", { text: "" });
    await f.speaks(502, 3); await f.wait(5_000);
    // Nobody typed this turn, and it is not over.
    for (let n = 0; n < 40; n++) f.save("thought", { text: "" });
    await f.steps(steps); await f.wait(2_000);
    await f.startsAgainWith(40, kept, heard);
    expect(gaps()).toBeGreaterThan(0);
    // The gap is near the end. Nobody scrolls. A turn is one line, so the view goes on until its screen is full.
    await closeGap(f, "above");
    const lines = () => ui.sessionConversationRows("one", "Me", LANE).filter((row) => !row.tool).length;
    for (let page = 0; page < 12 && lines() < 4; page++) { await ui.loadEarlierSessionPage("one", LANE, { keepsEnd: true }); await f.wait(20); }
    const names = ui.sessionConversationRows("one", "Me", LANE).map((row) => row.tool?.id ?? row.body);
    expect([names.filter((name) => /^(Ask|Reply|Own) 50/.test(name)), gaps(), f.state().hasAfter]).toEqual([["Ask 501", "Reply 501", "Own 502"], 0, false]);
    expect(f.wrong()).toEqual([]);
  });
}

it("closes the place between two saved pages where only thoughts are missing, without losing a row", async () => {
  const f = await longChat();
  // The agent was at work while Lens was started again. What it thought is saved, and never sent to Lens.
  for (let n = 0; n < 12; n++) f.save("thought", { text: "" });
  await f.speaks(501, 14, 7); await f.wait(2_000);
  await f.startsAgainWith(40);
  expect([f.wrong(), gaps()]).toEqual([[], 1]);
  const kept = ui.sessionConversationRows("one", "Me", LANE).map((row) => row.tool?.id ?? row.body);
  await closeGap(f, "above");
  expect([f.wrong(), gaps()]).toEqual([[], 0]);
  const now = ui.sessionConversationRows("one", "Me", LANE).map((row) => row.tool?.id ?? row.body);
  expect(kept.every((id) => now.includes(id))).toBe(true);
});

it("reads on below a window that gave its newest rows up, until the end is there", async () => {
  const f = await sentThenSwipedUp();
  expect(gaps()).toBe(1);
  const near = [...f.state().rows].filter(([, row]) => row.evidence).slice(-100).map(([id]) => id);
  expect(await ui.fillGap("one", LANE, "below")).toBe(true);
  // What stands near the gap is still there, and the gap has moved on.
  expect([near.every((id) => f.state().rows.has(id)), f.wrong(), gaps()]).toEqual([true, [], 1]);
  await closeGap(f, "below");
  await f.wait(1_000);
  expect([f.wrong(), gaps(), f.state().hasAfter, f.state().waitingMessages]).toEqual([[], 0, false, 0]);
});

it("reads on from the end of the window that is there, also after more pages up", async () => {
  const f = await sentThenSwipedUp();
  expect(await ui.fillGap("one", LANE, "below")).toBe(true);
  await f.up(4);
  expect([f.wrong(), gaps()]).toEqual([[], 1]);
  expect(await ui.fillGap("one", LANE, "below")).toBe(true);
  expect(f.wrong()).toEqual([]);
  await closeGap(f, "below");
  await f.wait(1_000);
  expect([f.wrong(), gaps()]).toEqual([[], 0]);
});

it("does not read on below while another view of the chat is open: its reader may be further up", async () => {
  const f = await sentThenSwipedUp();
  ui.retainSessionObserver("one", LANE.sessionId, LANE);
  const rows = f.state().rows;
  expect(await ui.fillGap("one", LANE, "below")).toBe(false);
  expect(f.state().rows).toBe(rows);
});

it("marks a gap whose read failed, and leaves the chat itself alone", async () => {
  const f = await longChat();
  await f.speaks(503, 40, 7); await f.wait(2_000);
  await f.reload();
  f.refusesPages(true);
  expect(await ui.fillGap("one", LANE, "above")).toBe(false);
  expect(f.state().gapFailed).toBe(true);
  f.refusesPages(false);
  await f.speaks(504, 1); await f.wait(2_000);
  expect([f.wrong(), f.state().gapFailed]).toEqual([[], true]);
  await closeGap(f, "above");
  expect([f.wrong(), gaps(), f.state().gapFailed]).toEqual([[], 0, false]);
});

/** A full chat, and somebody who reads some pages up in it. */
const readsUp = async (pages: number, fills: number) => {
  const f = await longChat(30);
  let n = 5000;
  await f.speaks(n++, 80, 7); await f.speaks(n++, 2); await f.ask(n++, 2); await f.wait(3_000);
  for (let k = 0; k < 8; k++) await f.speaks(n++, 5);
  const leave = ui.readFurtherUp("one", LANE);
  await f.up(pages);
  for (let k = 0; k < fills; k++) { await ui.fillGap("one", LANE, "above"); await f.wait(50); }
  await f.wait(3_000);
  const drawn = () => ui.sessionConversationRows("one", "Me", LANE).map((row) => row.tool?.id ?? row.body);
  return { ...f, leave, drawn, more: async (answers: number, steps = 4) => { for (let k = 0; k < answers; k++) await f.speaks(n++, steps, 7); } };
};

for (const [pages, fills] of [[0, 0], [0, 3], [1, 1], [2, 0], [5, 3]] as const) {
  it(`keeps every row of who reads ${pages} pages up after ${fills} reads of a gap, through answers and sleep`, async () => {
    const f = await readsUp(pages, fills);
    const was = f.drawn();
    const kept = () => was.filter((name) => !f.drawn().includes(name));
    await f.more(1); await f.wait(1_500);
    expect([kept(), f.wrong()]).toEqual([[], []]);
    await f.more(20); await f.wait(1_500);
    expect([kept(), f.wrong()]).toEqual([[], []]);
    f.sleep(true); await f.more(10, 8); await f.wait(60_000); f.sleep(false); await f.wait(3_000);
    expect(kept()).toEqual([]);
  });
}

it("lets new messages wait once a reader's chat is as large as it may be, and is small again at the end", async () => {
  const f = await readsUp(1, 0);
  const was = f.drawn();
  await f.more(12, 60); await f.wait(1_500);
  expect([was.filter((name) => !f.drawn().includes(name)), f.state().hasAfter, f.state().rows.size <= 1200]).toEqual([[], true, true]);
  expect(f.state().waitingMessages).toBeGreaterThan(0);
  f.leave(); await f.toEnd(2_000);
  await f.more(1); await f.wait(1_500);
  expect([f.wrong(), f.state().hasAfter, f.state().rows.size <= 300]).toEqual([[], false, true]);
});

const gone = (was: string[], now: string[]) => was.filter((name) => !now.includes(name));

for (const [how, came] of [
  ["in pieces", { op: "append_text", rowId: "piece", delta: "One more" }],
  ["whole", { op: "upsert", rowId: "piece", row: { id: "piece", messageId: "piece", role: "agent", text: "One more", tool: null, when: 0 } }],
] as const) it(`keeps every row of a reader when a chat that is as large as it may be gets an answer ${how}`, async () => {
  const f = await readsUp(2, 0);
  let size = 0;
  const lane = ui.sessionLaneKey("one", LANE), store = ui.sessionStream;
  for (let n = 0; store.getSnapshot(lane).rows.size < 1200; n++) store.apply({ op: "upsert", session: lane, row: { id: `more-${n}`, messageId: `more-${n}`, role: "agent", text: `More ${n}`, tool: null, when: Date.now() + n, settled: true } } as never);
  size = store.getSnapshot(lane).rows.size;
  const was = f.drawn();
  store.apply({ session: lane, ...came } as never);
  expect([size, gone(was, f.drawn()), f.state().hasAfter]).toEqual([1200, [], true]);
});

it("keeps every row of a reader when a read brings more than a chat may hold", async () => {
  const f = await readsUp(2, 0);
  const lane = ui.sessionLaneKey("one", LANE), store = ui.sessionStream;
  for (let n = 0; store.getSnapshot(lane).rows.size < 1190; n++) store.apply({ op: "upsert", session: lane, row: { id: `more-${n}`, messageId: `more-${n}`, role: "agent", text: `More ${n}`, tool: null, when: Date.now() + n, settled: true } } as never);
  const was = f.drawn();
  // Live rows that were heard again, without a page.
  const heard = Array.from({ length: 30 }, (_, n) => ({ id: `heard-${n}`, messageId: `heard-${n}`, role: "agent", text: `Heard ${n}`, tool: null, when: Date.now() + 5_000 + n, settled: true }));
  store.seed(lane, heard as never, false, store.getSnapshot(lane).revision);
  expect([gone(was, f.drawn()), f.state().hasAfter, f.state().rows.size <= 1200]).toEqual([[], true, true]);
  f.leave(); await f.toEnd(2_000);
  // What did not fit has waited.
  expect(f.drawn().slice(-30)).toEqual(heard.map(({ text }) => text));
});

for (const pages of [3, 6, 9, 14, 20]) it(`gives up what stands last when somebody reads ${pages} pages up in a chat that is as large as it may be`, async () => {
  const f = await readsUp(0, 0);
  f.keepsLive(800);
  // Much of it was only heard live, and stands beside its saved rows.
  await f.more(24, 7); await f.wait(2_000);
  await f.up(pages); await f.wait(1_500);
  for (let page = 0; page < 6; page++) { await ui.loadEarlierSessionPage("one", LANE); await f.wait(20); }
  const was = f.drawn().slice(0, 40);
  f.sleep(true); await f.more(1); await f.wait(10_000); f.sleep(false); await f.wait(3_000);
  // The newest wait there.
  expect([gone(was, f.drawn()), f.wrong().filter((what) => !(f.state().hasAfter && what.includes(" is last"))), f.state().rows.size <= 1200]).toEqual([[], [], true]);
  // It is one piece. With live rows left below it, to read one gap would open another, without end.
  expect(gaps()).toBe(0);
});

for (const [answers, steps, pages] of [[24, 7, 6], [12, 20, 10], [60, 9, 18]] as const) it(`comes to an end with its reads, ${pages} pages up in a full chat with ${answers} live answers`, async () => {
  const f = await longChat(150);
  f.keepsLive(800);
  let n = 5000;
  await f.speaks(n++, 80, 7);
  for (let k = 0; k < answers; k++) await f.speaks(n++, steps, 7);
  await f.wait(2_000);
  await f.reload();
  for (let k = 0; k < 5; k++) { await ui.fillGap("one", LANE, "above"); await f.wait(20); }
  await f.speaks(n++, 4, 7); await f.wait(1_500);
  ui.readFurtherUp("one", LANE);
  await f.up(pages); await f.wait(1_500);
  f.sleep(true); await f.speaks(n++, 5); await f.wait(10_000); f.sleep(false); await f.wait(3_000);
  // As the view does with a gap that is near: page after page, as long as there is more to ask for.
  const sides = () => new Set(ui.sessionConversationRows("one", "Me", LANE).flatMap((row) => row.gapBefore ? [row.gapReadsOn ? "below" as const : "above" as const] : []));
  let reads = 0;
  for (let more = true; more && reads < 60;) {
    more = false;
    for (const side of sides()) if (await ui.fillGap("one", LANE, side)) { more = true; reads++; await f.wait(20); }
  }
  expect(reads).toBeLessThan(60);
});

/** Whatever a reader and an agent do, one after the other: what is drawn is true, or a gap says where it is not. */
const WALKS = [...Array.from({ length: 40 }, (_, index) => [index + 1, 30, 14]), ...[1, 4, 5, 8, 12, 13, 17, 20, 21, 24, 27, 28, 32, 33, 36, 41, 45, 46, 48, 49, 52, 53, 55, 57].map((seed) => [seed, 90, 60])] as const;
for (const [seed, turns, moveCount] of WALKS) it(`draws a true chat through anything, walk ${seed} of ${moveCount} moves`, async () => {
  let turn = seed * 7919;
  const pick = (of: number) => { turn = (turn * 1103515245 + 12345) & 0x7fffffff; return (turn >> 8) % of; };
  const f = await longChat(turns);
  if (seed % 2) f.untimed();
  phone.kept.clear(); phone.on = seed % 4 < 2;
  let n = 5000;
  let leave: (() => void) | null = null;
  await f.speaks(n++, 2); await f.ask(n++, 1); await f.speaks(n++, 60, 7);
  await f.wait(100_000 * (1 + pick(3)));
  await f.speaks(n++, 3); await f.wait(2_000);
  await f.reload();
  const slow = (what: Promise<unknown>) => { void what.catch(() => {}); return pick(3) === 0 ? f.wait(10) : f.wait(400); };
  const pages = async (count: number) => { for (let k = 0; k < count; k++) await slow(ui.loadEarlierSessionPage("one", LANE)); };
  f.lag(60);
  const moves = [
    () => f.speaks(n++, pick(5)),
    () => f.ask(n++, pick(3), pick(2) === 0),
    () => f.speaks(n++, 40 + pick(120), 7),
    async () => { leave ??= ui.readFurtherUp("one", LANE); await f.up(0); await pages(1 + pick(5)); },
    async () => { leave ??= ui.readFurtherUp("one", LANE); await f.up(0); await pages(1 + pick(3)); },
    () => slow(ui.fillGap("one", LANE, "above")),
    () => slow(ui.fillGap("one", LANE, "below")),
    async () => { leave?.(); leave = null; await f.toEnd(); },
    () => f.wait(1_000 * (1 + pick(120))),
    async () => {
      f.sleep(true);
      for (let count = 1 + pick(6); count > 0; count--) { await f.speaks(n++, 5); await f.wait(1_000 * pick(20)); }
      f.sleep(false);
      await f.wait(1_500);
    },
    async () => { leave = null; f.lag(0); await f.reload(); f.lag(60); },
    async () => { if (!leave) await pages(1 + pick(2)); },
    async () => { for (let k = 0; k < 4; k++) await slow(ui.fillGap("one", LANE, "above")); },
  ];
  const done: number[] = [];
  for (let count = 0; count < moveCount; count++) {
    const move = pick(moves.length);
    done.push(move);
    await moves[move]!();
    await f.wait(pick(2) ? 500 : 1_500);
    // Below a window that gave its newest rows up they are only counted. And an answer that the window cuts in two can read like an old one.
    const wrong = f.wrong().filter((what) => !(f.state().hasAfter && what.includes(" is last")) && !/(Reply|Own|Ask) [5-9]\d{0,2}( |$)/.test(what));
    expect([done, wrong]).toEqual([done, []]);
  }
}, 60_000);

it("does not count steps from before a message as its own", () => {
  const row = (key: string, at: number, order: NexusConversationRow["order"]) => ({ key, author: "one", authorKind: "claude", sessionId: null, mine: key === "ask", body: key, when: at, order }) as NexusConversationRow;
  const step = (at: number) => row(`step-${at}`, at, { kind: "arrival", tsMs: at, placeByOrder: true });
  const rows = [row("saved", 1, { kind: "pact", fileIdentity: "file", revision: 1, ordinal: 0 }), row("ask", 20, { kind: "transcript", tsMs: 20 }), step(10), step(11), step(21), step(22)];
  expect(orderConversationRows(rows).map(({ key }) => key)).toEqual(["saved", "step-10", "step-11", "ask", "step-21", "step-22"]);
});

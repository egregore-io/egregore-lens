import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeHistoryController } from "./bridgeHistory";
import { BridgeLiveHub, joinHistoryWithBridgeRows, type BridgeLiveTransport } from "./bridgeChatReader";
import {
  orderConversationRows,
} from "./conversationOrder";

type Listener = Parameters<BridgeLiveTransport["onEvent"]>[0];
type Json = Record<string, unknown>;

const WHERE = { agentId: "a_worker", sessionId: "s_worker" };
const NAMES = { author: "worker", me: "person" };
const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

const block = (stepNumber: number | null, text: string, more: Json = {}): Json => ({
  blockId: `b_${text}`, type: "text", stepNumber, stepId: stepNumber === null ? null : `st_${stepNumber}`,
  helperId: null, callId: null, finished: true, truncated: false, text, createdAt: 1000 + (stepNumber ?? 0), ...more,
});
const turn = (turnId: string, blocks: Json[], more: Json = {}): Json => ({
  turnId, status: "finalized", firstStep: null, lastStep: null, startedAt: 1000, finalizedAt: 2000,
  messages: [{ id: `m_${turnId}`, ordinal: 0, role: "assistant", author: "worker", createdAt: 1000, finalizedAt: 2000, blocks }], ...more,
});
const page = (turns: Json[], more: Json = {}): Json => ({
  ...WHERE, recordingSource: "pact", livePosition: { bootId: "boot", liveSeq: 0 }, contiguousFinishedStep: null, turns, openTurn: null, hasMore: false, nextBefore: null, ...more,
});
const piece = (liveSeq: number, step: number, text: string, more: Json = {}): Json => ({
  event: "live.piece", ...WHERE, bootId: "boot", liveSeq, step, turnId: "t_open", occurredAt: 5000 + liveSeq,
  data: { pieceKind: "text", stepId: `st_${step}`, payload: { delta: text }, ...more },
});

/** Nexus answers each question when the test says so. */
function nexus() {
  let tell: Listener = () => {};
  const asked: Array<{ params: Json; answer: (value: Json) => void; refuse: (why: string) => void }> = [];
  const hub = new BridgeLiveHub({
    status: async () => ({ available: false, reason: "connecting" }),
    request: ((_method: string, query: { params: Json }) => new Promise(resolve => asked.push({
      params: query.params, answer: result => resolve({ ok: true, result }), refuse: error => resolve({ ok: false, error }),
    }))) as unknown as BridgeLiveTransport["request"],
    onEvent(listener) { tell = listener; return () => { tell = () => {}; }; },
  });
  const chat = new BridgeHistoryController(hub);
  chat.start(); hub.start();
  stops.push(() => { chat.stop(); hub.stop(); });
  const connect = (daemonBootId = "boot") => {
    tell({ type: "status", status: { available: true, daemonBootId, capabilities: ["history", "live_wal"] } } as never);
    tell({ type: "subscribed", daemonBootId, snapshot: null, replay: [] } as never);
  };
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  return {
    chat, asked, connect, settle,
    away: () => tell({ type: "status", status: { available: false, reason: "bridge_socket_closed" } } as never),
    gap: () => tell({ type: "gap" } as never),
    live: (frame: Json) => tell({ type: "event", event: "live.piece", data: frame } as never),
    texts: () => orderConversationRows(chat.rowsForSession(WHERE.agentId, WHERE.sessionId, NAMES) ?? []).map(row => row.body),
    steps: () => hub.openSessionStepCount(WHERE.agentId, WHERE.sessionId),
    state: () => chat.sessionState(WHERE.agentId, WHERE.sessionId),
  };
}

describe("a chat put together from what is saved and what is live", () => {
  it("keeps the order when a later step is saved before an earlier one, also behind rows without a number", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.live(piece(1, 6, "six, still running"));
    n.asked[0]!.answer(page([turn("t_open", [block(5, "five"), block(7, "seven")]), turn("t_old", [block(null, "old")])]));
    await n.settle();
    expect(n.texts()).toEqual(["old", "five", "six, still running", "seven"]);
  });

  it("puts the beginning of an open answer before the pieces that came while it was read", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.live(piece(3, 9, "three"));
    n.asked[0]!.answer(page([], { livePosition: { bootId: "boot", liveSeq: 3 }, openTurn: {
      turnId: "t_open", startedAt: 5000, ended: false, frames: [piece(1, 9, "one "), piece(2, 9, "two "), piece(3, 9, "three")],
    } }));
    await n.settle();
    expect(n.texts()).toEqual(["one two three"]);
  });

  it("does not lift a message that has arrived to the top of the chat", () => {
    const sent = { key: "local", clientMessageId: "c_1", body: "mine", outgoingStatus: "sending", when: 1 };
    const saved = [{ key: "a", body: "first", when: 1 }, { key: "b", clientMessageId: "c_1", body: "mine", when: 2, bridgeFinished: true }];
    const rows = joinHistoryWithBridgeRows([sent] as never[], saved as never[]) as Array<{ body: string }>;
    expect(rows.map(row => row.body)).toEqual(["first", "mine"]);
  });

  it("gives two blocks of one step a key each", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_1", [block(4, "before the tool"), block(4, "after the tool")])]));
    await n.settle();
    const keys = n.chat.rowsForSession(WHERE.agentId, WHERE.sessionId, NAMES)!.map(row => row.key);
    expect(new Set(keys).size).toBe(2);
  });

  it("reads again after the bridge went away while the chat was being read", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.away(); n.asked[0]!.refuse("bridge_socket_closed"); await n.settle();
    n.connect(); await n.settle();
    expect(n.asked).toHaveLength(2);
    n.asked[1]!.answer(page([turn("t_1", [block(1, "there")])])); await n.settle();
    expect(n.state()?.status).toBe("ready");
  });

  it("reads what was finished while the bridge was away", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_1", [block(1, "before")])])); await n.settle();
    n.away(); n.connect(); await n.settle();
    expect(n.asked).toHaveLength(2);
  });

  it("keeps the earlier pages, and what is shown, while it reads again", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_2", [block(2, "two")])], { hasMore: true, nextBefore: "older" })); await n.settle();
    void n.chat.loadEarlier(WHERE.agentId, WHERE.sessionId);
    n.asked[1]!.answer(page([turn("t_1", [block(1, "one")])])); await n.settle();
    n.gap(); await n.settle();
    expect(n.texts()).toEqual(["one", "two"]);
    n.asked[2]!.answer(page([turn("t_3", [block(3, "three")]), turn("t_2", [block(2, "two")])], { hasMore: true, nextBefore: "older" })); await n.settle();
    expect(n.texts()).toEqual(["one", "two", "three"]);
  });

  it("stays filled while Nexus starts again", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_1", [block(1, "there")])])); await n.settle();
    n.connect("another boot"); await n.settle();
    expect(n.texts()).toEqual(["there"]);
  });

  it("says when earlier pages could not be read", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_2", [block(2, "two")])], { hasMore: true, nextBefore: "older" })); await n.settle();
    vi.useFakeTimers();
    try {
      const first = n.chat.loadEarlier(WHERE.agentId, WHERE.sessionId);
      n.asked[1]!.refuse("busy");
      await first;
      expect(n.state()?.error).toBeNull();
      expect(n.texts()).toEqual(["two"]);

      await vi.advanceTimersByTimeAsync(1000);
      expect(n.asked[2]!.params).toMatchObject({ before: "older" });
      n.asked[2]!.refuse("busy");
      await vi.advanceTimersByTimeAsync(0);
      expect(n.state()?.olderError).toBeTruthy();
      expect(n.state()?.error).toBe(n.state()?.olderError);
      expect(n.texts()).toEqual(["two"]);

      const retry = n.chat.retryEarlier(WHERE.agentId, WHERE.sessionId);
      expect(n.asked[3]!.params).toMatchObject({ before: "older" });
      n.asked[3]!.answer(page([turn("t_1", [block(1, "one")])]));
      await retry;
      expect(n.state()?.error).toBeNull();
      expect(n.texts()).toEqual(["one", "two"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not build saved rows anew for every live piece", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_1", [block(1, "there")])])); await n.settle();
    const first = n.chat.rowsForSession(WHERE.agentId, WHERE.sessionId, NAMES)![0];
    n.live(piece(1, 2, "new"));
    expect(n.chat.rowsForSession(WHERE.agentId, WHERE.sessionId, NAMES)![0]).toBe(first);
  });

  it("shows no hole when more was finished while the bridge was away than one page holds", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_1", [block(1, "one")])])); await n.settle();
    n.away(); n.connect(); await n.settle();
    n.asked[1]!.answer(page([turn("t_5", [block(5, "five")]), turn("t_4", [block(4, "four")])], { hasMore: true, nextBefore: "before four" })); await n.settle();
    void n.chat.loadEarlier(WHERE.agentId, WHERE.sessionId); await n.settle();
    expect(n.asked[2]!.params).toMatchObject({ before: "before four" });
    n.asked[2]!.answer(page([turn("t_3", [block(3, "three")]), turn("t_2", [block(2, "two")]), turn("t_1", [block(1, "one")])])); await n.settle();
    expect(n.texts()).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("fills the hole after an absence also when earlier pages were already open", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_2", [block(2, "two")])], { hasMore: true, nextBefore: "before two" })); await n.settle();
    void n.chat.loadEarlier(WHERE.agentId, WHERE.sessionId); await n.settle();
    n.asked[1]!.answer(page([turn("t_1", [block(1, "one")])])); await n.settle();
    n.away(); n.connect(); await n.settle();
    n.asked[2]!.answer(page([turn("t_5", [block(5, "five")]), turn("t_4", [block(4, "four")])], { hasMore: true, nextBefore: "before four" })); await n.settle();
    void n.chat.loadEarlier(WHERE.agentId, WHERE.sessionId); await n.settle();
    expect(n.asked[3]?.params).toMatchObject({ before: "before four" });
    n.asked[3]!.answer(page([turn("t_3", [block(3, "three")]), turn("t_2", [block(2, "two")]), turn("t_1", [block(1, "one")])])); await n.settle();
    expect(n.texts()).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("does not bring back what was taken away by a rewind", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([turn("t_3", [block(3, "taken back")]), turn("t_2", [block(2, "two")]), turn("t_1", [block(1, "one")])])); await n.settle();
    n.gap(); await n.settle();
    n.asked[1]!.answer(page([turn("t_4", [block(4, "instead")]), turn("t_2", [block(2, "two")])], { hasMore: true, nextBefore: "older" })); await n.settle();
    expect(n.texts()).toEqual(["one", "two", "instead"]);
  });

  it("reads the saved turn once it is recorded, and lets its live steps go", async () => {
    const n = nexus(); n.connect();
    n.chat.openSession(WHERE.agentId, WHERE.sessionId);
    n.asked[0]!.answer(page([])); await n.settle();
    n.live(piece(1, 1, "done"));
    n.live(piece(2, 1, "", { pieceKind: "turn_recorded" })); await n.settle();
    expect(n.asked).toHaveLength(2);
    n.asked[1]!.answer(page([turn("t_open", [block(1, "done")], { complete: true })])); await n.settle();
    expect(n.texts()).toEqual(["done"]);
    expect(n.steps()).toBe(0);
  });
});

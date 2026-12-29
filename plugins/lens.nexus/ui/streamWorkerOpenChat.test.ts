import { describe, expect, it, vi } from "vitest";
import { LiveStreamClient } from "./liveStreamClient";
import {
  admitsRawStreamMutation,
  applyLiveStreamEvent,
  beginLaneRead,
  createLiveStreamState,
  flushLiveStreamPatches,
  normalizeReadReply,
  setLiveStreamAuthority,
  type EmittedPatchBatch,
  type RawStreamInput,
} from "./liveStreamReducer";

class FakeWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  posted: unknown[] = [];
  postMessage(msg: unknown): void {
    this.posted.push(msg);
  }
  terminate(): void {}
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe("LiveStreamClient open-chat state mirror", () => {
  it("reconstructs non-cumulative chunks and metadata updates only for visible lanes, drops closed lanes, and clears on reset", () => {
    const worker = new FakeWorker();
    const client = new LiveStreamClient({
      createWorker: () => worker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });

    const states: Array<{ rev: number; text: string | undefined; optimistic?: boolean }> = [];
    const onReset = vi.fn();
    client.subscribeChatState("open-lane", (s) => {
      states.push({
        rev: s.rev,
        text: s.rows.get("m1")?.text,
        optimistic: s.rows.get("m1")?.optimistic,
      });
    });
    client.subscribeRailReset(onReset);
    client.start();
    client.setVisibleLanes(["open-lane"], 300);

    // Closed lane patches never allocate UI row state.
    const closedBatch: EmittedPatchBatch = {
      seq: 1,
      authorityEpoch: 0,
      clientEpoch: 0,
      hasMore: false,
      rail: [],
      chats: [
        {
          laneKey: "closed-lane",
          rev: 1,
          upserts: [{ id: "c1", role: "assistant", text: "hidden", when: 1, revision: 1 }],
          removedIds: [],
        },
      ],
    };
    worker.emit({ type: "patch", batch: closedBatch });
    expect(client.getChatState("closed-lane")).toBeUndefined();

    // Visible lane reconstructs bounded textChunks and wholesale metadata updates.
    worker.emit({
      type: "patch",
      batch: {
        seq: 2,
        authorityEpoch: 0,
        clientEpoch: 0,
        hasMore: false,
        rail: [],
        chats: [
          {
            laneKey: "open-lane",
            rev: 1,
            upserts: [],
            textChunks: [
              { rowId: "m1", revision: 1, offset: 0, totalLength: 11, text: "Hello ", done: false },
            ],
            removedIds: [],
            orderIds: ["m1"],
            turnActive: true,
            turnFailed: false,
          },
        ],
      } satisfies EmittedPatchBatch,
    });
    worker.emit({
      type: "patch",
      batch: {
        seq: 3,
        authorityEpoch: 0,
        clientEpoch: 0,
        hasMore: false,
        rail: [],
        chats: [
          {
            laneKey: "open-lane",
            rev: 2,
            upserts: [],
            textChunks: [
              { rowId: "m1", revision: 1, offset: 6, totalLength: 11, text: "world", done: true },
            ],
            metadataUpdates: [
              { id: "m1", revision: 2, role: "assistant", when: 10, settled: true },
            ],
            removedIds: [],
            turnActive: false,
            turnFailed: false,
          },
        ],
      } satisfies EmittedPatchBatch,
    });
    expect(client.getChatState("open-lane")?.rows.get("m1")).toMatchObject({
      text: "Hello world",
      settled: true,
    });
    expect(client.getChatState("open-lane")?.orderIds).toEqual(["m1"]);
    expect(client.getChatState("open-lane")?.turnActive).toBe(false);
    expect(states).toHaveLength(2);

    // Closing the lane immediately drops retained UI rows.
    client.setVisibleLanes([], 300);
    expect(client.getChatState("open-lane")).toBeUndefined();

    // Reopen + reset clears chat state and notifies reset listeners.
    client.setVisibleLanes(["open-lane"], 300);
    worker.emit({
      type: "patch",
      batch: {
        seq: 4,
        authorityEpoch: 0,
        clientEpoch: 0,
        hasMore: false,
        rail: [],
        chats: [
          {
            laneKey: "open-lane",
            rev: 3,
            upserts: [{ id: "m2", role: "assistant", text: "after reopen", when: 20, revision: 3 }],
            removedIds: [],
          },
        ],
      } satisfies EmittedPatchBatch,
    });
    expect(client.getChatState("open-lane")?.rows.get("m2")?.text).toBe("after reopen");
    client.reset();
    expect(client.getChatState("open-lane")).toBeUndefined();
    expect(onReset).toHaveBeenCalledTimes(1);

    client.dispose();
  });

  it("ref-counts visible lanes across multiple open panes so closing one pane keeps shared state alive", () => {
    const worker = new FakeWorker();
    const client = new LiveStreamClient({
      createWorker: () => worker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    const refs = new Map<string, number>();
    const retain = (laneKey: string) => {
      refs.set(laneKey, (refs.get(laneKey) ?? 0) + 1);
      client.setVisibleLanes([...refs.keys()]);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const next = (refs.get(laneKey) ?? 1) - 1;
        if (next <= 0) refs.delete(laneKey);
        else refs.set(laneKey, next);
        client.setVisibleLanes([...refs.keys()]);
      };
    };

    client.start();
    const r1 = retain("shared-lane");
    const r2 = retain("shared-lane");
    worker.emit({
      type: "patch",
      batch: {
        seq: 1,
        authorityEpoch: 0,
        clientEpoch: 0,
        hasMore: false,
        rail: [],
        chats: [
          {
            laneKey: "shared-lane",
            rev: 1,
            upserts: [{ id: "m1", role: "assistant", text: "shared", when: 1, revision: 1 }],
            removedIds: [],
          },
        ],
      } satisfies EmittedPatchBatch,
    });
    expect(client.getChatState("shared-lane")?.rows.get("m1")?.text).toBe("shared");

    r1();
    r1(); // idempotent double release
    expect(client.getChatState("shared-lane")?.rows.get("m1")?.text).toBe("shared");

    r2();
    expect(client.getChatState("shared-lane")).toBeUndefined();

    client.dispose();
  });

  it("replays visible lanes and rowLimit on reset, emits standalone turn_active(true), and fences stale pre-hide patches across reopen", () => {
    let state = createLiveStreamState();
    let clientEpoch = 0;
    const delayedBatches: EmittedPatchBatch[] = [];
    let holdDelivery = false;

    const worker = new FakeWorker();
    const origPost = worker.postMessage.bind(worker);
    worker.postMessage = (msg: unknown) => {
      origPost(msg);
      const m = msg as Record<string, unknown>;
      if (m.type === "reset") {
        clientEpoch = typeof m.clientEpoch === "number" ? m.clientEpoch : clientEpoch;
        state = createLiveStreamState();
        state.clientEpoch = clientEpoch;
        return;
      }
      if (m.type === "set_visible") {
        applyLiveStreamEvent(state, m as unknown as RawStreamInput);
        return;
      }
      if (m.type === "frame_ack") {
        applyLiveStreamEvent(state, m as unknown as RawStreamInput);
      }
    };
    const deliver = (nowMs: number) => {
      const batch = flushLiveStreamPatches(state, nowMs);
      if (!batch) return null;
      if (holdDelivery) delayedBatches.push(batch);
      else worker.emit({ type: "patch", batch });
      return batch;
    };

    const client = new LiveStreamClient({
      createWorker: () => worker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    client.start();
    client.setVisibleLanes(["lane-x"], 2);

    // (2) Standalone turn_active(true) with no rows must emit a chat patch so UI never stays stale false.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-x",
      agentId: "a1",
      op: "turn_active",
      turnActive: true,
    });
    const turnBatch = deliver(100);
    expect(turnBatch?.chats[0]?.turnActive).toBe(true);
    expect(client.getChatState("lane-x")?.turnActive).toBe(true);

    // (1) Reset must replay visible lanes and rowLimit so subsequent upserts arrive without remounting.
    client.reset();
    expect(client.getChatState("lane-x")).toBeUndefined();
    expect(state.visibleLanes.has("lane-x")).toBe(true);
    expect(state.visibleRowLimit).toBe(2);
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-x",
      agentId: "a1",
      op: "upsert",
      row: { id: "r1", role: "assistant", text: "after reset", when: 1 },
    });
    deliver(200);
    expect(client.getChatState("lane-x")?.rows.get("r1")?.text).toBe("after reset");

    // (3) Pre-hide patch queued in flight must be dropped after same-lane reopen, while fresh patch applies.
    holdDelivery = true;
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-x",
      agentId: "a1",
      op: "upsert",
      row: { id: "stale", role: "assistant", text: "from prior opening", when: 2 },
    });
    const staleBatch = deliver(300)!;
    expect(staleBatch.chats[0]?.upserts[0]?.id).toBe("stale");

    client.setVisibleLanes([], 2);
    expect(client.getChatState("lane-x")).toBeUndefined();
    client.setVisibleLanes(["lane-x"], 2);

    // Delayed pre-hide batch arrives after reopen.
    worker.emit({ type: "patch", batch: delayedBatches.shift()! });
    expect(client.getChatState("lane-x")).toBeUndefined();

    // Fresh post-reopen patch applies cleanly.
    holdDelivery = false;
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-x",
      agentId: "a1",
      op: "upsert",
      row: { id: "fresh", role: "assistant", text: "from new opening", when: 3 },
    });
    deliver(400);
    expect(client.getChatState("lane-x")?.rows.has("stale")).toBe(false);
    expect(client.getChatState("lane-x")?.rows.get("fresh")?.text).toBe("from new opening");

    client.dispose();
  });

  it("preserves visible lane epochs across authority generation A to B without remount, rejecting delayed A and accepting B", () => {
    const state = createLiveStreamState();
    const worker = new FakeWorker();
    const origPost = worker.postMessage.bind(worker);
    worker.postMessage = (msg: unknown) => {
      origPost(msg);
      const m = msg as Record<string, unknown>;
      if (m.type === "set_visible") {
        applyLiveStreamEvent(state, m as unknown as RawStreamInput);
      } else if (m.type === "set_authority") {
        if (typeof m.clientEpoch === "number" && m.clientEpoch > state.clientEpoch) {
          state.clientEpoch = m.clientEpoch;
        }
        const changed = setLiveStreamAuthority(state, {
          gateway: typeof m.gateway === "string" ? m.gateway : null,
          sourceGeneration: typeof m.sourceGeneration === "string" ? m.sourceGeneration : null,
          viewer: typeof m.viewer === "string" ? m.viewer : null,
          awaitingProof: Boolean(m.awaitingProof),
        });
        if (changed) {
          worker.emit({
            type: "authority-reset",
            epoch: state.authorityEpoch,
            authorityEpoch: state.authorityEpoch,
            clientEpoch: state.clientEpoch,
          });
        }
      } else if (m.type === "frame_ack") {
        applyLiveStreamEvent(state, m as unknown as RawStreamInput);
      }
    };

    const client = new LiveStreamClient({
      createWorker: () => worker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    client.start();
    client.setAuthority({
      gateway: "http://127.0.0.1:4100",
      sourceGeneration: "gen-A",
      viewer: "u1",
      awaitingProof: false,
    });
    client.setVisibleLanes(["lane-auth"], 50);

    // Emit patch under generation A and hold it in flight.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-auth",
      agentId: "a1",
      op: "upsert",
      row: { id: "row-a", role: "assistant", text: "from gen-A", when: 1 },
    });
    const delayedGenABatch = flushLiveStreamPatches(state, 100)!;
    expect(delayedGenABatch.chats[0]?.laneEpoch).toBe(1);

    // Switch authority gen-A -> gen-B without remounting or re-calling setVisibleLanes.
    client.setAuthority({
      gateway: "http://127.0.0.1:4100",
      sourceGeneration: "gen-B",
      viewer: "u1",
      awaitingProof: false,
    });
    expect(client.getChatState("lane-auth")).toBeUndefined();

    // Delayed gen-A mutation and patch must both be rejected.
    expect(
      admitsRawStreamMutation(state, { gateway: "http://127.0.0.1:4100", sourceGeneration: "gen-A" }),
    ).toBe(false);
    worker.emit({ type: "patch", batch: delayedGenABatch });
    expect(client.getChatState("lane-auth")).toBeUndefined();

    // Fresh gen-B upsert + turn_active must keep laneEpoch >= 1 and be accepted by client.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-auth",
      agentId: "a1",
      op: "upsert",
      row: { id: "row-b", role: "assistant", text: "from gen-B", when: 2 },
    });
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-auth",
      agentId: "a1",
      op: "turn_active",
      turnActive: true,
    });
    const genBBatch = flushLiveStreamPatches(state, 200)!;
    expect(genBBatch.chats[0]?.laneEpoch).toBe(1);
    worker.emit({ type: "patch", batch: genBBatch });
    expect(client.getChatState("lane-auth")?.rows.has("row-a")).toBe(false);
    expect(client.getChatState("lane-auth")?.rows.get("row-b")?.text).toBe("from gen-B");
    expect(client.getChatState("lane-auth")?.turnActive).toBe(true);

    client.dispose();
  });

  it("mirrors pagination metadata (hasBefore, hasAfter, object cursor) and accepts nexus.chat_cache_read", () => {
    const state = createLiveStreamState();
    const worker = new FakeWorker();
    const origPost = worker.postMessage.bind(worker);
    worker.postMessage = (msg: unknown) => {
      origPost(msg);
      const m = msg as Record<string, unknown>;
      if (m.type === "set_visible" || m.type === "frame_ack") {
        applyLiveStreamEvent(state, m as unknown as RawStreamInput);
      }
    };

    const client = new LiveStreamClient({
      createWorker: () => worker as unknown as Worker,
      scheduleFrame: (cb) => {
        cb();
        return 1;
      },
      cancelFrame: () => {},
    });
    client.start();
    client.setVisibleLanes(["lane-meta"], 50);

    client.requestRead("lane-meta", "a1", "nexus.chat_cache_read", { limit: 50 });
    expect(worker.posted.some((m) => (m as { cmd?: string }).cmd === "nexus.chat_cache_read")).toBe(true);

    const read = beginLaneRead(state, "lane-meta", "a1");
    const parsed = normalizeReadReply(
      {
        events: [{ id: "m1", role: "assistant", text: "saved", when: 10 }],
        has_before: true,
        has_after: false,
        cursors: { before: { row_id: "cur-row", seq: 7 }, after: null },
      },
      "nexus.session_transcript",
    );
    applyLiveStreamEvent(state, {
      type: "read_reply",
      laneKey: "lane-meta",
      agentId: "a1",
      command: "nexus.session_transcript",
      ...parsed,
      ...read,
    });
    const b1 = flushLiveStreamPatches(state, 100)!;
    worker.emit({ type: "patch", batch: b1 });
    expect(client.getChatState("lane-meta")).toMatchObject({
      hasBefore: true,
      hasAfter: false,
      cursor: { row_id: "cur-row", seq: 7 },
    });

    // Subsequent row-only patch must preserve mirrored pagination metadata.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-meta",
      agentId: "a1",
      op: "upsert",
      row: { id: "m2", role: "assistant", text: "live", when: 20 },
    });
    const b2 = flushLiveStreamPatches(state, 200)!;
    worker.emit({ type: "patch", batch: b2 });
    expect(client.getChatState("lane-meta")).toMatchObject({
      hasBefore: true,
      hasAfter: false,
      cursor: { row_id: "cur-row", seq: 7 },
    });
    expect(client.getChatState("lane-meta")?.rows.get("m2")?.text).toBe("live");

    // Closing the lane drops mirrored metadata.
    client.setVisibleLanes([], 50);
    expect(client.getChatState("lane-meta")).toBeUndefined();

    client.dispose();
  });
});

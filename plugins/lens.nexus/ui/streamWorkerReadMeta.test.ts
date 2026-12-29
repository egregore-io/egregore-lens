import { describe, expect, it } from "vitest";
import {
  applyLiveStreamEvent,
  beginLaneRead,
  createLiveStreamState,
  flushLiveStreamPatches,
  normalizeReadReply,
} from "./liveStreamReducer";

describe("stream worker read metadata normalization and fencing", () => {
  it("normalizes real observe_tail, session_transcript (object cursor), and chat_cache_read reply shapes", () => {
    const tailFailEmptyReason = normalizeReadReply(
      {
        events: [{ id: "e1", role: "assistant", text: "hi", when: 1 }],
        turnActive: false,
        turnError: "",
      },
      "nexus.observe_tail",
    );
    expect(tailFailEmptyReason).toMatchObject({
      turnActive: false,
      turnFailed: true,
    });
    expect(tailFailEmptyReason.rows).toHaveLength(1);

    const tailClear = normalizeReadReply(
      { events: [], turnActive: false },
      "nexus.observe_tail",
    );
    expect(tailClear).toEqual({
      rows: [],
      turnActive: false,
      turnFailed: false,
    });

    const transcriptObj = normalizeReadReply(
      {
        events: [{ id: "t1", role: "assistant", text: "saved", when: 2 }],
        has_before: true,
        has_after: false,
        cursors: { before: { row_id: "r-before", seq: 42 }, after: null },
      },
      "nexus.session_transcript",
    );
    expect(transcriptObj).toMatchObject({
      hasBefore: true,
      hasAfter: false,
      cursor: { row_id: "r-before", seq: 42 },
    });
    expect("turnFailed" in transcriptObj).toBe(false);
    expect("turnActive" in transcriptObj).toBe(false);

    const transcriptNullCursor = normalizeReadReply(
      {
        events: [],
        has_before: false,
        has_after: false,
        cursors: { before: null, after: null },
      },
      "nexus.session_transcript",
    );
    expect(transcriptNullCursor.cursor).toBeNull();

    const cache = normalizeReadReply(
      {
        messages: [{ key: "c1", body: "cached", mine: true, when: 3 }],
        has_before: true,
      },
      "nexus.chat_cache_read",
    );
    expect(cache).toMatchObject({ hasBefore: true });
    expect(cache.rows[0]).toMatchObject({ id: "c1", role: "user", text: "cached" });
    expect("turnFailed" in cache).toBe(false);
  });

  it("fences stale tail turnActive=true even after identical live turn_active(false), settle, or turn_failure(false) without spurious emits", () => {
    for (const liveEvent of [
      { type: "stream_event" as const, laneKey: "lane-1", agentId: "a1", op: "turn_active" as const, turnActive: false },
      { type: "stream_event" as const, laneKey: "lane-1", agentId: "a1", op: "settle" as const },
      { type: "stream_event" as const, laneKey: "lane-1", agentId: "a1", op: "turn_failure" as const, turnFailed: false },
    ]) {
      const state = createLiveStreamState();
      applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-1"] });

      // Start tail while lane is inactive.
      const read = beginLaneRead(state, "lane-1", "a1");
      // Identical live evidence arrives (no value change -> no patch emitted).
      applyLiveStreamEvent(state, liveEvent);
      expect(flushLiveStreamPatches(state, 100)).toBeNull();

      // Stale tail returns turnActive:true -> must be discarded.
      applyLiveStreamEvent(state, {
        type: "read_reply",
        laneKey: "lane-1",
        agentId: "a1",
        command: "nexus.observe_tail",
        rows: [],
        turnActive: true,
        turnFailed: true,
        ...read,
      });
      expect(state.lanes.get("lane-1")!.turnActive).toBe(false);
      expect(state.lanes.get("lane-1")!.turnFailed).toBe(false);
      expect(flushLiveStreamPatches(state, 200)).toBeNull();
    }
  });

  it("orders concurrent reads A and B strictly by issue order in both completion orders with no live changes", () => {
    // Order 1: A completes first, then B updates cursor.
    {
      const state = createLiveStreamState();
      applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a"] });
      const readA = beginLaneRead(state, "lane-a", "a1");
      const readB = beginLaneRead(state, "lane-a", "a1");

      applyLiveStreamEvent(state, {
        type: "read_reply",
        laneKey: "lane-a",
        agentId: "a1",
        command: "nexus.session_transcript",
        rows: [],
        hasBefore: true,
        cursor: { row_id: "row-a", seq: 10 },
        ...readA,
      });
      const b1 = flushLiveStreamPatches(state, 100);
      expect(b1?.chats[0]?.cursor).toEqual({ row_id: "row-a", seq: 10 });
      applyLiveStreamEvent(state, { type: "frame_ack", seq: b1!.seq });

      applyLiveStreamEvent(state, {
        type: "read_reply",
        laneKey: "lane-a",
        agentId: "a1",
        command: "nexus.session_transcript",
        rows: [],
        hasBefore: true,
        cursor: { row_id: "row-b", seq: 20 },
        ...readB,
      });
      const b2 = flushLiveStreamPatches(state, 200);
      expect(b2?.chats[0]?.cursor).toEqual({ row_id: "row-b", seq: 20 });
    }

    // Order 2: Newer B completes first confirming unchanged metadata; stale A must be discarded.
    {
      const state = createLiveStreamState();
      applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-b"] });
      const readA = beginLaneRead(state, "lane-b", "a1");
      const readB = beginLaneRead(state, "lane-b", "a1");

      applyLiveStreamEvent(state, {
        type: "read_reply",
        laneKey: "lane-b",
        agentId: "a1",
        command: "nexus.session_transcript",
        rows: [],
        hasBefore: false,
        hasAfter: false,
        cursor: null,
        ...readB,
      });
      expect(flushLiveStreamPatches(state, 100)).toBeNull();

      applyLiveStreamEvent(state, {
        type: "read_reply",
        laneKey: "lane-b",
        agentId: "a1",
        command: "nexus.session_transcript",
        rows: [],
        hasBefore: true,
        cursor: { row_id: "stale-a", seq: 5 },
        ...readA,
      });
      expect(state.lanes.get("lane-b")!.hasBefore).toBe(false);
      expect(state.lanes.get("lane-b")!.cursor).toBeNull();
      expect(flushLiveStreamPatches(state, 200)).toBeNull();
    }
  });

  it("never lets session_transcript clear a latched turnFailed state and clears pagination meta on close", () => {
    const state = createLiveStreamState();
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-2"] });
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-2",
      agentId: "a2",
      op: "turn_failure",
      turnFailed: true,
    });
    flushLiveStreamPatches(state, 100);

    const parsed = normalizeReadReply(
      { events: [], has_before: true, has_after: true, cursors: { before: { row_id: "cur-2" }, after: null } },
      "nexus.session_transcript",
    );
    const read = beginLaneRead(state, "lane-2", "a2");
    applyLiveStreamEvent(state, {
      type: "read_reply",
      laneKey: "lane-2",
      agentId: "a2",
      command: "nexus.session_transcript",
      ...parsed,
      ...read,
    });
    expect(state.lanes.get("lane-2")!.turnFailed).toBe(true);
    expect(state.lanes.get("lane-2")!.cursor).toEqual({ row_id: "cur-2" });

    applyLiveStreamEvent(state, { type: "set_visible", lanes: [] });
    const lane = state.lanes.get("lane-2")!;
    expect(lane.hasBefore).toBe(false);
    expect(lane.hasAfter).toBe(false);
    expect(lane.cursor).toBeNull();
  });
});

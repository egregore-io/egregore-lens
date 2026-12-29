import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FLOWING_TEXT_PATCH_INTERVAL_MS,
  applyChatPatchToRows,
  applyLiveStreamEvent,
  createLiveStreamState,
  flushLiveStreamPatches,
  normalizeReadReplyRows,
  type ReducedStreamRow,
} from "./liveStreamReducer";

describe("liveStreamReducer (pure background stream model)", () => {
  it("contains zero DOM, Worker, React, or Electron imports", () => {
    const src = readFileSync(join(import.meta.dirname, "liveStreamReducer.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    expect(src).not.toMatch(/from\s+["'](?:react|electron)/);
    expect(src).not.toMatch(/\b(?:window|document|ipcRenderer|postMessage)\b/);
  });

  it("emits rail summaries only when a field changes and sends zero chat patches for closed lanes", () => {
    const state = createLiveStreamState();
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-closed",
      agentId: "agent-b",
      op: "turn_active",
      turnActive: true,
    });
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-closed",
      agentId: "agent-b",
      op: "upsert",
      row: { id: "m1", role: "assistant", text: "secret closed chat", when: 10 },
    });

    const first = flushLiveStreamPatches(state, 100);
    expect(first).not.toBeNull();
    expect(first!.chats).toEqual([]);
    expect(first!.rail).toEqual([
      { agentId: "agent-b", laneKey: "lane-closed", working: true, waiting: false, turnFailed: false, unread: 0, currentStep: null },
    ]);
    expect(state.stats.closedLaneEventsDropped).toBe(2);

    // Repeating identical turn_active and flowing text on closed lane emits nothing.
    applyLiveStreamEvent(state, { type: "frame_ack", seq: first!.seq });
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-closed",
      agentId: "agent-b",
      op: "turn_active",
      turnActive: true,
    });
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-closed",
      agentId: "agent-b",
      op: "append_text",
      rowId: "m1",
      delta: " more words",
    });
    expect(flushLiveStreamPatches(state, 200)).toBeNull();
  });

  it("enforces frame-ack backpressure, ~20/s flowing cadence, and immediate bypass for turn end and user messages", () => {
    const state = createLiveStreamState();
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a"] });
    expect(flushLiveStreamPatches(state, 0)).toBeNull();

    // First word of an answer bypasses flowing interval immediately.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "agent-a",
      op: "append_text",
      rowId: "r1",
      delta: "Hello",
      at: 1,
    });
    const b1 = flushLiveStreamPatches(state, 10);
    expect(b1).not.toBeNull();
    const view = new Map<string, ReducedStreamRow>();
    applyChatPatchToRows(view, b1!.chats[0]!);
    expect(view.get("r1")?.text).toBe("Hello");

    // While awaiting frame ack, flowing text coalesces instead of queueing.
    applyLiveStreamEvent(state, { type: "stream_event", laneKey: "lane-a", agentId: "agent-a", op: "append_text", rowId: "r1", delta: " world" });
    applyLiveStreamEvent(state, { type: "stream_event", laneKey: "lane-a", agentId: "agent-a", op: "append_text", rowId: "r1", delta: "!" });
    expect(flushLiveStreamPatches(state, 100)).toBeNull();
    expect(state.stats.coalescedWhileAwaitingAck).toBe(2);

    // After ack, cadence waits until FLOWING_TEXT_PATCH_INTERVAL_MS before emitting one coalesced delta chunk.
    applyLiveStreamEvent(state, { type: "frame_ack", seq: b1!.seq });
    expect(flushLiveStreamPatches(state, 20)).toBeNull();
    const b2 = flushLiveStreamPatches(state, 20 + FLOWING_TEXT_PATCH_INTERVAL_MS);
    expect(b2).not.toBeNull();
    expect(b2!.chats[0]?.textChunks?.[0]).toMatchObject({ rowId: "r1", offset: 5, text: " world!", done: true });
    applyChatPatchToRows(view, b2!.chats[0]!);
    expect(view.get("r1")?.text).toBe("Hello world!");

    // Own user message / turn end bypasses ack/cadence immediately.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "agent-a",
      op: "upsert",
      row: { id: "u1", role: "user", text: "Hi there", when: 50, optimistic: true },
    });
    const b3 = flushLiveStreamPatches(state, 25);
    expect(b3).not.toBeNull();
    expect(b3!.chats[0]?.immediate).toBe(true);
    expect(b3!.chats[0]?.upserts[0]?.id).toBe("u1");
  });

  it("chunks long text responses as bounded non-cumulative slices and handles append and replacement", () => {
    const state = createLiveStreamState({ maxTextChunkChars: 200 });
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a"] });
    expect(flushLiveStreamPatches(state, 0)).toBeNull();

    const longText = "a".repeat(200) + "b".repeat(200) + "c".repeat(120);
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "agent-a",
      op: "upsert",
      row: { id: "big", role: "assistant", text: longText, when: 1 },
    });

    const reconstructed = new Map<string, ReducedStreamRow>();

    const p1 = flushLiveStreamPatches(state, 100)!;
    expect(p1.chats[0]?.partial).toBe(true);
    expect(p1.chats[0]?.upserts[0]?.text.length).toBe(200);
    applyChatPatchToRows(reconstructed, p1.chats[0]!);
    applyLiveStreamEvent(state, { type: "frame_ack", seq: p1.seq });

    const p2 = flushLiveStreamPatches(state, 200)!;
    expect(p2.chats[0]?.partial).toBe(true);
    expect(p2.chats[0]?.upserts).toEqual([]);
    expect(p2.chats[0]?.textChunks?.[0]).toMatchObject({ offset: 200, done: false });
    expect(p2.chats[0]?.textChunks?.[0]?.text.length).toBe(200);
    applyChatPatchToRows(reconstructed, p2.chats[0]!);
    applyLiveStreamEvent(state, { type: "frame_ack", seq: p2.seq });

    const p3 = flushLiveStreamPatches(state, 300)!;
    expect(p3.chats[0]?.partial).toBeUndefined();
    expect(p3.chats[0]?.textChunks?.[0]).toMatchObject({ offset: 400, done: true });
    expect(p3.chats[0]?.textChunks?.[0]?.text.length).toBe(120);
    applyChatPatchToRows(reconstructed, p3.chats[0]!);
    expect(reconstructed.get("big")?.text).toBe(longText);
    applyLiveStreamEvent(state, { type: "frame_ack", seq: p3.seq });

    // Subsequent append preserves all 520 characters.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "agent-a",
      op: "append_text",
      rowId: "big",
      delta: "!",
    });
    const p4 = flushLiveStreamPatches(state, 400)!;
    applyChatPatchToRows(reconstructed, p4.chats[0]!);
    expect(reconstructed.get("big")?.text).toBe(`${longText}!`);
    applyLiveStreamEvent(state, { type: "frame_ack", seq: p4.seq });

    // Replacement resets cleanly without appending onto stale chunks.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "agent-a",
      op: "upsert",
      row: { id: "big", role: "assistant", text: "replaced", when: 2 },
    });
    const p5 = flushLiveStreamPatches(state, 500)!;
    applyChatPatchToRows(reconstructed, p5.chats[0]!);
    expect(reconstructed.get("big")?.text).toBe("replaced");
  });

  it("enforces visible rowLimit on retained rows, detects all field changes, and separates urgent vs flowing lanes", () => {
    const state = createLiveStreamState({ visibleRowLimit: 3 });
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a", "lane-b"] });
    for (let i = 1; i <= 5; i += 1) {
      applyLiveStreamEvent(state, {
        type: "stream_event",
        laneKey: "lane-a",
        agentId: "a",
        op: "upsert",
        row: { id: `r${i}`, role: "assistant", text: `row ${i}`, when: i },
      });
    }
    expect(state.lanes.get("lane-a")?.rows.size).toBe(3);
    expect([...state.lanes.get("lane-a")!.rows.keys()]).toEqual(["r3", "r4", "r5"]);

    const initial = flushLiveStreamPatches(state, 100)!;
    applyLiveStreamEvent(state, { type: "frame_ack", seq: initial.seq });

    // Lowering rowLimit on an unchanged visible lane evicts older retained rows and emits removedIds.
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a", "lane-b"], rowLimit: 2 });
    const shrunk = flushLiveStreamPatches(state, 200)!;
    expect(state.lanes.get("lane-a")?.rows.size).toBe(2);
    expect(shrunk.chats[0]?.removedIds).toEqual(["r3"]);
    applyLiveStreamEvent(state, { type: "frame_ack", seq: shrunk.seq });

    // Order-key correction (when) and role change are not dropped by equality check.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "r5", role: "system", text: "row 5", when: 1 },
    });
    const corrected = flushLiveStreamPatches(state, 300)!;
    const correctedMeta = corrected.chats[0]?.metadataUpdates?.[0];
    expect(correctedMeta?.role).toBe("system");
    expect(corrected.chats[0]?.orderIds).toEqual(["r5", "r4"]);

    // While awaiting frame_ack for lane-a, urgent lane-b does NOT flush unrelated flowing lane-a.
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "append_text",
      rowId: "r4",
      delta: " flowing",
    });
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-b",
      agentId: "b",
      op: "upsert",
      row: { id: "u-b", role: "user", text: "urgent", when: 10 },
    });
    const urgentOnly = flushLiveStreamPatches(state, 320)!;
    expect(urgentOnly.chats.map((c) => c.laneKey)).toEqual(["lane-b"]);
  });

  it("normalizes real events/messages/rows wire shapes and drops delayed replies after reopen or newer live edits", () => {
    expect(normalizeReadReplyRows({ events: [{ id: "e1", role: "agent", text: "ev", when: 1 }] })).toHaveLength(1);
    expect(normalizeReadReplyRows({ messages: [{ messageId: "m1", role: "user", content: "msg", when: 2 }] })).toMatchObject([
      { id: "m1", text: "msg" },
    ]);

    const state = createLiveStreamState();
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a"] });
    const oldEpoch = state.lanes.get("lane-a")!.openEpoch;
    applyLiveStreamEvent(state, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "live-1", role: "assistant", text: "newer live", when: 5 },
    });
    // Delayed read started before live-1 must not overwrite it.
    applyLiveStreamEvent(state, {
      type: "read_reply",
      laneKey: "lane-a",
      agentId: "a",
      command: "nexus.observe_tail",
      laneEpoch: oldEpoch,
      startedAtRev: 0,
      rows: [{ id: "live-1", role: "assistant", text: "stale read", when: 5 }],
    });
    expect(state.lanes.get("lane-a")?.rows.get("live-1")?.text).toBe("newer live");

    // Reopening the lane bumps openEpoch so the old read reply is discarded completely.
    applyLiveStreamEvent(state, { type: "set_visible", lanes: [] });
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a"] });
    applyLiveStreamEvent(state, {
      type: "read_reply",
      laneKey: "lane-a",
      agentId: "a",
      command: "chat_cache_read",
      laneEpoch: oldEpoch,
      startedAtRev: 0,
      rows: [{ id: "old-1", role: "assistant", text: "ghost", when: 1 }],
    });
    expect(state.lanes.get("lane-a")?.rows.size).toBe(0);
  });

  it("normalizes typed NexusConversationRow/NexusStreamRow shapes, blocks resurrection after remove, settles complete/partial rows, and suppresses unpublished evictions", () => {
    // Real NexusConversationRow shape (key/body/mine) and NexusStreamRow shape (occurrenceId/tool object).
    const cacheNormalized = normalizeReadReplyRows({
      messages: [
        {
          key: "cache-k1",
          body: "hello from cache",
          mine: true,
          when: 10,
          occurrenceId: "occ-1",
          bridgeHelperId: "h-1",
          tool: { name: "Bash", status: "completed" },
        },
      ],
    });
    expect(cacheNormalized).toEqual([
      {
        id: "cache-k1",
        occurrenceId: "occ-1",
        role: "user",
        text: "hello from cache",
        when: 10,
        helperId: "h-1",
        tool: "Bash",
        status: "completed",
      },
    ]);
    const streamNormalized = normalizeReadReplyRows({
      events: [
        {
          occurrenceId: "occ-2",
          role: "agent",
          text: "stream tool",
          when: 20,
          tool: { id: "t1", name: "Read", status: "running", args: "", result: "" },
        },
      ],
    });
    expect(streamNormalized[0]).toMatchObject({
      id: "occ-2",
      occurrenceId: "occ-2",
      role: "agent",
      text: "stream tool",
      tool: "Read",
      status: "running",
    });

    // Delayed read must not resurrect a row removed after read started.
    const rmState = createLiveStreamState();
    applyLiveStreamEvent(rmState, { type: "set_visible", lanes: ["lane-a"] });
    const rmEpoch = rmState.lanes.get("lane-a")!.openEpoch;
    applyLiveStreamEvent(rmState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "del-1", role: "assistant", text: "temp", when: 1 },
    });
    const startedAtRev = rmState.lanes.get("lane-a")!.rev;
    applyLiveStreamEvent(rmState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "remove",
      rowId: "del-1",
    });
    applyLiveStreamEvent(rmState, {
      type: "read_reply",
      laneKey: "lane-a",
      agentId: "a",
      command: "nexus.observe_tail",
      laneEpoch: rmEpoch,
      startedAtRev,
      rows: [{ id: "del-1", role: "assistant", text: "resurrected", when: 1 }],
    });
    expect(rmState.lanes.get("lane-a")?.rows.has("del-1")).toBe(false);

    // Settle emits settled:true even when remaining text length is 0 (complete) and reconstructs partial rows.
    const settleState = createLiveStreamState({ maxTextChunkChars: 200 });
    applyLiveStreamEvent(settleState, { type: "set_visible", lanes: ["lane-a"] });
    applyLiveStreamEvent(settleState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "s-1", role: "assistant", text: "done text", when: 1, settled: false },
    });
    const s1 = flushLiveStreamPatches(settleState, 100)!;
    applyLiveStreamEvent(settleState, { type: "frame_ack", seq: s1.seq });
    applyLiveStreamEvent(settleState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "settle",
      rowId: "s-1",
    });
    const s2 = flushLiveStreamPatches(settleState, 110)!;
    expect(s2.chats[0]?.metadataUpdates?.[0]).toMatchObject({ id: "s-1", settled: true });
    applyLiveStreamEvent(settleState, { type: "frame_ack", seq: s2.seq });

    // Fully delivered 520-char row: settle preserves all 520 chars in every intermediate patch.
    const longFull = "q".repeat(520);
    const reconFull = new Map<string, ReducedStreamRow>();
    applyLiveStreamEvent(settleState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "s-full", role: "assistant", text: longFull, when: 2, settled: false },
    });
    for (let step = 0; step < 3; step += 1) {
      const p = flushLiveStreamPatches(settleState, 200 + step * 60)!;
      applyChatPatchToRows(reconFull, p.chats[0]!);
      applyLiveStreamEvent(settleState, { type: "frame_ack", seq: p.seq });
    }
    expect(reconFull.get("s-full")?.text).toBe(longFull);
    applyLiveStreamEvent(settleState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "settle",
      rowId: "s-full",
    });
    const settledFull = flushLiveStreamPatches(settleState, 400)!;
    applyChatPatchToRows(reconFull, settledFull.chats[0]!);
    expect(reconFull.get("s-full")?.text).toBe(longFull);
    expect(reconFull.get("s-full")?.settled).toBe(true);
    applyLiveStreamEvent(settleState, { type: "frame_ack", seq: settledFull.seq });

    // Partially delivered 520-char row: settle preserves delivered prefix and advances monotonically.
    const longPart = "z".repeat(520);
    const recon = new Map<string, ReducedStreamRow>();
    applyLiveStreamEvent(settleState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "s-2", role: "assistant", text: longPart, when: 3, settled: false },
    });
    const sp1 = flushLiveStreamPatches(settleState, 500)!;
    applyChatPatchToRows(recon, sp1.chats[0]!);
    expect(recon.get("s-2")?.text.length).toBe(200);
    applyLiveStreamEvent(settleState, { type: "frame_ack", seq: sp1.seq });
    applyLiveStreamEvent(settleState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "settle",
      rowId: "s-2",
    });
    const sp2 = flushLiveStreamPatches(settleState, 510)!;
    applyChatPatchToRows(recon, sp2.chats[0]!);
    expect(recon.get("s-2")?.text.length).toBe(400);
    expect(recon.get("s-2")?.settled).toBe(true);
    applyLiveStreamEvent(settleState, { type: "frame_ack", seq: sp2.seq });
    const sp3 = flushLiveStreamPatches(settleState, 570)!;
    applyChatPatchToRows(recon, sp3.chats[0]!);
    expect(recon.get("s-2")).toMatchObject({ text: longPart, settled: true });

    // Non-resident remove blocks delayed read resurrection, and rollover invalidates older reads.
    const nonRes = createLiveStreamState({ visibleRowLimit: 2 });
    applyLiveStreamEvent(nonRes, { type: "set_visible", lanes: ["lane-a"] });
    const nrEpoch = nonRes.lanes.get("lane-a")!.openEpoch;
    const nrStart = nonRes.lanes.get("lane-a")!.rev;
    applyLiveStreamEvent(nonRes, { type: "stream_event", laneKey: "lane-a", agentId: "a", op: "remove", rowId: "ghost" });
    applyLiveStreamEvent(nonRes, {
      type: "read_reply",
      laneKey: "lane-a",
      agentId: "a",
      command: "nexus.observe_tail",
      laneEpoch: nrEpoch,
      startedAtRev: nrStart,
      rows: [{ id: "ghost", role: "assistant", text: "should not appear", when: 1 }],
    });
    expect(nonRes.lanes.get("lane-a")?.rows.has("ghost")).toBe(false);
    for (let i = 0; i < 300; i += 1) {
      applyLiveStreamEvent(nonRes, { type: "stream_event", laneKey: "lane-a", agentId: "a", op: "remove", rowId: `rm-${i}` });
    }
    expect(nonRes.lanes.get("lane-a")!.minValidReadRev).toBeGreaterThan(nrStart);
    applyLiveStreamEvent(nonRes, {
      type: "read_reply",
      laneKey: "lane-a",
      agentId: "a",
      command: "nexus.observe_tail",
      laneEpoch: nrEpoch,
      startedAtRev: nrStart,
      rows: [{ id: "very-old", role: "assistant", text: "stale", when: 1 }],
    });
    expect(nonRes.lanes.get("lane-a")?.rows.has("very-old")).toBe(false);

    // append_text recreation cancels a queued removal, and removals never starve under budget 1 / window 1.
    const rec = createLiveStreamState({ visibleRowLimit: 1, maxPatchRows: 1 });
    applyLiveStreamEvent(rec, { type: "set_visible", lanes: ["lane-a"] });
    const recView = new Map<string, ReducedStreamRow>();
    applyLiveStreamEvent(rec, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "x", role: "assistant", text: "v1", when: 1 },
    });
    const r0 = flushLiveStreamPatches(rec, 100)!;
    applyChatPatchToRows(recView, r0.chats[0]!);
    applyLiveStreamEvent(rec, { type: "frame_ack", seq: r0.seq });
    applyLiveStreamEvent(rec, { type: "stream_event", laneKey: "lane-a", agentId: "a", op: "remove", rowId: "x" });
    applyLiveStreamEvent(rec, { type: "stream_event", laneKey: "lane-a", agentId: "a", op: "append_text", rowId: "x", delta: "reborn" });
    const r1 = flushLiveStreamPatches(rec, 200)!;
    applyChatPatchToRows(recView, r1.chats[0]!);
    expect(r1.chats[0]?.removedIds).toEqual([]);
    expect(recView.get("x")?.text).toBe("reborn");
    applyLiveStreamEvent(rec, { type: "frame_ack", seq: r1.seq });
    for (let i = 1; i <= 5; i += 1) {
      applyLiveStreamEvent(rec, {
        type: "stream_event",
        laneKey: "lane-a",
        agentId: "a",
        op: "upsert",
        row: { id: `new-${i}`, role: "assistant", text: `n${i}`, when: 10 + i },
      });
      for (let sub = 0; sub < 3; sub += 1) {
        const p = flushLiveStreamPatches(rec, 200 + i * 200 + sub * 60);
        if (!p) break;
        applyChatPatchToRows(recView, p.chats[0]!);
        applyLiveStreamEvent(rec, { type: "frame_ack", seq: p.seq });
      }
      expect(rec.lanes.get("lane-a")!.removedRowIds.size).toBeLessThanOrEqual(1);
    }
    expect([...recView.keys()]).toEqual(["new-5"]);

    // Metadata patch clears omitted optional fields (optimistic, helperId) wholesale while preserving text.
    const metaState = createLiveStreamState();
    applyLiveStreamEvent(metaState, { type: "set_visible", lanes: ["lane-a"] });
    const metaView = new Map<string, ReducedStreamRow>();
    applyLiveStreamEvent(metaState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "m1", role: "user", text: "keep me", when: 1, optimistic: true, helperId: "h-1" },
    });
    const m0 = flushLiveStreamPatches(metaState, 100)!;
    applyChatPatchToRows(metaView, m0.chats[0]!);
    applyLiveStreamEvent(metaState, { type: "frame_ack", seq: m0.seq });
    applyLiveStreamEvent(metaState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "m1", role: "user", text: "keep me", when: 1 },
    });
    const m1 = flushLiveStreamPatches(metaState, 160)!;
    applyChatPatchToRows(metaView, m1.chats[0]!);
    expect(metaView.get("m1")).toEqual(metaState.lanes.get("lane-a")?.rows.get("m1"));
    expect(metaView.get("m1")?.optimistic).toBeUndefined();
    expect(metaView.get("m1")?.helperId).toBeUndefined();

    // publish X -> remove -> append X -> remove before flush still emits X removal.
    const flState = createLiveStreamState();
    applyLiveStreamEvent(flState, { type: "set_visible", lanes: ["lane-a"] });
    const flView = new Map<string, ReducedStreamRow>();
    applyLiveStreamEvent(flState, {
      type: "stream_event",
      laneKey: "lane-a",
      agentId: "a",
      op: "upsert",
      row: { id: "X", role: "assistant", text: "hi", when: 1 },
    });
    const f0 = flushLiveStreamPatches(flState, 100)!;
    applyChatPatchToRows(flView, f0.chats[0]!);
    applyLiveStreamEvent(flState, { type: "frame_ack", seq: f0.seq });
    applyLiveStreamEvent(flState, { type: "stream_event", laneKey: "lane-a", agentId: "a", op: "remove", rowId: "X" });
    applyLiveStreamEvent(flState, { type: "stream_event", laneKey: "lane-a", agentId: "a", op: "append_text", rowId: "X", delta: "again" });
    applyLiveStreamEvent(flState, { type: "stream_event", laneKey: "lane-a", agentId: "a", op: "remove", rowId: "X" });
    const f1 = flushLiveStreamPatches(flState, 200)!;
    applyChatPatchToRows(flView, f1.chats[0]!);
    expect(f1.chats[0]?.removedIds).toEqual(["X"]);
    expect(flView.has("X")).toBe(false);

    // Closed-lane removal storm retains zero deleted IDs.
    for (let i = 0; i < 600; i += 1) {
      applyLiveStreamEvent(flState, { type: "stream_event", laneKey: "lane-closed", agentId: "c", op: "remove", rowId: `c-${i}` });
    }
    expect(flState.lanes.get("lane-closed")?.removedRevisions.size).toBe(0);
    expect(flState.lanes.get("lane-closed")?.removedRowIds.size).toBe(0);

    // Large read before first flush queues zero unpublished removedIds.
    const bulkState = createLiveStreamState({ visibleRowLimit: 300 });
    applyLiveStreamEvent(bulkState, { type: "set_visible", lanes: ["lane-a"] });
    const tenK = Array.from({ length: 10_000 }, (_, i) => ({
      id: `bulk-${i}`,
      role: "assistant" as const,
      text: `m${i}`,
      when: i,
    }));
    applyLiveStreamEvent(bulkState, {
      type: "read_reply",
      laneKey: "lane-a",
      agentId: "a",
      command: "nexus.session_transcript",
      rows: tenK,
    });
    expect(bulkState.lanes.get("lane-a")?.rows.size).toBe(300);
    const firstBulk = flushLiveStreamPatches(bulkState, 100)!;
    expect(firstBulk.chats[0]?.removedIds).toEqual([]);
  });

  it("orders helper streams independently, legacy rows before numbered rows, and optimistic rows last", () => {
    const state = createLiveStreamState();
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-a"] });
    expect(flushLiveStreamPatches(state, 0)).toBeNull();

    applyLiveStreamEvent(state, {
      type: "read_reply",
      laneKey: "lane-a",
      agentId: "agent-a",
      command: "nexus.session_transcript",
      rows: [
        { id: "opt", role: "user", text: "sending", when: 5, optimistic: true },
        { id: "h1", role: "assistant", text: "helper", helperId: "helper-1", stepNumber: 1_000_000_000, stepId: "s1", when: 3 },
        { id: "live2", role: "assistant", text: "two", stepNumber: 1_000_000_001, stepId: "s2", when: 2 },
        { id: "live1", role: "assistant", text: "one", stepNumber: 1_000_000_000, stepId: "s1", when: 1 },
        { id: "legacy", role: "user", text: "old", when: 99 },
      ],
    });
    const batch = flushLiveStreamPatches(state, 100)!;
    expect(batch.chats[0]?.orderIds).toEqual(["legacy", "live1", "live2", "opt", "h1"]);
  });

  it("bounds memory, closed-lane egress, and flowing-text cadence across an 11-agent storm", () => {
    const state = createLiveStreamState();
    applyLiveStreamEvent(state, { type: "set_visible", lanes: ["lane-keeper"] });
    const toolBody = "x".repeat(8192);
    const closedLanes = Array.from({ length: 10 }, (_, i) => `lane-worker-${i}`);
    let emittedBytes = 0;
    let railCount = 0;
    let chatCount = 0;
    let closedChatCount = 0;

    // Simulate 10 seconds at 20 ms ticks (1 open + 10 closed agents streaming tool outputs and words).
    for (let t = 0; t <= 10_000; t += 20) {
      const turnStart = t % 1000 === 0;
      for (const laneKey of ["lane-keeper", ...closedLanes]) {
        if (turnStart) {
          applyLiveStreamEvent(state, {
            type: "stream_event",
            laneKey,
            agentId: laneKey.replace("lane-", "a_"),
            op: "turn_active",
            turnActive: true,
          });
        }
        if (t % 60 === 0) {
          applyLiveStreamEvent(state, {
            type: "stream_event",
            laneKey,
            agentId: laneKey.replace("lane-", "a_"),
            op: "upsert",
            row: { id: `tool-${Math.floor(t / 1000)}`, role: "tool", text: toolBody, when: t },
          });
        }
        applyLiveStreamEvent(state, {
          type: "stream_event",
          laneKey,
          agentId: laneKey.replace("lane-", "a_"),
          op: "append_text",
          rowId: `msg-${Math.floor(t / 1000)}`,
          delta: "word ",
          at: t,
        });
      }
      const batch = flushLiveStreamPatches(state, t);
      if (batch) {
        emittedBytes += JSON.stringify(batch).length;
        railCount += batch.rail.length;
        chatCount += batch.chats.length;
        closedChatCount += batch.chats.filter((c) => c.laneKey !== "lane-keeper").length;
        applyLiveStreamEvent(state, { type: "frame_ack", seq: batch.seq });
      }
    }

    expect(closedChatCount).toBe(0);
    // All 10 closed lanes keep zero retained message rows in memory.
    for (const laneKey of closedLanes) {
      expect(state.lanes.get(laneKey)?.rows.size).toBe(0);
    }
    // Rail only fired once per lane on the initial false->true transition.
    expect(railCount).toBe(11);
    // Open chat stayed bounded near ~20/s flowing cadence (plus 10 first-word immediate emits).
    expect(chatCount).toBeLessThanOrEqual(220);
    expect(emittedBytes).toBeGreaterThan(0);
  });
});

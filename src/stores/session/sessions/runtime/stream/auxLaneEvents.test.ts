import { test } from "vitest";
import assert from "node:assert/strict";
import {
  auxLaneEntryFromSessionEvent,
  auxLaneWakeBubble,
  loadAuxLaneHydration,
  loadAuxLaneStateFromSessionEvents,
  loadSessionEventChatMessages,
  mergeAuxLaneEntry,
} from "./sessionEventHandlers";
import type { AuxLaneState } from "../types";

test("aux lane state hydrates from persisted lane-tagged session events", async () => {
  const runtime = {
    sessions: {
      async listEvents(_sessionId: string, options: { after_seq?: number; limit?: number }) {
        if ((options.after_seq ?? 0) > 0) return { events: [] };
        return {
          events: [
            {
              event_id: "evt-queued",
              session_id: "worker-session",
              seq: 1,
              kind: "aux_lane_turn",
              timestamp_ms: 100,
              turn_id: "turn-1",
              payload: {
                lane_id: "pager",
                agent_id: "pager-agent",
                phase: "queued",
                turn_id: "turn-1",
              },
            },
            {
              event_id: "evt-completed",
              session_id: "worker-session",
              seq: 2,
              kind: "aux_lane_turn",
              timestamp_ms: 200,
              turn_id: "turn-1",
              payload: {
                lane_id: "pager",
                agent_id: "pager-agent",
                phase: "completed",
                turn_id: "turn-1",
                content: "Pager compressed the active context.",
              },
            },
            {
              event_id: "evt-message",
              session_id: "worker-session",
              seq: 3,
              kind: "assistant_message",
              timestamp_ms: 210,
              turn_id: "turn-1",
              payload: {
                message: {
                  id: "aux:pager:turn-1",
                  role: "assistant",
                  content: "Pager compressed the active context.",
                  timestamp: 210,
                  metadata: {
                    lane_id: "pager",
                    agent_id: "pager-agent",
                    phase: "completed",
                    turn_id: "turn-1",
                  },
                },
              },
            },
          ],
        };
      },
    },
  };

  const state = await loadAuxLaneStateFromSessionEvents(
    "worker-session",
    runtime as any,
  );

  assert.equal(Object.keys(state).length, 1);
  assert.equal(state.pager.agentId, "pager-agent");
  assert.equal(state.pager.status, "done");
  assert.equal(state.pager.turns.length, 2);
  assert.equal(state.pager.turns[1].content, "Pager compressed the active context.");
  assert.equal(state.pager.messages.length, 1);

  const workerMessages = await loadSessionEventChatMessages(
    "worker-session",
    runtime as any,
  );
  assert.equal(workerMessages.length, 0);
});

test("live lane-tagged events fold into aux lane state; worker events pass through", () => {
  const queued = auxLaneEntryFromSessionEvent({
    event_id: "evt-queued",
    session_id: "worker-session",
    seq: 1,
    kind: "aux_lane_turn",
    timestamp_ms: 100,
    turn_id: "turn-1",
    payload: {
      lane_id: "pager",
      agent_id: "pager-agent",
      phase: "queued",
      turn_id: "turn-1",
    },
  } as any);
  assert.ok(queued);
  assert.equal(queued.laneId, "pager");
  assert.equal(queued.turn.phase, "queued");

  // Worker-lane events (no lane tag) must NOT be intercepted — the live
  // pipeline falls through to the normal chat handler for these.
  const workerMessage = auxLaneEntryFromSessionEvent({
    event_id: "evt-worker",
    session_id: "worker-session",
    seq: 2,
    kind: "assistant_message",
    timestamp_ms: 150,
    turn_id: "turn-w",
    payload: {
      message: {
        id: "msg-worker",
        role: "assistant",
        content: "Plain worker reply.",
        timestamp: 150,
        metadata: {},
      },
    },
  } as any);
  assert.equal(workerMessage, null);

  const laneMessage = auxLaneEntryFromSessionEvent({
    event_id: "evt-message",
    session_id: "worker-session",
    seq: 3,
    kind: "assistant_message",
    timestamp_ms: 210,
    turn_id: "turn-1",
    payload: {
      message: {
        id: "aux:pager:turn-1",
        role: "assistant",
        content: "Pager compressed the active context.",
        timestamp: 210,
        metadata: {
          lane_id: "pager",
          agent_id: "pager-agent",
          phase: "completed",
          turn_id: "turn-1",
        },
      },
    },
  } as any);
  assert.ok(laneMessage);
  assert.equal(laneMessage.message?.auxiliarySurface, "pager");

  let state: Record<string, AuxLaneState> = {};
  state = mergeAuxLaneEntry(state, queued);
  assert.equal(state.pager.status, "queued");
  assert.equal(state.pager.turns.length, 1);

  state = mergeAuxLaneEntry(state, laneMessage);
  assert.equal(state.pager.status, "done");
  assert.equal(state.pager.messages.length, 1);
  assert.equal(
    state.pager.messages[0].content,
    "Pager compressed the active context.",
  );
  assert.equal(state.pager.updatedAt, 210);

  // Replayed/duplicate event upserts in place instead of duplicating.
  state = mergeAuxLaneEntry(state, laneMessage);
  assert.equal(state.pager.messages.length, 1);
});

test("a wake leaves one durable transcript mark across its phases", () => {
  const queued = auxLaneEntryFromSessionEvent({
    event_id: "evt-q",
    session_id: "worker-session",
    seq: 10,
    kind: "aux_lane_turn",
    timestamp_ms: 1_000,
    turn_id: "turn-7",
    payload: {
      lane_id: "pager",
      agent_id: "pager-agent",
      phase: "queued",
      turn_id: "turn-7",
      source: "wake",
    },
  } as never);
  const completed = auxLaneEntryFromSessionEvent({
    event_id: "evt-c",
    session_id: "worker-session",
    seq: 11,
    kind: "aux_lane_turn",
    timestamp_ms: 1_400,
    turn_id: "turn-7",
    payload: {
      lane_id: "pager",
      agent_id: "pager-agent",
      phase: "completed",
      turn_id: "turn-7",
      content: "Paged old context out.",
    },
  } as never);
  assert.ok(queued && completed);

  const queuedMark = auxLaneWakeBubble(queued);
  const completedMark = auxLaneWakeBubble(completed);
  // One mark per wake: identical id so phases collapse via upsert.
  assert.equal(queuedMark.id, completedMark.id);
  assert.equal(queuedMark.kind, "auxiliary");
  assert.equal(queuedMark.auxKind, "pager");
  assert.equal(queuedMark.status, "running");
  assert.equal(queuedMark.reason, "source: wake");
  assert.equal(completedMark.status, "done");
  // Inspect affordance routes to the lane surface.
  assert.equal(queuedMark.branchSessionId, "aux-lane:pager");
});

test("cold hydration returns lane state and the wake marks together", async () => {
  const runtime = {
    sessions: {
      async listEvents(_sessionId: string, options: { after_seq?: number }) {
        if ((options.after_seq ?? 0) > 0) return { events: [] };
        return {
          events: [
            {
              event_id: "evt-1",
              session_id: "worker-session",
              seq: 1,
              kind: "aux_lane_turn",
              timestamp_ms: 100,
              turn_id: "turn-1",
              payload: {
                lane_id: "pager",
                agent_id: "pager-agent",
                phase: "queued",
                turn_id: "turn-1",
              },
            },
            {
              event_id: "evt-2",
              session_id: "worker-session",
              seq: 2,
              kind: "aux_lane_turn",
              timestamp_ms: 220,
              turn_id: "turn-1",
              payload: {
                lane_id: "pager",
                agent_id: "pager-agent",
                phase: "completed",
                turn_id: "turn-1",
              },
            },
          ],
        };
      },
    },
  } as never;

  const { lanes, wakeMarks } = await loadAuxLaneHydration("worker-session", runtime);
  assert.equal(lanes.pager.status, "done");
  assert.equal(wakeMarks.length, 1, "phases fold into a single mark");
  assert.equal(wakeMarks[0].status, "done");
  assert.equal(wakeMarks[0].timestamp, 100, "mark keeps the wake's start time");
});

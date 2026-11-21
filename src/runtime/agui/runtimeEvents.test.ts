import { describe, expect, it } from "vitest";
import type { BaseEvent } from "@ag-ui/client";
import { decodeRuntimeEvent } from "./runtimeEvents";

const custom = (name: string, value?: unknown): BaseEvent =>
  ({ type: "CUSTOM", name, value }) as unknown as BaseEvent;

describe("decodeRuntimeEvent", () => {
  it("wraps the projects_changed change notification with its payload", () => {
    expect(
      decodeRuntimeEvent(custom("projects_changed", { id: "p1", runtime_link_added: "l1" })),
    ).toEqual({
      kind: "projects.changed",
      payload: { id: "p1", runtime_link_added: "l1" },
    });
  });

  it("wraps the action_items_changed change notification with its payload", () => {
    expect(
      decodeRuntimeEvent(custom("action_items_changed", { id: "a1", created: true })),
    ).toEqual({
      kind: "action_items.changed",
      payload: { id: "a1", created: true },
    });
  });

  it("wraps the comment_threads_changed change notification with its payload", () => {
    const value = {
      threadId: "th1",
      subjectKind: "task",
      subjectKey: "a1",
      change: "appended",
      entryId: "e1",
    };
    expect(decodeRuntimeEvent(custom("comment_threads_changed", value))).toEqual({
      kind: "comment_threads.changed",
      payload: value,
    });
    // A task deleted with its threads has no thread id.
    expect(
      decodeRuntimeEvent(
        custom("comment_threads_changed", {
          threadId: null,
          subjectKind: "task",
          subjectKey: "a1",
          change: "subject_deleted",
          threadCount: 2,
        }),
      ),
    ).toMatchObject({ kind: "comment_threads.changed", payload: { change: "subject_deleted" } });
  });

  it("keeps decoding sessions_changed and projects_changed beside action_items_changed", () => {
    expect(decodeRuntimeEvent(custom("sessions_changed", { id: "s1" }))).toEqual({
      kind: "sessions.changed",
      payload: { id: "s1" },
    });
    expect(decodeRuntimeEvent(custom("projects_changed", { id: "p1" }))).toEqual({
      kind: "projects.changed",
      payload: { id: "p1" },
    });
  });

  it("wraps a control.request CUSTOM fact with its payload", () => {
    const out = decodeRuntimeEvent(
      custom("control.request", { request_id: "req-1", audience: "both" }),
    );
    expect(out).toEqual({
      kind: "control.request",
      payload: { request_id: "req-1", audience: "both" },
    });
  });

  it("wraps a control.resolved CUSTOM fact", () => {
    const out = decodeRuntimeEvent(custom("control.resolved", { request_id: "req-1" }));
    expect(out).toEqual({ kind: "control.resolved", payload: { request_id: "req-1" } });
  });

  it("wraps the three turn-telemetry facts", () => {
    expect(decodeRuntimeEvent(custom("session.turn.stalled"))).toEqual({
      kind: "session.turn.stalled",
    });
    expect(decodeRuntimeEvent(custom("session.turn.killed"))).toEqual({
      kind: "session.turn.killed",
    });
    expect(decodeRuntimeEvent(custom("session.turn.resumed"))).toEqual({
      kind: "session.turn.resumed",
    });
  });

  it("wraps runtime turn facts with their payload", () => {
    const value = {
      session_id: "s1",
      task_id: "t1",
      origin: "dispatch",
      meta: { session_id: "fallback-session" },
    };

    for (const name of [
      "session.turn.queued",
      "session.turn.started",
      "session.turn.completed",
      "session.turn.errored",
      "session.turn.cancelled",
    ]) {
      expect(decodeRuntimeEvent(custom(name, value))).toEqual({
        kind: name,
        payload: value,
      });
    }
  });

  it("wraps sessions_changed into the sessions.changed kind", () => {
    expect(decodeRuntimeEvent(custom("sessions_changed", { id: "s1" }))).toEqual({
      kind: "sessions.changed",
      payload: { id: "s1" },
    });
  });

  it("wraps agent lane lifecycle facts with their payload", () => {
    const value = {
      session_id: "s1",
      agent_id: "a1",
      task_id: "s1:a1",
      role: "main",
      status: "ready",
      is_main: true,
      meta: { boundary: "agent_lane_upserted", session_id: "s1" },
    };
    expect(decodeRuntimeEvent(custom("session.agent.lane.upserted", value))).toEqual({
      kind: "session.agent.lane.upserted",
      payload: value,
    });
  });

  it("defaults a missing/non-object payload to an empty record", () => {
    expect(decodeRuntimeEvent(custom("control.request"))).toEqual({
      kind: "control.request",
      payload: {},
    });
    expect(decodeRuntimeEvent(custom("control.request", "nope"))).toEqual({
      kind: "control.request",
      payload: {},
    });
  });

  it("returns null for chat-stream events (not CUSTOM)", () => {
    expect(
      decodeRuntimeEvent({ type: "TEXT_MESSAGE_CONTENT", delta: "hi" } as unknown as BaseEvent),
    ).toBeNull();
  });

  it("returns null for the lens.component row carrier (chat vocabulary)", () => {
    expect(decodeRuntimeEvent(custom("lens.component", { type: "notification" }))).toBeNull();
  });

  it("returns null for unrecognized CUSTOM names", () => {
    expect(decodeRuntimeEvent(custom("some.future.fact", {}))).toBeNull();
  });
});

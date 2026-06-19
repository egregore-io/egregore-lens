import { describe, expect, it } from "vitest";
import type { BaseEvent } from "@ag-ui/client";
import { decodeRuntimeEvent } from "./runtimeEvents";

const custom = (name: string, value?: unknown): BaseEvent =>
  ({ type: "CUSTOM", name, value }) as unknown as BaseEvent;

describe("decodeRuntimeEvent", () => {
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

  it("wraps sessions_changed into the sessions.changed kind", () => {
    expect(decodeRuntimeEvent(custom("sessions_changed", { id: "s1" }))).toEqual({
      kind: "sessions.changed",
      payload: { id: "s1" },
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

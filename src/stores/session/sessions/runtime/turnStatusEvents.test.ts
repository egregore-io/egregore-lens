import { describe, it, expect, vi, beforeEach } from "vitest";
import type { BaseEvent } from "@ag-ui/client";

// Mock the toast module so we can assert it fires without a real toast surface.
const { toastSpy } = vi.hoisted(() => ({ toastSpy: vi.fn() }));
vi.mock("@/stores/toasts/toasts", () => ({ toast: toastSpy }));

import { applyTurnStatusEvent } from "./turnStatusEvents";
import {
  getRuntimeTurnFactSessionId,
  runtimeTurnFactTargetsNonMainAgent,
  shouldRefreshFromRuntimeTurnFact,
} from "./turnStatusEvents";
import { isTurnStalled, setTurnStalled } from "./turnStallStore";

const ev = (name: string, type = "CUSTOM"): BaseEvent =>
  ({ type, name, value: {} }) as unknown as BaseEvent;

beforeEach(() => {
  toastSpy.mockClear();
  setTurnStalled("s", false);
});

describe("applyTurnStatusEvent", () => {
  it("flags stalled + toasts on session.turn.stalled", () => {
    applyTurnStatusEvent(ev("session.turn.stalled"), "s");
    expect(isTurnStalled("s")).toBe(true);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("clears stalled silently on session.turn.resumed", () => {
    setTurnStalled("s", true);
    applyTurnStatusEvent(ev("session.turn.resumed"), "s");
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("clears stalled + toasts recovery on session.turn.killed", () => {
    setTurnStalled("s", true);
    applyTurnStatusEvent(ev("session.turn.killed"), "s");
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).toHaveBeenCalledTimes(1);
  });

  it("ignores unrelated CUSTOM events (e.g. sessions_changed)", () => {
    applyTurnStatusEvent(ev("sessions_changed"), "s");
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("ignores non-CUSTOM events and missing session ids", () => {
    applyTurnStatusEvent(ev("anything", "TEXT_MESSAGE_CONTENT"), "s");
    applyTurnStatusEvent(ev("session.turn.stalled"), null);
    expect(isTurnStalled("s")).toBe(false);
    expect(toastSpy).not.toHaveBeenCalled();
  });
});

describe("runtime turn fact projection", () => {
  it("extracts session ids from payload, meta, or metadata", () => {
    expect(
      getRuntimeTurnFactSessionId({
        kind: "session.turn.completed",
        payload: { session_id: "payload-session" },
      }),
    ).toBe("payload-session");
    expect(
      getRuntimeTurnFactSessionId({
        kind: "session.turn.completed",
        payload: { meta: { session_id: "meta-session" } },
      }),
    ).toBe("meta-session");
    expect(
      getRuntimeTurnFactSessionId({
        kind: "session.turn.completed",
        payload: { metadata: { session_id: "metadata-session" } },
      }),
    ).toBe("metadata-session");
  });

  it("refreshes terminal runtime-driven turn facts and conservative unknown origins", () => {
    for (const payload of [
      { session_id: "s", origin: "impose" },
      { session_id: "s", source: "dispatch" },
      { session_id: "s", queue_source: "runtime:dispatch" },
      { session_id: "s", metadata: { queue_source: "runtime:impose" } },
      { session_id: "s", queue_kind: "impose" },
      { session_id: "s", origin: "notification_batch" },
      { session_id: "s", origin: "wake" },
      { session_id: "s" },
    ]) {
      expect(
        shouldRefreshFromRuntimeTurnFact({
          kind: "session.turn.completed",
          payload,
        }),
      ).toBe(true);
    }
  });

  it("does not refresh non-terminal or explicitly human turn facts", () => {
    expect(
      shouldRefreshFromRuntimeTurnFact({
        kind: "session.turn.started",
        payload: { session_id: "s", origin: "dispatch" },
      }),
    ).toBe(false);
    expect(
      shouldRefreshFromRuntimeTurnFact({
        kind: "session.turn.completed",
        payload: { session_id: "s", origin: "human" },
      }),
    ).toBe(false);
    expect(
      shouldRefreshFromRuntimeTurnFact({
        kind: "session.turn.errored",
        payload: { session_id: "s", source: "composer" },
      }),
    ).toBe(false);
    expect(
      shouldRefreshFromRuntimeTurnFact({
        kind: "session.turn.completed",
        payload: { session_id: "s", metadata: { origin: "human" } },
      }),
    ).toBe(false);
  });

  it("does not refresh the main transcript for non-main agent terminal facts", () => {
    expect(
      shouldRefreshFromRuntimeTurnFact(
        {
          kind: "session.turn.completed",
          payload: {
            session_id: "s",
            origin: "wake",
            lane_id: "pager",
            agent_id: "pager-agent",
          },
        },
        "main-agent",
      ),
    ).toBe(false);

    expect(
      shouldRefreshFromRuntimeTurnFact(
        {
          kind: "session.turn.completed",
          payload: {
            session_id: "s",
            origin: "wake",
            metadata: {
              lane_id: "main-agent",
              agent_id: "main-agent",
            },
          },
        },
        "main-agent",
      ),
    ).toBe(true);
  });

  it("classifies side-agent facts without demoting real main agent ids", () => {
    expect(
      runtimeTurnFactTargetsNonMainAgent({
        kind: "session.turn.completed",
        payload: {
          session_id: "s",
          agent_id: "real-main-agent-id",
          lane_id: "real-main-agent-id",
          lane_role: "main",
        },
      }),
    ).toBe(false);

    expect(
      runtimeTurnFactTargetsNonMainAgent({
        kind: "session.turn.completed",
        payload: {
          session_id: "s",
          agent_id: "pager-agent",
          lane_id: "pager",
          lane_role: "auxiliary",
        },
      }),
    ).toBe(true);

    // Seat == identity is the NORM: auxiliaries default agent_id to their
    // lane_id and real runner facts carry no lane_role. Equal ids must still
    // classify as non-main (regression: this fell through to false and
    // re-projected the main transcript on every pager wake).
    expect(
      runtimeTurnFactTargetsNonMainAgent({
        kind: "session.turn.completed",
        payload: {
          session_id: "s",
          agent_id: "pager",
          lane_id: "pager",
        },
      }),
    ).toBe(true);

    // Worker-lane facts stamp lane_id=null — never non-main.
    expect(
      runtimeTurnFactTargetsNonMainAgent({
        kind: "session.turn.completed",
        payload: {
          session_id: "s",
          agent_id: "worker-agent",
          lane_id: null,
        },
      }),
    ).toBe(false);

    expect(
      runtimeTurnFactTargetsNonMainAgent({
        kind: "session.turn.completed",
        payload: {
          session_id: "s",
          agent_id: "sub-1234",
          lane_id: "sub-1234",
          role: "subagent",
        },
      }),
    ).toBe(true);
  });
});

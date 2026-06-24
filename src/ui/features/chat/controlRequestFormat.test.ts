import { describe, expect, it } from "vitest";
import type { ControlRequestEntry } from "@/stores/controlRequests/controlRequests";
import {
  controlRequestVisibleForSession,
  selectVisibleControlRequestForSession,
  userMayAnswerControlRequest,
} from "./controlRequestFormat";

describe("userMayAnswerControlRequest", () => {
  it("allows only user-answerable control request audiences", () => {
    expect(userMayAnswerControlRequest({ audience: "user" })).toBe(true);
    expect(userMayAnswerControlRequest({ audience: "both" })).toBe(true);
    expect(userMayAnswerControlRequest({ audience: "model" })).toBe(false);
  });

  it("keeps current-session model requests visible for read-only observation", () => {
    expect(
      controlRequestVisibleForSession(
        { sessionId: "s1", resolution: null },
        "s1",
      ),
    ).toBe(true);
  });

  it("is current-session only — no global/null card that leaks everywhere", () => {
    // A session-less request (lost its anchor) must NOT show in any session…
    expect(
      controlRequestVisibleForSession({ sessionId: null, resolution: null }, "s1"),
    ).toBe(false);
    // …nor in the draft (no active session)…
    expect(
      controlRequestVisibleForSession({ sessionId: null, resolution: null }, null),
    ).toBe(false);
    // …and a real request only shows in ITS session, not another.
    expect(
      controlRequestVisibleForSession({ sessionId: "s1", resolution: null }, "s2"),
    ).toBe(false);
    expect(
      controlRequestVisibleForSession({ sessionId: "s1", resolution: null }, null),
    ).toBe(false);
  });

  it("prioritizes user-answerable requests over model-only visible requests", () => {
    const modelOnly = request({
      audience: "model",
      resolution: null,
      sessionId: "s1",
    });
    const userAnswerable = request({
      audience: "user",
      resolution: null,
      sessionId: "s1",
    });

    expect(
      selectVisibleControlRequestForSession([modelOnly, userAnswerable], "s1"),
    ).toBe(userAnswerable);
  });
});

function request(
  overrides: Partial<ControlRequestEntry>,
): ControlRequestEntry {
  return {
    allowedActions: ["read"],
    answering: false,
    audience: "user",
    instructions: "",
    key: "request",
    metadata: {},
    purpose: "task_wait",
    receivedAt: 1,
    requestId: "request",
    resolution: null,
    sessionId: "s1",
    targetId: null,
    ...overrides,
  };
}

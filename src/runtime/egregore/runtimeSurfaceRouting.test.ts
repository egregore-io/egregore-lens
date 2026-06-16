import { describe, expect, it } from "vitest";
import { routeRuntimeSurfaceEvent } from "./runtimeSurfaceRouting";

describe("routeRuntimeSurfaceEvent", () => {
  it("routes queued turns to queue/status and forbids transcript rendering", () => {
    expect(routeRuntimeSurfaceEvent("session.turn.queued")).toEqual({
      kind: "session.turn.queued",
      lanes: ["queue", "status"],
      owner: "egregore",
      transcript: "forbidden",
    });
  });

  it("routes pause facts to status/intervention lanes", () => {
    expect(routeRuntimeSurfaceEvent("session.pause.requested")).toEqual({
      kind: "session.pause.requested",
      lanes: ["queue", "status"],
      owner: "egregore",
      transcript: "forbidden",
    });

    expect(routeRuntimeSurfaceEvent("session.pause.boundary")).toEqual({
      kind: "session.pause.boundary",
      lanes: ["status"],
      owner: "egregore",
      transcript: "forbidden",
    });
  });

  it("routes control requests outside the transcript", () => {
    expect(routeRuntimeSurfaceEvent("control.request")).toEqual({
      kind: "control.request",
      lanes: ["control"],
      owner: "egregore",
      transcript: "forbidden",
    });
  });

  it("routes lens components as transcript-derived component payloads", () => {
    expect(routeRuntimeSurfaceEvent("lens.component")).toEqual({
      kind: "lens.component",
      lanes: ["component", "transcript"],
      owner: "egregore",
      transcript: "derived-only",
    });
  });

  it("routes terminal turn facts to status/activity, not messages", () => {
    expect(routeRuntimeSurfaceEvent("session.turn.completed")).toEqual({
      kind: "session.turn.completed",
      lanes: ["status", "activity"],
      owner: "egregore",
      transcript: "forbidden",
    });
  });

  it("routes worker user turn boundaries as status/activity, not message rows", () => {
    expect(routeRuntimeSurfaceEvent("session.turn.user")).toEqual({
      kind: "session.turn.user",
      lanes: ["status", "activity"],
      owner: "egregore",
      transcript: "forbidden",
    });
  });

  it("routes auxiliary wake to an auxiliary session surface, not worker chat", () => {
    expect(routeRuntimeSurfaceEvent("auxiliary.wake")).toEqual({
      kind: "auxiliary.wake",
      lanes: ["executable", "session-surface", "status"],
      owner: "egregore",
      transcript: "forbidden",
    });
  });
});

import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import lastResponse from "../tests/fixtures/runtime.last-response-usage.json";
import lastPrompt from "../tests/fixtures/runtime.last-prompt-usage.json";
import { createRuntimeSnapshotState, reduceRuntimeSnapshotState } from "./runtimeSnapshotState";
const binding = { gatewayUrl: "http://localhost:1", agentId: "a", runtimeId: "s" };
const connecting = (generation = 1, subscriptionId = "one") => ({ ...binding, kind: "connecting", connectionGeneration: generation, subscriptionId });
const frame = (sequence: number, revision: number, generation = 1, subscriptionId = "one") => ({
  ...connecting(generation, subscriptionId), kind: "frame", frame: {
    t: "runtime.snapshot", subscriptionId, agentId: "a", sequence,
    runtimes: [{ ...fixture, agentId: "a", runtimeId: "s", modelReport: { ...fixture.modelReport, reportRevision: revision } }],
  },
});
const ready = () => reduceRuntimeSnapshotState(reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding), connecting()), frame(1, 10));

describe("runtime bridge connection and evidence order", () => {
  it.each([lastResponse, lastPrompt])("replaces $modelReport.backend duplicate, lower and zero samples under report ordering", (sample) => {
    let state = reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding), connecting());
    for (const [index, divisor] of [1, 1, 10, 0].entries()) {
      const row = { ...structuredClone(sample), agentId: "a", runtimeId: "s" };
      row.modelReport.reportRevision += index;
      const usage = row.modelReport.telemetry.usage.observation;
      for (const key of Object.keys(usage).filter(key => key.endsWith("Tokens"))) {
        Reflect.set(usage, key, divisor ? Math.floor(Reflect.get(usage, key) / divisor) : 0);
      }
      const event = { ...connecting(), kind: "frame", frame: {
        t: "runtime.snapshot", subscriptionId: "one", agentId: "a", sequence: index + 1, runtimes: [row],
      } };
      state = reduceRuntimeSnapshotState(state, event);
      expect(state.phase).toBe("ready");
      expect(state.runtime).toEqual(row);
      expect(reduceRuntimeSnapshotState(state, event)).toEqual(state);
    }
    const old = { ...structuredClone(sample), agentId: "a", runtimeId: "s" };
    state = reduceRuntimeSnapshotState(state, { ...connecting(), kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "one", agentId: "a", sequence: 5, runtimes: [old],
    } });
    const usage = state.runtime?.modelReport?.telemetry?.usage;
    expect(usage?.status === "observed" && usage.observation.totalTokens).toBe(0);
    old.modelReport.telemetry.usage.observation.scope = "futureUnknownScope";
    const invalid = reduceRuntimeSnapshotState(state, { ...connecting(), kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "one", agentId: "a", sequence: 6, runtimes: [old],
    } });
    expect(invalid.phase).toBe("unavailable");
    expect(invalid.runtime).toEqual(state.runtime);
  });
  it("requires connecting then full snapshot, and retains higher evidence under a later snapshot", () => {
    const empty = createRuntimeSnapshotState(binding);
    expect(reduceRuntimeSnapshotState(empty, frame(1, 10))).toEqual(empty);
    let state = ready();
    expect(state.phase).toBe("ready");
    expect(state.runtime?.modelReport?.reportRevision).toBe(10);
    state = reduceRuntimeSnapshotState(state, frame(2, 9));
    expect(state.sequence).toBe(2);
    expect(state.runtime?.modelReport?.reportRevision).toBe(10);
    expect(reduceRuntimeSnapshotState(state, frame(1, 11))).toEqual(state);
  });
  it("unavailable retains only historical data and empty snapshot means absence", () => {
    let state = ready();
    state = reduceRuntimeSnapshotState(state, { ...connecting(), kind: "frame", frame: {
      t: "runtime.unavailable", subscriptionId: "one", agentId: "a", sequence: 2, reason: "unauthorized",
    } });
    expect(state.phase).toBe("unavailable");
    expect(state.runtime?.modelReport?.reportRevision).toBe(10);
    const empty = frame(3, 11); empty.frame.runtimes = [];
    state = reduceRuntimeSnapshotState(state, empty);
    expect(state.phase).toBe("ready"); expect(state.runtime).toBeUndefined();
  });
  it("fences previous sockets including late connecting notifications", () => {
    let state = reduceRuntimeSnapshotState(ready(), connecting(2, "two"));
    expect(state.phase).toBe("awaitingSnapshot");
    expect(reduceRuntimeSnapshotState(state, connecting(1, "one"))).toEqual(state);
    expect(reduceRuntimeSnapshotState(state, frame(99, 99))).toEqual(state);
    state = reduceRuntimeSnapshotState(state, frame(1, 10, 2, "two"));
    expect(state.phase).toBe("ready");
    state = reduceRuntimeSnapshotState(state, { ...connecting(2, "two"), kind: "disconnected" });
    expect(state.phase).toBe("disconnected");
    expect(reduceRuntimeSnapshotState(state, frame(2, 11, 2, "two"))).toEqual(state);
  });
  it("foreign sources and retired watches cannot reanimate state", () => {
    const state = ready();
    for (const foreign of [{ ...frame(2, 11), agentId: "other" }, { ...frame(2, 11), gatewayUrl: "http://localhost:2" }])
      expect(reduceRuntimeSnapshotState(state, foreign)).toEqual(state);
    const closed = reduceRuntimeSnapshotState(state, { ...binding, kind: "closed" });
    expect(closed.phase).toBe("disconnected");
    expect(reduceRuntimeSnapshotState(closed, connecting(2, "two"))).toEqual(closed);
  });
  it("invalid frame clears availability without accepting partial rows", () => {
    const broken = frame(2, 11); broken.frame.runtimes[0].presence = "bad";
    const state = reduceRuntimeSnapshotState(ready(), broken);
    expect(state.phase).toBe("unavailable");
    expect(state.awaitingRecovery).toBe(true);
    expect(state.runtime?.modelReport?.reportRevision).toBe(10);
  });
  it("latches awaitingRecovery across reconnect after unavailable or disconnect until a fresh ready frame", () => {
    const initial = createRuntimeSnapshotState(binding);
    expect(initial.awaitingRecovery).toBe(false);
    const firstConnecting = reduceRuntimeSnapshotState(initial, connecting(1, "one"));
    expect(firstConnecting.phase).toBe("awaitingSnapshot");
    expect(firstConnecting.awaitingRecovery).toBe(false);

    const live = reduceRuntimeSnapshotState(firstConnecting, frame(1, 10, 1, "one"));
    expect(live.phase).toBe("ready");
    expect(live.awaitingRecovery).toBe(false);

    const refused = reduceRuntimeSnapshotState(live, {
      ...connecting(1, "one"),
      kind: "frame",
      frame: { t: "runtime.unavailable", subscriptionId: "one", agentId: "a", sequence: 2, reason: "unauthorized" },
    });
    expect(refused.phase).toBe("unavailable");
    expect(refused.awaitingRecovery).toBe(true);

    // Reconnecting without a fresh ready frame MUST keep awaitingRecovery latched
    const reconnecting = reduceRuntimeSnapshotState(refused, connecting(2, "two"));
    expect(reconnecting.phase).toBe("awaitingSnapshot");
    expect(reconnecting.awaitingRecovery).toBe(true);

    // Fresh ready frame clears awaitingRecovery
    const recovered = reduceRuntimeSnapshotState(reconnecting, frame(1, 11, 2, "two"));
    expect(recovered.phase).toBe("ready");
    expect(recovered.awaitingRecovery).toBe(false);

    // Disconnect -> reconnect also latches awaitingRecovery until fresh ready
    const disconnected = reduceRuntimeSnapshotState(recovered, {
      ...connecting(2, "two"),
      kind: "disconnected",
    });
    expect(disconnected.phase).toBe("disconnected");
    expect(disconnected.awaitingRecovery).toBe(true);
    const reconnectingAfterDisconnect = reduceRuntimeSnapshotState(disconnected, connecting(3, "three"));
    expect(reconnectingAfterDisconnect.phase).toBe("awaitingSnapshot");
    expect(reconnectingAfterDisconnect.awaitingRecovery).toBe(true);
  });
});

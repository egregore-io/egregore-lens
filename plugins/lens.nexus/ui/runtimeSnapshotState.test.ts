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
    for (const foreign of [
      { ...frame(2, 11), agentId: "other" },
      { ...frame(2, 11), gatewayUrl: "http://localhost:2" },
      { ...frame(2, 11), gatewayUrl: "http://localhost:1/other" },
    ])
      expect(reduceRuntimeSnapshotState(state, foreign)).toEqual(state);
    const closed = reduceRuntimeSnapshotState(state, { ...binding, kind: "closed" });
    expect(closed.phase).toBe("disconnected");
    expect(reduceRuntimeSnapshotState(closed, connecting(2, "two"))).toEqual(closed);
  });
  it("normalizes trailing slashes in gatewayUrl while preserving exact host/path matching", () => {
    const slashed = { ...binding, gatewayUrl: " http://localhost:1/ " };
    let state = createRuntimeSnapshotState(slashed);
    expect(state.report.binding.gatewayUrl).toBe("http://localhost:1");
    state = reduceRuntimeSnapshotState(state, connecting());
    state = reduceRuntimeSnapshotState(state, frame(1, 10));
    expect(state.phase).toBe("ready");
    expect(state.runtime?.modelReport?.reportRevision).toBe(10);
    // Events carrying trailing slashes also normalize against the stored binding.
    const withSlashEvent = reduceRuntimeSnapshotState(state, { ...frame(2, 11), gatewayUrl: "http://localhost:1/" });
    expect(withSlashEvent.runtime?.modelReport?.reportRevision).toBe(11);
    // Different Gateway URL must still be rejected.
    expect(reduceRuntimeSnapshotState(withSlashEvent, { ...frame(3, 12), gatewayUrl: "http://localhost:2/" })).toEqual(withSlashEvent);
  });
  it("invalid frame clears availability without accepting partial rows", () => {
    const broken = frame(2, 11); broken.frame.runtimes[0].presence = "bad";
    const state = reduceRuntimeSnapshotState(ready(), broken);
    expect(state.phase).toBe("unavailable");
    expect(state.runtime?.modelReport?.reportRevision).toBe(10);
  });
});

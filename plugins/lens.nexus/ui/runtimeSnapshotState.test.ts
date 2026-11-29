import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import lastResponse from "../tests/fixtures/runtime.last-response-usage.json";
import lastPrompt from "../tests/fixtures/runtime.last-prompt-usage.json";
import { catalogRuntimeCurrent, createRuntimeSnapshotState, reduceRuntimeSnapshotState, runtimeUnhealthyReason } from "./runtimeSnapshotState";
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
  it.each(["needs_setup", "not_responding"] as const)("review: reconnect does not reopen the model offer after known %s", presence => {
    const unhealthy = frame(2, 11);
    unhealthy.frame.runtimes[0].presence = presence;
    const observed = reduceRuntimeSnapshotState(ready(), unhealthy);
    const pending = reduceRuntimeSnapshotState(observed, connecting(2, "two"));
    const regressed = frame(1, 10, 2, "two");
    regressed.frame.runtimes[0].presence = presence;
    const unavailable = reduceRuntimeSnapshotState(pending, regressed);
    const healthy = frame(2, 12, 2, "two");
    healthy.frame.runtimes[0].presence = "online";
    const recovered = reduceRuntimeSnapshotState(unavailable, healthy);
    expect(observed.phase).toBe("ready");
    expect(pending.phase).toBe("awaitingSnapshot");
    expect(unavailable.phase).toBe("unavailable");
    expect(unavailable.runtime?.presence).toBe(presence);
    expect(catalogRuntimeCurrent(binding.runtimeId, observed)).toBe(false);
    expect(catalogRuntimeCurrent(binding.runtimeId, recovered)).toBe(true);
    expect.soft(catalogRuntimeCurrent(binding.runtimeId, pending)).toBe(false);
    expect(catalogRuntimeCurrent(binding.runtimeId, unavailable)).toBe(false);
    expect(runtimeUnhealthyReason(binding.runtimeId, pending)).toBeTruthy();
    expect(runtimeUnhealthyReason(binding.runtimeId, unavailable)).toBeTruthy();
    expect(runtimeUnhealthyReason(binding.runtimeId, recovered)).toBeUndefined();
    const regressedOnline = frame(1, 10, 2, "two");
    regressedOnline.frame.runtimes[0].presence = "online";
    const stillUnavailable = reduceRuntimeSnapshotState(pending, regressedOnline);
    expect(stillUnavailable.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, stillUnavailable)).toBe(false);
    expect(runtimeUnhealthyReason(binding.runtimeId, stillUnavailable)).toBeTruthy();
  });
  it("preserves independent pending-catalog eligibility when never observed, and keeps retired runtimes blocked across reconnect", () => {
    const fresh = createRuntimeSnapshotState(binding);
    const firstConnecting = reduceRuntimeSnapshotState(fresh, connecting(1, "one"));
    expect(catalogRuntimeCurrent(binding.runtimeId, fresh)).toBe(true);
    expect(catalogRuntimeCurrent(binding.runtimeId, firstConnecting)).toBe(true);
    expect(runtimeUnhealthyReason(binding.runtimeId, firstConnecting)).toBeUndefined();
    const empty = frame(2, 11);
    empty.frame.runtimes = [];
    const retired = reduceRuntimeSnapshotState(ready(), empty);
    const reconnecting = reduceRuntimeSnapshotState(retired, connecting(2, "two"));
    expect(catalogRuntimeCurrent(binding.runtimeId, retired)).toBe(false);
    expect(catalogRuntimeCurrent(binding.runtimeId, reconnecting)).toBe(false);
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
    expect(state.runtime?.modelReport?.reportRevision).toBe(10);
  });
});

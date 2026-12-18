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
  it.each(["needs_setup", "not_responding"] as const)("review: a same-socket regressed model report cannot clear %s", presence => {
    const unhealthy = frame(2, 11);
    unhealthy.frame.runtimes[0].presence = presence;
    const observed = reduceRuntimeSnapshotState(ready(), unhealthy);
    expect(observed.phase).toBe("ready");
    expect(catalogRuntimeCurrent(binding.runtimeId, observed)).toBe(false);
    expect(runtimeUnhealthyReason(binding.runtimeId, observed)).toBeTruthy();
    const regressedOnline = frame(3, 10);
    regressedOnline.frame.runtimes[0].presence = "online";
    const regressed = reduceRuntimeSnapshotState(observed, regressedOnline);
    expect(catalogRuntimeCurrent(binding.runtimeId, regressed)).toBe(false);
    expect(runtimeUnhealthyReason(binding.runtimeId, regressed)).toBeTruthy();
    expect(regressed.phase).toBe("unavailable");
    expect(regressed.sequence).toBe(3);
    expect(regressed.report.revision).toBe(11);
    const conflictingSameRev = frame(4, 11);
    conflictingSameRev.frame.runtimes[0].presence = "online";
    conflictingSameRev.frame.runtimes[0].modelReport.telemetry.usage.observation.totalTokens += 1;
    const conflicting = reduceRuntimeSnapshotState(regressed, conflictingSameRev);
    expect(conflicting.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, conflicting)).toBe(false);
    expect(runtimeUnhealthyReason(binding.runtimeId, conflicting)).toBeTruthy();
    const droppedReportFrame = frame(5, 11);
    droppedReportFrame.frame.runtimes[0].presence = "online";
    delete (droppedReportFrame.frame.runtimes[0] as { modelReport?: unknown }).modelReport;
    const droppedReport = reduceRuntimeSnapshotState(conflicting, droppedReportFrame);
    expect(droppedReport.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, droppedReport)).toBe(false);
    expect(runtimeUnhealthyReason(binding.runtimeId, droppedReport)).toBeTruthy();
    const freshOnline = frame(6, 12);
    freshOnline.frame.runtimes[0].presence = "online";
    const recovered = reduceRuntimeSnapshotState(droppedReport, freshOnline);
    expect(recovered.phase).toBe("ready");
    expect(catalogRuntimeCurrent(binding.runtimeId, recovered)).toBe(true);
    expect(runtimeUnhealthyReason(binding.runtimeId, recovered)).toBeUndefined();
  });
  it("review: an exact runtime omitted from a ready roster cannot reopen on regressed readback", () => {
    const online = ready();
    expect(catalogRuntimeCurrent(binding.runtimeId, online)).toBe(true);
    const empty = frame(2, 11);
    empty.frame.runtimes = [];
    const retired = reduceRuntimeSnapshotState(online, empty);
    expect(retired.phase).toBe("ready");
    expect(retired.runtime).toBeUndefined();
    expect(catalogRuntimeCurrent(binding.runtimeId, retired)).toBe(false);
    const pending = reduceRuntimeSnapshotState(retired, connecting(2, "two"));
    expect(pending.phase).toBe("awaitingSnapshot");
    expect(catalogRuntimeCurrent(binding.runtimeId, pending)).toBe(false);
    const regressed = reduceRuntimeSnapshotState(pending, frame(1, 9, 2, "two"));
    expect(regressed.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, regressed)).toBe(false);
    const sameRevAfterAbsence = reduceRuntimeSnapshotState(regressed, frame(2, 10, 2, "two"));
    expect(sameRevAfterAbsence.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, sameRevAfterAbsence)).toBe(false);
    const sameSocketRegressed = reduceRuntimeSnapshotState(retired, frame(3, 9));
    expect(sameSocketRegressed.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, sameSocketRegressed)).toBe(false);
    const otherOnly = frame(2, 11);
    otherOnly.frame.runtimes = [{ ...fixture, agentId: "a", runtimeId: "other", modelReport: { ...fixture.modelReport, reportRevision: 11 } }];
    const omittedByOther = reduceRuntimeSnapshotState(online, otherOnly);
    const omittedReconnect = reduceRuntimeSnapshotState(omittedByOther, connecting(2, "two"));
    const omittedRegressed = reduceRuntimeSnapshotState(omittedReconnect, frame(1, 9, 2, "two"));
    expect(omittedRegressed.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, omittedRegressed)).toBe(false);
    const recovered = reduceRuntimeSnapshotState(sameRevAfterAbsence, frame(3, 11, 2, "two"));
    expect(recovered.phase).toBe("ready");
    expect(catalogRuntimeCurrent(binding.runtimeId, recovered)).toBe(true);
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

  it.each(["needs_setup", "not_responding"] as const)(
    "newer %s evidence with a regressed model report blocks model switching and surfaces the unhealthy alert",
    (presence) => {
      const online = ready();
      expect(online.phase).toBe("ready");
      expect(catalogRuntimeCurrent(binding.runtimeId, online)).toBe(true);
      expect(runtimeUnhealthyReason(binding.runtimeId, online)).toBeUndefined();

      // Next valid, source-fenced snapshot reports needs_setup / not_responding with regressed rev 9.
      const regressedUnhealthy = frame(2, 9);
      regressedUnhealthy.frame.runtimes[0].presence = presence;
      const blocked = reduceRuntimeSnapshotState(online, regressedUnhealthy);
      expect(blocked.phase).toBe("unavailable");
      expect(blocked.report.revision).toBe(10);
      expect(catalogRuntimeCurrent(binding.runtimeId, blocked)).toBe(false);
      expect(runtimeUnhealthyReason(binding.runtimeId, blocked)).toBeTruthy();

      // Stale regressed online frame cannot clear the recorded negative health evidence.
      const regressedOnline = frame(3, 9);
      regressedOnline.frame.runtimes[0].presence = "online";
      const stillBlocked = reduceRuntimeSnapshotState(blocked, regressedOnline);
      expect(stillBlocked.phase).toBe("unavailable");
      expect(catalogRuntimeCurrent(binding.runtimeId, stillBlocked)).toBe(false);
      expect(runtimeUnhealthyReason(binding.runtimeId, stillBlocked)).toBeTruthy();

      // Reconnecting stays closed until a fresh accepted ready frame supersedes it.
      const reconnecting = reduceRuntimeSnapshotState(stillBlocked, connecting(2, "two"));
      expect(catalogRuntimeCurrent(binding.runtimeId, reconnecting)).toBe(false);
      expect(runtimeUnhealthyReason(binding.runtimeId, reconnecting)).toBeTruthy();

      const freshOnline = frame(1, 11, 2, "two");
      freshOnline.frame.runtimes[0].presence = "online";
      const recovered = reduceRuntimeSnapshotState(reconnecting, freshOnline);
      expect(recovered.phase).toBe("ready");
      expect(catalogRuntimeCurrent(binding.runtimeId, recovered)).toBe(true);
      expect(runtimeUnhealthyReason(binding.runtimeId, recovered)).toBeUndefined();
    },
  );

  it("an omitted modelReport does not block recovery on an identical replay at the same revision, while still rejecting conflicting content", () => {
    const online = ready();
    expect(online.phase).toBe("ready");
    expect(online.report.revision).toBe(10);

    // Send the exact runtime row with optional modelReport omitted.
    const omittedFrame = frame(2, 10);
    delete (omittedFrame.frame.runtimes[0] as { modelReport?: unknown }).modelReport;
    const afterOmission = reduceRuntimeSnapshotState(online, omittedFrame);
    expect(afterOmission.phase).toBe("unavailable");
    expect(afterOmission.report.revision).toBe(10);
    expect(afterOmission.report.invalid).toBe(true);
    expect(catalogRuntimeCurrent(binding.runtimeId, afterOmission)).toBe(false);

    // Conflicting same-revision payload must STILL be rejected.
    const conflicting = structuredClone(frame(3, 10));
    conflicting.frame.runtimes[0].modelReport.telemetry.usage.observation.totalTokens += 1;
    const stillUnavailable = reduceRuntimeSnapshotState(afterOmission, conflicting);
    expect(stillUnavailable.phase).toBe("unavailable");
    expect(catalogRuntimeCurrent(binding.runtimeId, stillUnavailable)).toBe(false);

    // Exact replay of the immutable revision-10 payload at a newer snapshot sequence recovers cleanly.
    const exactReplay = frame(4, 10);
    const recovered = reduceRuntimeSnapshotState(stillUnavailable, exactReplay);
    expect(recovered.phase).toBe("ready");
    expect(recovered.report.revision).toBe(10);
    expect(recovered.report.invalid).toBe(false);
    expect(catalogRuntimeCurrent(binding.runtimeId, recovered)).toBe(true);
    expect(runtimeUnhealthyReason(binding.runtimeId, recovered)).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import { createRuntimeReportState, reduceRuntimeReport, type RuntimeReportState } from "./runtimeReportState";
const binding = { gatewayUrl: "http://gateway", agentId: fixture.agentId, runtimeId: fixture.runtimeId };
const row = (revision: number, total = 120) => {
  const runtime = structuredClone(fixture);
  runtime.modelReport.reportRevision = revision;
  runtime.modelReport.telemetry.usage.observation.totalTokens = total;
  return runtime;
};
const snapshot = (state = createRuntimeReportState(binding), runtime = row(1)) => reduceRuntimeReport(state, { type: "snapshot", generation: state.generation, runtime });
const total = (state: RuntimeReportState) => state.report?.telemetry?.usage.observation?.totalTokens;
describe("owner-scoped runtime report reducer (normalized ingress, not a new bus)", () => {
  it("requires a snapshot boundary before updates and replaces cumulative snapshots without summing", () => {
    const empty = createRuntimeReportState(binding);
    expect(reduceRuntimeReport(empty, { type: "update", generation: 0, runtime: row(1) })).toBe(empty);
    const first = snapshot(empty);
    expect(first.phase).toBe("ready");
    expect(total(first)).toBe(120);
    const second = reduceRuntimeReport(first, { type: "update", generation: 0, runtime: row(2) });
    expect(total(second)).toBe(120);
    expect(second.revision).toBe(2);
    expect(reduceRuntimeReport(second, { type: "update", generation: 0, runtime: row(1, 999) })).toBe(second);
    expect(reduceRuntimeReport(second, { type: "update", generation: 0, runtime: row(2, 999) })).toBe(second);
  });
  it("rejects foreign runtime/agent and clears projection when binding or gateway changes", () => {
    const first = snapshot();
    for (const runtime of [{ ...row(2), agentId: "foreign" }, { ...row(2), runtimeId: "foreign" }]) {
      expect(reduceRuntimeReport(first, { type: "update", generation: 0, runtime })).toBe(first);
    }
    for (const next of [{ ...binding, runtimeId: "new" }, { ...binding, gatewayUrl: "http://other" }, { ...binding, agentId: "new" }]) {
      const state = reduceRuntimeReport(first, { type: "connect", binding: next });
      expect(state.report).toBeUndefined();
      expect(state.revision).toBe(0);
      expect(state.generation).toBe(1);
    }
  });
  it("fences late reads and requires a non-regressing reconnect snapshot", () => {
    const first = snapshot(createRuntimeReportState(binding), row(5));
    const disconnected = reduceRuntimeReport(first, { type: "disconnect" });
    expect(disconnected.phase).toBe("disconnected");
    expect(total(disconnected)).toBe(120);
    expect(reduceRuntimeReport(disconnected, { type: "snapshot", generation: first.generation, runtime: row(99) })).toBe(disconnected);
    const reconnect = reduceRuntimeReport(disconnected, { type: "connect", binding });
    expect(reconnect.phase).toBe("awaitingSnapshot");
    expect(snapshot(reconnect, row(4))).toBe(reconnect);
    expect(reduceRuntimeReport(reconnect, { type: "update", generation: reconnect.generation, runtime: row(6) })).toBe(reconnect);
    expect(snapshot(reconnect, row(5)).phase).toBe("ready");
    expect(snapshot(reconnect, row(5, 999))).toBe(reconnect);
  });
  it("preserves native reset and compaction as replacement, and clears newly unknown slots", () => {
    const first = snapshot();
    const reset = row(2, 7);
    reset.modelReport.telemetry.usage.observation.resetId = "reset/new";
    reset.modelReport.telemetry.context.observation.compactionCount = 2;
    const second = reduceRuntimeReport(first, { type: "update", generation: 0, runtime: reset });
    expect(total(second)).toBe(7);
    expect(second.report?.telemetry?.context.observation?.compactionCount).toBe(2);
    const unknown = row(3);
    Object.assign(unknown.modelReport.telemetry, { usage: { status: "unknown", capability: "supported" } });
    expect(total(reduceRuntimeReport(second, { type: "update", generation: 0, runtime: unknown }))).toBeUndefined();
  });
  it("clears invalid current data rather than displaying stale values as fresh", () => {
    const first = snapshot();
    const malformed = row(2);
    malformed.modelReport.telemetry.usage.observation.totalTokens = -1;
    const invalid = reduceRuntimeReport(first, { type: "update", generation: 0, runtime: malformed });
    expect(invalid.invalid).toBe(true);
    expect(invalid.report).toBeUndefined();
    expect(invalid.revision).toBe(2);
    expect(reduceRuntimeReport(invalid, { type: "update", generation: 0, runtime: row(1) })).toBe(invalid);
  });
  it("clears an absent snapshot without allowing an old report to resurrect", () => {
    const first = snapshot();
    const absent = reduceRuntimeReport(first, { type: "snapshot", generation: 0, runtime: null });
    expect(absent.report).toBeUndefined();
    expect(absent.phase).toBe("ready");
    expect(reduceRuntimeReport(absent, { type: "update", generation: 0, runtime: row(1) })).toBe(absent);
    expect(snapshot(absent, row(1))).toBe(absent);
  });

  it("preserves lastAcceptedReport across omitted-report snapshots for exact same-revision recovery while rejecting conflicting payloads", () => {
    const first = snapshot(createRuntimeReportState(binding), row(10, 120));
    expect(first.phase).toBe("ready");
    expect(first.invalid).toBe(false);

    const omittedRow = { agentId: binding.agentId, runtimeId: binding.runtimeId };
    const afterOmission = reduceRuntimeReport(first, {
      type: "snapshot",
      generation: first.generation,
      runtime: omittedRow,
    });
    expect(afterOmission.invalid).toBe(true);
    expect(afterOmission.report).toBeUndefined();
    expect(afterOmission.revision).toBe(10);

    // Conflicting same-revision payload is rejected.
    expect(snapshot(afterOmission, row(10, 999))).toBe(afterOmission);

    // Exact replay recovers cleanly.
    const recovered = snapshot(afterOmission, row(10, 120));
    expect(recovered.phase).toBe("ready");
    expect(recovered.invalid).toBe(false);
    expect(recovered.revision).toBe(10);
    expect(total(recovered)).toBe(120);
  });
});

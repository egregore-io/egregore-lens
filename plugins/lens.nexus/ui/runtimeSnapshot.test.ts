import { describe, expect, it } from "vitest";
import wire from "../tests/fixtures/runtime.snapshot.json";
import runtime from "../tests/fixtures/runtime.telemetry.json";
import { parseRuntimeSnapshotFrame } from "./runtimeSnapshot";

const snapshot = () => ({ ...wire[2], runtimes: [{ ...structuredClone(runtime), agentId: "a_current" }] });

describe("canonical runtime snapshot envelope", () => {
  it("preserves complete and empty snapshots plus unavailable, not client commands", () => {
    for (const frame of wire.slice(2)) expect(parseRuntimeSnapshotFrame(frame)).toEqual(frame);
    expect(parseRuntimeSnapshotFrame(snapshot())).toEqual(snapshot());
    for (const frame of wire.slice(0, 2)) expect(() => parseRuntimeSnapshotFrame(frame)).toThrow();
  });

  it.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1", null])("rejects invalid sequence %s", (sequence) => {
    expect(() => parseRuntimeSnapshotFrame({ ...wire[2], sequence })).toThrow();
  });

  it.each(["", "\u0085", "has\ncontrol", "é".repeat(65), "\ud800"])("rejects invalid subscription identity %j", (subscriptionId) => {
    expect(() => parseRuntimeSnapshotFrame({ ...wire[2], subscriptionId })).toThrow();
  });

  it("preserves FEFF, UTF-8 boundary and the positive safe sequence maximum", () => {
    for (const subscriptionId of ["\ufeff", "é".repeat(64), "😀"])
      expect(parseRuntimeSnapshotFrame({ ...wire[2], subscriptionId, sequence: Number.MAX_SAFE_INTEGER }))
        .toEqual({ ...wire[2], subscriptionId, sequence: Number.MAX_SAFE_INTEGER });
  });

  it("rejects unknown envelope fields and unbounded error detail", () => {
    for (const frame of [
      { ...wire[2], afterSeq: 1 }, { ...wire[3], reason: "database-secret" },
      { ...wire[3], detail: "internal cause" }, { ...wire[3], runtimes: [] },
      { ...wire[2], reason: "unavailable" }, { ...wire[2], runtimes: null },
    ]) expect(() => parseRuntimeSnapshotFrame(frame)).toThrow();
  });

  it("preserves each bounded unavailable reason", () => {
    for (const reason of ["unauthorized", "notFound", "unavailable", "invalidSnapshot"])
      expect(parseRuntimeSnapshotFrame({ ...wire[3], reason })).toEqual({ ...wire[3], reason });
  });

  it("rejects foreign and duplicate rows atomically", () => {
    const frame = snapshot();
    expect(() => parseRuntimeSnapshotFrame({ ...frame, runtimes: [frame.runtimes[0], frame.runtimes[0]] })).toThrow();
    expect(() => parseRuntimeSnapshotFrame({ ...frame, runtimes: [{ ...frame.runtimes[0], agentId: "a_other" }] })).toThrow();
  });

  it("validates required row fields and nested reports", () => {
    const frame = snapshot();
    for (const delta of [{ presence: "stopped" }, { active: 1 }, { startedAt: "1" }, { runtimeId: "" }, { harness: null },
      { modelReport: { ...runtime.modelReport, reportRevision: 0 } }])
      expect(() => parseRuntimeSnapshotFrame({ ...frame, runtimes: [{ ...frame.runtimes[0], ...delta }] })).toThrow();
  });

  it("preserves stopped history and optional absence while stripping row extras", () => {
    const row = { ...snapshot().runtimes[0], active: false, presence: "offline", stoppedAt: 9, extra: "not canonical", modelReport: null };
    const expected = { ...row } as Record<string, unknown>;
    delete expected.extra;
    delete expected.modelReport;
    expect(parseRuntimeSnapshotFrame({ ...wire[2], runtimes: [row] })).toEqual({ ...wire[2], runtimes: [expected] });
  });

  it.each(["needs_setup", "not_responding"] as const)(
    "preserves health presence %s in canonical runtime snapshots",
    (presence) => {
      const frame = snapshot();
      frame.runtimes[0] = { ...frame.runtimes[0], presence };
      expect(parseRuntimeSnapshotFrame(frame)).toEqual(frame);
    },
  );
});

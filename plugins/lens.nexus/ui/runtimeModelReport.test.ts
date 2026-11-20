import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import rawCases from "../tests/fixtures/model-report-validation.json";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
const report = () => structuredClone(fixture.modelReport);
describe("public runtime report envelope", () => {
  it.each(rawCases.observations)("matches shared raw fixture: $name", (test) => {
    const observation = JSON.parse(test.raw);
    const wire = { ...report(), configured: { status: "observed", capability: "supported", observation } };
    if (test.valid) {
      const parsed = parseRuntimeModelReport(wire);
      expect(parsed.configured.status).toBe("observed");
      if (parsed.configured.status === "observed") expect(parsed.configured.observation).toEqual(test.canonical ?? observation);
    } else expect(() => parseRuntimeModelReport(wire)).toThrow();
  });
  it("roundtrips canonical telemetry and old reports with omitted telemetry", () => {
    expect(parseRuntimeModelReport(report())).toEqual(report());
    const old = report();
    Reflect.deleteProperty(old, "telemetry");
    expect(parseRuntimeModelReport(old)).toEqual(old);
  });
  it.each([0, -1, true, "1", 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid revision %s", (bad) => {
    expect(() => parseRuntimeModelReport({ ...report(), reportRevision: bad })).toThrow();
  });
  it("checks observerActive and keeps the unknown backend exclusive to corrupt tombstones", () => {
    expect(() => parseRuntimeModelReport({ ...report(), observerActive: 1 })).toThrow();
    expect(() => parseRuntimeModelReport({ ...report(), backend: "unknown" })).toThrow();
    const invalid = { status: "invalid", capability: "unverified", reason: "corruptStoredMetadata" };
    const tombstone = { backend: "unknown", observerActive: false, reportRevision: 2, configured: invalid, turnSelected: invalid, responseReported: invalid };
    expect(parseRuntimeModelReport(tombstone)).toEqual(tombstone);
    expect(() => parseRuntimeModelReport({ ...tombstone, telemetry: report().telemetry })).toThrow();
  });
  it("checks model status union fields and safe observation timestamps", () => {
    const base = report();
    const observation = { modelId: "native-model", source: "native/source", observedAt: 0 };
    const observed = { status: "observed", capability: "supported", observation };
    expect(parseRuntimeModelReport({ ...base, configured: observed })).toEqual({ ...base, configured: observed });
    for (const slot of [
      { ...observed, reason: null }, { ...observed, capability: "unverified" },
      { ...observed, observation: { ...observation, modelId: " " } },
      { ...observed, observation: { ...observation, observedAt: 2 ** 53 } },
      { status: "unknown", capability: "supported", observation: null },
      { status: "unknown", capability: "supported", reason: "guessed" },
      { status: "invalid", capability: "supported" },
    ]) expect(() => parseRuntimeModelReport({ ...base, configured: slot })).toThrow();
  });
});

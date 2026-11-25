import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import lastResponse from "../tests/fixtures/runtime.last-response-usage.json";
import lastPrompt from "../tests/fixtures/runtime.last-prompt-usage.json";
import { parseRuntimeTelemetry } from "./runtimeTelemetry";
import { buildTelemetrySummary, telemetryTimestamp } from "./telemetryBrief";

const native = () => parseRuntimeTelemetry(structuredClone(fixture.modelReport.telemetry));
describe("telemetry brief projection", () => {
  it.each([[lastResponse, "Last response"], [lastPrompt, "Last prompt"]] as const)("labels latest native usage distinctly: %s", (sample, label) => {
    const telemetry = parseRuntimeTelemetry(structuredClone(sample.modelReport.telemetry));
    const row = buildTelemetrySummary(telemetry).rows.find((r) => r.id === "usage")!;
    expect(row.summary).toBe(`230 tokens · ${label}`);
    expect(row.details).toContainEqual({ label: "Scope", value: label });
    expect(row.details).toContainEqual({ label: "Input", value: "120 tokens" });
    expect(row.details).toContainEqual({ label: "Cache read", value: "80 tokens" });
    expect(row.details).toContainEqual({ label: "Output", value: "30 tokens" });
    expect(row.details).toContainEqual({ label: "Reported total", value: "230 tokens" });
    expect(row.details).toContainEqual({ label: "Counter", value: sample.modelReport.telemetry.usage.observation.counterId });
    expect(row.details.some(detail => ["Turn", "Reset", "Model"].includes(detail.label))).toBe(false);
    if (telemetry.usage.status !== "observed") throw new Error("fixture");
    telemetry.usage.observation.totalTokens = 0;
    expect(buildTelemetrySummary(telemetry).rows.find((r) => r.id === "usage")?.summary).toBe(`0 tokens · ${label}`);
  });
  it("labels remaining context, cumulative usage and provider/account quota separately with a consistent used-capacity meter", () => {
    const rows = buildTelemetrySummary(native()).rows;
    expect(rows.map((r) => r.id)).toEqual(["context", "usage", "quota"]);
    expect(rows[0]?.summary).toBe("75% remaining · native");
    expect(rows[0]?.meter).toEqual({ value: 25, max: 100, label: "Used context · native" });
    expect(rows[1]?.summary).toBe("120 tokens · session cumulative");
    expect(rows[2]?.summary).toContain("10.5% used");
    expect(rows[2]?.meter).toEqual({ value: 10.5, max: 100, label: "Used allowance · five-hour" });
    expect(rows[2]?.details).toContainEqual({ label: "Account", value: "non-secret/account" });
    expect(rows[0]?.details).toContainEqual({ label: "Used", value: "250 tokens · estimated · native/context-estimator" });
  });

  it("maps remaining-only and used-only harnesses onto the same used-capacity meter scale", () => {
    const remainingHarness = native();
    if (remainingHarness.context.status !== "observed") throw new Error("fixture");
    remainingHarness.context.observation.remainingPercent = { value: 15, provenance: "estimated" };
    delete remainingHarness.context.observation.usedPercent;

    const usedHarness = native();
    if (usedHarness.context.status !== "observed") throw new Error("fixture");
    delete usedHarness.context.observation.remainingPercent;
    usedHarness.context.observation.usedPercent = { value: 85, provenance: "estimated" };

    const meterA = buildTelemetrySummary(remainingHarness).rows.find((r) => r.id === "context")?.meter;
    const meterB = buildTelemetrySummary(usedHarness).rows.find((r) => r.id === "context")?.meter;
    expect(meterA).toEqual({ value: 85, max: 100, label: "Used context · estimated" });
    expect(meterB).toEqual({ value: 85, max: 100, label: "Used context · estimated" });
  });
  it("does not sum overlapping counters or infer remaining context", () => {
    const telemetry = native();
    if (telemetry.usage.status !== "observed" || telemetry.context.status !== "observed") throw new Error("fixture");
    delete telemetry.usage.observation.totalTokens;
    delete telemetry.context.observation.remainingPercent;
    const rows = buildTelemetrySummary(telemetry).rows;
    expect(rows[1]?.summary).toBe("100 in · 20 out · session cumulative");
    expect(rows[0]?.summary).toBe("250 tokens used · estimated");
    expect(rows[0]?.summary).not.toContain("750");
  });
  it("keeps native turn/reset/model/source/time evidence in details", () => {
    const telemetry = native();
    if (telemetry.usage.status !== "observed") throw new Error("fixture");
    telemetry.usage.observation.scope = "turn";
    telemetry.usage.observation.nativeTurnId = "turn-9";
    const usage = buildTelemetrySummary(telemetry).rows.find((r) => r.id === "usage")!;
    expect(usage.summary).toBe("120 tokens · turn");
    expect(usage.details).toContainEqual({ label: "Turn", value: "turn-9" });
    expect(usage.details).toContainEqual({ label: "Counter", value: "native/session-tokens" });
    expect(usage.details).toContainEqual({ label: "Reset", value: "usage/epoch1" });
    expect(usage.details).toContainEqual({ label: "Source", value: "fixture/usage" });
    expect(usage.observedAt).toBe("1970-01-01T00:00:00.030Z");
  });
  it("keeps absent categories unavailable and disconnected values historical", () => {
    for (const row of buildTelemetrySummary(undefined).rows) {
      expect(row.status).toBe("unknown");
      expect(row.summary).toBeUndefined();
    }
    expect(buildTelemetrySummary(undefined).rows).toHaveLength(3);
    expect(buildTelemetrySummary(native(), "disconnected").rows.every((r) => r.freshness === "disconnected")).toBe(true);
  });
  it("leaves out a row the report says no harness provides, and keeps one it supports", () => {
    const telemetry = native();
    const report = {
      ...telemetry,
      quota: { status: "unknown", capability: "unverified" },
      context: { status: "unknown", capability: "unsupported" },
      usage: { status: "unknown", capability: "supported" },
    } as typeof telemetry;
    const rows = buildTelemetrySummary(report).rows;
    expect(rows.map((row) => row.id)).toEqual(["usage"]);
    expect(rows.some((row) => row.label === "Account allowance")).toBe(false);
    // Observed allowance (an adapter that reports it) brings the row back.
    expect(buildTelemetrySummary(native()).rows.map((row) => row.label)).toContain("Account allowance");
    // No report at all says nothing about capability: the rows stay, unknown.
    expect(buildTelemetrySummary(undefined).rows.map((row) => row.label)).toEqual(["Context", "Usage", "Account allowance"]);
  });
  it("retains all quota windows, zero, overage and unreported account identity", () => {
    const telemetry = native();
    if (telemetry.quota.status !== "observed") throw new Error("fixture");
    delete telemetry.quota.observation.accountId;
    telemetry.quota.observation.windows[0]!.usedPercent = 150;
    telemetry.quota.observation.windows[1]!.remaining = 0;
    const row = buildTelemetrySummary(telemetry).rows[2]!;
    expect(row.summary).toContain("150% used");
    expect(row.details).toContainEqual({ label: "week · Remaining", value: "0 requests" });
    expect(row.details).toContainEqual({ label: "Account", value: "Not reported · no cross-session aggregation" });
  });
  it("renders signed safe timestamps outside Date range as raw milliseconds", () => {
    expect(telemetryTimestamp(-Number.MAX_SAFE_INTEGER)).toBe("-9007199254740991 ms since Unix epoch");
    expect(telemetryTimestamp(0)).toBe("1970-01-01T00:00:00.000Z");
  });
});

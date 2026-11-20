import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import lastResponse from "../tests/fixtures/runtime.last-response-usage.json";
import lastPrompt from "../tests/fixtures/runtime.last-prompt-usage.json";
import { parseRuntimeTelemetry } from "./runtimeTelemetry";

const native = () => structuredClone(fixture.modelReport.telemetry);

describe("canonical runtime telemetry", () => {
  it.each([lastResponse, lastPrompt])("preserves $modelReport.backend latest usage without inventing identity", (sample) => {
    const wire = structuredClone(sample.modelReport.telemetry);
    const parsed = parseRuntimeTelemetry(wire);
    expect(parsed).toEqual(wire);
    expect(parsed.usage.status).toBe("observed");
    if (parsed.usage.status !== "observed") throw new Error("fixture");
    for (const key of ["nativeTurnId", "resetId", "model"]) expect(parsed.usage.observation).not.toHaveProperty(key);
    wire.usage.observation.scope = "turn";
    expect(() => parseRuntimeTelemetry(wire)).toThrow(/nativeTurnId/);
    wire.usage.observation.scope = "futureUnknownScope";
    expect(() => parseRuntimeTelemetry(wire)).toThrow(/scope/);
  });
  it.each([lastResponse, lastPrompt])("keeps $modelReport.backend zero observed and absent counters invalid", (sample) => {
    const wire = structuredClone(sample.modelReport.telemetry);
    const counters = Object.keys(wire.usage.observation).filter(key => key.endsWith("Tokens"));
    for (const key of counters) Reflect.set(wire.usage.observation, key, 0);
    expect(parseRuntimeTelemetry(wire)).toEqual(wire);
    for (const key of counters) Reflect.deleteProperty(wire.usage.observation, key);
    expect(() => parseRuntimeTelemetry(wire)).toThrow(/metric/);
  });
  it("preserves the committed shared fixture, scopes and mixed provenance", () => {
    expect(parseRuntimeTelemetry(native())).toEqual(native());
  });
  it.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "7", true])(
    "rejects invalid counter %s", (bad) => {
      const value = native();
      Object.assign(value.usage.observation, { inputTokens: bad });
      expect(() => parseRuntimeTelemetry(value)).toThrow(/inputTokens/);
    },
  );
  it("does not coerce unknown, unsupported or invalid into observed zero", () => {
    for (const category of ["usage", "context", "quota"] as const) {
      const value = native();
      value[category].status = "unknown";
      expect(() => parseRuntimeTelemetry(value)).toThrow();
      value[category].status = "observed";
      value[category].capability = "unsupported";
      expect(() => parseRuntimeTelemetry(value)).toThrow();
    }
    const value = {
      usage: { status: "unknown", capability: "supported" },
      context: { status: "unknown", capability: "unsupported" },
      quota: { status: "invalid", capability: "unverified" },
    };
    expect(parseRuntimeTelemetry(value)).toEqual(value);
  });
  it("preserves zero, overage and signed safe timestamps outside Date range", () => {
    const value = native();
    value.usage.observation.inputTokens = 0;
    value.usage.observation.metadata.observedAt = -Number.MAX_SAFE_INTEGER;
    value.context.observation.usedTokens.value = 2000;
    value.quota.observation.windows[0]!.usedPercent = 150;
    expect(parseRuntimeTelemetry(value)).toEqual(value);
  });
  it("matches Rust Unicode rules instead of JS trim", () => {
    for (const id of ["\ufeff", "🦀".repeat(256), " native/root "]) {
      const value = native();
      value.usage.observation.metadata.nativeSessionId = id;
      expect(parseRuntimeTelemetry(value)).toEqual(value);
    }
    for (const id of ["\u0085", "\ud800", "\udc00", " ", "🦀".repeat(257)]) {
      const value = native();
      value.usage.observation.metadata.nativeSessionId = id;
      expect(() => parseRuntimeTelemetry(value)).toThrow();
    }
  });
  it("requires turn identity, context basis and actual observation metrics", () => {
    const value = native();
    value.usage.observation.scope = "turn";
    expect(() => parseRuntimeTelemetry(value)).toThrow();
    const context = native();
    Reflect.deleteProperty(context.context.observation.usedTokens, "basis");
    expect(() => parseRuntimeTelemetry(context)).toThrow();
    const empty = native();
    Object.assign(empty.usage, { observation: {
      metadata: empty.usage.observation.metadata,
      scope: "sessionCumulative", counterId: "counter",
    } });
    expect(() => parseRuntimeTelemetry(empty)).toThrow();
  });
  it("requires unique bounded quota windows and remaining percentage <=100", () => {
    const value = native();
    value.quota.observation.windows.push(value.quota.observation.windows[0]!);
    expect(() => parseRuntimeTelemetry(value)).toThrow();
    const context = native();
    context.context.observation.remainingPercent.value = 101;
    expect(() => parseRuntimeTelemetry(context)).toThrow();
    const quota = native();
    quota.quota.observation.windows = Array.from({ length: 17 }, (_, i) => ({
      ...quota.quota.observation.windows[0]!, windowId: String(i),
    }));
    expect(() => parseRuntimeTelemetry(quota)).toThrow();
  });
  it("drops unknown fields and normalizes optional null like Rust serde", () => {
    const value = native();
    Object.assign(value.usage.observation, { extra: "ignored", model: null });
    expect(parseRuntimeTelemetry(value)).toEqual(native());
  });
});

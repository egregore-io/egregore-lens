import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import { createRuntimeSnapshotState, reduceRuntimeSnapshotState } from "./runtimeSnapshotState";
import { buildComposerTelemetry } from "./telemetryBrief";

function ready(row = structuredClone(fixture)) {
  let state = createRuntimeSnapshotState({ gatewayUrl: "http://gateway", agentId: row.agentId, runtimeId: row.runtimeId });
  const base = { gatewayUrl: "http://gateway", agentId: row.agentId, connectionGeneration: 1, subscriptionId: "watch" };
  state = reduceRuntimeSnapshotState(state, { ...base, kind: "connecting" });
  return reduceRuntimeSnapshotState(state, { ...base, kind: "frame", frame: {
    t: "runtime.snapshot", subscriptionId: "watch", agentId: row.agentId, sequence: 1, runtimes: [row],
  } });
}

describe("composer context and usage-limit projection", () => {
  it("preserves native display percentage, and maps quota not cumulative usage", () => {
    const row = structuredClone(fixture);
    row.modelReport.telemetry.context.observation.remainingPercent.value = 84;
    row.modelReport.telemetry.context.observation.remainingPercent.provenance = "estimated";
    Object.assign(row.modelReport.telemetry.context.observation.remainingPercent, { basis: "native/display" });
    const display = buildComposerTelemetry(ready(row), true);
    expect(display.context.remainingPercent).toBe(84);
    expect(display.context.state).toBe("Estimated");
    expect(display.context.note).toContain("native/display");
    expect(display.usage.scope).toContain("Account");
    expect(display.usage.scope).toContain("non-secret/account");
    expect(display.usage.windows[0]).toMatchObject({ remainingPercent: 89.5, resetsAt: "1970-01-01T05:00:00.000Z" });
    expect(display.usage.windows[1]?.summary).toBe("42 of 100 requests remaining");
    expect(JSON.stringify(display)).not.toContain("120 tokens");
  });
  it("derives remaining context from used+capacity when remainingPercent is omitted, and never invents % without capacity", () => {
    const withCap = ready();
    const slotWithCap = withCap.runtime!.modelReport!.telemetry!.context;
    if (slotWithCap.status !== "observed") throw new Error("fixture");
    delete slotWithCap.observation.remainingPercent;
    expect(buildComposerTelemetry(withCap, true).context.remainingPercent).toBe(75);
    expect(buildComposerTelemetry(withCap, true).context.state).toBe("Estimated");

    const noCap = ready();
    const slotNoCap = noCap.runtime!.modelReport!.telemetry!.context;
    if (slotNoCap.status !== "observed") throw new Error("fixture");
    delete slotNoCap.observation.remainingPercent;
    delete slotNoCap.observation.effectiveCapacityTokens;
    delete slotNoCap.observation.remainingTokens;
    expect(buildComposerTelemetry(noCap, true).context.remainingPercent).toBeUndefined();
    expect(buildComposerTelemetry(noCap, true).context.summary).toContain("250 tokens used");
  });
  it("per-harness matrix: renders ring percentage across all harnesses and clamps over-full to 0%", () => {
    for (const harness of ["claude", "agy", "codex", "opencode", "hermes"] as const) {
      const row = structuredClone(fixture);
      row.harness = harness;
      const state = ready(row);
      const ctx = state.runtime!.modelReport!.telemetry!.context;
      if (ctx.status !== "observed") throw new Error("fixture");
      delete ctx.observation.remainingPercent;
      delete ctx.observation.remainingTokens;
      ctx.observation.usedTokens = { value: 200_000, provenance: "estimated", basis: `${harness}/used` };
      ctx.observation.effectiveCapacityTokens = { value: 1_000_000, provenance: "native" };
      const display = buildComposerTelemetry(state, true);
      expect(display.context.remainingPercent).toBe(80);
    }

    const overfullState = ready();
    const overCtx = overfullState.runtime!.modelReport!.telemetry!.context;
    if (overCtx.status !== "observed") throw new Error("fixture");
    delete overCtx.observation.remainingPercent;
    delete overCtx.observation.remainingTokens;
    overCtx.observation.usedPercent = { value: 112, provenance: "native" };
    expect(buildComposerTelemetry(overfullState, true).context.remainingPercent).toBe(0);

    const overfullTokState = ready();
    const overTokCtx = overfullTokState.runtime!.modelReport!.telemetry!.context;
    if (overTokCtx.status !== "observed") throw new Error("fixture");
    delete overTokCtx.observation.remainingPercent;
    delete overTokCtx.observation.remainingTokens;
    delete overTokCtx.observation.usedPercent;
    overTokCtx.observation.usedTokens = { value: 250_000, provenance: "estimated", basis: "overfull" };
    overTokCtx.observation.effectiveCapacityTokens = { value: 200_000, provenance: "native" };
    expect(buildComposerTelemetry(overfullTokState, true).context.remainingPercent).toBe(0);
  });
  it.each(["disconnected", "unavailable", "awaitingSnapshot"] as const)("clears current numbers for %s", phase => {
    const display = buildComposerTelemetry({ ...ready(), phase }, true);
    expect(display.context.remainingPercent).toBeUndefined();
    expect(display.usage.windows).toEqual([]);
    expect(display.context.state).not.toBe("Live");
  });
  it("marks stopped evidence stale and authoritative absence not reported", () => {
    const state = ready();
    state.runtime!.active = false;
    expect(buildComposerTelemetry(state, true).context).toEqual({ state: "Stale" });
    expect(buildComposerTelemetry({ ...ready(), runtime: undefined }, true).usage.windows).toEqual([]);
    expect(buildComposerTelemetry(undefined, false).context.state).toBe("Disconnected");
  });
  it("does not label heartbeat-offline evidence live even if the observer flag remains active", () => {
    const state = ready();
    state.runtime!.presence = "offline";
    expect(buildComposerTelemetry(state, true)).toEqual({ context: { state: "Stale" }, usage: { state: "Stale", windows: [] } });
  });
  it.each(["needs_setup", "not_responding"] as const)("marks %s runtime evidence stale rather than live", (presence) => {
    const state = ready();
    state.runtime!.presence = presence;
    expect(buildComposerTelemetry(state, true)).toEqual({ context: { state: "Stale" }, usage: { state: "Stale", windows: [] } });
  });
  it("preserves estimated remaining-token provenance without a percentage", () => {
    const state = ready();
    const slot = state.runtime!.modelReport!.telemetry!.context;
    if (slot.status !== "observed") throw new Error("fixture");
    slot.observation = { metadata: slot.observation.metadata, remainingTokens: { value: 42, provenance: "estimated", basis: "native/remaining-estimate" } };
    const context = buildComposerTelemetry(state, true).context;
    expect(context.state).toBe("Estimated");
    expect(context.summary).toBe("42 tokens remaining · estimated");
    expect(context.note).toContain("native/remaining-estimate");
    expect(context.remainingPercent).toBeUndefined();
  });
  it("keeps unknown categories independent of observed context", () => {
    const state = ready();
    state.runtime!.modelReport!.telemetry!.quota = { status: "unknown", capability: "unverified" };
    const display = buildComposerTelemetry(state, true);
    expect(display.context.remainingPercent).toBe(75);
    expect(display.usage).toMatchObject({ state: "Not reported", windows: [] });
  });
  it("preserves zero, overage, absent account identity and out-of-Date-range reset", () => {
    const state = ready();
    const quota = state.runtime!.modelReport!.telemetry!.quota;
    if (quota.status !== "observed") throw new Error("fixture");
    delete quota.observation.accountId;
    quota.observation.windows[0]!.usedPercent = 150;
    quota.observation.windows[0]!.resetsAt = Number.MAX_SAFE_INTEGER;
    quota.observation.windows[1]!.remainingPercent = 0;
    const display = buildComposerTelemetry(state, true);
    expect(display.usage.scope).toContain("identity not reported");
    expect(display.usage.windows[0]).toMatchObject({ usedPercent: 150, resetsAt: "9007199254740991 ms since Unix epoch" });
    expect(display.usage.windows[0]?.remainingPercent).toBeUndefined();
    expect(display.usage.windows[1]?.remainingPercent).toBe(0);
  });
  it("sets usageVendor only for live exact-runtime supported harnesses and clears it when non-live", () => {
    for (const [harness, expected] of [
      ["claude", "claude"],
      ["codex", "codex"],
      ["agy", "agy"],
      ["opencode-go", "opencode-go"],
      ["glm", "glm"],
      ["opencode", undefined],
      ["hermes", undefined],
      ["unknown-harness", undefined],
    ] as const) {
      const row = structuredClone(fixture);
      row.harness = harness;
      expect(buildComposerTelemetry(ready(row), true).usageVendor).toBe(expected);
    }
    const stale = ready();
    stale.runtime!.active = false;
    expect(buildComposerTelemetry(stale, true).usageVendor).toBeUndefined();
    expect(buildComposerTelemetry(ready(), false).usageVendor).toBeUndefined();
    expect(buildComposerTelemetry({ ...ready(), phase: "awaitingSnapshot" }, true).usageVendor).toBeUndefined();
    expect(buildComposerTelemetry({ ...ready(), runtime: undefined }, true).usageVendor).toBeUndefined();
  });
});

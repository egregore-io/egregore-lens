import { describe, expect, it } from "vitest";
import fixture from "../tests/fixtures/runtime.telemetry.json";
import { createRuntimeSnapshotState, reduceRuntimeSnapshotState } from "./runtimeSnapshotState";
import { buildComposerTelemetry, buildTelemetrySummary } from "./telemetryBrief";
import { normalizeFleetModelReport } from "./runtimeTelemetry";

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
  it("keeps the reported quota group alongside its period", () => {
    const row = structuredClone(fixture);
    const quota = row.modelReport.telemetry.quota.observation;
    quota.windows[0]!.windowId = "Gemini Pro · 5-hour";
    const { usage } = buildComposerTelemetry(ready(row), true);
    expect(usage.observedAtMs).toBe(quota.metadata.nativeReportedAt);
    expect(usage.windows[0]).toMatchObject({ label: "Gemini Pro · 5-hour", summary: "90% remaining" });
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

  it("renders plain used-token state without throwing when raw fleet telemetry carries null optional fields", () => {
    const rawFleetState = {
      ...ready(),
      runtime: {
        ...ready().runtime!,
        harness: "agy",
        transport: "pty",
        modelReport: {
          backend: "antigravity.transcript",
          observerActive: true,
          reportRevision: 6761,
          configured: { status: "unknown", capability: "supported", reason: "awaitingNativeMetadata" },
          turnSelected: { status: "unknown", capability: "unverified", reason: "awaitingNativeMetadata" },
          responseReported: {
            status: "observed",
            capability: "supported",
            observation: {
              modelId: "gemini-4-maintainer-medium",
              providerId: null,
              source: "antigravity.transcript.planner",
              observedAt: 1797528006374,
            },
          },
          telemetry: {
            usage: { status: "unknown", capability: "unverified", observation: null },
            context: {
              status: "observed",
              capability: "supported",
              observation: {
                metadata: {
                  nativeSessionId: "bf915df3-9d31-4f26-b092-f85e43b24be0",
                  source: "antigravity.transcript.planner.context",
                  observedAt: 1797528006374,
                  nativeReportedAt: null,
                },
                model: null,
                effectiveCapacityTokens: null,
                usedTokens: {
                  value: 468910,
                  provenance: "estimated",
                  basis: "antigravity.transcript:last-planner-input-and-cache-read",
                },
                remainingTokens: null,
                usedPercent: null,
                remainingPercent: null,
                outputReserveTokens: null,
                compactionCount: null,
                resetId: null,
              },
            },
            quota: {
              status: "observed",
              capability: "supported",
              observation: {
                metadata: {
                  nativeSessionId: "bf915df3-9d31-4f26-b092-f85e43b24be0",
                  source: "nexus.proxy.quota",
                  observedAt: 1797528006374,
                  nativeReportedAt: null,
                },
                providerId: "google",
                accountId: "acc_01TEST",
                windows: [
                  {
                    windowId: "5h-3",
                    units: "percent",
                    used: null,
                    remaining: null,
                    limit: null,
                    usedPercent: 0,
                    remainingPercent: 100,
                    resetsAt: null,
                    windowSeconds: null,
                  },
                ],
              },
            },
          },
        } as unknown as NonNullable<ReturnType<typeof ready>["runtime"]>["modelReport"],
      },
    };
    const display = buildComposerTelemetry(rawFleetState, true);
    expect(display.context.state).toBe("Estimated");
    expect(display.context.remainingPercent).toBeUndefined();
    expect(display.context.summary).toBe("468,910 tokens used · estimated");
    expect(display.usage.state).toBe("Live");
    expect(display.usage.windows).toEqual([
      {
        id: "5h-3",
        label: "5-hour",
        summary: "100% remaining",
        remainingPercent: 100,
        usedPercent: 0,
      },
    ]);

    const summary = buildTelemetrySummary(
      rawFleetState.runtime.modelReport!.telemetry,
      "connected",
    );
    expect(summary.rows.find((r) => r.id === "context")?.summary).toBe("468,910 tokens used · estimated");
    expect(summary.rows.find((r) => r.id === "quota")?.summary).toBe("5-hour: 100% remaining");
  });

  it("normalizeFleetModelReport preserves partial fleet telemetry while stripping JSON nulls", () => {
    const partial = normalizeFleetModelReport({
      observerActive: true,
      telemetry: {
        context: {
          status: "observed",
          capability: "supported",
          observation: {
            remainingPercent: { value: 64, provenance: "native" },
            usedPercent: null,
            effectiveCapacityTokens: null,
            metadata: { source: "codex/status", observedAt: 1765200000000 },
          },
        },
        usage: { status: "observed", capability: "supported", observation: null },
        quota: { status: "unknown", capability: "unverified", observation: null },
      },
    });
    expect(partial).toBeDefined();
    expect(partial?.telemetry?.context.status).toBe("observed");
    if (partial?.telemetry?.context.status === "observed") {
      expect(partial.telemetry.context.observation.remainingPercent?.value).toBe(64);
      expect(partial.telemetry.context.observation.usedPercent).toBeUndefined();
    }
    // An observed slot with null observation is downgraded safely instead of crashing consumers.
    expect(partial?.telemetry?.usage.status).toBe("unknown");
    expect(normalizeFleetModelReport(null)).toBeUndefined();
  });

  it("shows Exhausted with reset hint and hides unused or unnamed buckets when quota_exhausted", () => {
    const row = structuredClone(fixture);
    row.harness = "agy";
    row.presence = "quota_exhausted";
    row.modelReport.responseReported = {
      status: "observed",
      capability: "supported",
      observation: {
        modelId: "gemini-3.1-pro-high",
        providerId: "google",
        source: "nexus.proxy.usage",
        observedAt: 1797528006374,
      },
    };
    row.modelReport.telemetry.quota = {
      status: "observed",
      capability: "supported",
      observation: {
        metadata: {
          nativeSessionId: "s_agent",
          source: "nexus.proxy.quota",
          observedAt: 1797528006374,
        },
        providerId: "google",
        accountId: "acc_work",
        windows: [
          { windowId: "weekly", units: "percent", usedPercent: 51.03, remainingPercent: 48.97 },
          { windowId: "5h", units: "percent", usedPercent: 47.94, remainingPercent: 52.06 },
          { windowId: "weekly-2", units: "percent", usedPercent: 0, remainingPercent: 100 },
          { windowId: "5h-3", units: "percent", usedPercent: 0, remainingPercent: 100 },
        ],
      },
    };

    const display = buildComposerTelemetry(ready(row), true, undefined, { quotaResetAt: "in 11m 9s" });
    expect(display.usage.state).toBe("Exhausted");
    expect(display.usage.exhausted).toBe(true);
    expect(display.usage.resetHint).toBe("in 11m 9s");
    expect(display.usage.windows).toHaveLength(1);
    expect(display.usage.windows[0]).toMatchObject({
      id: "quota_exhausted",
      label: "gemini-3.1-pro-high · Quota",
      remainingPercent: 0,
      usedPercent: 100,
      summary: "Exhausted · resets in 11m 9s",
    });
  });

  it("filters pool and model-scoped quota windows to the active model and labels every bucket", () => {
    const agyRow = structuredClone(fixture);
    agyRow.harness = "agy";
    agyRow.modelReport.responseReported = {
      status: "observed",
      capability: "supported",
      observation: {
        modelId: "gemini-3.1-pro-high",
        providerId: "google",
        source: "nexus.proxy.usage",
        observedAt: 1797528006374,
      },
    };
    agyRow.modelReport.telemetry.quota = {
      status: "observed",
      capability: "supported",
      observation: {
        metadata: {
          nativeSessionId: "s_pro",
          source: "nexus.proxy.quota",
          observedAt: 1797528006374,
        },
        providerId: "google",
        accountId: "acc_work",
        windows: [
          { windowId: "Gemini 3 Pro · weekly", units: "percent", usedPercent: 51.03, remainingPercent: 48.97, windowSeconds: 604800 },
          { windowId: "Gemini 3 Pro · 5h", units: "percent", usedPercent: 47.94, remainingPercent: 52.06, windowSeconds: 18000 },
          { windowId: "Gemini 3 Flash · weekly", units: "percent", usedPercent: 0, remainingPercent: 100, windowSeconds: 604800 },
          { windowId: "Gemini 3 Flash · 5h", units: "percent", usedPercent: 0, remainingPercent: 100, windowSeconds: 18000 },
        ],
      },
    };

    const agyDisplay = buildComposerTelemetry(ready(agyRow), true);
    expect(agyDisplay.usage.state).toBe("Live");
    expect(agyDisplay.usage.windows.map((w) => w.label)).toEqual([
      "Gemini 3 Pro · Weekly",
      "Gemini 3 Pro · 5-hour",
    ]);

    agyRow.modelReport.telemetry.quota.observation.windows[1] = {
      windowId: "Gemini 3 Pro · 5h",
      units: "percent",
      usedPercent: 100,
      remainingPercent: 0,
      windowSeconds: 18000,
      resetsAt: 1800000669000,
    };
    const agyExhausted = buildComposerTelemetry(ready(agyRow), true);
    expect(agyExhausted.usage.state).toBe("Exhausted");
    expect(agyExhausted.usage.exhausted).toBe(true);
    expect(agyExhausted.usage.windows.map((w) => [w.label, w.remainingPercent])).toEqual([
      ["Gemini 3 Pro · 5-hour", 0],
    ]);

    const claudeRow = structuredClone(fixture);
    claudeRow.harness = "claude";
    claudeRow.modelReport.responseReported = {
      status: "observed",
      capability: "supported",
      observation: {
        modelId: "claude-opus-4-6",
        providerId: "anthropic",
        source: "nexus.proxy.usage",
        observedAt: 1797528006374,
      },
    };
    claudeRow.modelReport.telemetry.quota = {
      status: "observed",
      capability: "supported",
      observation: {
        metadata: { nativeSessionId: "s_claude", source: "nexus.proxy.quota", observedAt: 1797528006374 },
        providerId: "anthropic",
        accountId: "acc_claude",
        windows: [
          { windowId: "5h", units: "percent", usedPercent: 30, remainingPercent: 70, windowSeconds: 18000 },
          { windowId: "7d", units: "percent", usedPercent: 50, remainingPercent: 50, windowSeconds: 604800 },
          { windowId: "7d_opus", units: "percent", usedPercent: 80, remainingPercent: 20, windowSeconds: 604800 },
          { windowId: "7d_sonnet", units: "percent", usedPercent: 0, remainingPercent: 100, windowSeconds: 604800 },
        ],
      },
    };
    const claudeDisplay = buildComposerTelemetry(ready(claudeRow), true);
    expect(claudeDisplay.usage.windows.map((w) => w.label)).toEqual([
      "5-hour",
      "Weekly",
      "Weekly · Opus",
    ]);
  });
});

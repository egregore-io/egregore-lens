/** The composer model label comes from the runtime model report, named through
 * the last good catalog. It does not change with busy/idle or a failed read. */
import { describe, expect, it, vi } from "vitest";
import { createNexusSessionModelProfile } from "./chatContract";
import { modelDisplayName } from "./modelDisplayName";
import { NexusSessionModelState, type SessionModelSnapshot } from "./sessionModelState";
import { createRuntimeSnapshotState, type RuntimeSnapshotState } from "./runtimeSnapshotState";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import telemetryFixture from "../tests/fixtures/runtime.telemetry.json";

const binding = { gateway: "http://gateway", agentId: telemetryFixture.agentId, sessionId: telemetryFixture.runtimeId };
const headedCatalog = {
  version: 1,
  binding: { agentId: binding.agentId, sessionId: binding.sessionId, runtimeId: telemetryFixture.runtimeId },
  backend: "headed", revision: 3, availability: "available", effortAvailability: "available", reason: null,
  modelCatalog: {
    source: "claude.cli.initialize", effortAvailability: "available",
    options: [{ modelId: "claude-opus-5-5", name: "Opus 5.5", efforts: ["high"], effortAvailability: "available" }],
  },
  configOptions: [], selectors: [], configured: [], reportedActive: null,
  methods: ["_nexus/session/queue_model_switch"],
};

function runtime(presence: "online" | "busy", revision: number): RuntimeSnapshotState {
  const report = parseRuntimeModelReport({ ...telemetryFixture.modelReport, reportRevision: revision,
    configured: { status: "observed", capability: "supported", observation: { modelId: "claude-opus-5-5", source: "claude.statusline", observedAt: 20 } },
  });
  return { ...createRuntimeSnapshotState({ gatewayUrl: binding.gateway, agentId: binding.agentId, runtimeId: binding.sessionId }),
    phase: "ready", runtime: { ...telemetryFixture, harness: "claude", presence, modelReport: report } };
}

function chip(snapshot: SessionModelSnapshot, runtimeSnapshot: RuntimeSnapshotState) {
  const profile = createNexusSessionModelProfile({
    snapshot, runtimeSnapshot, refreshCatalog: async () => snapshot,
    readSnapshot: () => snapshot, setDesired: vi.fn(),
  });
  return { label: profile.presentation?.label, warning: profile.presentation?.catalogWarning };
}

describe("composer model label", () => {
  it("names well-known ids and leaves opaque ones alone", () => {
    expect(modelDisplayName("claude-opus-5-5")).toBe("Opus 5.5");
    expect(modelDisplayName("claude-sonnet-4-20250514")).toBe("Sonnet 4");
    expect(modelDisplayName("claude-opus-4-8[1m]")).toBe("Opus 4.8");
    expect(modelDisplayName("gpt-5.5")).toBe("GPT-5.5");
    expect(modelDisplayName("opaque/native-model")).toBe("opaque/native-model");
  });

  it("stays the same across busy/idle ticks and failed reads, with no warning for a failed read", () => {
    const store = new NexusSessionModelState();
    store.replaceCatalog(binding, headedCatalog);
    const labels: string[] = [];
    for (let tick = 1; tick <= 6; tick += 1) {
      if (tick % 2 === 0) store.replaceCatalog(binding, null, "nexus gateway 502: acp_state_unavailable");
      const shown = chip(store.getSnapshot(binding), runtime(tick % 2 ? "busy" : "online", tick));
      expect(shown.warning).toBeUndefined();
      labels.push(String(shown.label));
    }
    expect(new Set(labels)).toEqual(new Set(["Opus 5.5"]));
    expect(store.getSnapshot(binding).acpCatalog?.runtimeId).toBe(telemetryFixture.runtimeId);
  });

  it("with no catalog ever loaded, shows the reported model by name and no warning", () => {
    const store = new NexusSessionModelState();
    store.replaceCatalog(binding, null, "nexus gateway 502: acp_state_unavailable");
    for (const presence of ["busy", "online"] as const) {
      expect(chip(store.getSnapshot(binding), runtime(presence, 2))).toEqual({ label: "Opus 5.5", warning: undefined });
    }
  });

  it("still warns about an invalid catalog", () => {
    const store = new NexusSessionModelState();
    store.replaceCatalog(binding, { version: 1, nonsense: true });
    expect(chip(store.getSnapshot(binding), runtime("online", 1)).warning).toBe("The session returned an invalid model catalog.");
  });
});

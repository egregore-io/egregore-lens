import { describe, expect, it, vi } from "vitest";
import fixture from "../tests/fixtures/session-model-catalog-v1.json";
import { createNexusSessionModelProfile } from "./chatContract";
import { NexusSessionModelState } from "./sessionModelState";
import { createRuntimeSnapshotState, type RuntimeSnapshotState } from "./runtimeSnapshotState";
import type { RuntimeSnapshotRow } from "./runtimeSnapshot";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import telemetry from "../tests/fixtures/runtime.telemetry.json";

// Gateway gateway/src/routes/api/v1/sessionAcp.test.ts:10 and server/acp/session.ts:47.
const binding = { ...fixture.binding, gateway: "http://gateway" };

function read(payload: unknown, runtimeSnapshot: RuntimeSnapshotState | null = null) {
  const store = new NexusSessionModelState();
  store.replaceCatalog(binding, payload);
  const snapshot = store.getSnapshot(binding);
  return { snapshot, profile: createNexusSessionModelProfile({
    snapshot, runtimeSnapshot, refreshCatalog: async () => snapshot,
    readSnapshot: () => snapshot, setDesired: vi.fn(),
  }) };
}

describe("exact-session ACP model projection", () => {
  it("reads grouped native model choices and current effort without inventing a configured prompt receipt", () => {
    const { snapshot, profile } = read({ ...fixture, newField: true });
    expect(snapshot.acpCatalog?.choices).toEqual([
      { configId: "provider-model", id: "m/a", label: "A" },
      { configId: "provider-model", id: "m/b", label: "B" },
    ]);
    expect(profile.activeModel).toEqual({ provider: "m/a", reasoningEffort: "low" });
    expect(profile.activeModelDescription).toContain("A");
    expect(profile.activeModelDescription).toContain("Low");
    expect(snapshot.reportedActive).toBeNull();
    expect(snapshot.desired).toBeNull();
  });

  it.each([{ methods: [] }, { methods: ["session/cancel"] }, { methods: ["session/set_mode"] }])(
    "exposes the current model read-only without a config switching method ($methods)", ({ methods }) => {
      const { snapshot, profile } = read({ ...fixture, methods });
      expect(profile.activeModel?.provider).toBe("m/a");
      expect(snapshot.acpCatalog?.choices).toEqual([]);
      expect(snapshot.acpCatalog?.readOnlyReason).toBe("Switching models from Lens is not wired for this agent yet");
    },
  );

  it("reads an effort select and tolerates an independent pending runtime read", () => {
    const payload = { ...fixture, configOptions: fixture.configOptions.map(
      option => option.id === "reasoning" ? { ...option, id: "effort" } : option,
    ) };
    const pending = createRuntimeSnapshotState({ gatewayUrl: binding.gateway, agentId: binding.agentId, runtimeId: binding.sessionId });
    expect(read(payload, pending).profile.activeModel).toEqual({ provider: "m/a", reasoningEffort: "low" });
  });

  it.each(["stopped", "replaced", "disconnected"])("suppresses a cached configured model after %s", phase => {
    const state = createRuntimeSnapshotState({ gatewayUrl: binding.gateway, agentId: binding.agentId, runtimeId: binding.sessionId });
    const row: RuntimeSnapshotRow = { runtimeId: phase === "replaced" ? "replacement" : binding.runtimeId,
      agentId: binding.agentId, harness: "test", presence: "online", active: phase !== "stopped", startedAt: 1 };
    const runtime = { ...state, phase: phase === "disconnected" ? "disconnected" as const : "ready" as const, runtimes: [row] };
    expect(read(fixture, runtime).profile.activeModel).toBeNull();
  });

  it("preserves live report branding and only associates effort with the same reported model", () => {
    const state = createRuntimeSnapshotState({ gatewayUrl: binding.gateway, agentId: binding.agentId, runtimeId: binding.runtimeId });
    for (const modelId of ["m/a", "other"]) {
      const modelReport = parseRuntimeModelReport({ ...telemetry.modelReport,
        configured: { capability: "supported", status: "observed",
          observation: { modelId, source: "codex.appserver", observedAt: 20 } },
      });
      const runtime = { ...telemetry, ...fixture.binding, modelReport, presence: "online" as const };
      const { profile } = read(fixture, { ...state, phase: "ready", runtime });
      expect(profile.activeModelBrand).toBe("codex");
      expect(profile.activeModelDescription).toContain("configured");
      expect(profile.activeModel).toEqual({ provider: modelId, reasoningEffort: modelId === "m/a" ? "low" : "auto" });
    }
  });

  it("reads the native legacy model state as display evidence only", () => {
    const { snapshot, profile } = read({ ...fixture, selectors: [], configured: [], configOptions: [],
      models: { currentModelId: "opaque", availableModels: [{ modelId: "opaque", name: "Native label" }] } });
    expect(profile.activeModel?.provider).toBe("opaque");
    expect(profile.activeModelDescription).toContain("Native label");
    expect(snapshot.acpCatalog?.choices).toEqual([]);
  });

  it("leaves a headed session without reported configuration empty", () => {
    const { snapshot, profile } = read({ ...fixture, selectors: [], configured: [], configOptions: [],
      backend: "headed", availability: "unsupported", reason: "headed_config_unsupported", methods: [] });
    expect(profile.activeModel).toBeNull();
    expect(snapshot.acpCatalog?.readOnlyReason).toBeTruthy();
    expect(snapshot.catalogError).toBeUndefined();
  });

  it.each([
    { ...fixture, methods: null },
    { ...fixture, version: 2 },
    { ...fixture, backend: ["acp"] },
    { ...fixture, binding: { ...fixture.binding, sessionId: "another-session" } },
  ])("retains a warning for a malformed, unknown-version or mismatched response", async payload => {
    const { snapshot, profile } = read(payload);
    expect(snapshot.catalogError).toMatch(/catalog/i);
    expect(profile.activeModel).toBeNull();
    await expect(profile.listModelGroups?.()).rejects.toThrow(/catalog/i);
  });
});

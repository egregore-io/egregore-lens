import { describe, expect, it, vi } from "vitest";
import fixture from "../tests/fixtures/session-model-catalog-v1.json";
import { createNexusSessionModelProfile } from "./chatContract";
import { NexusSessionModelState, type SessionModelSnapshot } from "./sessionModelState";
import { createRuntimeSnapshotState, type RuntimeSnapshotState } from "./runtimeSnapshotState";
import type { RuntimeSnapshotRow } from "./runtimeSnapshot";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import telemetry from "../tests/fixtures/runtime.telemetry.json";

// Gateway gateway/src/routes/api/v1/sessionAcp.test.ts:10 and server/acp/session.ts:47.
const binding = { ...fixture.binding, gateway: "http://gateway" };

function project(snapshot: SessionModelSnapshot, runtimeSnapshot?: RuntimeSnapshotState | null) {
  return createNexusSessionModelProfile({
    snapshot, runtimeSnapshot, refreshCatalog: async () => snapshot,
    readSnapshot: () => snapshot, setDesired: vi.fn(),
  });
}

function read(payload: unknown, runtimeSnapshot: RuntimeSnapshotState | null = null) {
  const store = new NexusSessionModelState();
  store.replaceCatalog(binding, payload);
  const snapshot = store.getSnapshot(binding);
  return { snapshot, profile: project(snapshot, runtimeSnapshot) };
}

function observed(slot: "responseReported" | "turnSelected" | "configured", modelId: string): RuntimeSnapshotState {
  const state = createRuntimeSnapshotState({ gatewayUrl: binding.gateway, agentId: binding.agentId, runtimeId: binding.runtimeId });
  const modelReport = parseRuntimeModelReport({ ...telemetry.modelReport,
    [slot]: { capability: "supported", status: "observed", observation: { modelId, source: "native", observedAt: 20 } },
  });
  return { ...state, phase: "ready", runtime: { ...telemetry, ...fixture.binding, modelReport, presence: "online" } };
}

describe("exact-session ACP model projection", () => {
  it("shows the v1 configured label read-only even when native switching is advertised", () => {
    const { snapshot, profile } = read(fixture);
    expect(snapshot.catalog).toBeNull();
    expect(snapshot.acpCatalog?.choices.length).toBeGreaterThan(0);
    expect(profile.activeModel?.provider).toBe("m/a");
    expect(profile.presentation).toMatchObject({ label: "A", readOnly: true, title: expect.stringMatching(/configured/i) });
    expect(profile.presentation?.catalogWarning).toBeUndefined();
  });

  it("labels a different July next-turn choice while preserving the configured model and writable ID", async () => {
    const store = new NexusSessionModelState();
    store.replaceCatalog(binding, { ...fixture.binding, adapterGeneration: "gen", catalogRevision: "rev",
      availability: "selectable", models: [{ id: "m/a", displayName: "First model" }, { id: "m/b", displayName: "Next model" }] });
    const profile = (runtimeSnapshot = observed("configured", "m/a")) => createNexusSessionModelProfile({
      snapshot: store.getSnapshot(binding), runtimeSnapshot,
      refreshCatalog: async () => store.getSnapshot(binding), readSnapshot: () => store.getSnapshot(binding),
      setDesired: choice => store.setDesired(binding, choice),
    });
    await profile().setModel({ provider: "m/b", reasoningEffort: "auto" });
    const next = profile();
    expect(next.desiredModel?.provider).toBe("m/b");
    expect(next.presentation).toMatchObject({ label: "Next model", readOnly: false });
    expect(next.presentation?.title).toMatch(/configured/i);
    expect(next.presentation?.title).toMatch(/First model|m\/a/);
    expect(next.presentation?.title).toMatch(/next turn/i);
    expect(next.presentation?.title).not.toMatch(/running/i);
    const response = profile(observed("responseReported", "m/a")).presentation;
    expect(response?.label).toBe("Next model");
    expect(response?.title).toMatch(/next turn/i);
    expect(response?.title).toMatch(/running/i);
    expect(response?.title).toMatch(/First model|m\/a/);
  });

  it("reserves Running for bound response evidence across model reports and receipts", () => {
    const { snapshot } = read(fixture);
    const runtime = observed("responseReported", "m/a");
    expect(project(snapshot, runtime).presentation).toMatchObject({ label: "A", title: expect.stringMatching(/running/i) });
    const other = project(snapshot, observed("responseReported", "m/b"));
    expect(other.activeModel).toEqual({ provider: "m/b", reasoningEffort: "auto" });
    expect(other.presentation).toMatchObject({ label: "B", title: expect.stringMatching(/running/i) });
    const mismatched = { ...runtime, runtime: { ...runtime.runtime!, agentId: "other-agent" } };
    const receipt = { ...snapshot, acpCatalog: undefined, reportedActive: { modelId: "m/a", runtimeId: binding.runtimeId,
      adapterGeneration: "gen", catalogRevision: "rev", nativeAckId: "ack" } };
    for (const profile of [project(snapshot, mismatched), project(snapshot, observed("turnSelected", "m/a")), project(receipt)]) {
      expect(profile.presentation?.title).toBeTruthy();
      expect(profile.presentation?.title).not.toMatch(/running/i);
    }
  });

  it("retains independent response evidence on catalog failure and hides the transport error", () => {
    const store = new NexusSessionModelState();
    store.replaceCatalog(binding, null, "HTTP 403 Authorization: Bearer private-token");
    const profile = project(store.getSnapshot(binding), observed("responseReported", "Native model"));
    expect(profile.presentation).toMatchObject({ label: "Native model", readOnly: true, catalogWarning: expect.stringMatching(/catalog|model choices/i) });
    expect(JSON.stringify(profile.presentation)).not.toMatch(/HTTP 403|authorization|private-token/i);
  });

  it("distinguishes a pending catalog from a completed catalog without a model report", () => {
    const pending = project(new NexusSessionModelState().getSnapshot(binding), null);
    const { profile: empty } = read({ ...fixture, selectors: [], configured: [], configOptions: [], methods: [] });
    expect(pending.presentation?.title).toMatch(/loading|awaiting/i);
    expect(empty.presentation?.title).toMatch(/no.*model|not.*reported/i);
    for (const profile of [pending, empty]) {
      expect(profile.presentation?.readOnly).toBe(true);
      expect(profile.presentation?.catalogWarning).toBeUndefined();
    }
  });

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
    expect(profile.presentation?.catalogWarning).toMatch(/invalid.*catalog/i);
    expect(profile.activeModel).toBeNull();
    await expect(profile.listModelGroups?.()).rejects.toThrow(/catalog/i);
  });
});

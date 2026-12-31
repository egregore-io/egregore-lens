import { describe, expect, it, vi } from "vitest";
import fixture from "../tests/fixtures/session-model-catalog-acp.json";
import r8aFixture from "../tests/fixtures/session-model-catalog-r8a.json";
import { createNexusSessionModelProfile } from "./chatContract";
import { NexusSessionModelState, type SessionModelSnapshot } from "./sessionModelState";
import { createRuntimeSnapshotState, reduceRuntimeSnapshotState, type RuntimeSnapshotState } from "./runtimeSnapshotState";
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

describe("session model chip evidence", () => {
  const july = (runtimeId: string, displayName: string) => ({
    ...binding, runtimeId, adapterGeneration: "gen", catalogRevision: "r1",
    availability: "selectable", models: [{ id: "m/a", displayName }],
  });

  it("does not present configured effort as response-reported", () => {
    const { snapshot } = read(fixture);
    for (const [slot, source] of [
      ["responseReported", "Running A (response-reported)."],
      ["turnSelected", "Selected A for this turn."],
    ] as const) {
      expect(project(snapshot, observed(slot, "m/a")).presentation?.title)
        .toBe(`${source} Configured effort is Low. Model selection is read-only in Lens.`);
    }
  });

  it("does not borrow a label from a different runtime catalog for a response", () => {
    const { snapshot } = read(july("different-runtime", "Other runtime label"));
    const shown = project(snapshot, observed("responseReported", "m/a")).presentation;
    expect(shown?.label).toBe("m/a");
    expect(shown?.title).toContain("Running m/a (response-reported).");
  });

  it("uses a July label for a receipt only from its runtime, revision and generation", () => {
    const { snapshot } = read(july(binding.runtimeId, "A"));
    const receipt = { modelId: "m/a", runtimeId: binding.runtimeId, catalogRevision: "r1",
      adapterGeneration: "gen", nativeAckId: "ack" };
    for (const [applied, label] of [
      [receipt, "A"], [{ ...receipt, runtimeId: "old" }, "m/a"],
      [{ ...receipt, catalogRevision: "r0" }, "m/a"], [{ ...receipt, adapterGeneration: "old" }, "m/a"],
    ] as const) {
      expect(project({ ...snapshot, reportedActive: applied }).presentation)
        .toMatchObject({ label, title: `Acknowledged ${label}. Click to switch model.` });
    }
  });

  it("uses the same bound label for the desired-only chip and title", () => {
    const store = new NexusSessionModelState();
    store.replaceCatalog(binding, july(binding.runtimeId, "A"));
    expect(store.setDesired(binding, { catalogRevision: "r1", modelId: "m/a" })).toBe(true);
    const runtime = createRuntimeSnapshotState({ gatewayUrl: binding.gateway, ...fixture.binding });
    const snapshot = store.getSnapshot(binding);
    expect(project(snapshot, runtime).presentation).toMatchObject({
      label: "A", title: "Selected A for the next turn. No model is reported as running. Click to switch model.",
    });
    expect(project(snapshot, null).presentation).toMatchObject({
      label: "m/a", title: "Selected m/a for the next turn. No model is reported as running. Click to switch model.",
    });
  });

  it("reports a rejected same-revision catalog rather than awaiting it", () => {
    const store = new NexusSessionModelState();
    const original = july(binding.runtimeId, "A");
    const changed = july(binding.runtimeId, "private changed label");
    expect(store.replaceCatalog(binding, original)).toBe(true);
    for (const replay of [changed, changed, original]) {
      expect(store.replaceCatalog(binding, replay)).toBe(false);
      const snapshot = store.getSnapshot(binding);
      expect(snapshot.catalog).toBeNull();
      expect(project(snapshot, null).presentation).toMatchObject({
        title: "No model reported. The session returned an invalid model catalog.",
        readOnly: true, catalogWarning: "The session returned an invalid model catalog.",
      });
    }
    expect(store.replaceCatalog(binding, { ...changed, catalogRevision: "r2" })).toBe(true);
    const recovered = project(store.getSnapshot(binding), null).presentation;
    expect(recovered?.readOnly).toBe(false);
    expect(recovered?.catalogWarning).toBeUndefined();
  });
});

describe("exact-session ACP model projection", () => {
  it.each(["needs_setup", "not_responding"] as const)("blocks cached model offers when runtime is %s", async presence => {
    const { snapshot } = read(fixture);
    const choice = snapshot.acpCatalog!.choices[0]!;
    const configureNative = vi.fn(async () => {});
    const runtimeSnapshot = observed("configured", choice.id);
    runtimeSnapshot.runtime!.presence = presence;
    const profile = createNexusSessionModelProfile({ snapshot, runtimeSnapshot,
      refreshCatalog: async () => snapshot, readSnapshot: () => snapshot, setDesired: vi.fn(), configureNative });
    expect.soft(profile.presentation?.readOnly).toBe(true);
    expect(profile.modelOptions).toBeUndefined();
    expect(await profile.listModelGroups?.()).toEqual([]);
    await expect(Promise.resolve().then(() => profile.setModel({ provider: choice.id, reasoningEffort: "auto", catalogOffer: choice.offerKey }))).rejects.toThrow();
    expect(configureNative).not.toHaveBeenCalled();
  });

  it.each(["needs_setup", "not_responding"] as const)("keeps cached offers blocked across reconnect after %s", async presence => {
    const { snapshot } = read(fixture);
    const choice = snapshot.acpCatalog!.choices[0]!;
    const configureNative = vi.fn(async () => {});
    const target = { gatewayUrl: binding.gateway, agentId: binding.agentId, runtimeId: binding.runtimeId };
    const common = { ...target, subscriptionId: "one", connectionGeneration: 1 };
    const connected = reduceRuntimeSnapshotState(createRuntimeSnapshotState(target), { ...common, kind: "connecting" });
    const unhealthy = reduceRuntimeSnapshotState(connected, { ...common, kind: "frame", frame: {
      t: "runtime.snapshot", subscriptionId: "one", agentId: binding.agentId, sequence: 1,
      runtimes: [{ ...target, harness: "claude", presence, active: true, startedAt: 1 }],
    } });
    const reconnecting = reduceRuntimeSnapshotState(unhealthy, { ...common, kind: "connecting", connectionGeneration: 2, subscriptionId: "two" });
    const profile = createNexusSessionModelProfile({ snapshot, runtimeSnapshot: reconnecting,
      refreshCatalog: async () => snapshot, readSnapshot: () => snapshot, setDesired: vi.fn(), configureNative });
    expect(profile.presentation?.readOnly).toBe(true);
    expect(profile.presentation?.readOnlyReason).toMatch(presence === "needs_setup" ? /needs setup/i : /not responding/i);
    expect(profile.modelOptions).toBeUndefined();
    expect(await profile.listModelGroups?.()).toEqual([]);
    await expect(Promise.resolve().then(() => profile.setModel({ provider: choice.id, reasoningEffort: "auto", catalogOffer: choice.offerKey }))).rejects.toThrow();
    expect(configureNative).not.toHaveBeenCalled();
  });

  it.each(["needs_setup", "not_responding"] as const)("blocks a held-open menu pick once runtime transitions to %s", async presence => {
    const { snapshot } = read(fixture);
    const choice = snapshot.acpCatalog!.choices[0]!;
    const configureNative = vi.fn(async () => {});
    const liveRuntime = observed("configured", choice.id);
    let currentRuntime = liveRuntime;
    const profile = createNexusSessionModelProfile({ snapshot, runtimeSnapshot: liveRuntime,
      readRuntimeSnapshot: () => currentRuntime,
      refreshCatalog: async () => snapshot, readSnapshot: () => snapshot, setDesired: vi.fn(), configureNative });
    expect(profile.presentation?.readOnly).toBe(false);
    const degraded = observed("configured", choice.id);
    degraded.runtime!.presence = presence;
    currentRuntime = degraded;
    expect(await profile.listModelGroups?.()).toEqual([]);
    await expect(Promise.resolve().then(() => profile.setModel({ provider: choice.id, reasoningEffort: "auto", catalogOffer: choice.offerKey }))).rejects.toThrow();
    expect(configureNative).not.toHaveBeenCalled();
  });

  it("routes only native advertised model choices and preserves separate ACP effort", async () => {
    const { snapshot } = read(fixture);
    const configureNative = vi.fn(async () => {});
    const profile = createNexusSessionModelProfile({ snapshot,
      refreshCatalog: async () => snapshot, readSnapshot: () => snapshot, setDesired: vi.fn(), configureNative });
    expect(profile.presentation?.readOnly).toBe(false);
    expect((await profile.listModelGroups?.())?.flatMap(group => group.models).map(model => model.id)).toEqual(["m/a", "m/b"]);
    const offered = (await profile.listModelGroups!())[1]!.models[0]!;
    await profile.setModel({ provider: offered.id, reasoningEffort: "low", catalogOffer: offered.catalogOffer });
    expect(configureNative).toHaveBeenCalledWith(expect.objectContaining({ configId: "provider-model", id: "m/b", label: "B", offerKey: offered.catalogOffer }), undefined);
    expect(snapshot.reportedActive).toBeNull();
    expect(() => profile.setModel({ provider: "not-offered", reasoningEffort: "auto" })).toThrow(/no longer offered/);
  });

  it("shows pending choices but keeps uncertain outcomes internal", () => {
    const store = new NexusSessionModelState();
    const target = { ...r8aFixture.binding, gateway: binding.gateway };
    store.replaceCatalog(target, r8aFixture);
    const request = store.beginNativeSwitch(target, store.getSnapshot(target).acpCatalog!.choices[0]!)!;
    const profile = () => createNexusSessionModelProfile({ snapshot: store.getSnapshot(target), configureNative: vi.fn(),
      refreshCatalog: async () => store.getSnapshot(target), readSnapshot: () => store.getSnapshot(target), setDesired: vi.fn() });
    expect(profile().presentation).toMatchObject({ label: "Changing to Opus", readOnly: true });
    expect(profile().presentation?.catalogWarning).toBeUndefined();
    store.settleNativeSwitch(target, request.id, "unknown");
    expect(store.getSnapshot(target).nativeSwitch?.status).toBe("unknown");
    expect(profile().presentation).toMatchObject({ label: "Opus 4.1", readOnly: true });
    expect(profile().presentation?.catalogWarning).toBeUndefined();
    expect(profile().activeModel?.provider).toBe("claude-opus-4-1");
  });

  it("omits the native global-default warning from both the chip title and open menu", () => {
    const store = new NexusSessionModelState();
    const target = { ...r8aFixture.binding, gateway: binding.gateway };
    store.replaceCatalog(target, r8aFixture);
    const snapshot = store.getSnapshot(target);
    const profile = createNexusSessionModelProfile({ snapshot, configureNative: vi.fn(),
      refreshCatalog: async () => snapshot, readSnapshot: () => snapshot, setDesired: vi.fn() });
    expect(profile.presentation?.readOnly).toBe(false);
    expect(profile.presentation?.title).not.toContain(r8aFixture.modelCatalog.note);
    expect(profile.presentation?.catalogWarning).toBeUndefined();
    expect("choiceNote" in (profile.presentation ?? {})).toBe(false);
    expect(profile.presentation?.title).toContain("response-reported");
    // Claude's headed catalog reports no effort levels; the column says why.
    expect(profile.modelOptions?.controls).toEqual([]);
    expect(profile.modelOptions?.reasoningUnavailableReason).toMatch(/effort/);
  });

  it("accepts the r8a headed catalog shared with the portable-client regression", () => {
    const store = new NexusSessionModelState();
    const target = { ...r8aFixture.binding, gateway: binding.gateway };
    expect(store.replaceCatalog(target, r8aFixture)).toBe(true);
    expect(store.getSnapshot(target).catalogError).toBeUndefined();
    expect(store.getSnapshot(target).reportedActive).toBeNull();
  });

  it.each(["configured", "responseReported"])("accepts r8a %s model evidence without granting prompt authority", kind => {
    const { snapshot, profile } = read({ ...fixture, reportedActive: {
      kind, modelId: "m/a", source: "native", observedAt: 42, nativeSessionId: "native-session", effort: "low",
    } });
    expect(snapshot.catalogError).toBeUndefined();
    expect(snapshot.acpCatalog?.choices).toHaveLength(2);
    expect(profile.presentation?.catalogWarning).toBeUndefined();
    expect(snapshot.catalog).toBeNull();
    expect(snapshot.reportedActive).toBeNull();
  });

  it("accepts a current unavailable catalog without reporting a schema error", () => {
    const { snapshot, profile } = read({ ...fixture, availability: "unavailable", reason: "native catalog not ready" });
    expect(snapshot.catalogError).toBeUndefined();
    expect(snapshot.acpCatalog?.choices).toMatchObject([]);
    expect(profile.presentation?.catalogWarning).toBeUndefined();
  });

  it("explains unverified model switching without offering advertised selectors", async () => {
    const { snapshot } = read({ ...fixture, availability: "unavailable", reason: "native_model_configuration_unverified" });
    const profile = createNexusSessionModelProfile({ snapshot, refreshCatalog: async () => snapshot,
      readSnapshot: () => snapshot, setDesired: vi.fn(), configureNative: vi.fn() });
    expect(profile.presentation).toMatchObject({ readOnly: true,
      title: expect.stringContaining("Model switching is disabled until it is verified for this agent.") });
    expect(await profile.listModelGroups?.()).toEqual([]);
    expect(snapshot.catalogError).toBeUndefined();
  });

  it.each([
    {}, "model", [],
    { kind: "requested", modelId: "m/a", source: "native", observedAt: 42 },
    { kind: "configured", modelId: "", source: "native", observedAt: 42 },
    { kind: "configured", modelId: "m/a", source: "", observedAt: 42 },
    { kind: "configured", modelId: "m/a", source: "native", observedAt: 0.5 },
    { kind: "configured", modelId: "m/a", source: "native", observedAt: Number.MAX_SAFE_INTEGER + 1 },
    { kind: "configured", modelId: "m/a", source: "native", observedAt: 42, effort: false },
  ])("rejects malformed reportedActive evidence %#", reportedActive => {
    const { snapshot, profile } = read({ ...fixture, reportedActive });
    expect(snapshot.catalogError).toMatch(/catalog/i);
    expect(profile.presentation?.catalogWarning).toMatch(/invalid.*catalog/i);
  });

  it("shows the v1 configured label read-only even when native switching is advertised", () => {
    const { snapshot, profile } = read(fixture);
    expect(snapshot.catalog).toBeNull();
    expect(snapshot.acpCatalog?.choices.length).toBeGreaterThan(0);
    expect(profile.activeModel?.provider).toBe("m/a");
    expect(profile.presentation).toMatchObject({ label: "A", readOnly: true, title: expect.stringMatching(/configured/i) });
    expect(profile.presentation?.catalogWarning).toBeUndefined();
  });

  it("keeps a bound read-only display name without granting a setter", async () => {
    const { snapshot, profile } = read({ ...fixture, methods: [] }, observed("responseReported", "m/b"));
    expect(snapshot.acpCatalog?.choices).toMatchObject([]);
    expect(await profile.listModelGroups?.()).toEqual([]);
    expect(() => profile.setModel({ provider: "m/b", reasoningEffort: "auto" })).toThrow(/exact-session catalog/);
    expect(profile.presentation).toMatchObject({
      label: "B", readOnly: true,
      title: "Running B (response-reported). Configured A for the next turn. Switching models from Lens is not wired for this agent yet",
    });
  });

  it("keeps the observed identifier when native model names conflict", () => {
    const selector = { ...fixture.selectors[0], id: "another-model",
      options: [{ value: "m/a", name: "Another A" }, { value: "m/b", name: "Another B" }] };
    const { snapshot, profile } = read({ ...fixture, selectors: [...fixture.selectors, selector] },
      observed("responseReported", "m/b"));
    expect(profile.presentation).toMatchObject({ label: "m/b", readOnly: true });
    expect(snapshot.acpCatalog?.current).toEqual({ id: "m/a", label: "m/a" });
  });

  it("uses unambiguous legacy display names for observed models", () => {
    const { snapshot, profile } = read({ ...fixture, selectors: [], configured: [], methods: [],
      models: { currentModelId: "m/a", availableModels: [{ modelId: "m/b", name: "B" }] } },
      observed("responseReported", "m/b"));
    expect(snapshot.acpCatalog?.choices).toMatchObject([]);
    expect(profile.presentation).toMatchObject({ label: "B", readOnly: true });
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
    // A failed read is not shown on the chip at all: only an invalid catalog warns.
    expect(profile.presentation).toMatchObject({ label: "Native model", readOnly: true });
    expect(profile.presentation?.catalogWarning).toBeUndefined();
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
    expect(snapshot.acpCatalog?.choices).toMatchObject([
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
      expect(snapshot.acpCatalog?.choices).toMatchObject([]);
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

  it.each(["stopped", "replaced", "disconnected", "needs_setup", "not_responding"])("suppresses a cached configured model after %s", phase => {
    const state = createRuntimeSnapshotState({ gatewayUrl: binding.gateway, agentId: binding.agentId, runtimeId: binding.sessionId });
    const row: RuntimeSnapshotRow = { runtimeId: phase === "replaced" ? "replacement" : binding.runtimeId,
      agentId: binding.agentId, harness: "test",
      presence: phase === "needs_setup" || phase === "not_responding" ? phase : "online",
      active: phase !== "stopped", startedAt: 1 };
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
    expect(snapshot.acpCatalog?.choices).toMatchObject([]);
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

describe("composer model options (T3-style effort column)", () => {
  // agy 1.5.14 session/new shape: model, thought_level and mode selects.
  const agy = {
    ...fixture,
    configOptions: [
      fixture.configOptions[0],
      { id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: "high",
        options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }, { value: "xhigh", name: "Extra" }] },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default", description: "Ask before edits" }, { value: "plan", name: "Plan" }] },
    ],
  };

  function profileFor(payload: unknown, extra: Partial<Parameters<typeof createNexusSessionModelProfile>[0]> = {}) {
    const store = new NexusSessionModelState();
    const target = { ...(payload as typeof fixture).binding, gateway: binding.gateway };
    store.replaceCatalog(target, payload);
    const snapshot = store.getSnapshot(target);
    return { snapshot, profile: createNexusSessionModelProfile({ snapshot, refreshCatalog: async () => snapshot,
      readSnapshot: () => snapshot, setDesired: vi.fn(), configureNative: vi.fn(), ...extra }) };
  }

  it("lists ACP reasoning first and other selects after it, never the model selector", () => {
    const { snapshot } = profileFor(agy);
    expect(snapshot.acpCatalog?.options.map(option => [option.configId, option.role ?? null, option.current?.id]))
      .toEqual([["thought_level", "reasoning", "high"], ["mode", null, "default"]]);
    expect(snapshot.acpCatalog?.options[1].values[0].description).toBe("Ask before edits");
  });

  it("sets an ACP level through configureOption with the option's own id", async () => {
    const configureOption = vi.fn(async () => {});
    const { profile } = profileFor(agy, { configureOption, programLabel: "Antigravity" });
    const [reasoning, mode] = profile.modelOptions!.controls;
    expect(reasoning).toMatchObject({ id: "thought_level", label: "Thinking Level", role: "reasoning", current: "high" });
    expect(reasoning.choices.map(choice => choice.label)).toEqual(["Low", "High", "Extra"]);
    expect(mode).toMatchObject({ id: "mode", current: "default" });
    await reasoning.select("xhigh");
    expect(configureOption).toHaveBeenCalledWith(expect.objectContaining({
      configId: "thought_level", offerKey: expect.stringContaining('"r_target",1,"thought_level"') }), "xhigh");
  });

  it("keeps writable ACP options when the model itself is read-only", () => {
    // No model selector: model switching is read-only, thought level is not.
    const { profile } = profileFor({ ...agy, selectors: [], configured: [],
      configOptions: agy.configOptions.slice(1) }, { configureOption: vi.fn() });
    expect(profile.presentation?.readOnly).toBe(true);
    expect(profile.presentation?.readOnlyReason).toBe("Switching models from Lens is not wired for this agent yet");
    const reasoning = profile.modelOptions!.controls[0];
    expect(reasoning).toMatchObject({ id: "thought_level", role: "reasoning" });
    expect(reasoning.disabledReason).toBeUndefined();
  });

  it("disables ACP options with a reason when the session offers no setter", () => {
    const { profile } = profileFor({ ...agy, methods: ["session/cancel"] }, { configureOption: vi.fn() });
    expect(profile.modelOptions!.controls[0].disabledReason).toBe("This agent doesn't let Lens change it.");
  });

  it("offers a headed model's own efforts and sends them with that model", async () => {
    const codex = { ...r8aFixture,
      modelCatalog: { source: "codex.appserver.model/list", options: [
        { modelId: "gpt-5.5", name: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"] },
        { modelId: "gpt-5.4-mini", name: "GPT-5.4 Mini", efforts: [] },
      ] },
      reportedActive: { kind: "configured", modelId: "gpt-5.5", source: "codex", observedAt: 9, effort: "medium" },
    };
    const configureNative = vi.fn(async () => {});
    const { profile } = profileFor(codex, { configureNative, programLabel: "Codex" });
    expect("choiceNote" in (profile.presentation ?? {})).toBe(false);
    const [reasoning] = profile.modelOptions!.controls;
    expect(reasoning).toMatchObject({ role: "reasoning", current: "medium" });
    expect(reasoning.choices.map(choice => choice.label)).toEqual(["Low", "Medium", "High", "Extra High"]);
    await reasoning.select("high");
    expect(configureNative).toHaveBeenCalledWith(expect.objectContaining({ id: "gpt-5.5" }), "high");
  });

  it("names Claude Code in the missing-effort reason and omits any open-menu choiceNote", () => {
    const { profile } = profileFor(r8aFixture, { programLabel: "Claude Code" });
    expect("choiceNote" in (profile.presentation ?? {})).toBe(false);
    expect(profile.modelOptions?.reasoningUnavailableReason)
      .toBe("Claude Code doesn't tell Lens its effort levels, so effort can't be set from here yet.");
  });

  it("sets control bindingKey only with a nativeBindingId witness and changes it when incarnation changes", () => {
    const { profile: noWitness } = profileFor(agy);
    expect(noWitness.modelOptions?.controls.find(c => c.id === "mode")?.bindingKey).toBeUndefined();

    const withWitness = (revision: number, bindingId: string) =>
      profileFor({ ...agy, revision, modelSwitch: { bindingId } });
    const { profile: read1 } = withWitness(1, "inc-a");
    const { profile: read2 } = withWitness(2, "inc-a");
    const { profile: incB } = withWitness(1, "inc-b");

    const key1 = read1.modelOptions?.controls.find(c => c.id === "mode")?.bindingKey;
    const key2 = read2.modelOptions?.controls.find(c => c.id === "mode")?.bindingKey;
    const keyB = incB.modelOptions?.controls.find(c => c.id === "mode")?.bindingKey;
    expect(key1).toBeTruthy();
    expect(key1).toBe(key2);
    expect(key1).not.toBe(keyB);
  });

  it("matches Antigravity effort-suffixed active model to its base choice, shows current effort, and sends effort switches", async () => {
    const agyHeaded = {
      ...r8aFixture,
      modelCatalog: {
        source: "antigravity.cli.models",
        options: [
          { modelId: "gemini-3-pro", name: "Gemini 3 Pro", efforts: ["low", "medium", "high"] },
          { modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", efforts: ["low", "high"] },
        ],
      },
      reportedActive: {
        kind: "responseReported",
        modelId: "gemini-3-pro-high",
        source: "antigravity.native.model_footer",
        observedAt: 99,
      },
    };
    const configureNative = vi.fn(async () => {});
    const { profile } = profileFor(agyHeaded, { configureNative, programLabel: "Antigravity" });
    expect(profile.activeChoiceId).toBe("gemini-3-pro");
    expect(profile.activeModel).toEqual({ provider: "gemini-3-pro-high", reasoningEffort: "high" });
    expect(profile.presentation?.label).toBe("Gemini 3 Pro");
    const [reasoning] = profile.modelOptions!.controls;
    expect(reasoning).toMatchObject({ role: "reasoning", current: "high" });
    expect(reasoning.choices.map((c) => c.label)).toEqual(["Low", "Medium", "High"]);
    await reasoning.select("low");
    expect(configureNative).toHaveBeenCalledWith(expect.objectContaining({ id: "gemini-3-pro" }), "low");
  });

  it("keeps a running older model distinct from a newer offer under the same alias", async () => {
    const configureNative = vi.fn(async () => {});
    const { profile } = profileFor({
      ...r8aFixture,
      modelCatalog: { source: "claude.cli.initialize", options: [
        { modelId: "opus", name: "Opus", alias: true, resolvedModelId: "claude-opus-5-6", efforts: [] },
      ] },
      reportedActive: { ...r8aFixture.reportedActive, source: "claude.statusline", modelId: "claude-opus-5-5", choiceId: "opus" },
    }, { configureNative });
    expect(profile.presentation?.label).toBe("Opus 5.5");
    const checked = profile.activeChoiceId ?? profile.activeModel?.provider;
    const rows = (await profile.listModelGroups!()).flatMap(group => group.models);
    expect(rows.filter(row => row.id === checked)).toMatchObject([{ id: "claude-opus-5-5", label: "Opus 5.5, running now" }]);
    const offer = rows.find(row => row.version === "claude-opus-5-6")!;
    await profile.setModel({ provider: offer.id, reasoningEffort: "auto", catalogOffer: offer.catalogOffer });
    expect(configureNative).toHaveBeenCalledTimes(1);
    expect(configureNative).toHaveBeenCalledWith(expect.objectContaining({ id: "opus", resolvedModelId: offer.version }), undefined);
  });

  it("resolves headed alias current choice and attaches reported version to its model row", async () => {
    const claudeHeaded = {
      ...r8aFixture,
      modelCatalog: {
        ...r8aFixture.modelCatalog,
        options: [
          { modelId: "opus", name: "Opus", alias: true, efforts: [] },
          { modelId: "sonnet", name: "Sonnet", alias: true, efforts: [] },
          { modelId: "fable", name: "Fable", alias: true, resolvedModelId: "claude-fable-5-2", efforts: [] },
        ],
      },
      reportedActive: {
        kind: "responseReported",
        modelId: "claude-fable-5-2",
        source: "claude.transcript.message",
        observedAt: 1234,
      },
    };
    const { profile } = profileFor(claudeHeaded, { programLabel: "Claude Code" });
    expect(profile.activeChoiceId).toBe("fable");
    const groups = await profile.listModelGroups!();
    const fableRow = groups.flatMap((g) => g.models).find((m) => m.id === "fable");
    expect(fableRow?.version).toBe("claude-fable-5-2");
  });

  it("recognizes ACP reasoning_effort config options with category other and preserves harness level names", async () => {
    const payload = {
      ...fixture,
      configOptions: [
        fixture.configOptions[0],
        {
          id: "reasoning_effort",
          name: "Effort",
          category: "other",
          type: "select",
          currentValue: "max",
          options: [
            { value: "default", name: "Default" },
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
          ],
        },
      ],
    };
    const configureOption = vi.fn(async () => {});
    const { profile } = profileFor(payload, { configureOption, programLabel: "Claude Code" });
    const [reasoning] = profile.modelOptions!.controls;
    expect(reasoning).toMatchObject({ id: "reasoning_effort", role: "reasoning", current: "max" });
    expect(reasoning.choices.map((c) => c.label)).toEqual(["Default", "Low", "Medium", "High", "Max"]);
    await reasoning.select("high");
    expect(configureOption).toHaveBeenCalledWith(expect.objectContaining({ configId: "reasoning_effort" }), "high");
  });

  it("reads headed resolvedModelId and effortAvailability states from live harness catalogs", async () => {
    const claudeLive = {
      ...r8aFixture,
      effortAvailability: "available",
      modelCatalog: {
        source: "claude.cli.initialize",
        effortAvailability: "available",
        options: [
          { modelId: "default", name: "Default", resolvedModelId: "claude-opus-4-6", efforts: ["low", "medium", "high", "max"], effortAvailability: "available" },
          { modelId: "opus", name: "Claude Opus 4.6", resolvedModelId: "claude-opus-4-6", efforts: ["low", "medium", "high", "max"], effortAvailability: "available" },
          { modelId: "haiku", name: "Claude Haiku 4.5", resolvedModelId: "claude-haiku-4-5", efforts: [], effortAvailability: "unsupported" },
        ],
      },
      reportedActive: {
        kind: "responseReported",
        modelId: "claude-opus-4-6",
        effort: "max",
        source: "claude.statusline",
        observedAt: 2000,
      },
    };
    const configureNative = vi.fn(async () => {});
    const { profile } = profileFor(claudeLive, { configureNative, programLabel: "Claude Code" });
    expect(profile.activeChoiceId).toBe("opus");
    const [reasoning] = profile.modelOptions!.controls;
    expect(reasoning).toMatchObject({ role: "reasoning", current: "max" });
    expect(reasoning.choices.map((c) => c.label)).toEqual(["Low", "Medium", "High", "Max"]);
    await reasoning.select("high");
    expect(configureNative).toHaveBeenCalledWith(expect.objectContaining({ id: "opus" }), "high");
    const groups = await profile.listModelGroups!();
    const defaultRow = groups.flatMap((g) => g.models).find((m) => m.id === "default");
    expect(defaultRow?.version).toBe("claude-opus-4-6");

    const haikuActive = {
      ...claudeLive,
      reportedActive: {
        kind: "responseReported",
        modelId: "claude-haiku-4-5",
        source: "claude.statusline",
        observedAt: 2001,
      },
    };
    const { profile: haikuProfile } = profileFor(haikuActive, { configureNative, programLabel: "Claude Code" });
    expect(haikuProfile.modelOptions?.controls).toEqual([]);
    expect(haikuProfile.modelOptions?.reasoningUnavailableReason).toMatch(/doesn't support effort/i);
  });

  it("does not assign the catalog's Sonnet effort to a runtime-observed Opus alias", () => {
    const payload = {
      ...r8aFixture,
      modelCatalog: { ...r8aFixture.modelCatalog, options: [
        { modelId: "opus", name: "Opus", alias: true, resolvedModelId: "claude-opus-4-6", efforts: ["low", "high"] },
        { modelId: "sonnet", name: "Sonnet", alias: true, resolvedModelId: "claude-sonnet-4-6", efforts: ["low", "high"] },
      ] },
      reportedActive: { ...r8aFixture.reportedActive, modelId: "claude-sonnet-4-6", effort: "high" },
    };
    const { profile } = profileFor(payload, { runtimeSnapshot: observed("responseReported", "claude-opus-4-6") });
    expect(profile.activeChoiceId).toBe("opus");
    expect(profile.modelOptions?.controls[0]?.current).toBeNull();
  });

  it("explicit unavailability vetoes retained effort buttons", () => {
    const payload = {
      ...r8aFixture,
      modelCatalog: { ...r8aFixture.modelCatalog, options: [
        { modelId: "opus", name: "Opus", alias: true, resolvedModelId: "claude-opus-4-1", efforts: ["low", "high"], effortAvailability: "unavailable" },
      ] },
    };
    const { profile } = profileFor(payload);
    expect(profile.modelOptions?.controls).toEqual([]);
    expect(profile.modelOptions?.reasoningUnavailableReason).toMatch(/unavailable/i);
  });

  it("model rows can select a headed model that cannot accept inherited effort", async () => {
    const configureNative = vi.fn(async () => {});
    const payload = {
      ...r8aFixture,
      modelCatalog: { ...r8aFixture.modelCatalog, options: [
        { modelId: "opus", name: "Opus", resolvedModelId: "claude-opus-4-6", efforts: ["low", "high"], effortAvailability: "available" },
        { modelId: "sonnet", name: "Sonnet", resolvedModelId: "claude-sonnet-4-6", efforts: ["low", "high"], effortAvailability: "unavailable" },
      ] },
      reportedActive: { ...r8aFixture.reportedActive, modelId: "claude-opus-4-6", effort: "high" },
    };
    const { profile } = profileFor(payload, { configureNative });
    expect(profile.activeModel?.reasoningEffort).toBe("high");
    const choice = profile.modelGroups?.flatMap((group) => group.models).find((model) => model.id === "sonnet");
    expect(choice?.catalogOffer).toBeTruthy();
    await profile.setModel({ provider: "sonnet", reasoningEffort: profile.activeModel!.reasoningEffort, catalogOffer: choice!.catalogOffer });
    expect(configureNative).toHaveBeenCalledWith(expect.objectContaining({ id: "sonnet" }), undefined);
  });

  it("the exact Antigravity suffix wins over effort on a different reported ID", () => {
    const payload = {
      ...r8aFixture,
      modelCatalog: { source: "antigravity.cli.models", options: [
        { modelId: "gemini-3-pro", name: "Gemini 3 Pro", efforts: ["low", "high"] },
      ] },
      reportedActive: { kind: "responseReported", modelId: "gemini-3-pro", effort: "low", observedAt: 12, source: "model_catalog" },
    };
    const { profile } = profileFor(payload, { runtimeSnapshot: observed("responseReported", "gemini-3-pro-high") });
    expect(profile.activeChoiceId).toBe("gemini-3-pro");
    expect(profile.activeModel?.reasoningEffort).toBe("high");
    expect(profile.modelOptions?.controls[0]?.current).toBe("high");
  });

  it("uses same-snapshot reportedActive.choiceId as exact evidence and surfaces effortReason", () => {
    const payload = {
      ...r8aFixture,
      modelCatalog: {
        ...r8aFixture.modelCatalog,
        effortReason: "Custom model has no effort probe",
        options: [
          { modelId: "default", name: "Default", resolvedModelId: "claude-opus-4-6", efforts: ["low", "high"], effortAvailability: "available" },
          { modelId: "opus", name: "Opus", resolvedModelId: "claude-opus-4-6", efforts: ["low", "high"], effortAvailability: "available" },
        ],
      },
      reportedActive: { ...r8aFixture.reportedActive, modelId: "claude-opus-4-6", choiceId: "default", effort: "high" },
    };
    const { profile } = profileFor(payload);
    expect(profile.activeChoiceId).toBe("default");
    expect(profile.modelOptions?.controls[0]?.current).toBe("high");

    const vetoed = {
      ...payload,
      modelCatalog: { ...payload.modelCatalog, effortAvailability: "unavailable" },
    };
    const { profile: vetoedProfile } = profileFor(vetoed);
    expect(vetoedProfile.modelOptions?.controls).toEqual([]);
    expect(vetoedProfile.modelOptions?.reasoningUnavailableReason).toBe("Custom model has no effort probe");
  });
});

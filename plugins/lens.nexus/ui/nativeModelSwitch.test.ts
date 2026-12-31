import { describe, expect, it } from "vitest";
import headed from "../tests/fixtures/session-model-catalog-r8a.json";
import acp from "../tests/fixtures/session-model-catalog-acp.json";
import { NexusSessionModelState } from "./sessionModelState";
import { createNexusSessionModelProfile } from "./chatContract";

const binding = { gateway: "http://gateway", ...headed.binding };
function state(payload: unknown = headed) {
  const store = new NexusSessionModelState();
  expect(store.replaceCatalog(binding, payload)).toBe(true);
  return store;
}

function feedback(store: NexusSessionModelState) {
  const readSnapshot = () => store.getSnapshot(binding);
  return createNexusSessionModelProfile({
    snapshot: readSnapshot(), readSnapshot, refreshCatalog: async () => readSnapshot(),
    setDesired: () => false, configureNative: async () => {},
  }).presentation?.selectionError;
}

describe("native model switch authority and confirmation", () => {
  it("uses only native advertised headed choices and preserves the global-default caveat", () => {
    const snapshot = state().getSnapshot(binding);
    expect(snapshot.acpCatalog).toMatchObject({
      choices: [{ id: "opus", label: "Opus", efforts: [] }], globalDefaultRisk: true, note: headed.modelCatalog.note,
    });
    expect(snapshot.acpCatalog?.reported).toMatchObject({ kind: "responseReported", modelId: "claude-opus-4-1" });
    expect(snapshot.reportedActive).toBeNull();
    for (const changes of [{ methods: [] }, { availability: "unavailable" }, { availability: "unsupported" }]) {
      expect(state({ ...headed, ...changes }).getSnapshot(binding).acpCatalog?.choices).toEqual([]);
    }
  });

  it("never infers ACP writable choices from legacy models", () => {
    const payload = { ...acp, binding: headed.binding, selectors: [], configured: [],
      models: { currentModelId: "legacy", availableModels: [{ modelId: "legacy", name: "Legacy" }] } };
    expect(state(payload).getSnapshot(binding).acpCatalog?.choices).toEqual([]);
  });

  it("hides ambiguous native selector IDs", () => {
    const store = state({ ...acp, binding: headed.binding, selectors: [...acp.selectors, { ...acp.selectors[0], id: "other" }] });
    expect(store.getSnapshot(binding).acpCatalog?.choices).toEqual([]);
  });

  it("keeps an RPC acknowledgement pending and rejects duplicate or unoffered requests", () => {
    const store = state();
    const choice = store.getSnapshot(binding).acpCatalog!.choices[0]!;
    expect(store.beginNativeSwitch(binding, { id: "not-offered", label: "No" })).toBeNull();
    const request = store.beginNativeSwitch(binding, choice)!;
    store.settleNativeSwitch(binding, request.id, "pending");
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("pending");
    expect(store.getSnapshot(binding).reportedActive).toBeNull();
    expect(store.beginNativeSwitch(binding, choice)).toBeNull();
  });

  it("requires own receipt correlation before a fresh native confirmation can settle", () => {
    const initial = { ...headed, modelSwitch: { ...headed.modelSwitch,
      confirmed: { modelId: "native-old", requestedModelId: "opus", observedAt: 10, source: "native" } } };
    const store = state(initial);
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)!;
    store.settleNativeSwitch(binding, request.id, "unknown");
    for (const confirmed of [initial.modelSwitch.confirmed, { modelId: "opus", observedAt: 11 }]) {
      store.replaceCatalog(binding, { ...initial, modelSwitch: { ...initial.modelSwitch, confirmed } });
      expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
    }
    store.replaceCatalog(binding, { ...initial, modelSwitch: { ...initial.modelSwitch,
      confirmed: { modelId: "native-new", requestedModelId: "opus", observedAt: 11, source: "native" } } });
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
    store.bindNativeMutationReceipt(binding, request.id, { requestId: 9, bindingId: "owner-a", modelId: "opus" });
    store.replaceCatalog(binding, { ...initial, modelSwitch: { confirmed: {
      modelId: "native-new", requestedModelId: "opus", observedAt: 11, source: "native", requestId: 9, bindingId: "owner-a",
    } } });
    expect(store.getSnapshot(binding).nativeSwitch).toBeUndefined();
    expect(store.getSnapshot(binding).reportedActive).toBeNull();
  });

  it("keeps unknown outcome through failed reads and permits a new choice after native rejection", () => {
    const store = state();
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)!;
    store.settleNativeSwitch(binding, request.id, "unknown");
    store.replaceCatalog(binding, null, "offline");
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
    store.replaceCatalog(binding, { ...headed, modelSwitch: { ...headed.modelSwitch,
      rejected: { modelId: "opus", observedAt: 99 } } });
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
    expect(store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)).toBeNull();
    const receipt = {bindingId:"owner-a",requestId:7,modelId:"opus"};
    store.replaceCatalog(binding, { ...headed, modelSwitch: { bindingId:"owner-a",
      rejected: { ...receipt, observedAt:100, source:"codex.appserver.turn_error", reason:"model_not_found" } } });
    // The rejection was already read, but only the direct receipt owns it.
    store.bindNativeMutationReceipt(binding,request.id,receipt);
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("rejected");
    expect(feedback(store)).toMatch(/model not found/i);
    expect(store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)).not.toBeNull();
  });

  it.each([
    ["notSent", { reason: "model_command_not_sent" }],
    ["notSent", { reason: "canceled_for_explicit_stop" }],
    ["notSent", {}],
    ["rejected", { reason: "model_command_not_sent" }],
  ] as const)("treats owned %s with %j as local not-sent", (slot, detail) => {
    const store = state();
    const readSnapshot = () => store.getSnapshot(binding);
    const request = store.beginNativeSwitch(binding, readSnapshot().acpCatalog!.choices[0]!)!;
    const receipt = { bindingId: "owner-a", requestId: 7, modelId: "opus" };
    const fact = { ...receipt, observedAt: 42, ...detail };
    store.settleNativeSwitch(binding, request.id, "pending");
    store.replaceCatalog(binding, { ...headed, modelSwitch: { bindingId: "owner-a", [slot]: fact } });
    expect(readSnapshot().nativeSwitch?.status).toBe("pending");
    store.bindNativeMutationReceipt(binding, request.id, receipt);
    expect(readSnapshot().nativeSwitch?.status).toBe("not-sent");
    const profile = createNexusSessionModelProfile({
      snapshot: readSnapshot(), readSnapshot, refreshCatalog: async () => readSnapshot(),
      setDesired: () => false, configureNative: async () => {},
    });
    expect(profile.presentation?.label).toBe("Opus 4.1");
    expect(feedback(store)).toMatch(/not sent/i);
    expect(profile.activeModel?.provider).toBe("claude-opus-4-1");
    expect(profile.presentation?.catalogWarning).toBeUndefined();
    expect(profile.presentation?.readOnly).toBe(false);
    expect(readSnapshot().reportedActive).toBeNull();
    store.settleNativeSwitch(binding, request.id, "unknown");
    expect(readSnapshot().nativeSwitch?.status).toBe("not-sent");
    store.replaceCatalog(binding, null, "offline");
    const offlineProfile = createNexusSessionModelProfile({
      snapshot: readSnapshot(), readSnapshot, refreshCatalog: async () => readSnapshot(),
      setDesired: () => false, configureNative: async () => {},
    });
    // A failed read keeps the last good catalog: the label stays, with no chip warning.
    expect(offlineProfile.presentation?.label).toBe("Opus 4.1");
    expect(offlineProfile.presentation?.catalogWarning).toBeUndefined();
    store.replaceCatalog(binding, headed);
    expect(store.beginNativeSwitch(binding, readSnapshot().acpCatalog!.choices[0]!)).not.toBeNull();
  });

  it("does not release the guard when another client didn't send or the response is untyped", () => {
    const store = state();
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)!;
    const receipt = { bindingId: "owner-a", requestId: 7, modelId: "opus" };
    store.bindNativeMutationReceipt(binding, request.id, receipt);
    store.settleNativeSwitch(binding, request.id, "pending");
    store.replaceCatalog(binding, { ...headed, modelSwitch: { bindingId: "owner-a", notSent: {
      ...receipt, requestId: 8, observedAt: 99, reason: "model_command_not_sent",
    } } });
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("pending");
    store.replaceCatalog(binding, { ...headed, modelSwitch: { bindingId: "owner-a", rejected: {
      ...receipt, observedAt: 100, source: "nexus.queue_model_switch", reason: "native_model_outcome_unknown",
    } } });
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
    expect(store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)).toBeNull();
  });

  it.each([
    ["model and effort", { bindingId: "owner-a", requestId: 7, effort: "max" }, "unknown"],
    ["model only", { bindingId: "owner-a", requestId: 7 }, "unknown"],
    ["another request's model", { bindingId: "owner-a", requestId: 8 }, "not-sent"],
    ["another binding's model", { bindingId: "owner-b", requestId: 7 }, "not-sent"],
  ] as const)("reconciles not-sent after observing a sent step for %s", (_step, sent, status) => {
    const payload = { ...headed, modelCatalog: { source: "native",
      options: [{ modelId: "opus", name: "Opus", efforts: ["max"] }] } };
    const store = state(payload);
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!, "max")!;
    const receipt = { bindingId: "owner-a", requestId: 7, modelId: "opus", effort: "max" };
    store.bindNativeMutationReceipt(binding, request.id, receipt);
    store.settleNativeSwitch(binding, request.id, "pending");
    store.replaceCatalog(binding, { ...payload, modelSwitch: { bindingId: "owner-a", sent: {
      ...sent, modelId: "opus", observedAt: 99,
    } } });
    store.replaceCatalog(binding, { ...payload, modelSwitch: { bindingId: "owner-a", notSent: {
      ...receipt, observedAt: 100, reason: "model_command_not_sent",
    } } });
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe(status);
    const retry = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!, "max");
    expect(retry === null).toBe(status === "unknown");
  });

  it("shows a terminal switch outcome only for the caller’s own request", () => {
    const store = state();
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)!;
    const own = { bindingId: "owner-a", requestId: 9, modelId: "opus" };
    store.bindNativeMutationReceipt(binding, request.id, own);
    store.settleNativeSwitch(binding, request.id, "pending");
    const catalog = (unconfirmed: object) => ({
      ...headed, modelSwitch: { bindingId: "owner-a", unconfirmed },
    });
    store.replaceCatalog(binding, catalog({ ...own, requestId: 8, observedAt: 40 }));
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("pending");
    expect(feedback(store)).toBeUndefined();
    store.replaceCatalog(binding, catalog({ ...own, observedAt: 41 }));
    expect(feedback(store)).toMatch(/unconfirmed/i);
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
  });

  it("shows the selected model and effort through owned waits without claiming confirmation", () => {
    const payload = { ...headed, modelCatalog: { ...headed.modelCatalog,
      options: [{ ...headed.modelCatalog.options[0], efforts: ["high", "medium"] }],
    } };
    const store = state(payload);
    const readSnapshot = () => store.getSnapshot(binding);
    const request = store.beginNativeSwitch(binding, readSnapshot().acpCatalog!.choices[0]!, "medium")!;
    const own = { bindingId: "owner-a", requestId: 9, modelId: "opus", observedAt: 45, effort: "medium" };
    const profile = () => createNexusSessionModelProfile({
      snapshot: readSnapshot(), readSnapshot, refreshCatalog: async () => readSnapshot(),
      setDesired: () => false, configureNative: async () => {},
    });
    store.bindNativeMutationReceipt(binding, request.id, own);
    store.settleNativeSwitch(binding, request.id, "pending");
    store.replaceCatalog(binding, {
      ...payload, modelSwitch: { bindingId: "owner-a", requested: { ...own, requestId: 8 }, reason: "waiting_for_turn" },
    });
    expect(readSnapshot().nativeSwitch?.wait).toBeUndefined();
    for (const reason of ["waiting_for_idle", "waiting_for_native_proof", "waiting_for_composer", "waiting_for_turn"]) {
      store.replaceCatalog(binding, { ...payload, modelSwitch: { bindingId: "owner-a", requested: own, reason } });
      const projected = profile();
      expect(readSnapshot().nativeSwitch?.status).toBe("pending");
      expect(projected.presentation).toMatchObject({
        label: "Changing to Opus", effortLabel: "Medium", readOnly: true,
      });
      expect(projected.presentation?.catalogWarning).toBeUndefined();
      expect(projected.presentation?.title).not.toMatch(/waiting|switches|not sent|pending/i);
      expect(projected.activeModel?.provider).toBe("claude-opus-4-1");
      expect(store.beginNativeSwitch(binding, readSnapshot().acpCatalog!.choices[0]!)).toBeNull();
    }
    const confirmed = { ...own, kind: "configured", source: "antigravity.native.model_footer", observedAt: 46 };
    store.replaceCatalog(binding, {
      ...payload, reportedActive: confirmed, modelSwitch: { bindingId: "owner-a", requested: own, confirmed },
    });
    expect(readSnapshot().nativeSwitch).toBeUndefined();
    expect(profile().presentation?.label).toBe("Opus");
  });

  it("confirms only the requested native effort and request id", () => {
    const payload = { ...headed, modelCatalog: { source: "native", options: [{ modelId: "opus", name: "Opus", efforts: ["high", "low"] }] } };
    const store = state(payload);
    const own = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!, "high")!;
    store.bindNativeMutationReceipt(binding, own.id, { requestId: 7, bindingId: "owner-a", modelId: "opus", effort: "high" });
    const requested = { modelId: "opus", effort: "high", requestId: 7, bindingId: "owner-a", observedAt: 10 };
    store.replaceCatalog(binding, { ...payload, modelSwitch: { requested } });
    for (const confirmed of [
      { modelId: "opus", effort: "high", requestId: 8, bindingId: "owner-a", observedAt: 11, source: "native" },
      { modelId: "opus", effort: "low", requestId: 7, bindingId: "owner-a", observedAt: 11, source: "native" },
    ]) {
      store.replaceCatalog(binding, { ...payload, modelSwitch: { requested, confirmed } });
      expect(store.getSnapshot(binding).nativeSwitch).toBeDefined();
    }
    store.replaceCatalog(binding, { ...payload, modelSwitch: { requested,
      confirmed: { modelId: "opus", effort: "high", requestId: 7, bindingId: "owner-a", observedAt: 11, source: "native" } } });
    expect(store.getSnapshot(binding).nativeSwitch).toBeUndefined();
  });

  it("confirms changed ACP configuration without claiming a response or apply receipt", () => {
    const store = state({ ...acp, binding: headed.binding });
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[1]!)!;
    store.settleNativeSwitch(binding, request.id, "pending");
    store.replaceCatalog(binding, { ...acp, binding: headed.binding, revision: acp.revision + 1,
      configured: [{ configId: "provider-model", value: "m/b" }] });
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("pending");
    store.acceptNativeConfiguredReceipt(binding, request.id, { configId: "provider-model", value: "wrong" });
    expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("pending");
    store.acceptNativeConfiguredReceipt(binding, request.id, { configId: "provider-model", value: "m/b" });
    expect(store.getSnapshot(binding).nativeSwitch).toBeUndefined();
    expect(store.getSnapshot(binding).acpCatalog?.current?.id).toBe("m/b");
    expect(store.getSnapshot(binding).reportedActive).toBeNull();
  });

  it("does not reuse another native owner's counter after a revive", () => {
    const payload = { ...headed, modelSwitch: { ...headed.modelSwitch, bindingId: "owner-a" } };
    const store = state(payload);
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)!;
    store.bindNativeMutationReceipt(binding, request.id, { bindingId: "owner-a", requestId: 1, modelId: "opus" });
    store.replaceCatalog(binding, { ...payload, modelSwitch: { ...payload.modelSwitch,
      confirmed: { bindingId: "owner-b", requestId: 1, modelId: "opus", observedAt: 30, source: "native" } } });
    expect(store.getSnapshot(binding).nativeSwitch).toBeDefined();
    store.replaceCatalog(binding, { ...payload, modelSwitch: { bindingId: "owner-b",
      confirmed: { bindingId: "owner-b", requestId: 1, modelId: "opus", observedAt: 30, source: "native" } } });
    expect(store.getSnapshot(binding).nativeSwitch).toBeUndefined();
    expect(store.getSnapshot(binding).reportedActive).toBeNull();
  });

  it("retires old runtime operations and ignores a delayed result after replacement", () => {
    const store = state();
    const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!)!;
    store.replaceCatalog(binding, { ...headed, binding: { ...headed.binding, runtimeId: "new-runtime" } });
    store.settleNativeSwitch(binding, request.id, "unknown");
    expect(store.getSnapshot(binding).nativeSwitch).toBeUndefined();
  });
});

it("retires an unknown Opus 5.6 Medium switch on the matching report two minutes later", () => {
  const payload = { ...headed, modelCatalog: { ...headed.modelCatalog,
    options: [{ modelId: "opus", name: "Opus 5.6", resolvedModelId: "claude-opus-5-6", alias: true, efforts: ["medium", "high"] }] } };
  const store = state(payload);
  const request = store.beginNativeSwitch(binding, store.getSnapshot(binding).acpCatalog!.choices[0]!, "medium")!;
  store.settleNativeSwitch(binding, request.id, "unknown");
  expect(feedback(store)).toBeTruthy();
  const report = { ...headed.reportedActive, modelId: "claude-opus-5-6", choiceId: "opus", effort: "medium" };
  const observe = (observedAt: number, effort = "medium") =>
    store.replaceCatalog(binding, { ...payload, reportedActive: { ...report, observedAt, effort } });
  observe(report.observedAt);
  expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
  store.dismissSelectionError(binding, request.id);
  observe(report.observedAt + 500, "high"); // Made before the pick, first seen after it.
  expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
  expect(feedback(store)).toBeUndefined();
  observe(report.observedAt + 500, "high");
  expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unknown");
  observe(report.observedAt + 60000, "high");
  expect(store.getSnapshot(binding).nativeSwitch?.status).toBe("unchanged");
  expect(feedback(store)).toBe("Still on Opus 5.6 · High.");
  store.dismissSelectionError(binding, request.id);
  expect(feedback(store)).toBeUndefined();
  observe(report.observedAt + 90000, "high");
  expect(feedback(store)).toBeUndefined();
  observe(report.observedAt + 120000);
  expect(store.getSnapshot(binding).nativeSwitch).toBeUndefined();
  expect(feedback(store)).toBeUndefined();
});

it("offers a single explicit fresh attempt for a reported mismatch and retires it on confirmation", async () => {
  const payload = { ...headed, modelCatalog: { ...headed.modelCatalog,
    options: [{ modelId: "opus", name: "Opus 5.6", resolvedModelId: "claude-opus-5-6", alias: true, efforts: ["medium", "high"] }] } };
  const store = state(payload);
  const readSnapshot = () => store.getSnapshot(binding);
  const request = store.beginNativeSwitch(binding, readSnapshot().acpCatalog!.choices[0]!, "medium")!;
  store.settleNativeSwitch(binding, request.id, "unknown");
  const observe = (effort: string, observedAt: number) => store.replaceCatalog(binding, {
    ...payload, reportedActive: { ...headed.reportedActive, modelId: "claude-opus-5-6", choiceId: "opus", effort, observedAt },
  });
  observe("high", 1500);
  observe("high", 2000);
  const calls: string[] = [];
  const profile = createNexusSessionModelProfile({
    snapshot: readSnapshot(), readSnapshot, refreshCatalog: async () => readSnapshot(),
    setDesired: () => false, configureNative: async (choice, effort) => { calls.push(choice.id + "/" + effort); },
    dismissSelectionError: id => store.dismissSelectionError(binding, id),
  }).presentation!;
  expect(calls).toEqual([]);
  profile.dismissSelectionError!();
  await profile.retrySelection!();
  expect(calls).toEqual(["opus/medium"]);
  observe("medium", 121234);
  expect(readSnapshot().nativeSwitch).toBeUndefined();
  await profile.retrySelection!();
  expect(calls).toEqual(["opus/medium"]);
});

// @vitest-environment jsdom
import type { ObjectBinding } from "@egregore/nexus-sdk/objects";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createLegacyHarnessInventoryAdapter,
  HarnessInventoryStore,
} from "./harnessInventoryStore";
import { refusedModel, resolveModel, useFirstModel } from "./harnessModels";
import type { HarnessModel, HarnessModels } from "./model";
import type { PluginContext } from "./plugin-api";
import { createLegacyNexusSystemAdapter } from "./nexusSystemStore";
import { NexusUi } from "./runtime";
import { NexusStore } from "./store";

const model = (id: string, more: Partial<HarnessModel> = {}): HarnessModel =>
  ({ id, name: id, free: false, requiresSignIn: false, efforts: [], ...more });
const list = (more: Partial<HarnessModels> = {}): HarnessModels => ({
  kind: "opencode", status: "ok", refreshing: false, suggestedModel: "pickle",
  models: [model("pickle", { free: true }), model("opus", { efforts: ["low", "high"], defaultEffort: "low" })], ...more,
});
const uiWith = (invoke: ReturnType<typeof vi.fn>) => ({ ctx: { backend: { invoke } } }) as unknown as NexusUi;
const start = (invoke: ReturnType<typeof vi.fn>) => {
  const ui = uiWith(invoke);
  return renderHook(() => useFirstModel(ui, "opencode", "s", true));
};

beforeEach(() => localStorage.clear());
afterEach(() => { vi.useRealTimers(); });

it("takes the person's choice, then the program's own, then the suggestion", () => {
  expect(resolveModel(list(), undefined).current?.id).toBe("pickle");
  expect(resolveModel(list({ defaultModel: "opus" }), undefined)).toMatchObject({ current: { id: "opus" }, effort: "low" });
  expect(resolveModel(list({ defaultModel: "opus" }), { model: "pickle" }).current?.id).toBe("pickle");
  expect(resolveModel(list(), { model: "opus", effort: "high" }).effort).toBe("high");
  // An effort the model no longer has, and a model that is gone.
  expect(resolveModel(list(), { model: "opus", effort: "max" }).effort).toBe("low");
  expect(resolveModel(list(), { model: "gone" }).current?.id).toBe("pickle");
  expect(resolveModel(list(), { model: null }).current).toBeNull();
});

it("sends a suggestion or a choice, and leaves a configured default to the program", async () => {
  const invoke = vi.fn().mockResolvedValue(list());
  const view = start(invoke);
  await waitFor(() => expect(view.result.current?.launch).toEqual({ model: "pickle" }));
  act(() => view.result.current!.choose({ model: "opus" }));
  expect(view.result.current?.launch).toEqual({ model: "opus" });
  act(() => view.result.current!.choose({ model: "opus", effort: "high" }));
  expect(view.result.current?.launch).toEqual({ model: "opus", effort: "high" });
  view.unmount();
  // The next page starts where this one ended.
  const next = start(invoke);
  await waitFor(() => expect(next.result.current?.launch).toEqual({ model: "opus", effort: "high" }));
  localStorage.clear();
  invoke.mockResolvedValue(list({ defaultModel: "opus", suggestedModel: null }));
  const configured = start(invoke);
  await waitFor(() => expect(configured.result.current?.current?.id).toBe("opus"));
  expect(configured.result.current?.launch).toEqual({});
});

it("asks again while Nexus is still reading, and not at all when it is off", async () => {
  vi.useFakeTimers();
  const invoke = vi.fn().mockResolvedValueOnce(list({ status: "unavailable", refreshing: true, models: [], suggestedModel: null })).mockResolvedValue(list());
  const ui = uiWith(invoke);
  const view = renderHook(({ on }) => useFirstModel(ui, "opencode", "s", on), { initialProps: { on: false } });
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(invoke).not.toHaveBeenCalled();
  view.rerender({ on: true });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(view.result.current).toMatchObject({ current: null, launch: {}, choosable: true });
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(view.result.current?.current?.id).toBe("pickle");
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("has no model to name when the list cannot be read or the program is missing", async () => {
  for (const answer of [null, list({ status: "not_installed", models: [] })]) {
    const view = start(vi.fn().mockResolvedValue(answer));
    await act(async () => {});
    expect(view.result.current).toBeNull();
  }
});

it("has Nexus read the program again after a sign-in, once", async () => {
  const invoke = vi.fn().mockResolvedValue(list({ status: "sign_in_required", models: [], suggestedModel: null }));
  const ui = uiWith(invoke);
  const view = renderHook(({ signIns }) => useFirstModel(ui, "opencode", "s", true, signIns), { initialProps: { signIns: 0 } });
  await waitFor(() => expect(view.result.current?.list.status).toBe("sign_in_required"));
  invoke.mockResolvedValue(list());
  view.rerender({ signIns: 1 });
  await waitFor(() => expect(view.result.current?.current?.id).toBe("pickle"));
  expect(invoke.mock.calls.map(([, args]) => args)).toEqual([{ kind: "opencode" }, { kind: "opencode", refresh: true }]);
  view.rerender({ signIns: 1 });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("lets a single model with several efforts be opened", async () => {
  const one = start(vi.fn().mockResolvedValue(list({ models: [model("opus", { efforts: ["low", "high"] })], suggestedModel: "opus" })));
  await waitFor(() => expect(one.result.current?.choosable).toBe(true));
  const plain = start(vi.fn().mockResolvedValue(list({ models: [model("pickle")] })));
  await waitFor(() => expect(plain.result.current?.choosable).toBe(false));
});

it("shows the configured effort for the configured model only", () => {
  const configured = list({ defaultModel: "opus", defaultEffort: "high" });
  expect(resolveModel(configured, undefined)).toMatchObject({ current: { id: "opus" }, effort: "high" });
  expect(resolveModel({ ...configured, defaultModel: "pickle" }, { model: "opus" }).effort).toBe("low");
});

it("ignores a damaged saved choice", async () => {
  for (const saved of ["{", "[]", '{"opencode":{"model":3}}', '{"opencode":null}']) {
    localStorage.setItem("lens.first-chat.models.v1", saved);
    const view = start(vi.fn().mockResolvedValue(list()));
    await waitFor(() => expect(view.result.current?.current?.id).toBe("pickle"));
  }
});

it("reads which half Nexus refused", () => {
  const refusal = (code: string) => new Error(`nexus gateway 400 on /api/v1/agents: {"error":{"code":"${code}","message":"no"}}`);
  expect(refusedModel(refusal("model_refused"))).toBe("model");
  expect(refusedModel(refusal("effort_unsupported"))).toBe("effort");
  expect(refusedModel(refusal("name_taken"))).toBeNull();
  expect(refusedModel(undefined)).toBeNull();
});

function makeProgramBinding(
  handler: (call: { mode: string; method: string; params: Record<string, unknown> }) => unknown | Promise<unknown>,
) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const controller = new AbortController();
  const seen: Array<{ mode: string; method: string; params: Record<string, unknown> }> = [];
  const binding: ObjectBinding = {
    daemonBootId: "boot-programs",
    capabilities: new Set(),
    signal: controller.signal,
    current: () => !controller.signal.aborted,
    observe: () => () => {},
    transport: {
      async write(bytes: Uint8Array) {
        const call = JSON.parse(decoder.decode(bytes)) as {
          mode: string;
          method: string;
          params: Record<string, unknown>;
        };
        seen.push(call);
        const reply = await handler(call);
        return encoder.encode(JSON.stringify(reply));
      },
    },
  };
  return { binding, seen };
}

function makeProgramRuntimeStub(options: {
  sourceEpoch?: number;
  connected?: boolean;
  recordingMode?: string;
  gatewayUrl?: string | null;
  localGatewayUrl?: string | null;
  nodeId?: string | null;
  bridgeNodeId?: string | null;
  sourceGeneration?: string;
  statusAbsent?: boolean;
  connect: () => Promise<ObjectBinding>;
  invoke: ReturnType<typeof vi.fn>;
}) {
  let snap: {
    sourceEpoch: number;
    gatewayOffline?: boolean;
    status: {
      connected: boolean;
      recordingMode?: string;
      gatewayUrl?: string | null;
      localGatewayUrl?: string | null;
      nodeId?: string | null;
      sourceGeneration?: string;
    } | null;
  } = {
    sourceEpoch: options.sourceEpoch ?? 1,
    gatewayOffline: false,
    status: options.statusAbsent
      ? null
      : {
          connected: options.connected ?? false,
          recordingMode: options.recordingMode ?? "bridge",
          gatewayUrl: options.gatewayUrl === undefined ? "bridge://local" : options.gatewayUrl,
          localGatewayUrl: options.localGatewayUrl ?? null,
          nodeId: options.nodeId ?? null,
          sourceGeneration: options.sourceGeneration ?? "gen-a",
        },
  };
  let replacing = false;
  const listeners = new Set<() => void>();
  const stub = Object.create(NexusUi.prototype) as NexusUi;
  Object.assign(stub, {
    bridgeAgents:
      options.bridgeNodeId !== undefined
        ? { nodeId: () => options.bridgeNodeId ?? null }
        : undefined,
    store: {
      get replacingPublishedAuthority() {
        return replacing;
      },
      getSnapshot: () => snap,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    ctx: {
      nexus: { connect: options.connect },
      backend: { invoke: options.invoke },
    },
  });
  return {
    ui: stub,
    setSnapshot(next: typeof snap, nextReplacing = false) {
      snap = next;
      replacing = nextReplacing;
      for (const listener of [...listeners]) listener();
    },
  };
}

it("reads local program availability and models via SDK Program without calling backend HTTP", async () => {
  const { binding, seen } = makeProgramBinding((call) => {
    if (call.method === "harness.availability") {
      return {
        checkedAtMs: 12345,
        harnesses: [
          {
            kind: "codex",
            installed: true,
            version: "0.42.0",
            launchable: { headed: true, headless: true },
            signedInState: "signed_in",
          },
          {
            kind: "future",
            installed: true,
            version: "1.0.0",
            launchable: { headed: true, headless: false },
            signedInState: "unknown",
          },
        ],
      };
    }
    if (call.method === "harness.models") {
      return {
        kind: "opencode",
        status: "ok",
        refreshing: false,
        defaultModel: "opus",
        defaultEffort: "high",
        suggestedModel: "pickle",
        suggestedByProvider: { openai: "openai/one" },
        models: [
          {
            id: "pickle",
            name: "Big Pickle",
            provider: "opencode",
            free: true,
            requiresSignIn: false,
            efforts: ["low", "high"],
            defaultEffort: "low",
          },
        ],
      };
    }
    throw new Error(`unexpected ${call.method}`);
  });
  const connect = vi.fn().mockResolvedValue(binding);
  const invoke = vi.fn();
  const { ui } = makeProgramRuntimeStub({ connected: false, gatewayUrl: null, connect, invoke });

  const avail = await ui.readHarnessAvailability<{
    checkedAtMs: number;
    harnesses: Array<{ kind: string; launchable: { headed: boolean; headless: boolean }; signedInState: string }>;
  }>();
  expect(avail).toEqual({
    checkedAtMs: 12345,
    harnesses: [
      {
        kind: "codex",
        installed: true,
        version: "0.42.0",
        launchable: { headed: true, headless: true },
        signedInState: "signed_in",
      },
    ],
  });

  const models = await ui.readHarnessModels("opencode", { refresh: true });
  expect(models).toEqual({
    kind: "opencode",
    status: "ok",
    refreshing: false,
    defaultModel: "opus",
    defaultEffort: "high",
    suggestedModel: "pickle",
    suggestedByProvider: { openai: "openai/one" },
    models: [
      {
        id: "pickle",
        name: "Big Pickle",
        provider: "opencode",
        free: true,
        requiresSignIn: false,
        efforts: ["low", "high"],
        defaultEffort: "low",
      },
    ],
  });
  expect(seen.map((entry) => entry.method)).toEqual(["harness.availability", "harness.models"]);
  expect(seen[1]!.params).toEqual({ kind: "opencode", refresh: true });
  expect(invoke).not.toHaveBeenCalled();
});

it("checks installed programs through the local SDK without a Gateway", async () => {
  const program = { installed: true, signedInState: "signed_in", launchable: { headed: false, headless: true } };
  const { binding, seen } = makeProgramBinding(() => ({
    checkedAtMs: 12345,
    harnesses: [
      { ...program, kind: "codex", signedInState: "signed_out" },
      { ...program, kind: "opencode" },
      { ...program, kind: "claude", installed: false, signedInState: "signed_out" },
    ],
  }));
  const invoke = vi.fn().mockResolvedValue({ findings: [] });
  const { ui } = makeProgramRuntimeStub({ gatewayUrl: null, connect: async () => binding, invoke });
  await createLegacyNexusSystemAdapter(ui).runCheckup!();
  expect(seen.map((entry) => entry.method)).toEqual(["harness.availability"]);
  expect(invoke.mock.calls).toEqual([["system_checkup", { programIssues: { codex: expect.any(String) } }]]);
});

it("refuses local SDK failure without falling back to backend and routes remote Gateway reads to backend", async () => {
  const { binding } = makeProgramBinding(() => {
    throw new Error("daemon offline");
  });
  const connect = vi.fn().mockResolvedValue(binding);
  const invoke = vi.fn().mockResolvedValue({ checkedAtMs: 9, harnesses: [] });
  const { ui, setSnapshot } = makeProgramRuntimeStub({
    connected: true,
    recordingMode: "gateway",
    gatewayUrl: "http://127.0.0.1:4100",
    localGatewayUrl: "http://127.0.0.1:4100",
    connect,
    invoke,
  });

  await expect(ui.readHarnessAvailability()).rejects.toThrow();
  await expect(ui.readHarnessModels("claude")).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();

  // Absent status must NOT assume local SDK authority.
  connect.mockClear();
  setSnapshot({ sourceEpoch: 2, gatewayOffline: false, status: null });
  await ui.readHarnessAvailability();
  expect(connect).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("harness_availability", {});
  invoke.mockClear();

  // A loopback SSH tunnel (gatewayUrl != localGatewayUrl, no matching local nodeId) is NOT confirmed local.
  setSnapshot({
    sourceEpoch: 3,
    gatewayOffline: false,
    status: {
      connected: true,
      recordingMode: "gateway",
      gatewayUrl: "http://127.0.0.1:14100",
      localGatewayUrl: "http://127.0.0.1:4100",
      nodeId: "node-remote-tunnel",
      sourceGeneration: "gen-tunnel",
    },
  });
  await ui.readHarnessAvailability();
  expect(connect).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("harness_availability", {});
  invoke.mockClear();

  setSnapshot({
    sourceEpoch: 4,
    gatewayOffline: false,
    status: {
      connected: true,
      recordingMode: "gateway",
      gatewayUrl: "https://remote.example:4100",
      sourceGeneration: "gen-remote",
    },
  });
  connect.mockClear();
  const remoteAvail = await ui.readHarnessAvailability();
  expect(remoteAvail).toEqual({ checkedAtMs: 9, harnesses: [] });
  expect(invoke).toHaveBeenCalledWith("harness_availability", {});
  expect(connect).not.toHaveBeenCalled();

  // Stale remote reply arriving after a source switch must also be fenced and rejected.
  let releaseRemote!: (v: unknown) => void;
  invoke.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseRemote = resolve;
      }),
  );
  const inflightRemote = ui.readHarnessAvailability();
  setSnapshot({
    sourceEpoch: 5,
    gatewayOffline: false,
    status: {
      connected: true,
      recordingMode: "bridge",
      gatewayUrl: "bridge://local",
      sourceGeneration: "gen-local-again",
    },
  });
  releaseRemote({ checkedAtMs: 99, harnesses: [] });
  await expect(inflightRemote).rejects.toThrow(/source changed/i);

  // An offline remote Gateway must also never leak this computer's local programs.
  setSnapshot({
    sourceEpoch: 6,
    gatewayOffline: true,
    status: {
      connected: false,
      recordingMode: "gateway",
      gatewayUrl: "https://remote.example:4100",
      sourceGeneration: "gen-remote-offline",
    },
  });
  invoke.mockRejectedValueOnce(new Error("remote offline"));
  await expect(ui.readHarnessAvailability()).rejects.toThrow("remote offline");
  expect(connect).not.toHaveBeenCalled();
});

it("never treats disconnected remote or loopback tunnel sources with null nodeId as local even when bridgeAgents has a live local nodeId", async () => {
  const { binding } = makeProgramBinding((call) => {
    if (call.method === "harness.availability") {
      return { checkedAtMs: 55, harnesses: [] };
    }
    if (call.method === "harness.models") {
      return { kind: "claude", status: "ok", models: [] };
    }
    throw new Error(`unexpected ${call.method}`);
  });
  const connect = vi.fn().mockResolvedValue(binding);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "harness_availability") return { checkedAtMs: 1, harnesses: [] };
    if (verb === "harness_models") return { kind: "claude", status: "ok", models: [] };
    throw new Error(`unexpected ${verb}`);
  });

  const { ui, setSnapshot } = makeProgramRuntimeStub({
    sourceEpoch: 1,
    connected: false,
    recordingMode: "gateway",
    gatewayUrl: "https://remote.example:4100",
    localGatewayUrl: "http://127.0.0.1:4100",
    nodeId: null,
    bridgeNodeId: "node-local-live",
    sourceGeneration: "gen-remote-disconnected",
    connect,
    invoke,
  });

  // Disconnected remote Gateway with null status.nodeId -> zero local SDK connects for both methods.
  await ui.readHarnessAvailability();
  await ui.readHarnessModels("claude");
  expect(connect).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("harness_availability", {});
  expect(invoke).toHaveBeenCalledWith("harness_models", { kind: "claude" }, { read: true });
  invoke.mockClear();

  // Disconnected unverified loopback tunnel with null status.nodeId -> zero local SDK connects for both methods.
  setSnapshot({
    sourceEpoch: 2,
    gatewayOffline: true,
    status: {
      connected: false,
      recordingMode: "gateway",
      gatewayUrl: "http://127.0.0.1:14100",
      localGatewayUrl: "http://127.0.0.1:4100",
      nodeId: null,
      sourceGeneration: "gen-tunnel-disconnected",
    },
  });
  await ui.readHarnessAvailability();
  await ui.readHarnessModels("claude", { refresh: true });
  expect(connect).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith("harness_availability", {});
  expect(invoke).toHaveBeenCalledWith(
    "harness_models",
    { kind: "claude", refresh: true },
    { read: true },
  );
  invoke.mockClear();

  // Matching nonempty status.nodeId === bridgeAgents.nodeId() confirms local authority.
  setSnapshot({
    sourceEpoch: 3,
    gatewayOffline: false,
    status: {
      connected: true,
      recordingMode: "gateway",
      gatewayUrl: "http://127.0.0.1:14100",
      localGatewayUrl: null,
      nodeId: "node-local-live",
      sourceGeneration: "gen-local-node",
    },
  });
  await ui.readHarnessAvailability();
  await ui.readHarnessModels("claude");
  expect(connect).toHaveBeenCalledTimes(2);
  expect(invoke).not.toHaveBeenCalled();
});

it("clears immediately on two-stage NexusStore switch, waits while roster is held, and refreshes on publication", async () => {
  let gatewayUrl = "http://127.0.0.1:4100";
  let localGatewayUrl: string | null = "http://127.0.0.1:4100";
  let holdMembers = false;
  const pendingMembers: { release?: () => void } = {};

  const { binding, seen } = makeProgramBinding((call) => {
    if (call.method === "harness.availability") {
      return {
        checkedAtMs: 100,
        harnesses: [
          {
            kind: "claude",
            installed: true,
            version: "1.0.0",
            launchable: { headed: true, headless: true },
            signedInState: "signed_in",
          },
        ],
      };
    }
    throw new Error(`unexpected ${call.method}`);
  });
  const connect = vi.fn().mockResolvedValue(binding);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return {
        configured: true,
        connected: true,
        gatewayUrl,
        localGatewayUrl,
        recordingMode: "gateway",
        writeAuthenticated: true,
        localOperatorName: "Operator",
        localOperatorProject: "main",
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "members") {
      if (holdMembers) {
        await new Promise<void>((resolve) => {
          pendingMembers.release = resolve;
        });
      }
      return { members: [] };
    }
    if (verb === "harness_availability") {
      return {
        checkedAtMs: 200,
        harnesses: [
          {
            kind: "codex",
            installed: true,
            version: "0.99.0",
            launchable: { headed: false, headless: true },
            signedInState: "unknown",
          },
        ],
      };
    }
    return undefined;
  });

  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    nexus: { connect },
    backend: { invoke },
    fail: vi.fn(),
  } as unknown as PluginContext;
  const nexusStore = new NexusStore(ctx);
  await nexusStore.refresh();

  const ui = Object.create(NexusUi.prototype) as NexusUi;
  Object.assign(ui, { store: nexusStore, ctx });

  const inventory = new HarnessInventoryStore(createLegacyHarnessInventoryAdapter(ui));
  const unsub = inventory.subscribeAvailability(() => {});
  try {
    inventory.ensureAvailabilityLoaded();
    await waitFor(() => expect(inventory.getAvailabilitySnapshot().status).toBe("ready"));
    expect(inventory.getAvailabilitySnapshot().harnesses.map((h) => h.kind)).toEqual(["claude"]);
    expect(seen).toHaveLength(1);

    // Stage 1: switch confirmed local -> remote Gateway while remote roster is held.
    // announceAuthority bumps sourceEpoch and sets replacingPublishedAuthority=true while old local status still stands.
    gatewayUrl = "https://remote.example:4100";
    localGatewayUrl = null;
    holdMembers = true;
    const switching = nexusStore.refresh();
    await waitFor(() => expect(nexusStore.replacingPublishedAuthority).toBe(true));

    // Must clear stale local rows immediately and MUST NOT repopulate via local SDK while held.
    expect(inventory.getAvailabilitySnapshot().status).toBe("loading");
    expect(inventory.getAvailabilitySnapshot().harnesses).toEqual([]);
    expect(seen).toHaveLength(1);
    expect(invoke.mock.calls.filter(([v]) => v === "harness_availability")).toHaveLength(0);

    // Stage 2: release roster -> remote status is published without a second sourceEpoch bump.
    pendingMembers.release?.();
    await switching;
    expect(nexusStore.replacingPublishedAuthority).toBe(false);

    await waitFor(() => expect(inventory.getAvailabilitySnapshot().status).toBe("ready"));
    expect(inventory.getAvailabilitySnapshot().harnesses.map((h) => h.kind)).toEqual(["codex"]);
    expect(seen).toHaveLength(1);
    expect(invoke.mock.calls.filter(([v]) => v === "harness_availability")).toHaveLength(1);
  } finally {
    unsub();
    inventory.dispose();
    nexusStore.dispose();
  }
});

it("rejects stale in-flight local Program reads on source switch and clears HarnessInventoryStore rows", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let firstCall = true;
  const { binding } = makeProgramBinding(async (call) => {
    if (call.method === "harness.availability") {
      if (!firstCall) await gate;
      firstCall = false;
      return {
        checkedAtMs: 77,
        harnesses: [
          {
            kind: "claude",
            installed: true,
            version: "1.0.0",
            launchable: { headed: true, headless: true },
            signedInState: "signed_in",
          },
        ],
      };
    }
    throw new Error(`unexpected ${call.method}`);
  });
  const connect = vi.fn().mockResolvedValue(binding);
  const invoke = vi.fn().mockRejectedValue(new Error("remote unreachable"));
  const { ui, setSnapshot } = makeProgramRuntimeStub({
    sourceEpoch: 1,
    connected: false,
    gatewayUrl: "bridge://local",
    connect,
    invoke,
  });

  const store = new HarnessInventoryStore(createLegacyHarnessInventoryAdapter(ui));
  const unsub = store.subscribeAvailability(() => {});
  store.ensureAvailabilityLoaded();
  await waitFor(() => expect(store.getAvailabilitySnapshot().status).toBe("ready"));
  expect(store.getAvailabilitySnapshot().harnesses.map((h) => h.kind)).toEqual(["claude"]);

  // Start a second local read and switch to an unreachable remote Gateway before it resolves.
  const inflight = ui.readHarnessAvailability();
  setSnapshot({
    sourceEpoch: 2,
    status: {
      connected: true,
      recordingMode: "gateway",
      gatewayUrl: "https://remote.example:4100",
      sourceGeneration: "gen-remote",
    },
  });
  release();
  await expect(inflight).rejects.toThrow(/source changed/i);
  await waitFor(() => expect(store.getAvailabilitySnapshot().status).toBe("unavailable"));
  expect(store.getAvailabilitySnapshot().harnesses).toEqual([]);
  unsub();
  store.dispose();
});

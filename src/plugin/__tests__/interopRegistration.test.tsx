// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { listRegisteredExtensions, unregisterExtension } from "@/stores/extensions/extensionHost";
import { createTestRuntime, installLensRuntime } from "@/runtime";
import { registerManifestPlugins, __resetPluginActivations } from "../registerManifestPlugins";
import { promoteManifest } from "../loadManifests";
import type { PluginContext } from "../context";
import { getPluginActivationSnapshot } from "../activationState";
import { createPluginInteropHandle } from "../interop";

const invokeInterop = vi.fn();
const raw = { id: "test.registration", name: "Registration", version: "1.0.0", contributes: { commands: [{ id: "activate", title: "Activate" }] }, capabilities: ["plugins:invoke"], interop: { exports: [{ contractId: "docs", majorVersion: 1, title: "Documents", operations: [{ id: "read", title: "Read", description: "Read", effect: "read", permission: { title: "Read", description: "Read" }, handler: "frontend", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] }] } };
const activate = () => listRegisteredExtensions().find(item => item.id === raw.id)!.commands[0].run({});
beforeEach(() => {
  invokeInterop.mockReset();
  installLensRuntime(createTestRuntime({ plugins: { invokeInterop } }));
});
afterEach(async () => {
  for (const item of listRegisteredExtensions()) await unregisterExtension(item.id);
  __resetPluginActivations();
  vi.clearAllMocks();
  vi.useRealTimers();
});
it("retires and aborts a held handler before plugin cleanup joins that handler", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  let handlerSignal: AbortSignal | undefined;
  let running: Promise<Record<string, never>> | undefined;
  let completed = false;
  const request = { pluginId: raw.id, contract: "docs", version: 1, operation: "read", args: {} };
  invokeInterop.mockImplementation(async (wire: string) => {
    if (wire.endsWith("bootstrap")) return { ok: true, value: { managementLease: "management", plugins: { [raw.id]: { callerLease: "caller", ownerLease: "owner" }, "test.caller": { callerLease: "consumer", ownerLease: "consumer-owner" } } } };
    if (wire.endsWith("begin")) return { ok: true, value: { invocationId: "held", handler: "frontend" } };
    if (wire.endsWith("dispatch")) return { ok: true, value: { ...request, callerPluginId: "test.caller", deadlineMs: 15000 } };
    if (wire.endsWith("complete")) completed = true;
    if (wire.endsWith("result")) return { ok: true, value: completed ? { state: "completed", value: {} } : { state: "pending", retryAfterMs: 50 } };
    return { ok: true, value: null };
  });
  const cleanup = vi.fn(async () => { await running; });
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: {
    activate(context) { void context.plugins.bind("docs", 1, "read", (_args, { signal }) => {
      handlerSignal = signal;
      running = new Promise(resolve => { release = () => resolve({}); signal.addEventListener("abort", release, { once: true }); });
      return running;
    }); }, deactivate: cleanup,
  } }) } });
  await activate();
  const callerManifest = promoteManifest("test.caller", { ...raw, id: "test.caller", interop: { dependencies: [{ pluginId: raw.id, contractId: "docs", majorVersion: 1, feature: "Read", reason: "Read", required: false, operations: ["read"] }] } }).manifest!;
  const caller = createPluginInteropHandle(callerManifest);
  const invocation = caller.api.invoke(request);
  await vi.advanceTimersByTimeAsync(0);
  expect(handlerSignal).toBeDefined();
  const unloading = unregisterExtension(raw.id);
  await vi.advanceTimersByTimeAsync(0);
  const abortedBeforeManualRelease = handlerSignal!.aborted;
  // Rescue a broken implementation immediately, rather than waiting for its 15s deadline.
  release();
  await unloading;
  await vi.advanceTimersByTimeAsync(50);
  await invocation;
  await caller.retire();
  expect(abortedBeforeManualRelease).toBe(true);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("real command registration supplies scoped ctx.plugins, activates after binding, retires on unload", async () => {
  invokeInterop.mockImplementation(async (wire: string) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  let ctx: PluginContext | undefined;
  const manifest = promoteManifest(raw.id, raw);
  if (!manifest.manifest) throw new Error(manifest.error!);
  registerManifestPlugins({ manifests: [manifest], entries: { [raw.id]: async () => ({ default: { async activate(context) { ctx = context; await context.plugins.bind("docs", 1, "read", () => ({})); } } }) } });
  expect(ctx).toBeUndefined();
  await activate();
  await waitFor(() => expect(ctx?.plugins).toBeDefined());
  await waitFor(() => expect(invokeInterop).toHaveBeenCalledWith("plugins.interop_activate", { ownerLease: "owner" }));
  expect(Object.keys(ctx!.plugins).sort()).toEqual(["bind", "invoke", "list", "reviewAccess"]);
  await unregisterExtension(raw.id);
  expect(invokeInterop).toHaveBeenCalledWith("plugins.interop_deactivate", { ownerLease: "owner" });
  await expect(ctx!.plugins.list()).rejects.toMatchObject({ code: "retired" });
});
it("unawaited duplicate binds fail real activation without an unhandled rejection", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  invokeInterop.mockImplementation(async (wire: string) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { activate(context) { void context.plugins.bind("docs", 1, "read", () => ({})); void context.plugins.bind("docs", 1, "read", () => ({})); } } }) } });
  await activate();
  await waitFor(() => expect(getPluginActivationSnapshot(raw.id).status).toBe("error"));
  expect(invokeInterop).not.toHaveBeenCalledWith("plugins.interop_activate", expect.anything());
  expect(invokeInterop).toHaveBeenCalledWith("plugins.interop_deactivate", { ownerLease: "owner", failed: true });
  log.mockRestore();
});
it("unloading a pending activation prevents its late callback from publishing ready", async () => {
  let finish!: () => void;
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { async activate(context) { await context.plugins.bind("docs", 1, "read", () => ({})); await new Promise<void>(resolve => { finish = resolve; }); } } }) } });
  const activation = activate();
  await waitFor(() => expect(finish).toBeDefined());
  await unregisterExtension(raw.id);
  finish();
  await activation;
  await Promise.resolve();
  await Promise.resolve();
  expect(getPluginActivationSnapshot(raw.id).status).toBe("idle");
  expect(invokeInterop).not.toHaveBeenCalledWith("plugins.interop_activate", expect.anything());
});
it("host retirement failure cannot skip plugin cleanup or leave its registration installed", async () => {
  const deactivate = vi.fn();
  invokeInterop.mockImplementation(async (wire: string) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { activate(context) { void context.plugins.bind("docs", 1, "read", () => ({})); }, deactivate } }) } });
  await activate();
  invokeInterop.mockResolvedValue({ ok: false, error: { code: "invalid_lease", outcomeUnknown: false } });
  await unregisterExtension(raw.id);
  expect(deactivate).toHaveBeenCalledOnce();
  expect(listRegisteredExtensions().some(item => item.id === raw.id)).toBe(false);
});
it("validates undeclared bindings without an interop manifest or host calls", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const ordinary = { id: raw.id, name: raw.name, version: raw.version, contributes: raw.contributes, capabilities: [] };
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, ordinary)], entries: { [raw.id]: async () => ({ default: { async activate(context) { await context.plugins.bind("undeclared", 1, "read", () => ({})).catch(() => undefined); } } }) } });
  await activate();
  expect(getPluginActivationSnapshot(raw.id).status).toBe("error");
  expect(invokeInterop).not.toHaveBeenCalled();
  log.mockRestore();
});
it("cleans up exactly once when unloading while host activation acknowledgement is pending", async () => {
  let acknowledge!: () => void;
  const cleanup = vi.fn();
  invokeInterop.mockImplementation(async (wire: string) => {
    if (wire === "plugins.interop_activate") return new Promise(resolve => { acknowledge = () => resolve({ ok: true, value: null }); });
    return { ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null };
  });
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { activate(context) { void context.plugins.bind("docs", 1, "read", () => ({})); }, deactivate: cleanup } }) } });
  const activation = activate();
  await waitFor(() => expect(acknowledge).toBeDefined());
  const unload = unregisterExtension(raw.id);
  acknowledge();
  await Promise.all([activation, unload]);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(getPluginActivationSnapshot(raw.id).status).toBe("idle");
});
it("cleans up a late-settling module after unload without publishing ready", async () => {
  let finish!: () => void;
  const cleanup = vi.fn();
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { async activate(context) { await context.plugins.bind("docs", 1, "read", () => ({})); await new Promise<void>(resolve => { finish = resolve; }); }, deactivate: cleanup } }) } });
  const activation = activate();
  await waitFor(() => expect(finish).toBeDefined());
  await unregisterExtension(raw.id);
  expect(cleanup).not.toHaveBeenCalled();
  finish();
  await activation;
  expect(cleanup).toHaveBeenCalledOnce();
  expect(getPluginActivationSnapshot(raw.id).status).toBe("idle");
});
it("marks actual frontend activation failures failed in the host and cleans up once", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  let context!: PluginContext;
  let cleanupAccessError: unknown;
  const cleanup = vi.fn(async () => { await context.plugins.list().catch(error => { cleanupAccessError = error; }); });
  invokeInterop.mockImplementation(async (wire: string) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { activate(ctx) { context = ctx; throw new Error("activation failed"); }, deactivate: cleanup } }) } });
  await activate();
  expect(invokeInterop).toHaveBeenCalledWith("plugins.interop_deactivate", { ownerLease: "owner", failed: true });
  expect(cleanup).toHaveBeenCalledOnce();
  expect(cleanupAccessError).toMatchObject({ code: "retired" });
  await unregisterExtension(raw.id);
  expect(cleanup).toHaveBeenCalledOnce();
  log.mockRestore();
});
it("a late old module cleans up without retiring or clearing its ready replacement", async () => {
  let finishOld!: () => void;
  const oldCleanup = vi.fn();
  const newCleanup = vi.fn();
  invokeInterop.mockImplementation(async (wire: string) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { async activate(context) { await context.plugins.bind("docs", 1, "read", () => ({})); await new Promise<void>(resolve => { finishOld = resolve; }); }, deactivate: oldCleanup } }) } });
  const oldActivation = activate();
  await waitFor(() => expect(finishOld).toBeDefined());
  await unregisterExtension(raw.id);
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { activate(context) { void context.plugins.bind("docs", 1, "read", () => ({})); }, deactivate: newCleanup } }) } });
  await activate();
  invokeInterop.mockClear();
  finishOld();
  await oldActivation;
  expect(oldCleanup).toHaveBeenCalledOnce();
  expect(newCleanup).not.toHaveBeenCalled();
  expect(getPluginActivationSnapshot(raw.id).status).toBe("ready");
  expect(invokeInterop).not.toHaveBeenCalled();
});

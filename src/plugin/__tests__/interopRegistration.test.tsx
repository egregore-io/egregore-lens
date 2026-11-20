// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { listRegisteredExtensions, unregisterExtension } from "@/stores/extensions/extensionHost";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { registerManifestPlugins, __resetPluginActivations } from "../registerManifestPlugins";
import { promoteManifest } from "../loadManifests";
import type { PluginContext } from "../context";
import { getPluginActivationSnapshot } from "../activationState";
vi.mock("@/runtime/transports/nativeBackend", () => ({ invokeBackend: vi.fn(), hasBackendBridge: () => false }));
const raw = { id: "test.registration", name: "Registration", version: "1.0.0", contributes: { commands: [{ id: "activate", title: "Activate" }] }, capabilities: ["plugins:invoke"], interop: { exports: [{ contractId: "docs", majorVersion: 1, title: "Documents", operations: [{ id: "read", title: "Read", description: "Read", effect: "read", permission: { title: "Read", description: "Read" }, handler: "frontend", inputSchema: { type: "object" }, outputSchema: { type: "object" } }] }] } };
const activate = () => listRegisteredExtensions().find(item => item.id === raw.id)!.commands[0].run({});
afterEach(async () => {
  for (const item of listRegisteredExtensions()) await unregisterExtension(item.id);
  __resetPluginActivations();
  vi.clearAllMocks();
});
it("real command registration supplies scoped ctx.plugins, activates after binding, retires on unload", async () => {
  vi.mocked(invokeBackend).mockImplementation(async (wire) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  let ctx: PluginContext | undefined;
  const manifest = promoteManifest(raw.id, raw);
  if (!manifest.manifest) throw new Error(manifest.error!);
  registerManifestPlugins({ manifests: [manifest], entries: { [raw.id]: async () => ({ default: { async activate(context) { ctx = context; await context.plugins.bind("docs", 1, "read", () => ({})); } } }) } });
  expect(ctx).toBeUndefined();
  await activate();
  await waitFor(() => expect(ctx?.plugins).toBeDefined());
  await waitFor(() => expect(invokeBackend).toHaveBeenCalledWith("plugins.interop_activate", { ownerLease: "owner" }));
  expect(Object.keys(ctx!.plugins).sort()).toEqual(["bind", "invoke", "list"]);
  await unregisterExtension(raw.id);
  expect(invokeBackend).toHaveBeenCalledWith("plugins.interop_deactivate", { ownerLease: "owner" });
  await expect(ctx!.plugins.list()).rejects.toMatchObject({ code: "retired" });
});
it("unawaited duplicate binds fail real activation without an unhandled rejection", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.mocked(invokeBackend).mockImplementation(async (wire) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { activate(context) { void context.plugins.bind("docs", 1, "read", () => ({})); void context.plugins.bind("docs", 1, "read", () => ({})); } } }) } });
  await activate();
  await waitFor(() => expect(getPluginActivationSnapshot(raw.id).status).toBe("error"));
  expect(invokeBackend).not.toHaveBeenCalledWith("plugins.interop_activate", expect.anything());
  expect(invokeBackend).toHaveBeenCalledWith("plugins.interop_deactivate", { ownerLease: "owner" });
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
  expect(invokeBackend).not.toHaveBeenCalledWith("plugins.interop_activate", expect.anything());
});
it("host retirement failure cannot skip plugin cleanup or leave its registration installed", async () => {
  const deactivate = vi.fn();
  vi.mocked(invokeBackend).mockImplementation(async (wire) => ({ ok: true, value: wire.endsWith("bootstrap") ? { managementLease: "management", plugins: { "test.registration": { callerLease: "caller", ownerLease: "owner" } } } : null }));
  registerManifestPlugins({ manifests: [promoteManifest(raw.id, raw)], entries: { [raw.id]: async () => ({ default: { activate(context) { void context.plugins.bind("docs", 1, "read", () => ({})); }, deactivate } }) } });
  await activate();
  vi.mocked(invokeBackend).mockResolvedValue({ ok: false, error: { code: "invalid_lease", outcomeUnknown: false } });
  await unregisterExtension(raw.id);
  expect(deactivate).toHaveBeenCalledOnce();
  expect(listRegisteredExtensions().some(item => item.id === raw.id)).toBe(false);
});

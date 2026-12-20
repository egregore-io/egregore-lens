import { afterEach, describe, expect, it, vi } from "vitest";
import { createPluginInteropRuntime } from "../interop";
import * as publicPlugin from "@lens/plugin";
import type { PluginInteropErrorCode, PluginInteropAPI } from "@lens/plugin";
import type { PluginManifest } from "../manifest";

const operation = { id: "read", title: "Read", description: "Read a document", effect: "read", permission: { title: "Read", description: "Read documents" }, inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: "frontend" } as const;
const manifest = (id: string, provider = false) => ({ id, name: id, version: "1", contributes: {}, capabilities: ["plugins:invoke", "plugins:discover"], interop: provider ? { exports: [{ contractId: "docs", majorVersion: 1, title: "Documents", operations: [operation] }] } : { dependencies: [{ pluginId: "test.provider", contractId: "docs", majorVersion: 1, feature: "Read", reason: "Show documents", required: false, operations: ["read"] }] } }) as PluginManifest;
const request = { pluginId: "test.provider", contract: "docs", version: 1, operation: "read", args: {} };
function fixture() {
  let completed: unknown;
  const transport = vi.fn(async (command: string, args: Record<string, any>): Promise<any> => {
    const verb = command.replace("plugins.interop_", "");
    const values: Record<string, unknown> = {
      bootstrap: { managementLease: "management", plugins: { "test.caller": { callerLease: "caller", ownerLease: "caller-owner" }, "test.provider": { callerLease: "provider-caller", ownerLease: "owner" } } },
      begin: { invocationId: "invocation", handler: "frontend" },
      dispatch: { ...request, callerPluginId: "test.caller", deadlineMs: 15000 },
      status: { cancelled: false }, list: { items: [], nextCursor: null },
      catalog: { items: [manifest("test.caller"), manifest("test.provider", true)].map(item => ({ pluginId: item.id, status: "active", exports: item.interop?.exports ?? [], dependencies: item.interop?.dependencies ?? [] })), nextCursor: null },
    };
    if (verb === "complete") completed = args.value;
    if (verb === "result") return { ok: true, value: completed === undefined ? { state: "pending", retryAfterMs: 50 } : { state: "completed", value: completed } };
    return { ok: true, value: values[verb] ?? null };
  });
  const runtime = createPluginInteropRuntime(transport);
  return { runtime, transport, caller: runtime.create(manifest("test.caller")), provider: runtime.create(manifest("test.provider", true)) };
}
afterEach(() => vi.useRealTimers());
describe("plugin interop kernel adapter", () => {
  it.each(["bootstrap", "bind_frontend", "activate"])("recovers an interrupted %s without replaying prior stages", async stage => {
    vi.useFakeTimers();
    const { caller, transport } = fixture();
    const original = transport.getMockImplementation()!;
    let fail = true;
    const target = "plugins.interop_" + stage;
    transport.mockImplementation((wire, args) => {
      if (fail && wire === target) { fail = false; return Promise.reject(new Error("offline")); }
      return original(wire, args);
    });
    const pending = caller.activate();
    await vi.advanceTimersByTimeAsync(250);
    await pending;
    expect(transport.mock.calls.map(([wire]) => wire)).toEqual(
      ["plugins.interop_bootstrap", "plugins.interop_bind_frontend", "plugins.interop_activate"]
        .flatMap(wire => wire === target ? [wire, wire] : [wire]));
  });
  it("retiring a handle cancels a delayed activation", async () => {
    vi.useFakeTimers();
    const { caller, transport } = fixture();
    transport.mockRejectedValueOnce(new Error("offline"));
    const pending = expect(caller.activate()).rejects.toMatchObject({ code: "retired" });
    await vi.advanceTimersByTimeAsync(0);
    await caller.retire();
    await pending;
    expect(transport.mock.calls.some(([wire]) => wire.endsWith("_activate"))).toBe(false);
  });
  it("does not retry broker denial", async () => {
    const { caller, transport } = fixture();
    transport.mockResolvedValueOnce({ ok: false, error: { code: "denied", outcomeUnknown: false } });
    await expect(caller.activate()).rejects.toMatchObject({ code: "denied" });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("routes only admitted calls through captured caller/owner leases and settles once", async () => {
    const { caller, provider, transport } = fixture();
    const handler = vi.fn((_args, context) => ({ caller: context.callerPluginId }));
    await provider.api.bind("docs", 1, "read", handler);
    await Promise.all([caller.activate(), provider.activate()]);
    expect(Object.keys(caller.api).sort()).toEqual(["bind", "invoke", "list", "reviewAccess"]);
    await expect(caller.api.invoke(request)).resolves.toEqual({ caller: "test.caller" });
    expect(transport.mock.calls.filter(([wire]) => wire.endsWith("bootstrap"))).toHaveLength(1);
    expect(transport).toHaveBeenCalledWith("plugins.interop_begin", { callerLease: "caller", request });
    expect(transport).toHaveBeenCalledWith("plugins.interop_dispatch", { ownerLease: "owner", invocationId: "invocation" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls.filter(([wire]) => wire.endsWith("complete"))).toHaveLength(1);
  });
  it("never dispatches a denied call", async () => {
    const { caller, provider, transport } = fixture();
    const handler = vi.fn();
    await provider.api.bind("docs", 1, "read", handler);
    await provider.activate();
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => wire.endsWith("begin") ? Promise.resolve({ ok: false, error: { code: "denied", outcomeUnknown: false } }) : original(wire, args));
    await expect(caller.api.invoke(request)).rejects.toMatchObject({ code: "denied", outcomeUnknown: false });
    expect(handler).not.toHaveBeenCalled();
  });
  it("requires the exact frontend binding set", async () => {
    const { provider, transport } = fixture();
    await expect(provider.activate()).rejects.toThrow(/binding/i);
    expect(transport.mock.calls.some(([wire]) => wire.endsWith("activate"))).toBe(false);
  });
  it("rejects undeclared and duplicate bindings", async () => {
    const { provider } = fixture();
    await expect(provider.api.bind("docs", 1, "write", () => null)).rejects.toThrow(/binding/i);
    await provider.api.bind("docs", 1, "read", () => null);
    await expect(provider.api.bind("docs", 1, "read", () => null)).rejects.toThrow(/binding/i);
  });
  it.each([NaN, Infinity, -0, Number.MAX_SAFE_INTEGER + 1, { constructor: "bad" }, new Date(), { x: "x".repeat(65536) }].map(args => ({ args })))("rejects nonportable input before sending: $args", async ({ args }) => {
    const { caller, transport } = fixture();
    await expect(caller.api.invoke({ ...request, args: args as any })).rejects.toMatchObject({ code: "invalid_input" });
    expect(transport).not.toHaveBeenCalled();
  });
  it("does not send an already-aborted call", async () => {
    const { caller, transport } = fixture();
    await expect(caller.api.invoke(request, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "cancelled", outcomeUnknown: false });
    expect(transport).not.toHaveBeenCalled();
  });
  it("retired contexts cannot call or reactivate", async () => {
    const { caller, transport } = fixture();
    await caller.activate();
    await caller.retire();
    transport.mockClear();
    await expect(caller.api.invoke(request)).rejects.toMatchObject({ code: "retired" });
    await expect(caller.activate()).rejects.toMatchObject({ code: "retired" });
    expect(transport).not.toHaveBeenCalled();
  });
  it("cancels the owned invocation if abort arrives while begin is pending", async () => {
    const { caller, transport } = fixture();
    let resolveBegin!: (value: unknown) => void;
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => wire.endsWith("begin") ? new Promise(resolve => { resolveBegin = resolve; }) : original(wire, args));
    const controller = new AbortController();
    const invocation = caller.api.invoke(request, { signal: controller.signal });
    const rejected = expect(invocation).rejects.toMatchObject({ code: "cancelled", outcomeUnknown: true });
    await vi.waitFor(() => expect(resolveBegin).toBeDefined());
    controller.abort();
    resolveBegin({ ok: true, value: { invocationId: "late", handler: "backend" } });
    await rejected;
    expect(transport).toHaveBeenCalledWith("plugins.interop_cancel", { callerLease: "caller", invocationId: "late" });
    expect(transport.mock.calls.at(-1)).toEqual(["plugins.interop_result", { callerLease: "caller", invocationId: "late" }]);
    expect(transport.mock.calls.some(([wire]) => wire.endsWith("dispatch"))).toBe(false);
  });
  it("signals revocation without reporting completion until the handler actually settles", async () => {
    vi.useFakeTimers();
    const { caller, provider, transport } = fixture();
    let settle!: (value: any) => void;
    let signal!: AbortSignal;
    await provider.api.bind("docs", 1, "read", (_args, context) => { signal = context.signal; return new Promise(resolve => { settle = resolve; }); });
    await provider.activate();
    let revoked = false;
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => revoked && wire.endsWith("status") ? Promise.resolve({ ok: true, value: { cancelled: true } }) : revoked && wire.endsWith("result") ? Promise.resolve({ ok: false, error: { code: "revoked", outcomeUnknown: true } }) : original(wire, args));
    const invocation = caller.api.invoke(request);
    const rejected = expect(invocation).rejects.toMatchObject({ code: "revoked", outcomeUnknown: true });
    await vi.advanceTimersByTimeAsync(1);
    revoked = true;
    await vi.advanceTimersByTimeAsync(60);
    await rejected;
    expect(signal.aborted).toBe(true);
    expect(transport.mock.calls.some(([wire]) => wire.endsWith("complete"))).toBe(false);
    settle({ done: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledWith("plugins.interop_complete", { ownerLease: "owner", invocationId: "invocation", value: { done: true } });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("reports actual handler rejection as failed completion and stops owner timers", async () => {
    vi.useFakeTimers();
    const { caller, provider, transport } = fixture();
    await provider.api.bind("docs", 1, "read", async () => { throw new Error("private failure"); });
    await provider.activate();
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => wire.endsWith("result") ? Promise.resolve({ ok: false, error: { code: "handler_failed", outcomeUnknown: true } }) : original(wire, args));
    await expect(caller.api.invoke(request)).rejects.toMatchObject({ code: "handler_failed" });
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledWith("plugins.interop_complete", { ownerLease: "owner", invocationId: "invocation", failed: true });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("an in-flight host activation cannot revive a retired owner", async () => {
    const { provider, transport } = fixture();
    await provider.api.bind("docs", 1, "read", () => ({}));
    let finish!: () => void;
    let hostActive = false;
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => {
      if (wire === "plugins.interop_deactivate") hostActive = false;
      return wire === "plugins.interop_activate" ? new Promise(resolve => { finish = () => { hostActive = true; resolve({ ok: true, value: null }); }; }) : original(wire, args);
    });
    const activation = provider.activate();
    const rejected = expect(activation).rejects.toMatchObject({ code: "retired" });
    await vi.waitFor(() => expect(finish).toBeDefined());
    const retirement = provider.retire();
    await Promise.resolve();
    await Promise.resolve();
    finish();
    await Promise.all([rejected, retirement]);
    expect(transport.mock.calls.at(-1)?.[0]).toBe("plugins.interop_deactivate");
    expect(hostActive).toBe(false);
  });
  it("retains binding errors even when plugin code catches the rejected bind", async () => {
    const { provider } = fixture();
    await provider.api.bind("docs", 1, "read", () => ({}));
    await provider.api.bind("docs", 1, "read", () => ({})).catch(() => undefined);
    await expect(provider.activate()).rejects.toThrow(/binding/i);
  });
  it("refreshes bootstrap for replacement handles without changing old captured leases", async () => {
    const { caller, runtime, transport } = fixture();
    await caller.activate();
    await caller.retire();
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => wire.endsWith("bootstrap") ? Promise.resolve({ ok: true, value: { managementLease: "management-new", plugins: { "test.caller": { callerLease: "caller-new", ownerLease: "owner-new" } } } }) : original(wire, args));
    const replacement = runtime.create(manifest("test.caller"));
    await replacement.activate();
    await replacement.api.list();
    expect(transport).toHaveBeenCalledWith("plugins.interop_list", { callerLease: "caller-new" });
    await expect(caller.api.list()).rejects.toMatchObject({ code: "retired" });
  });
  it("rejects sparse arrays disguised with custom keys before serialization", async () => {
    const { caller, transport } = fixture();
    const args = new Array(1);
    Object.defineProperty(args, "extra", { value: "lost", enumerable: true });
    await expect(caller.api.invoke({ ...request, args })).rejects.toMatchObject({ code: "invalid_input" });
    expect(transport).not.toHaveBeenCalled();
  });
  it("keeps outcome unknown when abort races an already-consumed result", async () => {
    const { caller, transport } = fixture();
    const controller = new AbortController();
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => {
      if (wire.endsWith("begin")) return Promise.resolve({ ok: true, value: { invocationId: "invocation", handler: "backend" } });
      if (wire.endsWith("result")) { controller.abort(); return Promise.resolve({ ok: true, value: { state: "completed", value: {} } }); }
      if (wire.endsWith("cancel")) return Promise.resolve({ ok: false, error: { code: "unknown_invocation", outcomeUnknown: false } });
      return original(wire, args);
    });
    await expect(caller.api.invoke(request, { signal: controller.signal })).rejects.toMatchObject({ code: "cancelled", outcomeUnknown: true });
    expect(transport.mock.calls.filter(([wire]) => wire.endsWith("cancel"))).toHaveLength(1);
  });
  it("rejects array subclasses with inherited lossy serializers", async () => {
    class LossyArray extends Array<string> { constructor() { super(); this.push("original"); } toJSON() { return ["changed"]; } }
    const { caller, transport } = fixture();
    await expect(caller.api.invoke({ ...request, args: new LossyArray() })).rejects.toMatchObject({ code: "invalid_input" });
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(["begin", "result"])("sanitizes a lost %s reply after an effect without retrying", async (lostReply) => {
    const { caller, transport } = fixture();
    const original = transport.getMockImplementation()!;
    let effects = 0;
    transport.mockImplementation((wire, args) => {
      if (wire.endsWith("begin")) {
        effects++;
        if (lostReply === "begin") return Promise.reject(new Error("private-token: secret"));
        return Promise.resolve({ ok: true, value: { invocationId: "admitted", handler: "backend" } });
      }
      if (wire.endsWith("result")) return Promise.reject(new Error("private-token: secret"));
      return original(wire, args);
    });
    const error = await caller.api.invoke(request).catch(error => error);
    expect(error).toBeInstanceOf(publicPlugin.PluginInteropError);
    expect(error).toMatchObject({ code: "transport_failed", outcomeUnknown: true });
    expect(String(error)).not.toContain("private-token");
    expect(effects).toBe(1);
    expect(transport.mock.calls.filter(([wire]) => wire.endsWith(lostReply))).toHaveLength(1);
    expect(transport.mock.calls.some(([wire]) => wire.endsWith("cancel"))).toBe(false);
  });
  it.each([undefined, {}, { ok: false }, { ok: false, error: { code: "denied" } }, { ok: true }].map(reply => ({ reply })))("treats a malformed admission reply as uncertain: $reply", async ({ reply }) => {
    const { caller, transport } = fixture();
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => wire.endsWith("begin") ? Promise.resolve(reply) : original(wire, args));
    await expect(caller.api.invoke(request)).rejects.toMatchObject({ code: "transport_failed", outcomeUnknown: true });
  });
  it("sanitizes bootstrap failure without claiming an operation was sent", async () => {
    const { caller, transport } = fixture();
    transport.mockRejectedValue(new Error("private-token: secret"));
    const error = await caller.api.invoke(request).catch(error => error);
    expect(error).toMatchObject({ code: "transport_failed", outcomeUnknown: false });
    expect(String(error)).not.toContain("private-token");
    expect(transport.mock.calls.map(([wire]) => wire)).toEqual(["plugins.interop_bootstrap"]);
  });
  it.each([undefined, { ok: false, error: { code: "denied" } }, { ok: true }, { ok: true, value: null }, { ok: true, value: { state: "completed" } }, { ok: true, value: { state: "pending" } }].map(reply => ({ reply })))("treats malformed result replies as uncertain without polling again: $reply", async ({ reply }) => {
    const { caller, transport } = fixture();
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => {
      if (wire.endsWith("begin")) return Promise.resolve({ ok: true, value: { invocationId: "admitted", handler: "backend" } });
      return wire.endsWith("result") ? Promise.resolve(reply) : original(wire, args);
    });
    await expect(caller.api.invoke(request)).rejects.toMatchObject({ code: "transport_failed", outcomeUnknown: true });
    expect(transport.mock.calls.filter(([wire]) => wire.endsWith("result"))).toHaveLength(1);
  });
});

describe("public plugin access review", () => {
  it("exports the shared error without the private broker, retaining future codes and uncertainty", async () => {
    const code: PluginInteropErrorCode = "denied";
    expect(new publicPlugin.PluginInteropError(code)).toMatchObject({ code, outcomeUnknown: false });
    expect(publicPlugin).not.toHaveProperty("createPluginInteropRuntime");
    expect(publicPlugin).not.toHaveProperty("getPluginInteropManagement");
    const { caller, transport } = fixture();
    transport.mockResolvedValueOnce({ ok: false, error: { code: "future_host_error", outcomeUnknown: true } });
    const error = await caller.api.list().catch(error => error);
    expect(error).toBeInstanceOf(publicPlugin.PluginInteropError);
    expect(error).toMatchObject({ code: "future_host_error", outcomeUnknown: true });
  });

  it("opens only the captured caller pair and performs no decision or invocation", async () => {
    const { caller, runtime, transport } = fixture();
    const navigate = vi.fn();
    runtime.bindReviewAccessNavigation(navigate);
    const api: PluginInteropAPI = caller.api;
    await api.reviewAccess({ pluginId: "test.provider", callerPluginId: "spoof.caller" } as { pluginId: string });
    expect(navigate).toHaveBeenCalledWith({ consumerId: "test.caller", providerId: "test.provider" });
    expect(transport.mock.calls.map(([wire]) => wire)).toEqual(["plugins.interop_bootstrap", "plugins.interop_catalog"]);
  });

  it.each(["", "not an id", "test.undeclared"])("refuses invalid or undeclared target %s", async pluginId => {
    const { caller, runtime } = fixture();
    const navigate = vi.fn();
    runtime.bindReviewAccessNavigation(navigate);
    await expect(caller.api.reviewAccess({ pluginId })).rejects.toMatchObject({ code: pluginId === "test.undeclared" ? "undeclared" : "invalid_request" });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("requires invoke capability and refuses retired callers", async () => {
    const { runtime, caller } = fixture();
    const navigate = vi.fn();
    runtime.bindReviewAccessNavigation(navigate);
    const noCapability = runtime.create({ ...manifest("test.other"), capabilities: [] });
    await expect(noCapability.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "missing_capability" });
    await caller.retire();
    await expect(caller.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "retired" });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("allows a declared fixed missing provider without discovery approval", async () => {
    const { runtime } = fixture();
    const callerManifest: PluginManifest = { ...manifest("test.caller"), capabilities: ["plugins:invoke"] };
    callerManifest.interop!.dependencies![0] = { ...callerManifest.interop!.dependencies![0], pluginId: "test.missing", provider: undefined };
    const caller = runtime.create(callerManifest);
    const navigate = vi.fn();
    runtime.bindReviewAccessNavigation(navigate);
    await caller.api.reviewAccess({ pluginId: "test.missing" });
    expect(navigate).toHaveBeenCalledWith({ consumerId: "test.caller", providerId: "test.missing" });
  });

  it("matches selectable providers against installed export version and operation metadata", async () => {
    const { runtime, transport } = fixture();
    const callerManifest: PluginManifest = { ...manifest("test.caller"), capabilities: ["plugins:invoke"] };
    callerManifest.interop!.dependencies![0] = { ...callerManifest.interop!.dependencies![0], pluginId: undefined, provider: "select" };
    const caller = runtime.create(callerManifest);
    const navigate = vi.fn();
    runtime.bindReviewAccessNavigation(navigate);
    await caller.api.reviewAccess({ pluginId: "test.provider" });
    expect(navigate).toHaveBeenCalledOnce();
    navigate.mockClear();
    await expect(caller.api.reviewAccess({ pluginId: "test.missing" })).rejects.toMatchObject({ code: "undeclared" });
    const original = transport.getMockImplementation()!;
    for (const exports of [[], [{ contractId: "docs", majorVersion: 2, operations: [operation] }], [{ contractId: "docs", majorVersion: 1, operations: [] }]]) {
      transport.mockImplementation((wire, args) => wire.endsWith("catalog") ? Promise.resolve({ ok: true, value: { items: [{ pluginId: "test.caller", status: "active" }, { pluginId: "test.provider", status: "active", exports }], nextCursor: null } }) : original(wire, args));
      await expect(caller.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "undeclared" });
    }
    expect(navigate).not.toHaveBeenCalled();
    expect(transport.mock.calls.some(([wire]) => wire.endsWith("list"))).toBe(false);
  });

  it("fences retirement during metadata lookup and rejects retired host identity", async () => {
    const { runtime, caller, transport } = fixture();
    const navigate = vi.fn();
    runtime.bindReviewAccessNavigation(navigate);
    let resolve!: (value: unknown) => void;
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => wire.endsWith("catalog") ? new Promise(done => { resolve = done; }) : original(wire, args));
    const pending = caller.api.reviewAccess({ pluginId: "test.provider" });
    const rejection = expect(pending).rejects.toMatchObject({ code: "retired" });
    await vi.waitFor(() => expect(resolve).toBeDefined());
    await caller.retire();
    resolve({ ok: true, value: { items: [{ pluginId: "test.caller", status: "active" }], nextCursor: null } });
    await rejection;
    const replacement = runtime.create(manifest("test.caller"));
    transport.mockImplementation((wire, args) => wire.endsWith("catalog") ? Promise.resolve({ ok: true, value: { items: [{ pluginId: "test.caller", status: "retired" }], nextCursor: null } }) : original(wire, args));
    await expect(replacement.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "retired" });
    expect(navigate).not.toHaveBeenCalled();
  });

  it("does not navigate after bridge teardown or reuse an in-flight request in a replacement shell", async () => {
    const { runtime, caller, transport } = fixture();
    const first = vi.fn();
    const second = vi.fn();
    const unbind = runtime.bindReviewAccessNavigation(first);
    let resolve!: (value: unknown) => void;
    const original = transport.getMockImplementation()!;
    transport.mockImplementation((wire, args) => wire.endsWith("catalog") ? new Promise(done => { resolve = done; }) : original(wire, args));
    const pending = caller.api.reviewAccess({ pluginId: "test.provider" });
    const rejection = expect(pending).rejects.toMatchObject({ code: "unavailable" });
    await vi.waitFor(() => expect(resolve).toBeDefined());
    unbind();
    const unbindSecond = runtime.bindReviewAccessNavigation(second);
    resolve({ ok: true, value: { items: [{ pluginId: "test.caller", status: "active" }], nextCursor: null } });
    await rejection;
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    transport.mockImplementation(original);
    unbind(); // old cleanup must not remove the new shell
    await caller.api.reviewAccess({ pluginId: "test.provider" });
    expect(second).toHaveBeenCalledOnce();
    unbindSecond();
    await expect(caller.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "unavailable" });
  });
});

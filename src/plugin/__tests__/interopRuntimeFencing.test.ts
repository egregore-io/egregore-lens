import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, type LensRuntimeContract, type PluginInteropWireCommandId } from "@/runtime";
import { createPluginInteropRuntime, PluginInteropError } from "../interop";
import type { PluginManifest } from "../manifest";

const readOperation = {
  id: "read",
  title: "Read",
  description: "Read a document",
  effect: "read",
  permission: { title: "Read", description: "Read documents" },
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
  handler: "frontend",
} as const;

const callerManifest = {
  id: "test.caller",
  name: "Caller",
  version: "1.0.0",
  contributes: {},
  capabilities: ["plugins:invoke", "plugins:discover"],
  interop: {
    dependencies: [{
      pluginId: "test.provider",
      contractId: "docs",
      majorVersion: 1,
      feature: "Read",
      reason: "Read documents",
      required: false,
      operations: ["read"],
    }],
  },
} as PluginManifest;

const providerManifest = {
  id: "test.provider",
  name: "Provider",
  version: "1.0.0",
  contributes: {},
  capabilities: ["plugins:invoke", "plugins:discover"],
  interop: {
    exports: [{
      contractId: "docs",
      majorVersion: 1,
      title: "Documents",
      operations: [readOperation],
    }],
  },
} as PluginManifest;

const request = {
  pluginId: "test.provider",
  contract: "docs",
  version: 1,
  operation: "read",
  args: {},
};

interface RecordedCall {
  wire: PluginInteropWireCommandId;
  args: Record<string, unknown>;
}

interface StrictInteropHost {
  runtime: LensRuntimeContract;
  calls: RecordedCall[];
  invokeInterop: ReturnType<typeof vi.fn>;
  currentLeases(): { management: string; caller: string; callerOwner: string; providerCaller: string; providerOwner: string } | null;
  setPendingHandler(mode: "frontend" | "backend"): void;
  holdNext(wire: PluginInteropWireCommandId): Promise<(reply: unknown) => void>;
  completeInvocation(value: unknown): void;
}

function createStrictHost(label: string): StrictInteropHost {
  let generation = 0;
  let activeLeases: {
    management: string;
    caller: string;
    callerOwner: string;
    providerCaller: string;
    providerOwner: string;
  } | null = null;
  let completedValue: unknown = undefined;
  let hasCompleted = false;
  let beginHandler: "frontend" | "backend" = "frontend";
  const calls: RecordedCall[] = [];
  const held = new Map<PluginInteropWireCommandId, (resolveReply: (reply: unknown) => void) => void>();

  const catalogItems = [callerManifest, providerManifest].map(item => ({
    pluginId: item.id,
    name: item.name,
    version: item.version,
    installationId: `${label}-${item.id}`,
    status: "active",
    exports: item.interop?.exports ?? [],
    dependencies: item.interop?.dependencies ?? [],
    discoveryDecision: "allow",
  }));

  const invokeInterop = vi.fn(async (wire: PluginInteropWireCommandId, args: Record<string, unknown>) => {
    calls.push({ wire, args });
    const verb = wire.replace("plugins.interop_", "");

    if (held.has(wire)) {
      const notify = held.get(wire)!;
      held.delete(wire);
      return await new Promise(resolve => {
        notify(resolve);
      });
    }

    if (verb === "bootstrap") {
      generation += 1;
      activeLeases = {
        management: `mgmt-${label}-${generation}`,
        caller: `caller-${label}-${generation}`,
        callerOwner: `caller-owner-${label}-${generation}`,
        providerCaller: `provider-caller-${label}-${generation}`,
        providerOwner: `provider-owner-${label}-${generation}`,
      };
      return {
        ok: true,
        value: {
          managementLease: activeLeases.management,
          plugins: {
            "test.caller": { callerLease: activeLeases.caller, ownerLease: activeLeases.callerOwner },
            "test.provider": { callerLease: activeLeases.providerCaller, ownerLease: activeLeases.providerOwner },
          },
        },
      };
    }

    if (!activeLeases) {
      return { ok: false, error: { code: "invalid_lease", outcomeUnknown: false } };
    }

    if (verb === "catalog" || verb === "decisions" || verb === "set_decision" || verb === "set_discovery") {
      if (args.managementLease !== activeLeases.management) {
        return { ok: false, error: { code: "invalid_lease", outcomeUnknown: false } };
      }
      if (verb === "catalog") return { ok: true, value: { items: catalogItems, nextCursor: null } };
      if (verb === "decisions") return { ok: true, value: { items: [], nextCursor: null } };
      return { ok: true, value: null };
    }

    if (verb === "list" || verb === "begin" || verb === "result" || verb === "cancel") {
      if (args.callerLease !== activeLeases.caller && args.callerLease !== activeLeases.providerCaller) {
        return { ok: false, error: { code: "invalid_lease", outcomeUnknown: false } };
      }
      if (verb === "list") return { ok: true, value: { items: catalogItems, nextCursor: null } };
      if (verb === "begin") {
        hasCompleted = false;
        completedValue = undefined;
        return { ok: true, value: { invocationId: `inv-${label}-${generation}`, handler: beginHandler } };
      }
      if (verb === "result") {
        return {
          ok: true,
          value: hasCompleted
            ? { state: "completed", value: completedValue }
            : { state: "pending", retryAfterMs: 50 },
        };
      }
      return { ok: true, value: null };
    }

    if (verb === "bind_frontend" || verb === "activate" || verb === "deactivate" || verb === "dispatch" || verb === "status" || verb === "complete") {
      if (args.ownerLease !== activeLeases.callerOwner && args.ownerLease !== activeLeases.providerOwner) {
        return { ok: false, error: { code: "invalid_lease", outcomeUnknown: false } };
      }
      if (verb === "dispatch") {
        return { ok: true, value: { ...request, callerPluginId: "test.caller", deadlineMs: 15000 } };
      }
      if (verb === "status") {
        return { ok: true, value: { cancelled: false } };
      }
      if (verb === "complete") {
        hasCompleted = true;
        completedValue = args.value;
        return { ok: true, value: null };
      }
      return { ok: true, value: null };
    }

    return { ok: true, value: null };
  });

  const runtime = createTestRuntime({ plugins: { invokeInterop } });
  return {
    runtime,
    calls,
    invokeInterop,
    currentLeases: () => activeLeases,
    setPendingHandler: (mode) => { beginHandler = mode; },
    holdNext: (wire) => new Promise(resolve => { held.set(wire, resolve); }),
    completeInvocation: (value) => { hasCompleted = true; completedValue = value; },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("plugin interop runtime visit fencing", () => {
  it("Control 1: re-bootstraps management cleanly on A -> B replacement and never sends A leases to B", async () => {
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    const interop = createPluginInteropRuntime();

    installLensRuntime(hostA.runtime);
    const catalogA = await interop.management.catalog();
    expect(catalogA.items.map(i => i.installationId)).toEqual(["A-test.caller", "A-test.provider"]);
    expect(hostA.calls.map(c => c.wire)).toEqual(["plugins.interop_bootstrap", "plugins.interop_catalog"]);
    expect(hostA.calls[1]?.args).toEqual({ managementLease: "mgmt-A-1" });

    installLensRuntime(hostB.runtime);
    const catalogB = await interop.management.catalog();
    expect(catalogB.items.map(i => i.installationId)).toEqual(["B-test.caller", "B-test.provider"]);
    await interop.management.decisions("test.caller", "test.provider");
    await interop.management.decide({
      callerPluginId: "test.caller",
      pluginId: "test.provider",
      contract: "docs",
      version: 1,
      operations: ["read"],
      decision: "allow",
    });
    await interop.management.decideDiscovery("test.caller", "allow");

    // Host B was bootstrapped once and never received A's lease.
    expect(hostB.calls.filter(c => c.wire === "plugins.interop_bootstrap")).toHaveLength(1);
    expect(hostB.calls.some(c => c.args.managementLease === "mgmt-A-1")).toBe(false);
    expect(hostB.calls.filter(c => c.wire !== "plugins.interop_bootstrap").every(c => c.args.managementLease === "mgmt-B-1")).toBe(true);
  });

  it("Control 1b: fences multi-operation management.decide if runtime changes mid-batch", async () => {
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    const interop = createPluginInteropRuntime();

    installLensRuntime(hostA.runtime);
    const releaseSetDecision = hostA.holdNext("plugins.interop_set_decision");
    const decidePromise = interop.management.decide({
      callerPluginId: "test.caller",
      pluginId: "test.provider",
      contract: "docs",
      version: 1,
      operations: ["read", "write"],
      decision: "allow",
    });
    const rejection = expect(decidePromise).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });

    const finishFirst = await releaseSetDecision;
    installLensRuntime(hostB.runtime);
    finishFirst({ ok: true, value: null });
    await rejection;

    expect(hostB.calls).toHaveLength(0);
    expect(hostA.calls.filter(c => c.wire === "plugins.interop_set_decision")).toHaveLength(1);
  });

  it("Control 2: pre-existing handles from A fail closed after A -> B replacement with 0 calls to B", async () => {
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    const interop = createPluginInteropRuntime();
    const navigate = vi.fn();
    interop.bindReviewAccessNavigation(navigate);

    installLensRuntime(hostA.runtime);
    const callerA = interop.create(callerManifest);
    const providerA = interop.create(providerManifest);
    await providerA.api.bind("docs", 1, "read", () => ({ from: "A" }));
    await Promise.all([callerA.activate(), providerA.activate()]);
    await callerA.api.list();
    await callerA.api.reviewAccess({ pluginId: "test.provider" });
    expect(navigate).toHaveBeenCalledTimes(1);

    // Also create a handle while A is installed that has not yet performed an RPC.
    const unactivatedA = interop.create({ ...providerManifest, id: "test.unactivated" });

    installLensRuntime(hostB.runtime);
    navigate.mockClear();

    const listErr = await callerA.api.list().catch(e => e);
    expect(listErr).toBeInstanceOf(PluginInteropError);
    expect(listErr).toMatchObject({ code: "invalid_lease", outcomeUnknown: false });

    await expect(callerA.api.invoke(request)).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(callerA.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(callerA.activate()).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(providerA.activate()).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(unactivatedA.api.list()).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(unactivatedA.api.bind("docs", 1, "read", () => ({}))).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(unactivatedA.activate()).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(callerA.retire()).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    expect(navigate).not.toHaveBeenCalled();

    // Zero calls of any kind hit runtime B from stale handles.
    expect(hostB.calls).toHaveLength(0);

    // Even with stale providerA still in providers map, a fresh caller on B must NOT dispatch to providerA.
    const callerB = interop.create(callerManifest);
    await callerB.activate();
    await expect(callerB.api.invoke(request)).rejects.toMatchObject({ code: "unavailable" });
    expect(hostB.calls.some(c => c.args.callerLease === "caller-A-1" || c.args.ownerLease === "provider-owner-A-1")).toBe(false);

    // Fresh provider + caller on B work cleanly with B's leases.
    const providerB = interop.create(providerManifest);
    const handlerB = vi.fn(() => ({ from: "B" }));
    await providerB.api.bind("docs", 1, "read", handlerB);
    await providerB.activate();
    await expect(callerB.api.invoke(request)).resolves.toEqual({ from: "B" });
    expect(handlerB).toHaveBeenCalledTimes(1);
    expect(hostB.calls.some(c => String(c.args.callerLease ?? "").includes("-A-") || String(c.args.ownerLease ?? "").includes("-A-"))).toBe(false);
  });

  it("Control 3a: replacement while a backend invocation poll is pending stops polling with 0 cross-owner calls", async () => {
    vi.useFakeTimers();
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    hostA.setPendingHandler("backend");
    const interop = createPluginInteropRuntime();

    installLensRuntime(hostA.runtime);
    const callerA = interop.create(callerManifest);
    await callerA.activate();

    const invocation = callerA.api.invoke(request);
    const rejection = expect(invocation).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: true });

    // Let bootstrap -> begin -> first pending result run on A.
    await vi.advanceTimersByTimeAsync(1);
    const callsOnABeforeReplace = hostA.calls.length;
    expect(hostA.calls.some(c => c.wire === "plugins.interop_begin")).toBe(true);
    expect(hostA.calls.filter(c => c.wire === "plugins.interop_result")).toHaveLength(1);

    // Replace runtime while waiting for retryAfterMs timer.
    installLensRuntime(hostB.runtime);
    await vi.advanceTimersByTimeAsync(100);
    await rejection;

    expect(hostB.calls).toHaveLength(0);
    expect(hostA.calls).toHaveLength(callsOnABeforeReplace);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Control 3b: replacement while begin RPC is in flight fails closed without dispatching or hitting B", async () => {
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    const interop = createPluginInteropRuntime();

    installLensRuntime(hostA.runtime);
    const callerA = interop.create(callerManifest);
    const providerA = interop.create(providerManifest);
    const handlerA = vi.fn(() => ({ ok: true }));
    await providerA.api.bind("docs", 1, "read", handlerA);
    await Promise.all([callerA.activate(), providerA.activate()]);

    const releaseBegin = hostA.holdNext("plugins.interop_begin");
    const invocation = callerA.api.invoke(request);
    const rejection = expect(invocation).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: true });

    const finishBegin = await releaseBegin;
    installLensRuntime(hostB.runtime);
    finishBegin({ ok: true, value: { invocationId: "inv-A-late", handler: "frontend" } });
    await rejection;

    expect(handlerA).not.toHaveBeenCalled();
    expect(hostB.calls).toHaveLength(0);
    expect(hostA.calls.some(c => c.wire === "plugins.interop_dispatch" || c.wire === "plugins.interop_result" || c.wire === "plugins.interop_cancel")).toBe(false);
  });

  it("Control 3c: replacement while a frontend provider worker is running aborts worker and sends 0 status/complete calls to B", async () => {
    vi.useFakeTimers();
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    const interop = createPluginInteropRuntime();

    installLensRuntime(hostA.runtime);
    const callerA = interop.create(callerManifest);
    const providerA = interop.create(providerManifest);
    let handlerSignal: AbortSignal | undefined;
    let settleHandler!: (val: { done: boolean }) => void;
    await providerA.api.bind("docs", 1, "read", (_args, ctx) => {
      handlerSignal = ctx.signal;
      return new Promise(resolve => { settleHandler = resolve; });
    });
    await Promise.all([callerA.activate(), providerA.activate()]);

    const invocation = callerA.api.invoke(request);
    const rejection = expect(invocation).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: true });

    await vi.advanceTimersByTimeAsync(1);
    expect(handlerSignal).toBeDefined();
    expect(handlerSignal!.aborted).toBe(false);

    const callsOnABeforeReplace = hostA.calls.length;
    installLensRuntime(hostB.runtime);

    // Advance past both caller poll (50ms) and provider status poll (50ms).
    await vi.advanceTimersByTimeAsync(100);
    await rejection;

    // Provider status loop must abort the handler and stop polling without touching B or A.
    expect(handlerSignal!.aborted).toBe(true);
    settleHandler({ done: true });
    await vi.advanceTimersByTimeAsync(100);

    expect(hostB.calls).toHaveLength(0);
    expect(hostA.calls).toHaveLength(callsOnABeforeReplace);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Control 4: same-object reinstall A -> B -> A fences visit-1 handles and cleanly re-bootstraps A on visit 3", async () => {
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    const interop = createPluginInteropRuntime();

    // Visit 1: A
    installLensRuntime(hostA.runtime);
    const catalogA1 = await interop.management.catalog();
    expect(catalogA1.items).toHaveLength(2);
    const callerA1 = interop.create(callerManifest);
    await callerA1.activate();
    await callerA1.api.list();
    expect(hostA.calls.filter(c => c.wire === "plugins.interop_bootstrap")).toHaveLength(1);
    expect(hostA.currentLeases()?.management).toBe("mgmt-A-1");
    expect(hostA.currentLeases()?.caller).toBe("caller-A-1");

    // Visit 2: B
    installLensRuntime(hostB.runtime);

    // Visit 3: reinstall the EXACT SAME runtime object A!
    installLensRuntime(hostA.runtime);
    const callsBeforeVisit3 = hostA.calls.length;

    // Visit-1 handle MUST fail closed and send 0 calls with visit-1 leases.
    await expect(callerA1.api.list()).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(callerA1.api.invoke(request)).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    await expect(callerA1.activate()).rejects.toMatchObject({ code: "invalid_lease", outcomeUnknown: false });
    expect(hostA.calls).toHaveLength(callsBeforeVisit3);
    expect(hostB.calls).toHaveLength(0);

    // Fresh management.catalog() cleanly re-bootstraps A (visit 3 -> generation 2 leases).
    await interop.management.catalog();
    const visit3Calls = hostA.calls.slice(callsBeforeVisit3);
    expect(visit3Calls.map(c => c.wire)).toEqual(["plugins.interop_bootstrap", "plugins.interop_catalog"]);
    expect(visit3Calls[1]?.args).toEqual({ managementLease: "mgmt-A-2" });

    // Fresh handle on visit 3 gets fresh visit-3 leases and succeeds.
    const callerA3 = interop.create(callerManifest);
    await callerA3.activate();
    await callerA3.api.list();
    const postReinstallCalls = hostA.calls.slice(callsBeforeVisit3);
    expect(postReinstallCalls.some(c => c.args.callerLease === "caller-A-1" || c.args.ownerLease === "caller-owner-A-1" || c.args.managementLease === "mgmt-A-1")).toBe(false);
    expect(postReinstallCalls.some(c => c.wire === "plugins.interop_list" && c.args.callerLease === "caller-A-2")).toBe(true);
  });

  it("Control 5a: default createPluginInteropRuntime() is lazy at construction time before any runtime is installed", async () => {
    vi.resetModules();
    const freshInterop = await import("../interop");
    const lazyRuntime = freshInterop.createPluginInteropRuntime();
    const lazyHandle = lazyRuntime.create(callerManifest);
    expect(lazyHandle).toBeDefined();

    // Only when an RPC actually starts does it fail cleanly with transport_failed.
    await expect(lazyRuntime.management.catalog()).rejects.toMatchObject({ code: "transport_failed", outcomeUnknown: false });
    await expect(lazyHandle.api.list()).rejects.toMatchObject({ code: "transport_failed", outcomeUnknown: false });

    // Once a runtime is installed later, the lazily created runtime works normally.
    const { installLensRuntime: installFresh } = await import("@/runtime");
    const hostA = createStrictHost("lazyA");
    installFresh(hostA.runtime);
    await expect(lazyRuntime.management.catalog()).resolves.toMatchObject({ nextCursor: null });
    expect(hostA.calls.map(c => c.wire)).toEqual(["plugins.interop_bootstrap", "plugins.interop_catalog"]);
  });

  it("Control 5b: explicitly injected fixed transport ignores installLensRuntime transitions", async () => {
    const hostA = createStrictHost("A");
    const hostB = createStrictHost("B");
    const fixedCalls: RecordedCall[] = [];
    const fixedTransport = vi.fn(async (wire: PluginInteropWireCommandId, args: Record<string, unknown>) => {
      fixedCalls.push({ wire, args });
      const verb = wire.replace("plugins.interop_", "");
      if (verb === "bootstrap") {
        return {
          ok: true,
          value: {
            managementLease: "fixed-mgmt",
            plugins: {
              "test.caller": { callerLease: "fixed-caller", ownerLease: "fixed-owner" },
            },
          },
        };
      }
      if (verb === "catalog" || verb === "list") return { ok: true, value: { items: [], nextCursor: null } };
      return { ok: true, value: null };
    });

    const fixedInterop = createPluginInteropRuntime(fixedTransport);
    installLensRuntime(hostA.runtime);
    await fixedInterop.management.catalog();
    const caller = fixedInterop.create(callerManifest);
    await caller.activate();
    await caller.api.list();

    // Switching installed global runtimes must have zero effect on fixed transport.
    installLensRuntime(hostB.runtime);
    await fixedInterop.management.catalog();
    await caller.api.list();

    installLensRuntime(hostA.runtime);
    await caller.api.list();

    expect(fixedCalls.filter(c => c.wire === "plugins.interop_bootstrap")).toHaveLength(1);
    expect(fixedCalls.filter(c => c.wire === "plugins.interop_catalog")).toHaveLength(2);
    expect(fixedCalls.filter(c => c.wire === "plugins.interop_list")).toHaveLength(3);
    expect(hostA.calls).toHaveLength(0);
    expect(hostB.calls).toHaveLength(0);
  });
});

/** Kernel-owned interop adapter. This module is deliberately not in the public barrel. */
import {
  getLensRuntime,
  lensRuntimeVisit,
  lensRuntimeVisitFor,
  type LensRuntimeContract,
  type PluginInteropWireCommandId,
} from "@/runtime";
import { PLUGIN_ID_PATTERN, type PluginManifest } from "./manifest";
import { appendRuntimeLogRendererEvents, runtimeLogPersistenceAvailable } from "@/runtime/logPersistence";
import { PluginInteropError } from "./interopError";
import type {
  InteropDecision, InteropJson, InteropManagementCatalogPage, InteropPairDecisionPage,
  PluginInteropAPI, PluginInteropHandler, PluginInteropRequest, PrivateInteropBootstrap,
  PrivateInteropBeginResult, PrivateInteropDispatch, PrivateInteropResult,
} from "./interopTypes";

export { PluginInteropError } from "./interopError";

/** Private kernel-to-Settings navigation payload; no authorization is conferred. */
export type PluginAccessReviewPair = { consumerId: string; providerId: string };

/** Validate before serialization: JSON.stringify must never silently change the input. */
function portable(value: unknown, code: string): asserts value is InteropJson {
  let nodes = 0;
  const ancestors = new Set<object>();
  const fail = () => { throw new PluginInteropError(code); };
  const walk = (item: unknown, depth: number): void => {
    if (depth > 24 || ++nodes > 10000) fail();
    if (item === null || typeof item === "boolean") return;
    if (typeof item === "number") {
      if (!Number.isFinite(item) || Object.is(item, -0) || (Number.isInteger(item) && !Number.isSafeInteger(item))) fail();
      return;
    }
    if (typeof item === "string") {
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(item)) fail();
      return;
    }
    if (!item || typeof item !== "object" || ancestors.has(item)) return fail();
    const array = Array.isArray(item);
    if (array && Object.getPrototypeOf(item) !== Array.prototype) fail();
    if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(item))) fail();
    ancestors.add(item);
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (array && Reflect.ownKeys(item).length !== (item as unknown[]).length + 1) fail();
    for (const key of Reflect.ownKeys(descriptors)) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || ["constructor", "prototype", "__proto__"].includes(key)) return fail();
      if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= (item as unknown[]).length)) fail();
      const descriptor = descriptors[key]!;
      if (!descriptor.enumerable || !("value" in descriptor)) fail();
      if (!array) walk(key, depth + 1);
      walk(descriptor.value, depth + 1);
    }
    ancestors.delete(item);
  };
  walk(value, 0);
  if (new TextEncoder().encode(JSON.stringify(value)).length > 65536) fail();
}

export type InteropTransport = (
  wire: PluginInteropWireCommandId,
  args: Record<string, unknown>,
) => Promise<unknown>;
export interface PluginInteropHandle {
  readonly api: PluginInteropAPI;
  validateBindings(): void;
  activate(): Promise<void>;
  retire(options?: { failed?: boolean }): Promise<void>;
}
const key = (contract: string, version: number, operation: string) => JSON.stringify([contract, version, operation]);

type InteropOwner =
  | { readonly kind: "fixed"; readonly transport: InteropTransport }
  | { readonly kind: "runtime"; readonly runtime: LensRuntimeContract; readonly visit: number };

function isOwnerCurrent(owner: InteropOwner): boolean {
  return (
    owner.kind === "fixed" ||
    (lensRuntimeVisitFor(owner.runtime) === owner.visit && lensRuntimeVisit() === owner.visit)
  );
}

function isSameOwner(a: InteropOwner, b: InteropOwner): boolean {
  if (a.kind === "fixed" && b.kind === "fixed") return a.transport === b.transport;
  if (a.kind === "runtime" && b.kind === "runtime") {
    return a.runtime === b.runtime && a.visit === b.visit;
  }
  return false;
}

function tryGetInstalledRuntime(): LensRuntimeContract | undefined {
  if (lensRuntimeVisit() === 0) return undefined;
  try {
    return getLensRuntime();
  } catch {
    return undefined;
  }
}

/** Injectable transport is a kernel composition seam, never a plugin context member. */
export function createPluginInteropRuntime(transport?: InteropTransport) {
  const explicitTransport = transport;
  let reviewNavigation: ((pair: PluginAccessReviewPair) => void) | undefined;
  function bindReviewAccessNavigation(navigate: (pair: PluginAccessReviewPair) => void) {
    reviewNavigation = navigate;
    return () => { if (reviewNavigation === navigate) reviewNavigation = undefined; };
  }
  type BootstrapEntry = { readonly owner: InteropOwner; readonly promise: Promise<PrivateInteropBootstrap> };
  let bootstrapEntry: BootstrapEntry | undefined;
  const providers = new Map<string, { handle: PluginInteropHandle; owner: InteropOwner; dispatch(invocationId: string): Promise<void> }>();
  const owners = new Map<string, PluginInteropHandle>();
  const lifecycle = new Map<string, Promise<unknown>>();
  function captureCurrentOwner(): InteropOwner {
    if (explicitTransport) return { kind: "fixed", transport: explicitTransport };
    let activeRuntime: LensRuntimeContract;
    try {
      activeRuntime = getLensRuntime();
    } catch {
      throw new PluginInteropError("transport_failed");
    }
    const visit = lensRuntimeVisitFor(activeRuntime);
    if (visit === null || visit !== lensRuntimeVisit()) {
      throw new PluginInteropError("transport_failed");
    }
    return { kind: "runtime", runtime: activeRuntime, visit };
  }
  function sequence<T>(pluginId: string, action: () => Promise<T>): Promise<T> {
    const pending = (lifecycle.get(pluginId) ?? Promise.resolve()).then(action, action);
    lifecycle.set(pluginId, pending);
    void pending.finally(() => { if (lifecycle.get(pluginId) === pending) lifecycle.delete(pluginId); }).catch(() => undefined);
    return pending;
  }
  async function callOnOwner<T>(
    owner: InteropOwner,
    verb: string,
    args: Record<string, unknown> = {},
    outcomeUnknown = false,
    preSendOutcomeUnknown = outcomeUnknown,
  ): Promise<T> {
    if (!isOwnerCurrent(owner)) {
      throw new PluginInteropError("invalid_lease", preSendOutcomeUnknown);
    }
    let raw: unknown;
    try {
      raw = owner.kind === "fixed"
        ? await owner.transport(`plugins.interop_${verb}`, args)
        : await owner.runtime.plugins.invokeInterop(`plugins.interop_${verb}`, args);
    } catch {
      if (!isOwnerCurrent(owner)) {
        throw new PluginInteropError("invalid_lease", outcomeUnknown);
      }
      throw new PluginInteropError("transport_failed", outcomeUnknown);
    }
    if (!isOwnerCurrent(owner)) {
      throw new PluginInteropError("invalid_lease", outcomeUnknown);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PluginInteropError("transport_failed", outcomeUnknown);
    const reply = raw as { ok?: unknown; value?: T; error?: { code?: unknown; outcomeUnknown?: unknown } };
    if (reply.ok === false && typeof reply.error?.code === "string" && typeof reply.error.outcomeUnknown === "boolean") {
      throw new PluginInteropError(reply.error.code, reply.error.outcomeUnknown);
    }
    if (reply.ok !== true || !Object.prototype.hasOwnProperty.call(reply, "value")) throw new PluginInteropError("transport_failed", outcomeUnknown);
    return reply.value as T;
  }
  function bootstrapFor(owner: InteropOwner): Promise<PrivateInteropBootstrap> {
    if (!isOwnerCurrent(owner)) {
      return Promise.reject(new PluginInteropError("invalid_lease"));
    }
    if (bootstrapEntry && isSameOwner(bootstrapEntry.owner, owner)) {
      return bootstrapEntry.promise;
    }
    const promise = callOnOwner<PrivateInteropBootstrap>(owner, "bootstrap").catch(error => {
      if (bootstrapEntry?.promise === promise) bootstrapEntry = undefined;
      throw error;
    });
    bootstrapEntry = { owner, promise };
    return promise;
  }
  async function manageOnOwner<T>(owner: InteropOwner, verb: string, args: Record<string, unknown> = {}): Promise<T> {
    const { managementLease } = await bootstrapFor(owner);
    return callOnOwner<T>(owner, verb, { ...args, managementLease });
  }
  async function manage<T>(verb: string, args: Record<string, unknown> = {}): Promise<T> {
    const owner = captureCurrentOwner();
    return manageOnOwner<T>(owner, verb, args);
  }
  const management = {
    catalog: (options: { cursor?: string } = {}) => manage<InteropManagementCatalogPage>("catalog", options),
    decisions: (callerPluginId: string, pluginId: string, options: { cursor?: string } = {}) => manage<InteropPairDecisionPage>("decisions", { callerPluginId, pluginId, ...options }),
    async decide(input: { callerPluginId: string; pluginId: string; contract: string; version: number; operations: string[]; decision: InteropDecision }) {
      const { operations, ...pair } = input;
      if (operations.length === 0) return;
      const owner = captureCurrentOwner();
      for (const operation of operations) await manageOnOwner(owner, "set_decision", { ...pair, operation });
    },
    decideDiscovery: (callerPluginId: string, decision: InteropDecision) => manage<void>("set_discovery", { callerPluginId, decision }),
  };
  function create(manifest: Readonly<PluginManifest>): PluginInteropHandle {
    void owners.get(manifest.id)?.retire().catch(() => undefined);
    const createdRuntime = explicitTransport ? undefined : tryGetInstalledRuntime();
    const handlers = new Map<string, PluginInteropHandler>();
    const declared = (manifest.interop?.exports ?? []).flatMap(exp => exp.operations.filter(op => op.handler === "frontend").map(op => ({ contract: exp.contractId, version: exp.majorVersion, operation: op.id })));
    const declaredKeys = new Set(declared.map(op => key(op.contract, op.version, op.operation)));
    const controllers = new Set<AbortController>();
    let retired = false;
    let active = false;
    let bindingError = false;
    let activationPromise: Promise<void> | undefined;
    let retirementPromise: Promise<void> | undefined;
    let handleOwner: InteropOwner | undefined;
    type BoundLeases = { readonly owner: InteropOwner; readonly callerLease: string; readonly ownerLease: string };
    let leasesPromise: Promise<BoundLeases> | undefined;
    const live = () => { if (retired) throw new PluginInteropError("retired"); };
    const isHandleStale = (): boolean => {
      if (handleOwner) return !isOwnerCurrent(handleOwner);
      if (createdRuntime) {
        const current = tryGetInstalledRuntime();
        return current !== undefined && current !== createdRuntime;
      }
      return false;
    };
    const bindHandleOwner = (): InteropOwner => {
      if (handleOwner) {
        if (!isOwnerCurrent(handleOwner)) throw new PluginInteropError("invalid_lease");
        return handleOwner;
      }
      const current = captureCurrentOwner();
      if (createdRuntime && current.kind === "runtime" && current.runtime !== createdRuntime) {
        throw new PluginInteropError("invalid_lease");
      }
      handleOwner = current;
      return current;
    };
    function reportRegistration(stage: string, attempt: number, delayMs?: number) {
      const entry = {
        t: Date.now(), component: "lens.plugin", level: delayMs === undefined ? "info" : "warn",
        message: delayMs === undefined ? "lens.plugin.registration_recovered" : "lens.plugin.registration_failed",
        details: { plugin: manifest.id, stage, attempt, delayMs },
      };
      // Logging can share the failed transport. Keep diagnostics independent of activation.
      try {
        if (runtimeLogPersistenceAvailable()) {
          void appendRuntimeLogRendererEvents([entry]).catch(() => console.warn(entry));
          return;
        }
      } catch { /* No bridge during bootstrap. */ }
      console.warn(entry);
    }
    let cancelDelay: (() => void) | undefined;
    // Only broker registration is idempotent. Never replay plugin code or an invocation.
    async function register<T>(stage: string, send: () => Promise<T>): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        live();
        if (isHandleStale()) throw new PluginInteropError("invalid_lease");
        try {
          const result = await send();
          if (attempt) reportRegistration(stage, attempt);
          return result;
        } catch (error) {
          if (!(error instanceof PluginInteropError) || error.code !== "transport_failed") throw error;
          live();
          const delayMs = Math.min(250 * 2 ** attempt, 5000);
          // A phone's line can be slow or gone for longer than that, and comes back: giving up would
          // leave the plugin dead until somebody opens Lens again.
          const exhausted = attempt >= 10 && !(typeof document !== "undefined" && document.documentElement.dataset.lensMobile);
          reportRegistration(stage, attempt, exhausted ? 0 : delayMs);
          if (exhausted) throw error;
          if (stage === "bootstrap") leasesPromise = undefined;
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, delayMs);
            cancelDelay = () => { clearTimeout(timer); resolve(); };
          });
          cancelDelay = undefined;
        }
      }
    }
    const leases = async (): Promise<BoundLeases> => {
      const owner = bindHandleOwner();
      if (!leasesPromise) {
        leasesPromise = bootstrapFor(owner).then(data => {
          if (!isOwnerCurrent(owner)) throw new PluginInteropError("invalid_lease");
          const scoped = data.plugins[manifest.id];
          if (!scoped) throw new PluginInteropError("unavailable");
          return { owner, callerLease: scoped.callerLease, ownerLease: scoped.ownerLease };
        });
      }
      const bound = await leasesPromise;
      if (!isOwnerCurrent(bound.owner)) throw new PluginInteropError("invalid_lease");
      return bound;
    };

    async function dispatch(invocationId: string): Promise<void> {
      const { owner, ownerLease } = await leases();
      if (!active || retired || !isOwnerCurrent(owner)) return;
      // Admission is not dispatch: a denied or revoked dispatch must never call plugin code.
      const input = await callOnOwner<PrivateInteropDispatch>(owner, "dispatch", { ownerLease, invocationId });
      if (!active || retired || !isOwnerCurrent(owner)) return;
      const controller = new AbortController();
      controllers.add(controller);
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = setTimeout(() => controller.abort(), input.deadlineMs);
      const status = async () => {
        if (done || controller.signal.aborted || !isOwnerCurrent(owner)) {
          controller.abort();
          return;
        }
        try {
          const state = await callOnOwner<{ cancelled: boolean }>(owner, "status", { ownerLease, invocationId });
          if (state.cancelled) controller.abort();
        } catch { controller.abort(); }
        if (!done && !controller.signal.aborted && isOwnerCurrent(owner)) {
          timer = setTimeout(() => void status(), 50);
        }
      };
      timer = setTimeout(() => void status(), 50);
      let value: InteropJson | undefined;
      let failed = true;
      try {
        if (retired || !isOwnerCurrent(owner)) controller.abort();
        const handler = handlers.get(key(input.contract, input.version, input.operation));
        if (!handler || controller.signal.aborted) throw new PluginInteropError("unavailable");
        value = await handler(input.args, { signal: controller.signal, callerPluginId: input.callerPluginId, deadlineMs: input.deadlineMs });
        portable(value, "invalid_output");
        failed = false;
      } finally {
        done = true;
        clearTimeout(timer);
        clearTimeout(deadline);
        controllers.delete(controller);
        // Actual settlement only. Aborting a handler does not release its host slot.
        if (isOwnerCurrent(owner)) {
          await callOnOwner(owner, "complete", { ownerLease, invocationId, ...(failed ? { failed: true } : { value }) });
        }
      }
    }

    const api: PluginInteropAPI = Object.freeze({
      async reviewAccess(target: { pluginId: string }) {
        live();
        const pluginId = target?.pluginId;
        if (typeof pluginId !== "string" || !PLUGIN_ID_PATTERN.test(pluginId)) throw new PluginInteropError("invalid_request");
        if (!manifest.capabilities.includes("plugins:invoke")) throw new PluginInteropError("missing_capability");
        const dependencies = manifest.interop?.dependencies ?? [];
        const fixed = dependencies.some(dependency => dependency.pluginId === pluginId);
        if (!fixed && !dependencies.some(dependency => dependency.provider === "select")) throw new PluginInteropError("undeclared");
        const navigate = reviewNavigation;
        if (!navigate) throw new PluginInteropError("unavailable");
        const owner = bindHandleOwner();
        // Host metadata only. This is not public discovery and confers no grant.
        const entries: InteropManagementCatalogPage["items"] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; ; page++) {
          if (page >= 256) throw new PluginInteropError("invalid_cursor");
          const result = await manageOnOwner<InteropManagementCatalogPage>(owner, "catalog", cursor ? { cursor } : {});
          live();
          if (!isOwnerCurrent(owner)) throw new PluginInteropError("invalid_lease");
          if (reviewNavigation !== navigate) throw new PluginInteropError("unavailable");
          entries.push(...result.items);
          if (!result.nextCursor) break;
          if (seen.has(result.nextCursor)) throw new PluginInteropError("invalid_cursor");
          seen.add(result.nextCursor);
          cursor = result.nextCursor;
        }
        const caller = entries.find(entry => entry.pluginId === manifest.id);
        if (caller?.status === "retired" || caller?.status === "replaced") throw new PluginInteropError("retired");
        if (!caller || caller.status === "disabled" || caller.status === "failed") throw new PluginInteropError("unavailable");
        const provider = entries.find(entry => entry.pluginId === pluginId);
        if (provider?.status === "retired" || provider?.status === "replaced") throw new PluginInteropError("retired");
        if (!fixed && !dependencies.some(dependency => dependency.provider === "select" && provider?.exports.some(exported =>
          exported.contractId === dependency.contractId && exported.majorVersion === dependency.majorVersion &&
          dependency.operations.every(operation => exported.operations.some(entry => entry.id === operation))))) {
          throw new PluginInteropError("undeclared");
        }
        live();
        if (!isOwnerCurrent(owner)) throw new PluginInteropError("invalid_lease");
        navigate({ consumerId: manifest.id, providerId: pluginId });
      },
      async list(options = {}) {
        live();
        const { owner, callerLease } = await leases();
        live();
        return callOnOwner(owner, "list", { ...options, callerLease });
      },
      bind(contract: string, version: number, operation: string, handler: PluginInteropHandler) {
        const id = key(contract, version, operation);
        const stale = isHandleStale();
        if (retired || stale || active || !declaredKeys.has(id) || handlers.has(id) || typeof handler !== "function") {
          bindingError = true;
          const rejection = Promise.reject<void>(
            retired
              ? new PluginInteropError("retired")
              : stale
                ? new PluginInteropError("invalid_lease")
                : new Error("Plugin interface binding must exactly match declared frontend operations"),
          );
          // Activation checks the recorded error even if plugin code omitted await.
          void rejection.catch(() => undefined);
          return rejection;
        }
        handlers.set(id, handler);
        return Promise.resolve();
      },
      async invoke(request: PluginInteropRequest, options: { signal?: AbortSignal } = {}) {
        live();
        if (options.signal?.aborted) throw new PluginInteropError("cancelled");
        portable(request.args, "invalid_input");
        // Copy the validated arguments so callers cannot mutate data while bootstrap is pending.
        const captured: PluginInteropRequest = { pluginId: request.pluginId, contract: request.contract, version: request.version, operation: request.operation, args: JSON.parse(JSON.stringify(request.args)) as InteropJson };
        const { owner, callerLease } = await leases();
        live();
        if (options.signal?.aborted) throw new PluginInteropError("cancelled");
        const begin = await callOnOwner<PrivateInteropBeginResult>(owner, "begin", { callerLease, request: captured }, true, false);
        if (typeof begin?.invocationId !== "string" || !begin.invocationId || (begin.handler !== "frontend" && begin.handler !== "backend")) {
          throw new PluginInteropError("transport_failed", true);
        }
        let cancellation: Promise<void> | undefined;
        const cancel = () => cancellation ??= (async () => {
          if (!isOwnerCurrent(owner)) return;
          // Cancellation can race consumed results or retirement. Cleanup errors must
          // not replace the caller's honest outcome-unknown cancellation report.
          await callOnOwner(owner, "cancel", { callerLease, invocationId: begin.invocationId }).catch(() => undefined);
          if (!isOwnerCurrent(owner)) return;
          // Consume the terminal cancellation result; running work still retains its
          // host capacity until actual provider settlement, not an arbitrary deadline.
          await callOnOwner(owner, "result", { callerLease, invocationId: begin.invocationId }).catch(() => undefined);
        })();
        let wake: (() => void) | undefined;
        let cancelled = options.signal?.aborted === true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => { cancelled = true; wake?.(); };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        const expires = Date.now() + 15000;
        try {
          if (!cancelled && !retired && begin.handler === "frontend") {
            if (!isOwnerCurrent(owner)) {
              throw new PluginInteropError("invalid_lease", true);
            }
            const provider = providers.get(captured.pluginId);
            if (!provider || !isSameOwner(provider.owner, owner)) {
              await cancel();
              throw new PluginInteropError("unavailable");
            }
            // Settlement is provider-owned and may outlive the public caller promise.
            void provider.dispatch(begin.invocationId).catch(() => undefined);
          }
          for (;;) {
            if (!isOwnerCurrent(owner)) {
              throw new PluginInteropError("invalid_lease", true);
            }
            if (cancelled || retired || Date.now() >= expires) {
              await cancel();
              throw new PluginInteropError(retired ? "retired" : cancelled ? "cancelled" : "timeout", true);
            }
            const result = await callOnOwner<PrivateInteropResult>(owner, "result", { callerLease, invocationId: begin.invocationId }, true, true);
            if (!isOwnerCurrent(owner)) {
              throw new PluginInteropError("invalid_lease", true);
            }
            if (cancelled || retired) continue;
            if (result?.state === "completed" && Object.prototype.hasOwnProperty.call(result, "value")) return result.value;
            if (result?.state !== "pending" || !Number.isFinite(result.retryAfterMs) || result.retryAfterMs <= 0) throw new PluginInteropError("transport_failed", true);
            await new Promise<void>(resolve => {
              wake = resolve;
              timer = setTimeout(resolve, Math.min(1000, Math.max(50, result.retryAfterMs)));
            });
            clearTimeout(timer);
            wake = undefined;
          }
        } finally {
          options.signal?.removeEventListener("abort", onAbort);
          clearTimeout(timer);
        }
      },
    } satisfies PluginInteropAPI);
    const handle: PluginInteropHandle = {
      api,
      validateBindings() {
        if (bindingError || handlers.size !== declaredKeys.size) throw new Error("Missing or invalid plugin interface binding");
      },
      async activate() {
        live();
        if (isHandleStale()) throw new PluginInteropError("invalid_lease");
        if (active) return;
        handle.validateBindings();
        return activationPromise ??= sequence(manifest.id, async () => {
          live();
          const { owner, ownerLease } = await register("bootstrap", leases);
          live();
          await register("bind_frontend", () => callOnOwner(owner, "bind_frontend", { ownerLease, operations: declared }));
          live();
          await register("activate", () => callOnOwner(owner, "activate", { ownerLease }));
          live();
          if (!isOwnerCurrent(owner)) throw new PluginInteropError("invalid_lease");
          active = true;
          providers.set(manifest.id, { handle, owner, dispatch });
        });
      },
      async retire(options = {}) {
        if (retired) return retirementPromise;
        retired = true;
        cancelDelay?.();
        active = false;
        if (providers.get(manifest.id)?.handle === handle) providers.delete(manifest.id);
        if (owners.get(manifest.id) === handle) owners.delete(manifest.id);
        for (const controller of controllers) controller.abort();
        return retirementPromise = sequence(manifest.id, async () => {
          let ownerForCleanup = handleOwner;
          try {
            if (isHandleStale()) {
              throw new PluginInteropError("invalid_lease");
            }
            if (leasesPromise || manifest.interop || manifest.capabilities.some(capability => capability === "plugins:invoke" || capability === "plugins:discover")) {
              const { owner, ownerLease } = await leases();
              ownerForCleanup = owner;
              await callOnOwner(owner, "deactivate", { ownerLease, ...(options.failed ? { failed: true } : {}) });
            }
          } finally {
            // Reinstall may rotate host leases. Existing handles keep their captured identity;
            // a replacement must obtain a fresh bootstrap, never retry an old invocation.
            if (ownerForCleanup && bootstrapEntry && isSameOwner(bootstrapEntry.owner, ownerForCleanup)) {
              bootstrapEntry = undefined;
            }
          }
        });
      },
    };
    owners.set(manifest.id, handle);
    return handle;
  }
  return { create, management, bindReviewAccessNavigation };
}

const runtime = createPluginInteropRuntime();
export const createPluginInteropHandle = runtime.create;
export const getPluginInteropManagement = () => runtime.management;
export const bindPluginAccessReviewNavigation = runtime.bindReviewAccessNavigation;

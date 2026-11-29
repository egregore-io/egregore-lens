/** Kernel-owned interop adapter. This module is deliberately not in the public barrel. */
import { getLensRuntime, type PluginInteropWireCommandId } from "@/runtime";
import { PLUGIN_ID_PATTERN, type PluginManifest } from "./manifest";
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
const defaultInteropTransport: InteropTransport = (wire, args) =>
  getLensRuntime().plugins.invokeInterop(wire, args);

/** Injectable transport is a kernel composition seam, never a plugin context member. */
export function createPluginInteropRuntime(transport: InteropTransport = defaultInteropTransport) {
  let reviewNavigation: ((pair: PluginAccessReviewPair) => void) | undefined;
  function bindReviewAccessNavigation(navigate: (pair: PluginAccessReviewPair) => void) {
    reviewNavigation = navigate;
    return () => { if (reviewNavigation === navigate) reviewNavigation = undefined; };
  }
  let bootstrapPromise: Promise<PrivateInteropBootstrap> | undefined;
  const providers = new Map<string, { handle: PluginInteropHandle; dispatch(invocationId: string): Promise<void> }>();
  const owners = new Map<string, PluginInteropHandle>();
  const lifecycle = new Map<string, Promise<unknown>>();
  function sequence<T>(pluginId: string, action: () => Promise<T>): Promise<T> {
    const pending = (lifecycle.get(pluginId) ?? Promise.resolve()).then(action, action);
    lifecycle.set(pluginId, pending);
    void pending.finally(() => { if (lifecycle.get(pluginId) === pending) lifecycle.delete(pluginId); }).catch(() => undefined);
    return pending;
  }
  async function call<T>(verb: string, args: Record<string, unknown> = {}, outcomeUnknown = false): Promise<T> {
    let raw: unknown;
    try {
      raw = await transport(`plugins.interop_${verb}`, args);
    } catch {
      throw new PluginInteropError("transport_failed", outcomeUnknown);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PluginInteropError("transport_failed", outcomeUnknown);
    const reply = raw as { ok?: unknown; value?: T; error?: { code?: unknown; outcomeUnknown?: unknown } };
    if (reply.ok === false && typeof reply.error?.code === "string" && typeof reply.error.outcomeUnknown === "boolean") {
      throw new PluginInteropError(reply.error.code, reply.error.outcomeUnknown);
    }
    if (reply.ok !== true || !Object.prototype.hasOwnProperty.call(reply, "value")) throw new PluginInteropError("transport_failed", outcomeUnknown);
    return reply.value as T;
  }
  function bootstrap() {
    return bootstrapPromise ??= call<PrivateInteropBootstrap>("bootstrap").catch(error => {
      bootstrapPromise = undefined;
      throw error;
    });
  }
  async function manage<T>(verb: string, args: Record<string, unknown> = {}): Promise<T> {
    const { managementLease } = await bootstrap();
    return call<T>(verb, { ...args, managementLease });
  }
  const management = {
    catalog: (options: { cursor?: string } = {}) => manage<InteropManagementCatalogPage>("catalog", options),
    decisions: (callerPluginId: string, pluginId: string, options: { cursor?: string } = {}) => manage<InteropPairDecisionPage>("decisions", { callerPluginId, pluginId, ...options }),
    async decide(input: { callerPluginId: string; pluginId: string; contract: string; version: number; operations: string[]; decision: InteropDecision }) {
      const { operations, ...pair } = input;
      for (const operation of operations) await manage("set_decision", { ...pair, operation });
    },
    decideDiscovery: (callerPluginId: string, decision: InteropDecision) => manage<void>("set_discovery", { callerPluginId, decision }),
  };
  function create(manifest: Readonly<PluginManifest>): PluginInteropHandle {
    void owners.get(manifest.id)?.retire().catch(() => undefined);
    const handlers = new Map<string, PluginInteropHandler>();
    const declared = (manifest.interop?.exports ?? []).flatMap(exp => exp.operations.filter(op => op.handler === "frontend").map(op => ({ contract: exp.contractId, version: exp.majorVersion, operation: op.id })));
    const declaredKeys = new Set(declared.map(op => key(op.contract, op.version, op.operation)));
    const controllers = new Set<AbortController>();
    let retired = false;
    let active = false;
    let bindingError = false;
    let activationPromise: Promise<void> | undefined;
    let retirementPromise: Promise<void> | undefined;
    let leasesPromise: Promise<{ callerLease: string; ownerLease: string }> | undefined;
    const live = () => { if (retired) throw new PluginInteropError("retired"); };
    const leases = () => leasesPromise ??= bootstrap().then(data => {
      const scoped = data.plugins[manifest.id];
      if (!scoped) throw new PluginInteropError("unavailable");
      return scoped;
    });

    async function dispatch(invocationId: string): Promise<void> {
      const { ownerLease } = await leases();
      if (!active || retired) return;
      // Admission is not dispatch: a denied or revoked dispatch must never call plugin code.
      const input = await call<PrivateInteropDispatch>("dispatch", { ownerLease, invocationId });
      const controller = new AbortController();
      controllers.add(controller);
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = setTimeout(() => controller.abort(), input.deadlineMs);
      const status = async () => {
        try {
          const state = await call<{ cancelled: boolean }>("status", { ownerLease, invocationId });
          if (state.cancelled) controller.abort();
        } catch { controller.abort(); }
        if (!done && !controller.signal.aborted) timer = setTimeout(() => void status(), 50);
      };
      timer = setTimeout(() => void status(), 50);
      let value: InteropJson | undefined;
      let failed = true;
      try {
        if (retired) controller.abort();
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
        await call("complete", { ownerLease, invocationId, ...(failed ? { failed: true } : { value }) });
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
        // Host metadata only. This is not public discovery and confers no grant.
        const entries: InteropManagementCatalogPage["items"] = [];
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; ; page++) {
          if (page >= 256) throw new PluginInteropError("invalid_cursor");
          const result = await management.catalog(cursor ? { cursor } : {});
          live();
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
        navigate({ consumerId: manifest.id, providerId: pluginId });
      },
      async list(options = {}) {
        live();
        const { callerLease } = await leases();
        live();
        return call("list", { ...options, callerLease });
      },
      bind(contract: string, version: number, operation: string, handler: PluginInteropHandler) {
        const id = key(contract, version, operation);
        if (retired || active || !declaredKeys.has(id) || handlers.has(id) || typeof handler !== "function") {
          bindingError = true;
          const rejection = Promise.reject<void>(retired ? new PluginInteropError("retired") : new Error("Plugin interface binding must exactly match declared frontend operations"));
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
        const { callerLease } = await leases();
        live();
        if (options.signal?.aborted) throw new PluginInteropError("cancelled");
        const begin = await call<PrivateInteropBeginResult>("begin", { callerLease, request: captured }, true);
        if (typeof begin?.invocationId !== "string" || !begin.invocationId || (begin.handler !== "frontend" && begin.handler !== "backend")) {
          throw new PluginInteropError("transport_failed", true);
        }
        let cancellation: Promise<void> | undefined;
        const cancel = () => cancellation ??= (async () => {
          // Cancellation can race consumed results or retirement. Cleanup errors must
          // not replace the caller's honest outcome-unknown cancellation report.
          await call("cancel", { callerLease, invocationId: begin.invocationId }).catch(() => undefined);
          // Consume the terminal cancellation result; running work still retains its
          // host capacity until actual provider settlement, not an arbitrary deadline.
          await call("result", { callerLease, invocationId: begin.invocationId }).catch(() => undefined);
        })();
        let wake: (() => void) | undefined;
        let cancelled = options.signal?.aborted === true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => { cancelled = true; wake?.(); };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        const expires = Date.now() + 15000;
        try {
          if (!cancelled && !retired && begin.handler === "frontend") {
            const provider = providers.get(captured.pluginId);
            if (!provider) {
              await cancel();
              throw new PluginInteropError("unavailable");
            }
            // Settlement is provider-owned and may outlive the public caller promise.
            void provider.dispatch(begin.invocationId).catch(() => undefined);
          }
          for (;;) {
            if (cancelled || retired || Date.now() >= expires) {
              await cancel();
              throw new PluginInteropError(retired ? "retired" : cancelled ? "cancelled" : "timeout", true);
            }
            const result = await call<PrivateInteropResult>("result", { callerLease, invocationId: begin.invocationId }, true);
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
        if (active) return;
        handle.validateBindings();
        return activationPromise ??= sequence(manifest.id, async () => {
          live();
          const { ownerLease } = await leases();
          live();
          await call("bind_frontend", { ownerLease, operations: declared });
          live();
          await call("activate", { ownerLease });
          live();
          active = true;
          providers.set(manifest.id, { handle, dispatch });
        });
      },
      async retire(options = {}) {
        if (retired) return retirementPromise;
        retired = true;
        active = false;
        if (providers.get(manifest.id)?.handle === handle) providers.delete(manifest.id);
        if (owners.get(manifest.id) === handle) owners.delete(manifest.id);
        for (const controller of controllers) controller.abort();
        return retirementPromise = sequence(manifest.id, async () => {
          try {
            if (leasesPromise || manifest.interop || manifest.capabilities.some(capability => capability === "plugins:invoke" || capability === "plugins:discover")) {
              const { ownerLease } = await leases();
              await call("deactivate", { ownerLease, ...(options.failed ? { failed: true } : {}) });
            }
          } finally {
            // Reinstall may rotate host leases. Existing handles keep their captured identity;
            // a replacement must obtain a fresh bootstrap, never retry an old invocation.
            bootstrapPromise = undefined;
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

/**
 * Plugin backend — FE view. Source: contract §2 (`ctx.backend`) + §3
 * (`BackendHost`, the python-side host felix owns). This file holds the
 * FRONTEND projection only: the manifest declaration + the `invoke` signature.
 *
 * The namespace is IMPLICIT and unforgeable. `ctx.backend.invoke("threads")`
 * dispatches the wire `<plugin-namespace>.threads` — a plugin cannot express a
 * foreign namespace because there is no raw-invoke API. The auto-prefix is
 * enforced by the kernel impl (P1-8), not by the `verb: string` type alone;
 * the gate (P1-6) rejects any backend command whose wire namespace is not the
 * plugin id's last segment.
 */
/** Re-export so consumers can `import { PluginBackendDeclaration } from "@lens/plugin"`. */
export type { PluginBackendDeclaration } from "./manifest";

/** Arguments to a backend command. Plain JSON-serialisable object. */
export type BackendInvokeArgs = Record<string, unknown>;

/**
 * The frontend backend-invoke surface. `verb` is the bare command method name
 * (e.g. `"threads"`); the kernel prefixes the plugin namespace at dispatch.
 */
export interface PluginBackendInvoke {
  invoke<T = unknown>(verb: string, args?: BackendInvokeArgs): Promise<T>;
}

/**
 * A typed view over a specific backend verb. Plugin authors can derive these
 * from `ctx.backend.invoke` for ergonomic, checked calls, e.g.
 *   type Threads = typeof ctx.backend.invoke<Thread[]>("threads");
 */
export type BackendVerb<R = unknown> = (
  args?: BackendInvokeArgs,
) => Promise<R>;

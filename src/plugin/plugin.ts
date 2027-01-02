/**
 * The plugin module shape — what a plugin's `frontend.entry` module exports.
 * Source: contract §2 (`const plugin: LensPlugin = { activate(ctx) {...} }`).
 *
 * `activate` binds renderers/behaviour to manifest-declared ids. `deactivate`
 * is optional; contributions auto-unregister on disable, so most plugins omit it.
 */
import type { PluginContext } from "./context";

export interface LensPlugin {
  /** Bind renderers + command bodies to manifest-declared ids. The gate
   *  cross-checks both directions: undeclared renderer -> error; declared
   *  surface left unbound -> error. */
  activate(ctx: PluginContext): void | Promise<void>;
  /** Optional cleanup; contributions auto-unregister, so rarely needed. */
  deactivate?(): void | Promise<void>;
}

/** One activity record per pane or background operation. */
export interface PluginActivity {
  readonly busy: boolean;
  readonly unsaved: boolean;
}

export type PluginHealth =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: string };

export type PluginStopReason = "disabled" | "removed" | "replaced" | "rollback" | "shutdown";
export type PluginDisposer = () => void | Promise<void>;

/**
 * A private, revision-scoped preparation context. No storage or write grants.
 * Start and health checks must leave the current plugin usable. The host
 * aborts the signal before stop, then runs registered disposers in reverse
 * order, including on a failed or cancelled start.
 */
export interface PluginLifetime {
  readonly signal: AbortSignal;
  onDispose(dispose: PluginDisposer): void;
  /** Pass null when the pane or operation closes. */
  reportActivity(key: string, activity: PluginActivity | null): void;
}

/** Start once per instance. Stop must be safe after partial startup. */
export interface PluginLifecycle {
  start(lifetime: PluginLifetime): void | Promise<void>;
  health(signal: AbortSignal): PluginHealth | Promise<PluginHealth>;
  stop(reason: PluginStopReason): void | Promise<void>;
}

/** Host libraries are shared with the workbench. Importing is inert. */
export interface PluginLibraries {
  readonly react: typeof import("react");
  readonly reactDOM: typeof import("react-dom");
  readonly jsxRuntime: typeof import("react/jsx-runtime");
  readonly plugin: typeof import("./index");
}

export type ManagedPlugin = LensPlugin & { readonly lifecycle: PluginLifecycle };
export type PluginFactory = (shared: PluginLibraries) => ManagedPlugin;

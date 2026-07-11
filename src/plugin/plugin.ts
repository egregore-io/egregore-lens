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

/**
 * Plugin event streams — capability-gated. Source: contract §2 (`ctx.events`)
 * + §5 (capability → stream table). Subscriptions are typed by stream name;
 * the capability gate (P1-6) verifies the matching `events:<stream>` (or
 * `events:fleet`) capability is declared before `ctx.events.on` is callable.
 *
 * Payload types are intentionally generic in v1 (`unknown`); the kernel may
 * narrow them later. Fleet is the only stream a plugin may also EMIT into
 * (own prefix only — emitted events carry the plugin's id automatically).
 */

/** Names of the kernel event streams a plugin can subscribe to. */
export type EventStreamName =
  | "session"
  | "nav"
  | "turn"
  | "fleet"
  | "terminal"
  | "pact"
  | "session-stream"
  | "hook-requests"
  | "runtime-snapshot";

/** A typed handle returned by `ctx.events.on`; call to stop listening. */
export type Unsubscribe = (() => void) & {
  /** Resolves after the native listener is registered; new initial-snapshot consumers await it. */
  ready?: Promise<void>;
};

/** Subscription surface exposed on `ctx.events`. Capability-gated per stream. */
export interface PluginEvents {
  /**
   * Subscribe to a kernel event stream. Requires the matching `events:<stream>`
   * capability (fleet also allows emit-own). The handler receives the event
   * payload; payload shape is `unknown` in v1 and may be narrowed by the kernel.
   */
  on(
    stream: EventStreamName,
    handler: (event: unknown) => void,
  ): Unsubscribe;
}

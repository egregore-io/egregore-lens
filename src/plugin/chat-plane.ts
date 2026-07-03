/**
 * Kernel service contracts that plugins MAY consume (present on `ctx` iff the
 * matching capability is declared). Source: contract §2 (`chatPlane?`,
 * `sessions?`) + §5. The frozen contract NAMES these but does not specify
 * their members in v1; they are declared here as opaque forward interfaces so
 * `ctx` compiles and importers are not blocked.
 *
 * DEFERRED to later Wave-1 tasks:
 *  - `ChatPlaneContract` — fleshed out when the chat-plane capability lands
 *    (oscar/dean, P1-8 ctx surface). Currently opaque.
 *  - `SessionReads`      — typed reads over sessions/PACT projections
 *    (capability `kernel:sessions:read`); shaped with felix's backend host.
 *  - `KernelReads`       — the backend-side `host.kernel()` typed reads
 *    (felix's lane); surfaced here only as the FE-facing `SessionReads` alias.
 *
 * When a member is added, it MUST be added here (single source) and NOT
 * re-declared in a consuming plugin.
 */

/**
 * Opaque in v1. Renderers route conversations through the chat plane when the
 * `kernel:chat-plane` capability is declared. Members land with P1-8.
 */
export interface ChatPlaneContract {
  // TODO P1-8: chat-plane render/send/read surface.
}

/**
 * Opaque in v1. Read-only typed projections over sessions + PACT (capability
 * `kernel:sessions:read`). Members land alongside felix's backend host.
 */
export interface SessionReads {
  // TODO P1-3/P1-8: typed session/PACT projection reads.
}

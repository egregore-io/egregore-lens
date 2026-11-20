/** Known host/adapter failures. Future host codes remain strings, never success. */
export type PluginInteropErrorCode =
  | "already_dispatched" | "already_waiting" | "cancelled" | "capacity"
  | "denied" | "discovery_denied" | "handler_failed" | "invalid_binding"
  | "invalid_completion" | "invalid_cursor" | "invalid_decision" | "invalid_input"
  | "invalid_lease" | "invalid_manifest" | "invalid_output" | "invalid_request"
  | "metadata_too_large" | "missing_capability" | "payload_too_large"
  | "registration_gap" | "retired" | "revoked" | "timeout" | "transport_failed"
  | "transport_limit" | "unavailable" | "undeclared" | "unknown_invocation" | "wrong_owner";

/** Safe public error identity; imports no broker, transport, or management API. */
export class PluginInteropError extends Error {
  constructor(readonly code: PluginInteropErrorCode | (string & {}), readonly outcomeUnknown = false) {
    super(`Plugin interface: ${code}${outcomeUnknown ? " (outcome unknown)" : ""}`);
    this.name = "PluginInteropError";
  }
}

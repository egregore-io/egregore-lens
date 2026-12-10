// T-969: what a failed send proves about delivery.
//
// The backend creates the turn (send_message) or enqueues the runtime message
// (inject_message) before it returns, and the transport can lose the reply
// (bridge timeout, broken pipe) after admission. There is no backend dedup
// key, so a rejected promise alone proves nothing. Only two things prove that
// a message was NOT admitted:
//   1. the client never issued the RPC at all (local to the attempt), or
//   2. the transport delivered the backend's TYPED pre-admission refusal for
//      that exact request: BackendNotAdmittedError, built by the native transport
//      from the envelope's `code` field (sessions/service.py
//      SendNotAdmittedError → bridge code → main envelope). Error text is
//      never evidence, whatever it says.
// Everything else is delivery-unknown: shown as such, never retried as if
// unsent, and it keeps holding the rows behind it until the user removes it.

import { isBackendNotAdmittedError } from "@/lib/backendNotAdmitted";

export type SendDelivery = "not_admitted" | "unknown";

const DELIVERY = Symbol.for("lens.sendDelivery");

/** The backend's typed pre-admission refusal, by type and code field only. */
export function isNotAdmittedRefusal(error: unknown): boolean {
  return isBackendNotAdmittedError(error);
}

/** Record on a thrown error what it proves about delivery. */
export function withDelivery<T>(error: T, delivery: SendDelivery): T {
  if (error && typeof error === "object") {
    try {
      Object.defineProperty(error, DELIVERY, { value: delivery, configurable: true });
    } catch {
      // A frozen error carries no evidence: it stays unknown.
    }
  }
  return error;
}

/** What a send failure proves; unknown unless positively shown otherwise. */
export function deliveryOf(error: unknown): SendDelivery {
  if (error && typeof error === "object") {
    const recorded = (error as Record<symbol, unknown>)[DELIVERY];
    if (recorded === "not_admitted" || recorded === "unknown") return recorded;
  }
  return isNotAdmittedRefusal(error) ? "not_admitted" : "unknown";
}

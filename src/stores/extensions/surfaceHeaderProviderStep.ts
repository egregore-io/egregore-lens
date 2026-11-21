/**
 * THE provider-interaction rule of the C36 header seat
 * (docs/contracts/surface-header-descriptor.md), in one place.
 *
 * Provider code (calls, and getters on the objects it returns) can retire the
 * very owner that is using it (a registry change, an activation retry). Each
 * interaction runs inside ONE contained step (`providerStep`): throws are
 * caught, and when the step finishes the exact captured owner is checked for
 * currency.
 *
 * A step is a call (the factory, `subscribe`, `getSnapshot`) or a contained
 * read TRANSACTION: `captureHeaderHandle` reads a handle's `getSnapshot`,
 * `subscribe` and `dispose` (and descriptor validation reads a descriptor's
 * fields), each property once, into plain values, all inside one step. The
 * reads inside a transaction are not checked one by one; the check runs once,
 * after the whole transaction.
 *
 * That check runs BEFORE anything the step produced is adopted, stored or
 * returned, and before the next ordinary provider call. If the owner retired,
 * the only provider code that may still run is cleanup of what arrived late:
 * a late handle's `dispose` or a late unsubscriber, called once
 * (`cleanUpOnce`), never adopted.
 */

export type ProviderStepResult<T> =
  /** The owner is still current; `ok` is false when the step threw. */
  | { current: true; ok: true; value: T }
  | { current: true; ok: false; value: undefined }
  /** The owner retired during the step; `value` is a late result to clean. */
  | { current: false; ok: boolean; value: T | undefined };

/** Run one isolated provider step, then re-check `isCurrent`. */
export function providerStep<T>(isCurrent: () => boolean, step: () => T): ProviderStepResult<T> {
  let value: T | undefined;
  let ok = true;
  try {
    value = step();
  } catch {
    ok = false;
    value = undefined;
  }
  let current = false;
  try {
    current = isCurrent() === true;
  } catch {
    current = false;
  }
  if (!current) return { current: false, ok, value };
  return ok ? { current: true, ok: true, value: value as T } : { current: true, ok: false, value: undefined };
}

/** Call a provider cleanup once; its failure stays inside the provider. */
export function cleanUpOnce(cleanup: unknown, receiver?: unknown): void {
  if (typeof cleanup !== "function") return;
  try {
    (cleanup as (this: unknown) => unknown).call(receiver);
  } catch {
    // Isolated per instance.
  }
}

/**
 * A provider handle with its methods read ONCE, in one contained transaction
 * (run it inside a single `providerStep`; currency is checked after the
 * whole capture); later calls never re-read the provider object.
 */
export type CapturedHeaderHandle = Readonly<{
  /** False when `getSnapshot` / `subscribe` are not both functions. */
  usable: boolean;
  getSnapshot: () => unknown;
  subscribe: (listener: () => void) => unknown;
  /** The handle's `dispose`, bound to it, or null. */
  dispose: (() => void) | null;
}>;

/** Read `value`'s handle methods once each. Throwing reads leave that member absent. */
export function captureHeaderHandle(value: unknown): CapturedHeaderHandle | null {
  if (typeof value !== "object" || value === null) return null;
  const read = (name: "getSnapshot" | "subscribe" | "dispose"): unknown => {
    try {
      return (value as Record<string, unknown>)[name];
    } catch {
      return undefined;
    }
  };
  const getSnapshot = read("getSnapshot");
  const subscribe = read("subscribe");
  const dispose = read("dispose");
  const usable = typeof getSnapshot === "function" && typeof subscribe === "function";
  return Object.freeze({
    usable,
    getSnapshot: () => (getSnapshot as (this: unknown) => unknown).call(value),
    subscribe: (listener: () => void) =>
      (subscribe as (this: unknown, listener: () => void) => unknown).call(value, listener),
    dispose:
      typeof dispose === "function"
        ? () => {
            (dispose as (this: unknown) => unknown).call(value);
          }
        : null,
  });
}

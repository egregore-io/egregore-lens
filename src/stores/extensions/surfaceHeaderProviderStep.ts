/**
 * THE provider-interaction rule of the C36 header seat
 * (docs/contracts/surface-header-descriptor.md), in one place.
 *
 * Every interaction with provider code is ONE external step: a property read
 * (a getter is code), a call, and the reading of what it returned (descriptor
 * fields, a returned handle's methods). Provider code can retire the very
 * owner that is calling it (a registry change, an activation retry). So after
 * EVERY step the exact captured owner is re-checked, and only while it is
 * still current may anything be adopted, stored, returned or followed by
 * another provider interaction. A resource that arrives after retirement is
 * cleaned up exactly once (`cleanUpOnce`) and never adopted.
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
 * A provider handle with its methods read ONCE (each property read is a
 * provider step); later calls never re-read the provider object.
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

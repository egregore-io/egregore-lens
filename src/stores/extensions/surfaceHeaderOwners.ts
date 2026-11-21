/**
 * C36 instance-bound header handle host (docs/contracts/surface-header-descriptor.md).
 *
 * One OWNER per (registration, factory, surface instance, params generation).
 * Owners are created ONLY from a committed effect (`acquire`), never during
 * render, and are reference counted so the same pane rendered in several
 * places in the chrome shares one provider handle. An owner is retired exactly
 * once, by whichever comes first: its registration stops being current (the
 * contribution was removed or replaced; followed through the registry, so no
 * UI event is needed), or the last consumer releases (unmount, retarget to a
 * new generation, StrictMode's simulated unmount). Retirement runs the
 * provider's unsubscribe and `dispose` once each, fences later notifications
 * and makes the descriptor read as absent; a retired registration is never
 * acquired again. Every provider interaction runs in a contained step
 * (surfaceHeaderProviderStep.ts) whose currency is checked before its result
 * is used: a throw from the factory, a getter, `getSnapshot`, `subscribe`, the
 * unsubscribe function or `dispose` means "descriptor absent" for that owner
 * only.
 *
 * Nothing here reads or writes layout, surface params or any title store.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderInstance,
} from "@/ports";
import {
  sameSurfaceHeaderDescriptor,
  validateSurfaceHeaderDescriptor,
} from "./surfaceHeaderDescriptor";
import {
  captureHeaderHandle,
  cleanUpOnce,
  providerStep,
  type CapturedHeaderHandle,
} from "./surfaceHeaderProviderStep";

/**
 * The registration a seat's factory came from. `isCurrent` is true while that
 * exact contribution is still registered; `subscribe` notifies on registry
 * changes. An owner retires itself the moment its registration stops being
 * current (removal or replacement), with no UI event needed.
 */
export type SurfaceHeaderRegistration = Readonly<{
  isCurrent(): boolean;
  subscribe(listener: () => void): () => void;
}>;

type Owner = {
  readonly key: string;
  readonly registration: SurfaceHeaderRegistration | null;
  unsubscribeRegistration: (() => void) | null;
  refs: number;
  retired: boolean;
  /** Provider handle with its methods captured once; null when the factory threw. */
  handle: CapturedHeaderHandle | null;
  /** Raw snapshot reference last read, to keep the validated one stable. */
  raw: unknown;
  /** Subscribe threw: the handle cannot be trusted to notify. */
  failed: boolean;
  unsubscribe: (() => void) | null;
  snapshot: SurfaceHeaderDescriptor | null;
};

const owners = new Map<string, Owner>();
const keyListeners = new Map<string, Set<() => void>>();
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
const UNREAD = Symbol("unread");

function objectId(value: object | null): number {
  if (!value) return 0;
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return id;
}

function registrationCurrent(registration: SurfaceHeaderRegistration | null): boolean {
  if (!registration) return true;
  try {
    return registration.isCurrent() === true;
  } catch {
    return false;
  }
}

/** Frozen instance for one generation: string-valued params only. */
export function surfaceHeaderInstance(
  surfaceInstanceId: string,
  params: Readonly<Record<string, unknown>> | undefined,
): SurfaceHeaderInstance {
  const strings: Record<string, string> = {};
  for (const key of Object.keys(params ?? {}).sort()) {
    const value = params?.[key];
    if (typeof value === "string") strings[key] = value;
  }
  return Object.freeze({ surfaceInstanceId, params: Object.freeze(strings) });
}

function generationKey(
  factory: SurfaceHeaderFactory,
  instance: SurfaceHeaderInstance,
  registration: SurfaceHeaderRegistration | null,
): string {
  return JSON.stringify([
    objectId(registration),
    objectId(factory),
    instance.surfaceInstanceId,
    instance.params,
  ]);
}

function notify(key: string): void {
  const listeners = keyListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

function subscribeKey(key: string, listener: () => void): () => void {
  let listeners = keyListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    keyListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && keyListeners.get(key) === listeners) keyListeners.delete(key);
  };
}

/**
 * Re-read the provider snapshot; true when the validated descriptor changed.
 * Two contained steps: the `getSnapshot` call, then the validation
 * transaction (every field of the returned descriptor read once into a frozen
 * copy). The owner's currency is checked after each, before adoption.
 */
function read(owner: Owner): boolean {
  const live = () => !owner.retired;
  const handle = owner.handle;
  const previous = owner.snapshot;
  let next: SurfaceHeaderDescriptor | null = null;
  if (handle?.usable && !owner.failed) {
    const got = providerStep(live, () => handle.getSnapshot());
    if (!got.current) return false;
    if (!got.ok) {
      owner.raw = UNREAD;
    } else if (got.value === owner.raw) {
      return false;
    } else {
      const raw = got.value;
      const checked = providerStep(live, () => validateSurfaceHeaderDescriptor(raw));
      if (!checked.current) return false;
      owner.raw = raw;
      next = checked.ok ? checked.value : null;
    }
  }
  if (sameSurfaceHeaderDescriptor(previous, next)) return false;
  owner.snapshot = next;
  return true;
}

function retire(owner: Owner): void {
  if (owner.retired) return;
  owner.retired = true;
  if (owners.get(owner.key) === owner) owners.delete(owner.key);
  const unsubscribeRegistration = owner.unsubscribeRegistration;
  owner.unsubscribeRegistration = null;
  if (unsubscribeRegistration) {
    try {
      unsubscribeRegistration();
    } catch {
      // The registry's cleanup cannot keep a retired owner alive.
    }
  }
  const unsubscribe = owner.unsubscribe;
  owner.unsubscribe = null;
  const handle = owner.handle;
  owner.handle = null;
  // Provider cleanups, each once and isolated; nothing is adopted after them.
  cleanUpOnce(unsubscribe);
  cleanUpOnce(handle?.dispose);
  const hadSnapshot = owner.snapshot !== null;
  owner.snapshot = null;
  if (hadSnapshot) notify(owner.key);
}

function create(
  key: string,
  factory: SurfaceHeaderFactory,
  instance: SurfaceHeaderInstance,
  registration: SurfaceHeaderRegistration | null,
): Owner {
  const owner: Owner = {
    key,
    registration,
    unsubscribeRegistration: null,
    refs: 1,
    retired: false,
    handle: null,
    raw: UNREAD,
    failed: false,
    unsubscribe: null,
    snapshot: null,
  };
  owners.set(key, owner);
  // Retirement-safe acquisition (surfaceHeaderProviderStep.ts): the owner can
  // retire synchronously DURING any provider interaction below. Contained
  // steps: the factory call; the capture transaction (the handle's three
  // methods read once); the subscribe call; the snapshot call and the
  // validation transaction (in `read`). Currency is checked after each step,
  // before its result is adopted and before the next ordinary provider call;
  // after retirement only cleanup of late resources runs, once.
  if (registration) {
    // Registry-owned lifetime: removal or replacement of the contribution
    // retires this owner synchronously, before any UI re-render.
    let unsubscribe: unknown;
    try {
      unsubscribe = registration.subscribe(() => {
        if (!owner.retired && !registrationCurrent(registration)) retire(owner);
      });
    } catch {
      // Cannot follow the registration: do not create a provider handle.
      retire(owner);
      return owner;
    }
    if (owner.retired) {
      if (typeof unsubscribe === "function") cleanUpOnce(unsubscribe);
      return owner;
    }
    owner.unsubscribeRegistration = typeof unsubscribe === "function" ? (unsubscribe as () => void) : null;
    if (!registrationCurrent(registration)) {
      retire(owner);
      return owner;
    }
  }
  const live = () => !owner.retired;
  const made = providerStep(live, () => factory(instance));
  if (!made.current) {
    // Retired during the factory: dispose the late handle once, nothing else.
    disposeLateHandle(made.value);
    return owner;
  }
  if (!made.ok) return owner;
  const produced = made.value;
  // Capture transaction: the handle's methods are read once, together, in
  // one contained step (getters are provider code); checked after it.
  const captured = providerStep(live, () => captureHeaderHandle(produced));
  if (!captured.current) {
    cleanUpOnce(captured.value?.dispose);
    return owner;
  }
  owner.handle = captured.ok ? captured.value : null;
  if (!owner.handle) return owner;
  if (!owner.handle.usable) {
    // Not a usable handle; still honour its dispose on retirement.
    owner.failed = true;
    return owner;
  }
  const handle = owner.handle;
  const subscribed = providerStep(live, () =>
    handle.subscribe(() => {
      // Fence: a retired or failed owner ignores late notifications.
      if (owner.retired || owner.failed) return;
      if (read(owner)) notify(owner.key);
    }),
  );
  if (!subscribed.current) {
    // Retired during subscribe: `retire` already disposed the handle; the late
    // unsubscriber runs once and is never adopted.
    cleanUpOnce(subscribed.value);
    return owner;
  }
  if (!subscribed.ok) {
    owner.failed = true;
  } else {
    owner.unsubscribe = typeof subscribed.value === "function" ? (subscribed.value as () => void) : null;
  }
  read(owner);
  return owner;
}

/** A handle that arrived after retirement: read its `dispose` once and call it. */
function disposeLateHandle(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  let dispose: unknown;
  try {
    dispose = (value as { dispose?: unknown }).dispose;
  } catch {
    return;
  }
  cleanUpOnce(dispose, value);
}

/**
 * Acquire the owner of one generation from a COMMITTED effect; returns the
 * release function for the effect cleanup.
 */
export function acquireSurfaceHeaderOwner(
  factory: SurfaceHeaderFactory,
  instance: SurfaceHeaderInstance,
  registration: SurfaceHeaderRegistration | null = null,
): () => void {
  // A removed or replaced registration never gets a provider handle again.
  if (!registrationCurrent(registration)) return () => undefined;
  const key = generationKey(factory, instance, registration);
  let owner = owners.get(key);
  if (owner && !owner.retired) {
    owner.refs += 1;
  } else {
    owner = create(key, factory, instance, registration);
    notify(key);
  }
  const held = owner;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.refs -= 1;
    if (held.refs <= 0) retire(held);
  };
}

const NO_DESCRIPTOR = (): SurfaceHeaderDescriptor | null => null;

/**
 * The validated descriptor of `surfaceInstanceId` for the current params
 * generation, or `null`. Render only reads; the owner is acquired in an
 * effect, so an abandoned render creates nothing.
 */
export function useSurfaceHeaderDescriptor(
  factory: SurfaceHeaderFactory | undefined,
  surfaceInstanceId: string,
  params: Readonly<Record<string, unknown>> | undefined,
  registration: SurfaceHeaderRegistration | null = null,
): SurfaceHeaderDescriptor | null {
  const instanceKey = JSON.stringify(
    factory ? [surfaceInstanceId, surfaceHeaderInstance(surfaceInstanceId, params).params] : null,
  );
  const instance = useMemo(
    () => surfaceHeaderInstance(surfaceInstanceId, params),
    // The instance IS the generation: same id and string params, same instance.
    [instanceKey],
  );
  const key = factory ? generationKey(factory, instance, registration) : null;
  useEffect(() => {
    if (!factory) return undefined;
    return acquireSurfaceHeaderOwner(factory, instance, registration);
  }, [factory, instance, registration]);
  const subscribe = useCallback(
    (listener: () => void) => (key ? subscribeKey(key, listener) : () => undefined),
    [key],
  );
  const getSnapshot = useCallback(
    () => (key ? (owners.get(key)?.snapshot ?? null) : null),
    [key],
  );
  return useSyncExternalStore(subscribe, key ? getSnapshot : NO_DESCRIPTOR, key ? getSnapshot : NO_DESCRIPTOR);
}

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
 * acquired again. Every provider call is isolated: a throw
 * from the factory, `getSnapshot`, `subscribe`, the unsubscribe function or
 * `dispose` means "descriptor absent" for that owner only.
 *
 * Nothing here reads or writes layout, surface params or any title store.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderHandle,
  SurfaceHeaderInstance,
} from "@/ports";
import {
  sameSurfaceHeaderDescriptor,
  validateSurfaceHeaderDescriptor,
} from "./surfaceHeaderDescriptor";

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
  /** Provider handle; null when the factory threw or returned a non-handle. */
  handle: SurfaceHeaderHandle | null;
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

function isHandle(value: unknown): value is SurfaceHeaderHandle {
  if (typeof value !== "object" || value === null) return false;
  try {
    const candidate = value as Partial<SurfaceHeaderHandle>;
    return typeof candidate.getSnapshot === "function" && typeof candidate.subscribe === "function";
  } catch {
    return false;
  }
}

/** Re-read the provider snapshot; true when the validated descriptor changed. */
function read(owner: Owner): boolean {
  const previous = owner.snapshot;
  let next: SurfaceHeaderDescriptor | null = null;
  if (owner.handle && !owner.failed) {
    try {
      const raw = owner.handle.getSnapshot();
      // The provider may have retired the owner from inside getSnapshot.
      if (owner.retired) return false;
      if (raw === owner.raw) return false;
      owner.raw = raw;
      next = validateSurfaceHeaderDescriptor(raw);
    } catch {
      owner.raw = UNREAD;
      next = null;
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
  if (unsubscribe) {
    try {
      unsubscribe();
    } catch {
      // A provider's failing cleanup stays inside the provider.
    }
  }
  if (handle) {
    try {
      if (typeof handle.dispose === "function") handle.dispose();
    } catch {
      // Same: isolated per instance.
    }
  }
  const hadSnapshot = owner.snapshot !== null;
  owner.snapshot = null;
  if (hadSnapshot) notify(owner.key);
}

/** Call a late-returned provider cleanup once, never adopting it. */
function cleanUpLate(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // Isolated per instance.
  }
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
  // Retirement-safe acquisition: the owner can retire synchronously DURING any
  // external call below (the registry publishes while the factory or the
  // provider's subscribe runs). After EACH call the owner is re-checked; a
  // resource returned after retirement is cleaned up exactly once and never
  // adopted, and no later step (subscription, read) runs.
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
      if (typeof unsubscribe === "function") cleanUpLate(unsubscribe as () => void);
      return owner;
    }
    owner.unsubscribeRegistration = typeof unsubscribe === "function" ? (unsubscribe as () => void) : null;
    if (!registrationCurrent(registration)) {
      retire(owner);
      return owner;
    }
  }
  let produced: unknown = null;
  try {
    produced = factory(instance);
  } catch {
    produced = null;
  }
  if (owner.retired) {
    // Retired during the factory: dispose the late handle once, skip its
    // subscription entirely.
    const late = produced as Partial<SurfaceHeaderHandle> | null;
    if (late && typeof late === "object") {
      cleanUpLate(() => {
        if (typeof late.dispose === "function") late.dispose();
      });
    }
    return owner;
  }
  if (isHandle(produced)) {
    owner.handle = produced;
  } else if (produced && typeof produced === "object") {
    // Not a usable handle; still honour its dispose on retirement.
    owner.handle = produced as SurfaceHeaderHandle;
    owner.failed = true;
  }
  if (owner.handle && !owner.failed) {
    let unsubscribe: unknown;
    try {
      unsubscribe = owner.handle.subscribe(() => {
        // Fence: a retired or failed owner ignores late notifications.
        if (owner.retired || owner.failed) return;
        if (read(owner)) notify(owner.key);
      });
    } catch {
      owner.failed = true;
    }
    if (owner.retired) {
      // Retired during subscribe: `retire` already disposed the handle; the
      // late unsubscriber runs once and is never adopted.
      if (typeof unsubscribe === "function") cleanUpLate(unsubscribe as () => void);
      return owner;
    }
    owner.unsubscribe = typeof unsubscribe === "function" ? (unsubscribe as () => void) : null;
  }
  read(owner);
  return owner;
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

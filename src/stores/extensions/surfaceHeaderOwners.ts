/**
 * C36 instance-bound header handle host (docs/contracts/surface-header-descriptor.md).
 *
 * One OWNER per (factory, surface instance, params generation). Owners are
 * created ONLY from a committed effect (`acquire`), never during render, and
 * are reference counted so the same pane rendered in several places in the
 * chrome shares one provider handle. When the last consumer releases (unmount,
 * retarget to a new generation, deactivation unmounting the seat, StrictMode's
 * simulated unmount), the owner is retired exactly once: the provider's
 * unsubscribe and `dispose` each run once, its later notifications are fenced,
 * and its descriptor reads as absent. Every provider call is isolated: a throw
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

type Owner = {
  readonly key: string;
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
const factoryIds = new WeakMap<SurfaceHeaderFactory, number>();
let nextFactoryId = 1;
const UNREAD = Symbol("unread");

function factoryId(factory: SurfaceHeaderFactory): number {
  let id = factoryIds.get(factory);
  if (id === undefined) {
    id = nextFactoryId++;
    factoryIds.set(factory, id);
  }
  return id;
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

function generationKey(factory: SurfaceHeaderFactory, instance: SurfaceHeaderInstance): string {
  return JSON.stringify([factoryId(factory), instance.surfaceInstanceId, instance.params]);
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

function create(key: string, factory: SurfaceHeaderFactory, instance: SurfaceHeaderInstance): Owner {
  const owner: Owner = {
    key,
    refs: 1,
    retired: false,
    handle: null,
    raw: UNREAD,
    failed: false,
    unsubscribe: null,
    snapshot: null,
  };
  owners.set(key, owner);
  let produced: unknown = null;
  try {
    produced = factory(instance);
  } catch {
    produced = null;
  }
  if (isHandle(produced)) {
    owner.handle = produced;
  } else if (produced && typeof produced === "object") {
    // Not a usable handle; still honour its dispose on retirement.
    owner.handle = produced as SurfaceHeaderHandle;
    owner.failed = true;
  }
  if (owner.handle && !owner.failed) {
    try {
      const unsubscribe = owner.handle.subscribe(() => {
        // Fence: a retired or failed owner ignores late notifications.
        if (owner.retired || owner.failed) return;
        if (read(owner)) notify(owner.key);
      });
      owner.unsubscribe = typeof unsubscribe === "function" ? unsubscribe : null;
    } catch {
      owner.failed = true;
    }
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
): () => void {
  const key = generationKey(factory, instance);
  let owner = owners.get(key);
  if (owner && !owner.retired) {
    owner.refs += 1;
  } else {
    owner = create(key, factory, instance);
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
): SurfaceHeaderDescriptor | null {
  const instanceKey = JSON.stringify(
    factory ? [surfaceInstanceId, surfaceHeaderInstance(surfaceInstanceId, params).params] : null,
  );
  const instance = useMemo(
    () => surfaceHeaderInstance(surfaceInstanceId, params),
    // The instance IS the generation: same id and string params, same instance.
    [instanceKey],
  );
  const key = factory ? generationKey(factory, instance) : null;
  useEffect(() => {
    if (!factory) return undefined;
    return acquireSurfaceHeaderOwner(factory, instance);
  }, [factory, instance]);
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

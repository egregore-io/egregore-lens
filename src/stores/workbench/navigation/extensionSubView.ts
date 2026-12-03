// Generic sub-view bridge for extension surfaces (C-005; design agreed with
// vector, 2026-12-02). A surface whose own view state should join Back/Forward
// (the Control Center's tab and Nerve Center page) registers an adapter keyed
// by its exact surface INSTANCE id (a tiled split can mount two instances of
// one contribution; derivation reads the main surface's own adapter):
//   - get(): its current sub-view, or null for its default view. Derivation
//     reads it so the nav head and the derived view agree (the default view is
//     always "no subView", so initial open, remount and record share one key).
//   - the surface records a ref with `subView` on USER changes only; a restore
//     never records.
// Realizing a ref (Back, Forward, `to`) hands its subView to the surface as a
// request keyed by (extensionId, extensionSurfaceId). It is kept until the
// instance navigation realized (the main region's active one) takes it,
// because that instance may not have its new params yet (Back across a
// project switch) or may not be mounted; it takes it only when the params
// match its own.
//
// Sub-view values never become surface params, so restorableParams, remount
// to the default view and surface matching are unaffected.

export type ExtensionSubView = Record<string, string | number | boolean>;

export type ExtensionSubViewAdapter = {
  /** The current sub-view, or null for the surface's default view. */
  get(): ExtensionSubView | null;
};

export type ExtensionSubViewRequest = Readonly<{
  params: Readonly<Record<string, string | number | boolean>>;
  subView: ExtensionSubView | undefined;
  /** The exact instance the ref names (recorded with its sub-view); only it
   *  may take the request. Absent: any instance whose params match. */
  surfaceInstanceId?: string;
}>;

const adapters = new Map<string, ExtensionSubViewAdapter>();
const requests = new Map<string, ExtensionSubViewRequest>();
const listeners = new Map<string, Set<() => void>>();

function keyOf(extensionId: string, extensionSurfaceId: string): string {
  return `${extensionId}\u0000${extensionSurfaceId}`;
}

function nonEmpty(subView: ExtensionSubView | null | undefined): ExtensionSubView | null {
  return subView && Object.keys(subView).length > 0 ? subView : null;
}

/** Register a surface instance's adapter; returns the unregister (call on
 *  unmount, or when the instance stops being the main view). */
export function registerExtensionSubView(
  surfaceInstanceId: string,
  adapter: ExtensionSubViewAdapter,
): () => void {
  adapters.set(surfaceInstanceId, adapter);
  return () => {
    if (adapters.get(surfaceInstanceId) === adapter) adapters.delete(surfaceInstanceId);
  };
}

/** Derivation hook: that exact surface instance's current sub-view, if any. */
export function extensionSubViewFor(surfaceInstanceId: string): ExtensionSubView | null {
  return nonEmpty(adapters.get(surfaceInstanceId)?.get() ?? null);
}

/** Whether that exact surface instance keeps a sub-view (has an adapter):
 *  its refs then name the instance even on its default view. */
export function hasExtensionSubView(surfaceInstanceId: string): boolean {
  return adapters.has(surfaceInstanceId);
}

/** Called when navigation realizes an extension-surface ref. */
export function requestExtensionSubView(entry: {
  extensionId: string;
  extensionSurfaceId: string;
  params: Record<string, string | number | boolean>;
  subView?: ExtensionSubView;
  surfaceId?: string;
}): void {
  const key = keyOf(entry.extensionId, entry.extensionSurfaceId);
  requests.set(key, {
    params: { ...entry.params },
    subView: nonEmpty(entry.subView) ?? undefined,
    ...(entry.surfaceId ? { surfaceInstanceId: entry.surfaceId } : {}),
  });
  for (const listener of listeners.get(key) ?? []) listener();
}

/**
 * The surface takes a pending request whose params match its own (e.g. the
 * same projectId), clearing it; returns undefined when there is none for it.
 * `null` subView means "the default view".
 */
export function takeExtensionSubViewRequest(
  extensionId: string,
  extensionSurfaceId: string,
  matches: (params: Readonly<Record<string, string | number | boolean>>) => boolean,
  surfaceInstanceId?: string | null,
): { subView: ExtensionSubView | null } | undefined {
  const key = keyOf(extensionId, extensionSurfaceId);
  const request = requests.get(key);
  if (!request || !matches(request.params)) return undefined;
  // A request for an exact instance is that instance's alone (two
  // same-project panes in a split must not take each other's).
  if (request.surfaceInstanceId && request.surfaceInstanceId !== surfaceInstanceId) return undefined;
  requests.delete(key);
  return { subView: request.subView ?? null };
}

/** Subscribe to new requests for one surface. */
export function subscribeExtensionSubViewRequests(
  extensionId: string,
  extensionSurfaceId: string,
  listener: () => void,
): () => void {
  const key = keyOf(extensionId, extensionSurfaceId);
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set!.delete(listener);
  };
}

export function resetExtensionSubViewsForTests(): void {
  adapters.clear();
  requests.clear();
  listeners.clear();
}

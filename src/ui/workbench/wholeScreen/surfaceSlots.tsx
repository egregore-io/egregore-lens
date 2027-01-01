import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/** Maximum own tabs a surface may place beside Workspace in the left rail. */
export const MAX_WHOLE_SCREEN_LEFT_TABS = 4;

/** Maximum own tool tabs a surface may place in the right side. */
export const MAX_WHOLE_SCREEN_RIGHT_TABS = 4;

export type WholeScreenLeftTabSpec = Readonly<{
  id: string;
  label: string;
  Icon?: ComponentType<{ className?: string }>;
  order?: number;
}>;

export type WholeScreenRightTabSpec = Readonly<{
  id: string;
  label: string;
  badge?: number | null;
  defaultOpen?: boolean;
  order?: number;
}>;

export type WholeScreenRightState = Readonly<{
  open: boolean;
  activeTabId: string | null;
}>;

/** Prefix for selecting a real docked right-rail surface in whole-screen mode. */
const SURFACE_TAB_PREFIX = "surface:";

export function wholeScreenRightSurfaceTabId(surfaceId: string): string {
  return `${SURFACE_TAB_PREFIX}${surfaceId}`;
}

export function parseWholeScreenRightSurfaceTabId(tabId: string | null): string | null {
  if (!tabId || !tabId.startsWith(SURFACE_TAB_PREFIX)) return null;
  const id = tabId.slice(SURFACE_TAB_PREFIX.length);
  return id.length > 0 ? id : null;
}

export type WholeScreenRightSelection =
  | { kind: "own"; tabId: string }
  | { kind: "surface"; surfaceId: string }
  | { kind: "none" };

/**
 * Single source of truth for which tab is active in the regular right rail
 * while a surface is expanded into whole-screen mode.
 */
export function resolveWholeScreenRightSelection(
  ownTabs: readonly WholeScreenRightTabSpec[],
  state: WholeScreenRightState,
  dockedSurfaceIds: readonly string[],
  dockedInspectorId: string | null = null,
): WholeScreenRightSelection {
  const dockedSet = new Set(dockedSurfaceIds);
  if (dockedInspectorId) dockedSet.add(dockedInspectorId);

  const activeSurface = parseWholeScreenRightSurfaceTabId(state.activeTabId);
  if (activeSurface && dockedSet.has(activeSurface)) {
    return { kind: "surface", surfaceId: activeSurface };
  }
  if (state.activeTabId && ownTabs.some((t) => t.id === state.activeTabId)) {
    return { kind: "own", tabId: state.activeTabId };
  }
  if (ownTabs.length > 0) {
    return { kind: "own", tabId: ownTabs[0]!.id };
  }
  if (dockedSurfaceIds.length > 0) {
    return { kind: "surface", surfaceId: dockedSurfaceIds[0]! };
  }
  if (dockedInspectorId) {
    return { kind: "surface", surfaceId: dockedInspectorId };
  }
  return { kind: "none" };
}

export type WholeScreenLeftReveal = Readonly<{
  owner: string;
  tabId: string;
  nonce: number;
}>;

export type WholeScreenOwnerValue = Readonly<{
  surfaceId: string;
  wholeScreen: boolean;
  ownsLeftRail: boolean;
  ownsRightDrawer: boolean;
}>;

export const WholeScreenOwnerContext = createContext<WholeScreenOwnerValue | null>(null);

const EMPTY_LEFT_TABS: readonly WholeScreenLeftTabSpec[] = [];
const EMPTY_RIGHT_TABS: readonly WholeScreenRightTabSpec[] = [];
const DEFAULT_RIGHT_STATE: WholeScreenRightState = {
  open: false,
  activeTabId: null,
};

type LeftEntry = { spec: WholeScreenLeftTabSpec; seq: number };
type RightEntry = { spec: WholeScreenRightTabSpec; seq: number };

function createWholeScreenSlotsStore() {
  let seq = 0;
  const leftTabsByOwner = new Map<string, Map<string, LeftEntry>>();
  const leftSnapshots = new Map<string, readonly WholeScreenLeftTabSpec[]>();
  const leftTargets = new Map<string, HTMLElement>();
  const leftRailHosts = new Map<string, number>();
  const activeLeftTabByOwner = new Map<string, string | null>();
  let leftRevealNonce = 0;
  let leftRevealRequest: WholeScreenLeftReveal | null = null;

  const rightTabsByOwner = new Map<string, Map<string, RightEntry>>();
  const rightSnapshots = new Map<string, readonly WholeScreenRightTabSpec[]>();
  const rightTargets = new Map<string, HTMLElement>();
  const rightStateByOwner = new Map<string, WholeScreenRightState>();
  const shownRightTabByOwner = new Map<string, string>();

  const listeners = new Set<() => void>();

  function publish() {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function targetKey(owner: string, tabId: string): string {
    return `${owner}\u0000${tabId}`;
  }

  function recomputeLeft(owner: string) {
    const map = leftTabsByOwner.get(owner);
    if (!map || map.size === 0) {
      leftSnapshots.delete(owner);
      return;
    }
    const ordered = [...map.values()]
      .sort((a, b) => (a.spec.order ?? 0) - (b.spec.order ?? 0) || a.seq - b.seq)
      .slice(0, MAX_WHOLE_SCREEN_LEFT_TABS)
      .map((entry) => entry.spec);
    leftSnapshots.set(owner, ordered);
  }

  function recomputeRight(owner: string) {
    const map = rightTabsByOwner.get(owner);
    if (!map || map.size === 0) {
      rightSnapshots.delete(owner);
      return;
    }
    const ordered = [...map.values()]
      .sort((a, b) => (a.spec.order ?? 0) - (b.spec.order ?? 0) || a.seq - b.seq)
      .slice(0, MAX_WHOLE_SCREEN_RIGHT_TABS)
      .map((entry) => entry.spec);
    rightSnapshots.set(owner, ordered);
  }

  function readRightState(owner: string | null): WholeScreenRightState {
    if (!owner) return DEFAULT_RIGHT_STATE;
    return rightStateByOwner.get(owner) ?? DEFAULT_RIGHT_STATE;
  }

  function updateRightState(
    owner: string,
    updater: (prev: WholeScreenRightState) => WholeScreenRightState,
  ) {
    const prev = rightStateByOwner.get(owner) ?? DEFAULT_RIGHT_STATE;
    const next = updater(prev);
    if (
      next.open === prev.open &&
      next.activeTabId === prev.activeTabId
    ) {
      return;
    }
    rightStateByOwner.set(owner, next);
    publish();
  }

  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },

    readLeftTabs(owner: string | null): readonly WholeScreenLeftTabSpec[] {
      if (!owner) return EMPTY_LEFT_TABS;
      return leftSnapshots.get(owner) ?? EMPTY_LEFT_TABS;
    },

    readRightTabs(owner: string | null): readonly WholeScreenRightTabSpec[] {
      if (!owner) return EMPTY_RIGHT_TABS;
      return rightSnapshots.get(owner) ?? EMPTY_RIGHT_TABS;
    },

    readRightState,

    leftTarget(owner: string | null, tabId: string): HTMLElement | undefined {
      if (!owner) return undefined;
      return leftTargets.get(targetKey(owner, tabId));
    },

    activeLeftTab(owner: string | null): string | null {
      if (!owner) return null;
      return activeLeftTabByOwner.get(owner) ?? null;
    },

    registerLeftRailHost(owner: string) {
      leftRailHosts.set(owner, (leftRailHosts.get(owner) ?? 0) + 1);
      publish();
      return () => {
        const next = (leftRailHosts.get(owner) ?? 1) - 1;
        if (next <= 0) leftRailHosts.delete(owner);
        else leftRailHosts.set(owner, next);
        publish();
      };
    },

    hasLeftRailHost(owner: string | null): boolean {
      if (!owner) return false;
      return (leftRailHosts.get(owner) ?? 0) > 0;
    },

    setActiveLeftTab(owner: string, tabId: string | null) {
      const prev = activeLeftTabByOwner.get(owner) ?? null;
      if (prev === tabId) return;
      if (tabId === null) activeLeftTabByOwner.delete(owner);
      else activeLeftTabByOwner.set(owner, tabId);
      publish();
    },

    revealLeftTab(owner: string, tabId: string) {
      leftRevealNonce += 1;
      leftRevealRequest = { owner, tabId, nonce: leftRevealNonce };
      publish();
    },

    readLeftReveal(): WholeScreenLeftReveal | null {
      return leftRevealRequest;
    },

    rightTarget(owner: string | null, tabId: string): HTMLElement | undefined {
      if (!owner) return undefined;
      return rightTargets.get(targetKey(owner, tabId));
    },

    shownRightTab(owner: string | null): string | null {
      if (!owner) return null;
      return shownRightTabByOwner.get(owner) ?? null;
    },

    setShownRightTab(owner: string, tabId: string) {
      if (shownRightTabByOwner.get(owner) === tabId) return;
      shownRightTabByOwner.set(owner, tabId);
      publish();
    },

    clearShownRightTab(owner: string, tabId: string) {
      if (shownRightTabByOwner.get(owner) !== tabId) return;
      shownRightTabByOwner.delete(owner);
      publish();
    },

    mountLeftTarget(owner: string, tabId: string, node: HTMLElement) {
      const key = targetKey(owner, tabId);
      leftTargets.set(key, node);
      publish();
      return () => {
        if (leftTargets.get(key) === node) {
          leftTargets.delete(key);
          publish();
        }
      };
    },

    mountRightTarget(owner: string, tabId: string, node: HTMLElement) {
      const key = targetKey(owner, tabId);
      rightTargets.set(key, node);
      publish();
      return () => {
        if (rightTargets.get(key) === node) {
          rightTargets.delete(key);
          publish();
        }
      };
    },

    attachLeftTab(owner: string, spec: WholeScreenLeftTabSpec) {
      let map = leftTabsByOwner.get(owner);
      if (!map) {
        map = new Map();
        leftTabsByOwner.set(owner, map);
      }
      const existing = map.get(spec.id);
      const entry: LeftEntry = { spec, seq: existing?.seq ?? (seq += 1) };
      map.set(spec.id, entry);
      recomputeLeft(owner);
      publish();
      return () => {
        const current = leftTabsByOwner.get(owner);
        if (current?.get(spec.id) === entry) {
          current.delete(spec.id);
          if (current.size === 0) leftTabsByOwner.delete(owner);
          recomputeLeft(owner);
          publish();
        }
      };
    },

    attachRightTab(owner: string, spec: WholeScreenRightTabSpec) {
      let map = rightTabsByOwner.get(owner);
      if (!map) {
        map = new Map();
        rightTabsByOwner.set(owner, map);
      }
      const existing = map.get(spec.id);
      const entry: RightEntry = { spec, seq: existing?.seq ?? (seq += 1) };
      map.set(spec.id, entry);
      recomputeRight(owner);
      if (!rightStateByOwner.has(owner) && spec.defaultOpen) {
        rightStateByOwner.set(owner, {
          open: true,
          activeTabId: spec.id,
        });
      }
      publish();
      return () => {
        const current = rightTabsByOwner.get(owner);
        if (current?.get(spec.id) === entry) {
          current.delete(spec.id);
          if (current.size === 0) rightTabsByOwner.delete(owner);
          recomputeRight(owner);
          publish();
        }
      };
    },

    toggleRightDrawer(owner: string) {
      updateRightState(owner, (prev) => {
        const tabs = rightSnapshots.get(owner) ?? EMPTY_RIGHT_TABS;
        if (prev.open) return { ...prev, open: false };
        const fallback = tabs[0]?.id ?? null;
        const validActive =
          parseWholeScreenRightSurfaceTabId(prev.activeTabId) !== null ||
          tabs.some((t) => t.id === prev.activeTabId);
        return {
          ...prev,
          open: true,
          activeTabId: validActive ? prev.activeTabId : fallback,
        };
      });
    },

    openRightTab(owner: string, tabId: string) {
      updateRightState(owner, (prev) => ({
        ...prev,
        open: true,
        activeTabId: tabId,
      }));
    },

    openRightSurface(owner: string, surfaceId: string) {
      updateRightState(owner, (prev) => ({
        ...prev,
        open: true,
        activeTabId: wholeScreenRightSurfaceTabId(surfaceId),
      }));
    },

    reconcileRightActiveTab(owner: string, activeTabId: string | null) {
      updateRightState(owner, (prev) =>
        prev.activeTabId === activeTabId ? prev : { ...prev, activeTabId },
      );
    },

    closeRightDrawer(owner: string) {
      updateRightState(owner, (prev) => ({ ...prev, open: false }));
    },

  };
}

export type WholeScreenSlotsStore = ReturnType<typeof createWholeScreenSlotsStore>;

const WholeScreenSlotsContext = createContext<WholeScreenSlotsStore | null>(null);
const noop = () => () => {};

/** One store per workbench window; reuses an ancestor store if already mounted. */
export function WholeScreenSlotsProvider({ children }: { children: ReactNode }) {
  const existing = useContext(WholeScreenSlotsContext);
  const [store] = useState(createWholeScreenSlotsStore);
  if (existing) return <>{children}</>;
  return (
    <WholeScreenSlotsContext.Provider value={store}>
      {children}
    </WholeScreenSlotsContext.Provider>
  );
}

export function useWholeScreenSlotsStore(): WholeScreenSlotsStore | null {
  return useContext(WholeScreenSlotsContext);
}

/** True when this surface is currently expanded into whole-screen mode on wide desktop. */
export function useWholeScreenActive(): boolean {
  return useContext(WholeScreenOwnerContext)?.wholeScreen === true;
}

/** True when the left rail owns this surface's left-rail tab(s), even while folded or closed. */
export function useWholeScreenLeftHosted(tabId?: string): boolean {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => {
      if (!store || !owner?.ownsLeftRail) return false;
      if (!owner.wholeScreen && !store.hasLeftRailHost(owner.surfaceId)) return false;
      const tabs = store.readLeftTabs(owner.surfaceId);
      if (tabId) return tabs.some((t) => t.id === tabId);
      return tabs.length > 0;
    },
    () => false,
  );
}

/** True when this surface's declared left-rail tab is both mounted and currently active (not inert). */
export function useWholeScreenLeftTabActive(tabId: string): boolean {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => {
      if (!store || !owner?.ownsLeftRail) return false;
      return (
        Boolean(store.leftTarget(owner.surfaceId, tabId)) &&
        store.activeLeftTab(owner.surfaceId) === tabId
      );
    },
    () => false,
  );
}

export function useWholeScreenLeftRailMounted(): boolean {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => Boolean(store && owner?.ownsLeftRail && store.hasLeftRailHost(owner.surfaceId)),
    () => false,
  );
}

/** Requests that LeftRail unfold (if folded) and select one of the current surface's declared left tabs. */
export function useWholeScreenLeftReveal(): (tabId: string) => void {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  const surfaceId = owner?.ownsLeftRail ? owner.surfaceId : null;
  return useCallback(
    (tabId: string) => {
      if (store && surfaceId) store.revealLeftTab(surfaceId, tabId);
    },
    [store, surfaceId],
  );
}

export function useLeftRevealRequest(): WholeScreenLeftReveal | null {
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store ? store.readLeftReveal() : null),
    () => null,
  );
}

/** True when this surface is in whole-screen mode and the workbench right drawer owns its right tabs. */
export function useWholeScreenRightHosted(tabId?: string): boolean {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => {
      if (!store || !owner?.ownsRightDrawer) return false;
      const tabs = store.readRightTabs(owner.surfaceId);
      if (tabId) return tabs.some((t) => t.id === tabId);
      return tabs.length > 0;
    },
    () => false,
  );
}

export function useSurfaceLeftTabs(
  surfaceId: string | null,
): readonly WholeScreenLeftTabSpec[] {
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store ? store.readLeftTabs(surfaceId) : EMPTY_LEFT_TABS),
    () => EMPTY_LEFT_TABS,
  );
}

export function useSurfaceRightTabs(
  surfaceId: string | null,
): readonly WholeScreenRightTabSpec[] {
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store ? store.readRightTabs(surfaceId) : EMPTY_RIGHT_TABS),
    () => EMPTY_RIGHT_TABS,
  );
}

export function useSurfaceRightState(
  surfaceId: string | null,
): WholeScreenRightState {
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store ? store.readRightState(surfaceId) : DEFAULT_RIGHT_STATE),
    () => DEFAULT_RIGHT_STATE,
  );
}

/** Controls for the current surface to open, toggle, or close its workbench right drawer. */
export function useWholeScreenRightControls() {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  const state = useSurfaceRightState(owner?.ownsRightDrawer ? owner.surfaceId : null);
  const tabs = useSurfaceRightTabs(owner?.ownsRightDrawer ? owner.surfaceId : null);
  const surfaceId = owner?.ownsRightDrawer ? owner.surfaceId : null;
  const shownRightTab = useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store && surfaceId ? store.shownRightTab(surfaceId) : null),
    () => null,
  );
  const effectiveActiveTabId =
    state.open && shownRightTab !== null ? shownRightTab : state.activeTabId;

  const toggle = useCallback(() => {
    if (store && surfaceId) store.toggleRightDrawer(surfaceId);
  }, [store, surfaceId]);

  const openTab = useCallback(
    (tabId: string) => {
      if (store && surfaceId) store.openRightTab(surfaceId, tabId);
    },
    [store, surfaceId],
  );

  const close = useCallback(() => {
    if (store && surfaceId) store.closeRightDrawer(surfaceId);
  }, [store, surfaceId]);

  return useMemo(
    () => ({
      available: Boolean(store && surfaceId && tabs.length > 0),
      open: state.open,
      activeTabId: effectiveActiveTabId,
      toggle,
      openTab,
      close,
    }),
    [store, surfaceId, tabs.length, state.open, effectiveActiveTabId, toggle, openTab, close],
  );
}

/**
 * Declares one left-rail tab owned by the enclosing surface. Content stays in
 * the surface's React tree and portals into LeftRail while this surface owns
 * the left rail (whole-screen mode or main-region ownership).
 */
export function WholeScreenLeftTab({
  id,
  label,
  Icon,
  order,
  children,
}: WholeScreenLeftTabSpec & { children: ReactNode }) {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  const activeOwner = owner?.ownsLeftRail ? owner.surfaceId : null;
  const target = useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store && activeOwner ? store.leftTarget(activeOwner, id) : undefined),
    () => undefined,
  );

  useLayoutEffect(() => {
    if (!store || !activeOwner) return undefined;
    return store.attachLeftTab(activeOwner, { id, label, Icon, order });
  }, [store, activeOwner, id, label, Icon, order]);

  return target ? createPortal(children, target) : null;
}

/**
 * The list of a window: what it holds, its files, or its own groups ("lists").
 * It is a tab of the left rail, in the normal size too while the window stands
 * in the center. Only a rail that has a half for the open window takes "lists".
 */
export type WindowListKind = "contents" | "files" | "lists";

export function WindowList({
  kind,
  children,
  ...tab
}: Omit<WholeScreenLeftTabSpec, "id"> & { kind: WindowListKind; children: ReactNode }) {
  return (
    <WholeScreenLeftTab id={kind} {...tab}>
      <div className="lens-ws-companion" data-kind={kind}>{children}</div>
    </WholeScreenLeftTab>
  );
}

/** The rail shows the list this window hands over, so the window does not draw it a second time. */
export function useListInRail(kind: WindowListKind = "lists"): boolean {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => Boolean(store && owner?.ownsLeftRail && store.leftTarget(owner.surfaceId, kind)),
    () => false,
  );
}

/** Portal host rendered inside LeftRail for a surface's declared left tab. */
export function WholeScreenLeftTarget({
  owner,
  tabId,
}: {
  owner: string;
  tabId: string;
}) {
  const store = useContext(WholeScreenSlotsContext);
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (node && store) return store.mountLeftTarget(owner, tabId, node);
    return undefined;
  }, [node, owner, tabId, store]);
  return <div ref={setNode} className="lens-ws-left-slot" data-whole-screen-left-tab={tabId} />;
}

/**
 * Declares one right-drawer tool tab owned by the enclosing surface. Content
 * stays in the surface's React tree and portals into the workbench right drawer
 * while this surface is expanded into whole-screen mode.
 */
export function WholeScreenRightTab({
  id,
  label,
  badge,
  defaultOpen,
  order,
  children,
}: WholeScreenRightTabSpec & { children: ReactNode }) {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  const activeOwner = owner?.ownsRightDrawer ? owner.surfaceId : null;
  const target = useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store && activeOwner ? store.rightTarget(activeOwner, id) : undefined),
    () => undefined,
  );

  useLayoutEffect(() => {
    if (!store || !activeOwner) return undefined;
    return store.attachRightTab(activeOwner, { id, label, badge, defaultOpen, order });
  }, [store, activeOwner, id, label, badge, defaultOpen, order]);

  return target ? createPortal(children, target) : null;
}

/** True while the side column of this window stands in the right rail, so the window gives its room to the rest. */
export function useSideInRail(): boolean {
  return useContext(WholeScreenOwnerContext)?.ownsRightDrawer === true;
}

/**
 * The side column of a window. It stands where it is written; while the window is
 * large it is a tab of the right rail. Only its holder moves, so what is half
 * written in it, its scroll state and its running reads stay.
 */
export function WindowSide({
  id,
  label,
  badge,
  order,
  asked,
  className,
  children,
}: Omit<WholeScreenRightTabSpec, "defaultOpen"> & {
  /** What was asked for last. When it changes to something while the rail is shut or shows another tab, this one comes forward.
   * Give it something new at every press: who folds the rail away and presses the same row again wants it back. */
  asked?: unknown;
  /** Classes of the window its content is styled by, for the time it stands in the rail. */
  className?: string;
  children: ReactNode;
}) {
  const owner = useContext(WholeScreenOwnerContext);
  const store = useContext(WholeScreenSlotsContext);
  const activeOwner = store && owner?.ownsRightDrawer ? owner.surfaceId : null;
  const target = useSyncExternalStore(
    store?.subscribe ?? noop,
    () => (store && activeOwner ? store.rightTarget(activeOwner, id) : undefined),
    () => undefined,
  );
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const [holder] = useState(() => document.createElement("div"));

  useLayoutEffect(() => {
    if (!store || !activeOwner) return undefined;
    return store.attachRightTab(activeOwner, { id, label, badge, order });
  }, [store, activeOwner, id, label, badge, order]);
  // It was in use when the window became large, or it was asked for since.
  useLayoutEffect(() => {
    if (store && activeOwner) store.openRightTab(activeOwner, id);
  }, [store, activeOwner, id]);
  useLayoutEffect(() => {
    if (store && activeOwner && asked) store.openRightTab(activeOwner, id);
  }, [store, activeOwner, id, asked]);

  useLayoutEffect(() => {
    const parent = activeOwner ? target : place;
    holder.className = ["lens-window-side", activeOwner ? className : ""].filter(Boolean).join(" ");
    if (!parent) holder.remove();
    else if (holder.parentElement !== parent) parent.append(holder);
  }, [holder, place, target, activeOwner, className]);
  useLayoutEffect(() => () => holder.remove(), [holder]);

  return (
    <>
      <div ref={setPlace} className="lens-window-side" />
      {createPortal(children, holder)}
    </>
  );
}

/** Portal host rendered inside the regular right rail for one whole-screen tool tab. */
export function WholeScreenRightTarget({
  owner,
  tabId,
  shown,
}: {
  owner: string;
  tabId: string;
  shown: boolean;
}) {
  const store = useContext(WholeScreenSlotsContext);
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (node && store) return store.mountRightTarget(owner, tabId, node);
    return undefined;
  }, [node, owner, tabId, store]);
  useLayoutEffect(() => {
    if (node) node.inert = !shown;
  }, [node, shown]);
  useLayoutEffect(() => {
    if (!store) return undefined;
    if (shown) {
      store.setShownRightTab(owner, tabId);
      return () => {
        store.clearShownRightTab(owner, tabId);
      };
    }
    store.clearShownRightTab(owner, tabId);
    return undefined;
  }, [owner, shown, store, tabId]);
  return (
    <div
      ref={setNode}
      className="lens-ws-right-slot"
      data-whole-screen-right-tab={tabId}
      hidden={!shown || undefined}
      aria-hidden={!shown || undefined}
    />
  );
}

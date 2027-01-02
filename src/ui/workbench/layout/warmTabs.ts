import { createContext, createElement, useContext, useState, type ReactNode } from "react";
import type { SurfaceInstance, SurfaceKind } from "@/ui/workbench/protocol";

// ---------------------------------------------------------------------------
// Bounded tab keep-warm policy (window-and-panel-management Rules 4 & 8).
//
// Previously visited non-chat tabs stay mounted in hidden, inert panels so
// returning to an open tab is instant (< 100 ms, zero refetch storm) and
// preserves in-memory React state, unsent drafts, inner navigation, and scroll
// position.
//
// On desktop, chat tabs ("chat", presentation="chat", or Nexus conversation
// surfaces) are NEVER kept mounted in the background: drafts, scroll position,
// unread marks, and running sends live outside the component tree, and PACT
// loads history cleanly on reopen. Phone keeps its bounded kept copy.
//
// Memory bounds (aligned with ~750 MB ceiling):
// - Unvisited tabs are NEVER eagerly mounted (zero cold-start overhead).
// - Desktop caps: at most 4 mounted non-chat tabs per leaf (active + 3 warm),
//   at most 6 hidden warm background tabs across the entire workbench; zero
//   hidden warm chat tabs.
// - Phone caps: at most 2 mounted tabs per leaf (active + 1 warm), at most 2
//   hidden warm tabs globally (chats still allowed for phone kept copy).
// - Heavy native-resource caps (hidden warm tabs globally):
//   * browser (<webview> renderer process): at most 1 hidden warm tab
//   * terminal / shell (VT canvas + PTY view): at most 2 hidden warm tabs
// - Stateless pickers ("picker") are never kept warm in the background.
// - Closing or moving a tab evicts it immediately from its previous leaf.
// - Mounted tabs stay in stable insertion order (never reordered on focus) so
//   <webview>, <iframe>, and <canvas> elements are never reparented/reloaded.
// ---------------------------------------------------------------------------

export const MAX_WARM_TABS_PER_LEAF_DESKTOP = 4;
export const MAX_WARM_TABS_GLOBAL_DESKTOP = 6;
export const MAX_WARM_TABS_PER_LEAF_PHONE = 2;
export const MAX_WARM_TABS_GLOBAL_PHONE = 2;
export const MAX_WARM_BROWSER_TABS_GLOBAL = 1;
export const MAX_WARM_TERMINAL_TABS_GLOBAL = 2;

const NEVER_WARM_KINDS: ReadonlySet<SurfaceKind> = new Set<SurfaceKind>(["picker"]);

/** True for native chat surfaces and extension-backed conversation panes. */
export function isChatSurface(
  surface: Pick<SurfaceInstance, "kind" | "presentation" | "extensionSurfaceId"> | undefined,
): boolean {
  if (!surface) return false;
  return (
    surface.kind === "chat" ||
    surface.presentation === "chat" ||
    surface.extensionSurfaceId === "nexus-conversation"
  );
}

export type WarmTabLimits = Readonly<{
  maxPerLeaf: number;
  maxGlobal: number;
  maxWarmBrowsers?: number;
  maxWarmTerminals?: number;
  /** Whether inactive chat tabs may stay mounted in the background. */
  warmChats?: boolean;
}>;

export function defaultWarmTabLimits(phone: boolean): WarmTabLimits {
  return phone
    ? {
        maxPerLeaf: MAX_WARM_TABS_PER_LEAF_PHONE,
        maxGlobal: MAX_WARM_TABS_GLOBAL_PHONE,
        maxWarmBrowsers: MAX_WARM_BROWSER_TABS_GLOBAL,
        maxWarmTerminals: 1,
        warmChats: true,
      }
    : {
        maxPerLeaf: MAX_WARM_TABS_PER_LEAF_DESKTOP,
        maxGlobal: MAX_WARM_TABS_GLOBAL_DESKTOP,
        maxWarmBrowsers: MAX_WARM_BROWSER_TABS_GLOBAL,
        maxWarmTerminals: MAX_WARM_TERMINAL_TABS_GLOBAL,
        warmChats: false,
      };
}

export type WarmTabStats = Readonly<{
  leaves: number;
  totalMounted: number;
  activeCount: number;
  warmHiddenCount: number;
  warmByKind: Readonly<Record<string, number>>;
}>;

type LeafEntry = {
  /** Stable DOM insertion order of currently mounted surface IDs in this leaf. */
  order: string[];
  activeSurfaceId: string;
  /** Monotonic visit sequence per mounted surface ID (higher = more recent). */
  lastVisitedSeq: Map<string, number>;
  /** Last known SurfaceKind per mounted surface ID for heavy-cap accounting. */
  kinds: Map<string, SurfaceKind>;
  /** Cached snapshot for useSyncExternalStore referential stability. */
  snapshot: readonly string[];
  snapshotKey: string;
};

export interface WarmTabRegistry {
  /** Pure render-safe read: returns mounted IDs in stable insertion order, filtered to validTabIds and always containing activeSurfaceId. */
  readLeaf(
    leafId: string,
    activeSurfaceId: string,
    validTabIds: readonly string[],
    neverWarm?: (surfaceId: string) => boolean,
  ): readonly string[];
  /** Is this tab mounted in the leaf already, so that showing it builds nothing? */
  holds(leafId: string, surfaceId: string): boolean;
  /** Commit a leaf visit in useLayoutEffect, updating LRU state and enforcing per-leaf, heavy-kind, and global caps. */
  commitLeafVisit(
    leafId: string,
    activeSurfaceId: string,
    validTabIds: readonly string[],
    kindOf: (surfaceId: string) => SurfaceKind | undefined,
    limits: WarmTabLimits,
    neverWarm?: (surfaceId: string) => boolean,
  ): void;
  /** Release all warm tabs tracked for an unmounted leaf. */
  releaseLeaf(leafId: string): void;
  /** Subscribe to eviction updates for a single leaf. */
  subscribeLeaf(leafId: string, listener: () => void): () => void;
  /** Inspect current warm-tab counts (for telemetry and memory-budget tests). */
  stats(): WarmTabStats;
}

function isTerminalKind(kind: SurfaceKind | undefined): boolean {
  return kind === "terminal" || kind === "shell";
}

function arrayEquals(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createWarmTabRegistry(): WarmTabRegistry {
  const leaves = new Map<string, LeafEntry>();
  const leafListeners = new Map<string, Set<() => void>>();
  let visitSeq = 0;

  // Per-call read cache so render-phase readLeaf returns stable array identity
  // when neither the stored leaf order nor (activeSurfaceId, validTabIds) changed.
  const readCache = new Map<string, { key: string; ids: readonly string[] }>();

  const notifyLeaf = (leafId: string): void => {
    const listeners = leafListeners.get(leafId);
    if (!listeners) return;
    for (const listener of [...listeners]) listener();
  };

  const refreshLeafSnapshot = (leaf: LeafEntry): void => {
    const key = leaf.order.join("\0");
    if (key !== leaf.snapshotKey) {
      leaf.snapshotKey = key;
      leaf.snapshot = Object.freeze([...leaf.order]);
    }
  };

  const removeFromLeaf = (leaf: LeafEntry, surfaceId: string): boolean => {
    const idx = leaf.order.indexOf(surfaceId);
    if (idx < 0) return false;
    leaf.order.splice(idx, 1);
    leaf.lastVisitedSeq.delete(surfaceId);
    leaf.kinds.delete(surfaceId);
    refreshLeafSnapshot(leaf);
    return true;
  };

  const evictOldestInactiveGlobal = (
    predicate: (kind: SurfaceKind | undefined) => boolean,
    cap: number,
    changedLeaves: Set<string>,
  ): void => {
    for (;;) {
      let count = 0;
      let oldestLeafId: string | null = null;
      let oldestSurfaceId: string | null = null;
      let oldestSeq = Infinity;

      for (const [lid, leaf] of leaves.entries()) {
        for (const sid of leaf.order) {
          if (sid === leaf.activeSurfaceId) continue;
          const kind = leaf.kinds.get(sid);
          if (!predicate(kind)) continue;
          count += 1;
          const seq = leaf.lastVisitedSeq.get(sid) ?? 0;
          if (seq < oldestSeq) {
            oldestSeq = seq;
            oldestLeafId = lid;
            oldestSurfaceId = sid;
          }
        }
      }

      if (count <= cap || oldestLeafId === null || oldestSurfaceId === null) {
        return;
      }
      const targetLeaf = leaves.get(oldestLeafId);
      if (!targetLeaf || !removeFromLeaf(targetLeaf, oldestSurfaceId)) {
        return;
      }
      changedLeaves.add(oldestLeafId);
    }
  };

  return {
    readLeaf(leafId, activeSurfaceId, validTabIds, neverWarm) {
      const validSet = new Set(validTabIds);
      const stored = leaves.get(leafId);
      const result: string[] = [];
      if (stored) {
        for (const id of stored.order) {
          if (id === activeSurfaceId || (validSet.has(id) && !neverWarm?.(id))) {
            result.push(id);
          }
        }
      }
      if (!result.includes(activeSurfaceId)) {
        result.push(activeSurfaceId);
      }
      const key = result.join("\0");
      const cached = readCache.get(leafId);
      if (cached && cached.key === key) {
        return cached.ids;
      }
      const frozen = Object.freeze(result);
      readCache.set(leafId, { key, ids: frozen });
      return frozen;
    },

    holds: (leafId, surfaceId) => leaves.get(leafId)?.order.includes(surfaceId) ?? false,

    commitLeafVisit(leafId, activeSurfaceId, validTabIds, kindOf, limits, neverWarm) {
      const changedLeaves = new Set<string>();
      const validSet = new Set(validTabIds);
      let leaf = leaves.get(leafId);
      if (!leaf) {
        leaf = {
          order: [],
          activeSurfaceId,
          lastVisitedSeq: new Map(),
          kinds: new Map(),
          snapshot: Object.freeze([]),
          snapshotKey: "",
        };
        leaves.set(leafId, leaf);
      }
      const prevOrder = [...leaf.order];
      leaf.activeSurfaceId = activeSurfaceId;

      // 1. Prune closed/moved tabs and never-warm inactive kinds (including chats on desktop).
      const allowWarmChats = limits.warmChats !== false;
      for (const id of [...leaf.order]) {
        const kind = kindOf(id) ?? leaf.kinds.get(id);
        if (kind) leaf.kinds.set(id, kind);
        const keep =
          id === activeSurfaceId ||
          (validSet.has(id) &&
            !(kind && NEVER_WARM_KINDS.has(kind)) &&
            !(!allowWarmChats && kind === "chat") &&
            !neverWarm?.(id));
        if (!keep) {
          removeFromLeaf(leaf, id);
        }
      }

      // 2. Ensure activeSurfaceId is in stable insertion order and update its LRU timestamp.
      const activeKind = kindOf(activeSurfaceId);
      if (activeKind) leaf.kinds.set(activeSurfaceId, activeKind);
      if (!leaf.order.includes(activeSurfaceId)) {
        leaf.order.push(activeSurfaceId);
      }
      visitSeq += 1;
      leaf.lastVisitedSeq.set(activeSurfaceId, visitSeq);

      // 3. Enforce per-leaf cap (active + warm <= maxPerLeaf).
      const maxPerLeaf = Math.max(1, limits.maxPerLeaf);
      while (leaf.order.length > maxPerLeaf) {
        let oldestId: string | null = null;
        let oldestSeq = Infinity;
        for (const id of leaf.order) {
          if (id === activeSurfaceId) continue;
          const seq = leaf.lastVisitedSeq.get(id) ?? 0;
          if (seq < oldestSeq) {
            oldestSeq = seq;
            oldestId = id;
          }
        }
        if (oldestId === null) break;
        removeFromLeaf(leaf, oldestId);
      }

      refreshLeafSnapshot(leaf);
      if (!arrayEquals(prevOrder, leaf.order)) {
        changedLeaves.add(leafId);
      }

      // 4. Enforce heavy-kind global caps on hidden warm background tabs.
      const maxWarmBrowsers = Math.max(0, limits.maxWarmBrowsers ?? MAX_WARM_BROWSER_TABS_GLOBAL);
      evictOldestInactiveGlobal((k) => k === "browser", maxWarmBrowsers, changedLeaves);

      const maxWarmTerminals = Math.max(0, limits.maxWarmTerminals ?? MAX_WARM_TERMINAL_TABS_GLOBAL);
      evictOldestInactiveGlobal(isTerminalKind, maxWarmTerminals, changedLeaves);

      // 5. Enforce global hidden warm-tab cap across all leaves.
      const maxGlobal = Math.max(0, limits.maxGlobal);
      evictOldestInactiveGlobal(() => true, maxGlobal, changedLeaves);

      // What this leaf has drawn just now already holds the same tabs: told again, it would draw all of them twice.
      if (readCache.get(leafId)?.key === leaf.snapshotKey) changedLeaves.delete(leafId);
      for (const lid of changedLeaves) {
        notifyLeaf(lid);
      }
    },

    releaseLeaf(leafId) {
      const existed = leaves.delete(leafId);
      readCache.delete(leafId);
      if (existed) notifyLeaf(leafId);
    },

    subscribeLeaf(leafId, listener) {
      let set = leafListeners.get(leafId);
      if (!set) {
        set = new Set();
        leafListeners.set(leafId, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
        if (set!.size === 0 && leafListeners.get(leafId) === set) {
          leafListeners.delete(leafId);
        }
      };
    },

    stats() {
      let totalMounted = 0;
      let activeCount = 0;
      let warmHiddenCount = 0;
      const warmByKind: Record<string, number> = {};
      for (const leaf of leaves.values()) {
        totalMounted += leaf.order.length;
        for (const sid of leaf.order) {
          if (sid === leaf.activeSurfaceId) {
            activeCount += 1;
          } else {
            warmHiddenCount += 1;
            const kind = leaf.kinds.get(sid) ?? "unknown";
            warmByKind[kind] = (warmByKind[kind] ?? 0) + 1;
          }
        }
      }
      return Object.freeze({
        leaves: leaves.size,
        totalMounted,
        activeCount,
        warmHiddenCount,
        warmByKind: Object.freeze(warmByKind),
      });
    },
  };
}

const WarmTabRegistryContext = createContext<WarmTabRegistry | null>(null);

export function WarmTabRegistryProvider({
  registry,
  children,
}: {
  registry?: WarmTabRegistry;
  children: ReactNode;
}) {
  const inherited = useContext(WarmTabRegistryContext);
  const [fallback] = useState(createWarmTabRegistry);
  return createElement(
    WarmTabRegistryContext.Provider,
    { value: registry ?? inherited ?? fallback },
    children,
  );
}

export function useWarmTabRegistryOptional(): WarmTabRegistry | null {
  return useContext(WarmTabRegistryContext);
}

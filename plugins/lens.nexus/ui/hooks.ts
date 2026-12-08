// React glue for the framework-free store.
import { useCallback, useRef, useSyncExternalStore } from "react";
import type { NexusAgentSelector, NexusSnapshot, NexusStore } from "./store";
import type { NexusMember, NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";

export function useNexusSnapshot(store: NexusStore): NexusSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/**
 * Subscribe to structural fleet changes only when `structuralOnly` is true, or
 * to the full store when volatile presence/work fields affect list filtering.
 */
export function useNexusFleetSnapshot(
  store: NexusStore,
  structuralOnly: boolean,
): NexusSnapshot {
  const versionRef = useRef(0);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const notify = () => {
        versionRef.current += 1;
        onStoreChange();
      };
      if (structuralOnly && typeof store.subscribeFleetStructure === "function") {
        return store.subscribeFleetStructure(notify);
      }
      return store.subscribe(notify);
    },
    [store, structuralOnly],
  );
  useSyncExternalStore(
    subscribe,
    () => versionRef.current,
    () => 0,
  );
  return store.getSnapshot();
}

/**
 * Subscribe only to structural fleet changes (member additions/removals/renames/jobRole,
 * threads, Gateway status/offline/loading/errors/epochs). Volatile single-agent status
 * updates (presence, currentWork, subagents) do NOT trigger a re-render (T-1154/T-1159).
 */
export function useNexusFleetStructure(store: NexusStore): NexusSnapshot {
  return useNexusFleetSnapshot(store, true);
}

/**
 * Subscribe only to ONE agent's status/runtime changes (plus Gateway connection/authority
 * transitions). Status changes on any other agent do NOT re-render this consumer (T-1154/T-1159).
 */
export function useNexusAgentSnapshot(
  store: NexusStore,
  selector: NexusAgentSelector,
): NexusSnapshot {
  const sid = selector.sessionId?.trim() || null;
  const aid = selector.agentId?.trim() || null;
  const name = selector.name?.trim() || null;
  const versionRef = useRef(0);
  const snapshotRef = useRef<NexusSnapshot>(store.getSnapshot());
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const notify = () => {
        versionRef.current += 1;
        snapshotRef.current = store.getSnapshot();
        onStoreChange();
      };
      if (typeof store.subscribeAgent === "function") {
        return store.subscribeAgent({ sessionId: sid, agentId: aid, name }, notify);
      }
      return store.subscribe(notify);
    },
    [store, sid, aid, name],
  );
  useSyncExternalStore(
    subscribe,
    () => versionRef.current,
    () => 0,
  );
  return store.getSnapshot();
}

const NOOP_STORE_SUB = () => () => {};

/**
 * Read one live member row + its matching fleet runtime from `NexusStore`,
 * re-rendering ONLY when THAT member or its runtime (or Gateway authority)
 * changes (T-1154/T-1159).
 */
export function useNexusAgentEntry(
  store: NexusStore | null | undefined,
  initialMember: NexusMember,
  initialRuntime: NexusRuntime | null = null,
): { member: NexusMember; runtime: NexusRuntime | null } {
  const sid = initialMember.sessionId?.trim() || null;
  const aid = initialMember.agentId?.trim() || null;
  const name = initialMember.name?.trim() || null;
  const versionRef = useRef(0);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!store) return NOOP_STORE_SUB();
      const notify = () => {
        versionRef.current += 1;
        onStoreChange();
      };
      if (typeof store.subscribeAgent === "function") {
        return store.subscribeAgent({ sessionId: sid, agentId: aid, name }, notify);
      }
      return store.subscribe(notify);
    },
    [store, sid, aid, name],
  );
  useSyncExternalStore(
    subscribe,
    () => versionRef.current,
    () => 0,
  );
  if (!store) return { member: initialMember, runtime: initialRuntime };
  const snap = store.getSnapshot();
  const liveMember =
    (sid ? snap.members.find((m) => m.sessionId === sid) : undefined) ??
    (aid ? snap.members.find((m) => m.agentId === aid) : undefined) ??
    (name ? snap.members.find((m) => m.name === name) : undefined) ??
    initialMember;
  const liveRuntime =
    (liveMember.agentId && liveMember.sessionId
      ? snap.runtimes.find(
          (rt) => rt.agentId === liveMember.agentId && rt.runtimeId === liveMember.sessionId,
        )
      : undefined) ?? initialRuntime;
  return { member: liveMember, runtime: liveRuntime };
}

/**
 * Read one live member row from `NexusStore`, re-rendering ONLY when THAT member
 * (or Gateway authority) changes (T-1154/T-1159).
 */
export function useNexusMember(
  store: NexusStore,
  initial: NexusMember,
): NexusMember {
  return useNexusAgentEntry(store, initial, null).member;
}

/** Re-renders when the operator identity changes (wizard completes or is
 * dismissed via its [x]). */
export function useIdentityVersion(ui: NexusUi): number {
  return useSyncExternalStore(
    (cb) => ui.onIdentityChange(cb),
    () => (ui.needsFirstBoot() ? 1 : 0) | (ui.showFirstBootWizard() ? 2 : 0),
  );
}

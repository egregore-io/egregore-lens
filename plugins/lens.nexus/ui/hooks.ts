// React glue for the framework-free store.
import { useCallback, useRef, useSyncExternalStore } from "react";
import { useVisibleExternalStore } from "@/ui/workbench/layout/surfaceVisibility";
import type { NexusAgentSelector, NexusSnapshot, NexusStore } from "./store";
import { isLocalityCompatibleRuntime, type NexusMember, type NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";

export function useNexusSnapshot(store: NexusStore): NexusSnapshot {
  return useVisibleExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot, {
    transition: true,
  });
}

/**
 * Subscribe to structural fleet changes only when `structuralOnly` is true, or
 * to the full store when volatile presence/work fields affect list filtering.
 * Uses pure store-owned version snapshots so mutations between render and
 * subscribe are never missed by `useSyncExternalStore`.
 */
export function useNexusFleetSnapshot(
  store: NexusStore,
  structuralOnly: boolean,
): NexusSnapshot {
  const useStructure =
    structuralOnly &&
    typeof store.subscribeFleetStructure === "function" &&
    typeof store.getStructureVersion === "function";
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      useStructure ? store.subscribeFleetStructure(onStoreChange) : store.subscribe(onStoreChange),
    [store, useStructure],
  );
  const getSelection = useCallback(
    () => (useStructure ? store.getStructureVersion() : store.getSnapshot()),
    [store, useStructure],
  );
  useVisibleExternalStore(subscribe, getSelection, getSelection, { transition: true });
  return store.getSnapshot();
}

/**
 * Subscribe only to structural fleet changes (member additions/removals/renames/jobRole,
 * threads, Gateway status/offline/loading/errors/epochs). Volatile single-agent status
 * updates (presence, currentWork, subagents) do NOT trigger a re-render.
 */
export function useNexusFleetStructure(store: NexusStore): NexusSnapshot {
  return useNexusFleetSnapshot(store, true);
}

/**
 * Subscribe only to ONE agent's status/runtime changes (plus Gateway connection/authority
 * transitions). Status changes on any other agent do NOT re-render this consumer.
 */
export function useNexusAgentSnapshot(
  store: NexusStore,
  selector: NexusAgentSelector,
): NexusSnapshot {
  const sid = selector.sessionId?.trim() || null;
  const aid = selector.agentId?.trim() || null;
  const name = selector.name?.trim() || null;
  const hasScoped =
    typeof store.subscribeAgent === "function" &&
    typeof store.getAgentVersion === "function";
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      hasScoped
        ? store.subscribeAgent({ sessionId: sid, agentId: aid, name }, onStoreChange)
        : store.subscribe(onStoreChange),
    [store, hasScoped, sid, aid, name],
  );
  const getSelection = useCallback(
    () =>
      hasScoped
        ? store.getAgentVersion({ sessionId: sid, agentId: aid, name })
        : store.getSnapshot(),
    [store, hasScoped, sid, aid, name],
  );
  useVisibleExternalStore(subscribe, getSelection, getSelection, { transition: true });
  return store.getSnapshot();
}

const NOOP_STORE_SUB = () => () => {};

function isRemotePeer(member: Pick<NexusMember, "remote" | "node">): boolean {
  return Boolean(member.remote || (typeof member.node === "string" && member.node.trim().length > 0));
}

function samePeerScope(
  a: Pick<NexusMember, "remote" | "node">,
  b: Pick<NexusMember, "remote" | "node">,
): boolean {
  const aRemote = isRemotePeer(a);
  const bRemote = isRemotePeer(b);
  if (aRemote !== bRemote) return false;
  return (a.node?.trim() || null) === (b.node?.trim() || null);
}

function resolveAgentEntryFromSnapshot(
  snap: NexusSnapshot,
  initialMember: NexusMember,
  initialRuntime: NexusRuntime | null,
  sid: string | null,
  aid: string | null,
  name: string | null,
): { member: NexusMember; runtime: NexusRuntime | null } {
  const liveMember =
    (sid ? snap.members.find((m) => samePeerScope(m, initialMember) && m.sessionId === sid) : undefined) ??
    (aid ? snap.members.find((m) => samePeerScope(m, initialMember) && m.agentId === aid) : undefined) ??
    (name ? snap.members.find((m) => samePeerScope(m, initialMember) && m.name === name) : undefined) ??
    initialMember;
  // Remote peers must never bind to a local runtime (and local members must never
  // bind to a remote runtime) even when agentId/sessionId collide.
  const liveRuntime =
    (liveMember.agentId && liveMember.sessionId
      ? snap.runtimes.find(
          (rt) =>
            isLocalityCompatibleRuntime(liveMember, rt) &&
            rt.agentId === liveMember.agentId &&
            rt.runtimeId === liveMember.sessionId,
        )
      : undefined) ??
    (initialRuntime && isLocalityCompatibleRuntime(liveMember, initialRuntime)
      ? initialRuntime
      : null);
  return { member: liveMember, runtime: liveRuntime };
}

/**
 * Read one live member row + its matching fleet runtime from `NexusStore`,
 * re-rendering ONLY when THAT member or its runtime (or Gateway authority)
 * changes.
 */
export function useNexusAgentEntry(
  store: NexusStore | null | undefined,
  initialMember: NexusMember,
  initialRuntime: NexusRuntime | null = null,
): { member: NexusMember; runtime: NexusRuntime | null } {
  const sid = initialMember.sessionId?.trim() || null;
  const aid = initialMember.agentId?.trim() || null;
  const name = initialMember.name?.trim() || null;
  const hasScoped = Boolean(
    store &&
      typeof store.subscribeAgent === "function" &&
      typeof store.getAgentVersion === "function",
  );
  // For mock/custom stores that omit `subscribeAgent`/`getAgentVersion`, derive
  // a per-agent selection token directly from `store.getSnapshot()` so sibling
  // rows stay isolated AND render-to-subscribe mutations are never missed.
  const fallbackTokenRef = useRef<{
    token: number;
    member: NexusMember;
    runtime: NexusRuntime | null;
    status: NexusSnapshot["status"];
    gatewayOffline: boolean | undefined;
    sourceEpoch: number | undefined;
    rosterEpoch: number | null | undefined;
  } | null>(null);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!store) return NOOP_STORE_SUB();
      if (hasScoped) {
        return store.subscribeAgent({ sessionId: sid, agentId: aid, name }, onStoreChange);
      }
      return store.subscribe(onStoreChange);
    },
    [store, hasScoped, sid, aid, name],
  );
  const getSelection = useCallback(() => {
    if (!store) return "";
    if (hasScoped) {
      return store.getAgentVersion({ sessionId: sid, agentId: aid, name });
    }
    const snap = store.getSnapshot();
    const resolved = resolveAgentEntryFromSnapshot(
      snap,
      initialMember,
      initialRuntime,
      sid,
      aid,
      name,
    );
    const prev = fallbackTokenRef.current;
    if (
      prev &&
      prev.member === resolved.member &&
      prev.runtime === resolved.runtime &&
      prev.status === snap.status &&
      prev.gatewayOffline === snap.gatewayOffline &&
      prev.sourceEpoch === snap.sourceEpoch &&
      prev.rosterEpoch === snap.rosterEpoch
    ) {
      return prev.token;
    }
    const nextToken = (prev?.token ?? 0) + 1;
    fallbackTokenRef.current = {
      token: nextToken,
      member: resolved.member,
      runtime: resolved.runtime,
      status: snap.status,
      gatewayOffline: snap.gatewayOffline,
      sourceEpoch: snap.sourceEpoch,
      rosterEpoch: snap.rosterEpoch,
    };
    return nextToken;
  }, [store, hasScoped, initialMember, initialRuntime, sid, aid, name]);
  useSyncExternalStore(subscribe, getSelection, getSelection);
  if (!store) return { member: initialMember, runtime: initialRuntime };
  return resolveAgentEntryFromSnapshot(
    store.getSnapshot(),
    initialMember,
    initialRuntime,
    sid,
    aid,
    name,
  );
}

/**
 * Read one live member row from `NexusStore`, re-rendering ONLY when THAT member
 * (or Gateway authority) changes.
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

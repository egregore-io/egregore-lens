// Event-driven auto-reattach for ALREADY-open agent terminals after Restart or Resume.
// Never uses timers or polling, and never opens a terminal that was not already open.

import {
  exactRuntimeForAgentLifecycle,
  isRuntimeStoppedOrOffline,
} from "./agentLifecycle";
import type { NexusMember, NexusRuntime } from "./model";
import { normalizeGatewayUrl } from "./runtimeSnapshotState";
import { remoteNodeOf } from "./model";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";

export type OpenTerminalTarget = {
  readonly gatewayUrl: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly node: string | null;
};

export type OpenTerminalEntry = {
  readonly endpoint: TerminalEndpointRef;
  readonly target: OpenTerminalTarget;
};

export type RuntimeStartSignature = {
  readonly incarnationId: string | null;
  readonly incarnationRevision: number;
  readonly stopped: boolean;
};

export function runtimeStartSignature(
  member: Pick<NexusMember, "presence"> | null | undefined,
  runtime:
    | Pick<
        NexusRuntime,
        "active" | "presence" | "stoppedAt" | "supervisionReport" | "incarnation" | "incarnationRevision"
      >
    | null
    | undefined,
): RuntimeStartSignature {
  const incarnationId =
    typeof runtime?.incarnation?.id === "string" && runtime.incarnation.id.trim()
      ? runtime.incarnation.id.trim()
      : null;
  const incarnationRevision =
    typeof runtime?.incarnationRevision === "number" &&
    Number.isSafeInteger(runtime.incarnationRevision) &&
    runtime.incarnationRevision > 0
      ? runtime.incarnationRevision
      : 0;
  const stopped = runtime
    ? isRuntimeStoppedOrOffline(member, runtime)
    : !member || isRuntimeStoppedOrOffline(member, null);
  return { incarnationId, incarnationRevision, stopped };
}

/** True only when an already-open terminal should re-attach on a new runtime start event. */
export function shouldReattachTerminal(
  prev: RuntimeStartSignature | undefined,
  next: RuntimeStartSignature,
): boolean {
  if (!prev || next.stopped) return false;
  if (prev.stopped) return true;
  if (next.incarnationId !== null && prev.incarnationId !== null && next.incarnationId !== prev.incarnationId) {
    return true;
  }
  if (prev.incarnationId === null && next.incarnationId !== null) {
    return true;
  }
  if (prev.incarnationRevision > 0 && next.incarnationRevision > prev.incarnationRevision) {
    return true;
  }
  return false;
}

type StoreSnapshotLike = {
  readonly status?: { readonly gatewayUrl?: string | null } | null;
  readonly members: readonly NexusMember[];
  readonly runtimes: readonly NexusRuntime[];
};

type StoreLike = {
  getSnapshot(): StoreSnapshotLike;
  subscribe(listener: () => void): () => void;
};

function findMemberForTarget(
  snapshot: StoreSnapshotLike,
  target: OpenTerminalTarget,
): NexusMember | null {
  const normalizedTargetGw = normalizeGatewayUrl(target.gatewayUrl);
  const currentGw = normalizeGatewayUrl(snapshot.status?.gatewayUrl ?? "");
  if (!normalizedTargetGw || currentGw !== normalizedTargetGw) return null;
  return (
    snapshot.members.find(
      (row) =>
        row.agentId === target.agentId &&
        row.sessionId === target.sessionId &&
        (remoteNodeOf(row) ?? null) === target.node,
    ) ?? null
  );
}

/**
 * Subscribe to runtime snapshot events and trigger `retry(endpoint)` for any
 * ALREADY-open agent terminal whose runtime starts a new incarnation or returns
 * from stopped to running. Zero timers, zero polling, never opens new terminals.
 */
export function attachTerminalLifecycleSync(options: {
  readonly store: StoreLike;
  readonly listOpenEndpoints: () => readonly OpenTerminalEntry[];
  readonly subscribeOpenEndpoints?: (listener: () => void) => () => void;
  readonly retry: (endpoint: TerminalEndpointRef) => void;
}): () => void {
  const { store, listOpenEndpoints, subscribeOpenEndpoints, retry } = options;
  const seen = new Map<string, RuntimeStartSignature>();

  const reconcile = () => {
    const open = listOpenEndpoints();
    if (open.length === 0) {
      seen.clear();
      return;
    }
    const snapshot = store.getSnapshot();
    const activeIds = new Set<string>();
    for (const entry of open) {
      const key = entry.endpoint.endpointId;
      activeIds.add(key);
      const member = findMemberForTarget(snapshot, entry.target);
      if (!member) continue;
      const runtime = exactRuntimeForAgentLifecycle(member, snapshot.runtimes);
      const next = runtimeStartSignature(member, runtime);
      const prev = seen.get(key);
      seen.set(key, next);
      if (shouldReattachTerminal(prev, next)) {
        retry(entry.endpoint);
      }
    }
    for (const key of seen.keys()) {
      if (!activeIds.has(key)) seen.delete(key);
    }
  };

  reconcile();
  const unsubOpen = subscribeOpenEndpoints ? subscribeOpenEndpoints(reconcile) : null;
  const unsubStore = store.subscribe(reconcile);
  return () => {
    unsubOpen?.();
    unsubStore();
  };
}

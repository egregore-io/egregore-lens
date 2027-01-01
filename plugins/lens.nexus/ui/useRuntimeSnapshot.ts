import { useEffect, useMemo, useRef, useState } from "react";
import type { PluginContext } from "./plugin-api";
import {
  acquireRuntimeWatch,
  localRuntimeTargetState,
  runtimeStreamKnown,
  subscribeLocalRuntimeTargetState,
} from "./runtimeWatchHub";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import type { RuntimeReportBinding } from "./runtimeReportState";
import { createRuntimeSnapshotState, normalizeGatewayUrl, reduceRuntimeSnapshotState, restartRuntimeSnapshotState, type RuntimeSnapshotState } from "./runtimeSnapshotState";
import { nextCompactionEpoch } from "./sessionStreamStore";
import { clearCachedRuntimeSnapshot, writeCachedRuntimeSnapshot } from "./nexusStatusCache";

// Only a newly accepted live frame proves recovery. Joining a watch or
// replaying its cached state must never give old evidence a new timestamp.
const arrivals = new WeakMap<object, number>();
export function runtimeFrameArrival(runtime: object): number | undefined {
  return arrivals.get(runtime);
}

export function useRuntimeSnapshot(
  ctx: Pick<PluginContext, "events" | "backend" | "fail">,
  binding: RuntimeReportBinding | undefined,
  sourceEpoch?: number,
  viewerKey?: string,
): RuntimeSnapshotState | undefined {
  const rawGatewayUrl = binding ? normalizeGatewayUrl(binding.gatewayUrl) : "";
  const [, onLocalSourceChange] = useState(0);
  useEffect(
    () => subscribeLocalRuntimeTargetState(ctx, () => onLocalSourceChange((value) => value + 1)),
    [ctx],
  );
  const localWatch = Boolean(
    binding && localRuntimeTargetState(ctx, rawGatewayUrl, binding.agentId) === "local",
  );
  const gatewayUrl = !localWatch && isBridgeOnlyAuthority(rawGatewayUrl) ? "" : rawGatewayUrl;
  const owner = useMemo(
    () => ({ binding: binding && gatewayUrl ? { ...binding, gatewayUrl } : undefined, sourceEpoch, viewerKey, localWatch }),
    [ctx, gatewayUrl, binding?.agentId, binding?.runtimeId, sourceEpoch, viewerKey, localWatch],
  );
  const [current, setCurrent] = useState<{ owner: object; state: RuntimeSnapshotState }>();
  const streamSupportedRef = useRef(false);
  const pendingState = useMemo(
    () => (owner.binding ? createRuntimeSnapshotState(owner.binding) : undefined),
    [owner],
  );
  useEffect(() => {
    const target = owner.binding;
    const targetViewerKey = owner.viewerKey;
    if (!target || (!ctx.events && !owner.localWatch)) return;
    const initial = createRuntimeSnapshotState(target);
    let live = true;
    const remember = (next: RuntimeSnapshotState, value: Record<string, unknown>) => {
        // Persist accepted runtime snapshots in memory (debounced to storage)
        // isolated by (gatewayUrl, viewerKey, agentId, runtimeId) so Session Brief
        // and chat headers paint immediately on open, reload, or reconnect.
        if (targetViewerKey !== undefined) {
          if (next.phase === "ready" && next.runtimes) {
            writeCachedRuntimeSnapshot(
              target.gatewayUrl,
              target.agentId,
              target.runtimeId,
              {
                runtime: next.runtime ?? null,
                runtimes: next.runtimes,
              },
              targetViewerKey,
            );
          } else if (
            value.kind === "frame" &&
            value.frame &&
            typeof value.frame === "object" &&
            (value.frame as Record<string, unknown>).t === "runtime.unavailable"
          ) {
            const reason = (value.frame as Record<string, unknown>).reason;
            if (reason === "unauthorized" || reason === "notFound") {
              clearCachedRuntimeSnapshot(
                target.gatewayUrl,
                target.agentId,
                target.runtimeId,
                targetViewerKey,
              );
            }
          }
        }
    };
    const accept = (event: unknown) => {
      if (!live || !event || typeof event !== "object") return;
      const value = event as Record<string, unknown>;
      const observedAt = Date.now();
      setCurrent(previous => {
        const next = reduceRuntimeSnapshotState(previous?.owner === owner ? previous.state : initial, event);
        remember(next, value);
        if (next.runtime && next.runtime !== previous?.state.runtime && !arrivals.has(next.runtime)) {
          arrivals.set(next.runtime, observedAt);
        }
        return { owner, state: next };
      });
    };
    // on join, the shared watch hands the state an always-on
    // consumer with this binding holds (the same reducer, folded by the hub).
    const seed = (state: RuntimeSnapshotState) => {
      if (!live) return;
      remember(state, {});
      setCurrent({ owner, state });
    };
    const awaitSnapshot = () => {
      if (!live) return;
      setCurrent(previous => ({ owner, state: previous?.owner === owner
        ? restartRuntimeSnapshotState(previous.state)
        : initial }));
    };
    // story 2 r2: one shared watch per agent lane (runtimeWatchHub);
    // this consumer only reduces its events for its own runtime and viewer.
    awaitSnapshot();
    const release = acquireRuntimeWatch(
      ctx,
      { gatewayUrl: target.gatewayUrl, agentId: target.agentId },
      owner.sourceEpoch,
      {
        binding: target,
        onSeed: seed,
        onEvent: accept,
        onRestart: awaitSnapshot,
        onFailed: () => {
          if (!live) return;
          setCurrent(previous => ({ owner, state: { ...(previous?.owner === owner ? previous.state : initial), phase: "unavailable", awaitingRecovery: true, compactionInvalidatedEpoch: nextCompactionEpoch() } }));
        },
      },
    );
    if (!release) {
      // Older hosts have no declared runtime stream. Their REST view stays Snapshot-only.
      live = false;
      setCurrent(undefined);
      return;
    }
    streamSupportedRef.current = true;
    return () => {
      live = false;
      release();
    };
  }, [ctx, owner]);
  if (current?.owner === owner) return current.state;
  return streamSupportedRef.current || runtimeStreamKnown(ctx) ? pendingState : undefined;
}

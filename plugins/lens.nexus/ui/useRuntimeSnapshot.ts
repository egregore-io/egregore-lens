import { useEffect, useMemo, useRef, useState } from "react";
import type { PluginContext, Unsubscribe } from "./plugin-api";
import type { RuntimeReportBinding } from "./runtimeReportState";
import { createRuntimeSnapshotState, normalizeGatewayUrl, reduceRuntimeSnapshotState, type RuntimeSnapshotState } from "./runtimeSnapshotState";
import { nextCompactionEpoch } from "./sessionStreamStore";
import { clearCachedRuntimeSnapshot, writeCachedRuntimeSnapshot } from "./nexusStatusCache";

export function useRuntimeSnapshot(
  ctx: Pick<PluginContext, "events" | "backend" | "fail">,
  binding: RuntimeReportBinding | undefined,
  sourceEpoch?: number,
  viewerKey?: string,
): RuntimeSnapshotState | undefined {
  const gatewayUrl = binding ? normalizeGatewayUrl(binding.gatewayUrl) : "";
  const owner = useMemo(
    () => ({ binding: binding && gatewayUrl ? { ...binding, gatewayUrl } : undefined, sourceEpoch, viewerKey }),
    [ctx, gatewayUrl, binding?.agentId, binding?.runtimeId, sourceEpoch, viewerKey],
  );
  const [current, setCurrent] = useState<{ owner: object; state: RuntimeSnapshotState }>();
  const [watchEpoch, setWatchEpoch] = useState(0);
  const streamSupportedRef = useRef(false);
  const pendingState = useMemo(
    () => (owner.binding ? createRuntimeSnapshotState(owner.binding) : undefined),
    [owner],
  );
  useEffect(() => {
    const target = owner.binding;
    const targetViewerKey = owner.viewerKey;
    if (!target || !ctx.events) return;
    const watchId = crypto.randomUUID();
    let cancelled = false, started = false, settled = false, failed = false;
    let restart: ReturnType<typeof setTimeout> | undefined;
    let listener: Unsubscribe;
    const initial = createRuntimeSnapshotState(target);
    try {
      listener = ctx.events.on("runtime-snapshot", (event: unknown) => {
        if (cancelled || failed || !event || typeof event !== "object" || (event as Record<string, unknown>).watchId !== watchId) return;
        const value = event as Record<string, unknown>;
        if (value.kind === "closed" && typeof value.gatewayUrl === "string" && normalizeGatewayUrl(value.gatewayUrl) === target.gatewayUrl && value.agentId === target.agentId && !restart) {
          // Authentication/source replacement revokes the backend reader. Reacquire current
          // credentials in a fresh command; never mutate or revive the old watch.
          restart = setTimeout(() => setWatchEpoch(epoch => epoch + 1), 1000);
        }
        setCurrent(previous => {
          const next = reduceRuntimeSnapshotState(previous?.owner === owner ? previous.state : initial, event);
          // T-1159: Persist accepted runtime snapshots in memory (debounced to storage)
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
          return { owner, state: next };
        });
      });
    } catch {
      // Older hosts have no declared runtime stream. Their REST view stays Snapshot-only.
      return;
    }
    if (!listener.ready) { listener(); return; }
    streamSupportedRef.current = true;
    setCurrent(previous => ({ owner, state: previous?.owner === owner
      ? { ...previous.state, phase: "awaitingSnapshot", closed: false, generation: 0, sequence: 0, subscriptionId: "",
          report: { ...previous.state.report, phase: "awaitingSnapshot" } }
      : initial }));
    const unwatch = () => {
      void ctx.backend.invoke("runtime_unwatch", { watchId }).catch(error => ctx.fail("runtime_unwatch", error));
    };
    void listener.ready.then(async () => {
      if (cancelled) return;
      started = true;
      try {
        await ctx.backend.invoke("runtime_watch", { watchId, gatewayUrl: target.gatewayUrl, agentId: target.agentId });
      } finally {
        settled = true;
        if (cancelled) unwatch();
      }
    }).catch(error => {
      if (!cancelled) {
        failed = true;
        listener();
        if (started) unwatch();
        setCurrent(previous => ({ owner, state: { ...(previous?.owner === owner ? previous.state : initial), phase: "unavailable", awaitingRecovery: true, compactionInvalidatedEpoch: nextCompactionEpoch() } }));
        ctx.fail("runtime_watch", error);
      }
    });
    return () => {
      cancelled = true;
      clearTimeout(restart);
      listener();
      // An IPC start can finish after unmount; its finally owns that exact cleanup.
      if (started && settled) unwatch();
    };
  }, [ctx, owner, watchEpoch]);
  if (current?.owner === owner) return current.state;
  return streamSupportedRef.current ? pendingState : undefined;
}

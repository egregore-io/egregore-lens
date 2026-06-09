import {
  useCallback,
  useEffect,
  useRef,
} from "react";
import type { LensRuntimeContract } from "@/runtime";
import type { InitResult } from "@/runtime/types/sessions";
import { persistSnapshotCache } from "./scaffolds";
import { traceWorkspace } from "./trace";

export function useSessionNavigationRuntime(runtime: LensRuntimeContract) {
  const navigationEpochRef = useRef(0);
  const navigationClientIdRef = useRef(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const hydrationPromiseRef = useRef<{
    sessionId: string;
    epoch: number | undefined;
    promise: Promise<InitResult>;
  } | null>(null);
  const backgroundHydrationTimerRef = useRef<number | null>(null);

  const clearBackgroundHydrationTimer = useCallback(() => {
    if (backgroundHydrationTimerRef.current === null) return;
    window.clearTimeout(backgroundHydrationTimerRef.current);
    backgroundHydrationTimerRef.current = null;
  }, []);

  const clearHydrationPromise = useCallback(() => {
    hydrationPromiseRef.current = null;
  }, []);

  const advanceNavigationEpoch = useCallback(() => {
    navigationEpochRef.current += 1;
    hydrationPromiseRef.current = null;
    return navigationEpochRef.current;
  }, []);

  const loadMountedSession = useCallback(
    (id: string, epoch: number | undefined): Promise<InitResult> => {
      const existing = hydrationPromiseRef.current;
      if (existing?.sessionId === id && existing.epoch === epoch) {
        traceWorkspace("hydrate:reuse", { sessionId: id });
        return existing.promise;
      }

      traceWorkspace("hydrate:start", { sessionId: id, epoch });
      const promise = runtime.sessions
        .load(id, epoch, navigationClientIdRef.current)
        .then((init) => {
          traceWorkspace("hydrate:done", {
            sessionId: id,
            returnedSessionId: init.session_id,
            agentId: init.agent_id,
            messageCount: init.snapshot.messages?.length ?? null,
            running: init.running ?? false,
          });
          persistSnapshotCache(init.session_id ?? id, init.snapshot);
          return init;
        })
        .catch((error) => {
          traceWorkspace("hydrate:error", {
            sessionId: id,
            error: String(error),
          });
          throw error;
        })
        .finally(() => {
          if (hydrationPromiseRef.current?.promise === promise) {
            hydrationPromiseRef.current = null;
          }
        });

      hydrationPromiseRef.current = { sessionId: id, epoch, promise };
      return promise;
    },
    [runtime],
  );

  useEffect(() => clearBackgroundHydrationTimer, [clearBackgroundHydrationTimer]);

  return {
    advanceNavigationEpoch,
    backgroundHydrationTimerRef,
    clearBackgroundHydrationTimer,
    clearHydrationPromise,
    hydrationPromiseRef,
    loadMountedSession,
    navigationClientIdRef,
    navigationEpochRef,
  };
}

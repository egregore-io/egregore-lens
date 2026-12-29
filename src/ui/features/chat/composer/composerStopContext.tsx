import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ChatContract } from "@/ui/workbench/contracts";
import { dismissToast } from "@/stores/toasts";
import { surfaceUserActionError } from "@/stores/userActions";

type StopResult = { alreadyIdle?: boolean; stopped?: boolean };
export type StopFeedbackPhase = "idle" | "stopping" | "stopped" | "failed";

/** How long Lens waits for Nexus to confirm turn end after Stop before surfacing Retry. */
export const STOP_CONFIRMATION_TIMEOUT_MS = 6_000;
/** How long the transient "Stopped" confirmation lingers after Nexus confirms idle. */
export const STOPPED_CONFIRMATION_LINGER_MS = 2_500;

export type ComposerStopCoordinator = {
  laneKey: string;
  /** True while the Stop RPC itself is in flight (guards the Stop button against double-clicks). */
  stopping: boolean;
  /** Optimistic + confirmed UI feedback phase for the composer status strip. */
  stopPhase: StopFeedbackPhase;
  stopError: string | null;
  canStop: boolean;
  isStopping: () => boolean;
  dismissStopFeedback: () => void;
  requestStop: (options?: {
    disabled?: boolean;
    stopHandler?: (() => Promise<void | StopResult> | void) | undefined;
  }) => Promise<void>;
};

const ComposerStopContext = createContext<ComposerStopCoordinator | null>(null);

export function composerStopLaneKey(contract: ChatContract): string {
  const { chatId, sessionId, agentId, sourceKey } = contract.core.identity;
  return [
    chatId,
    sessionId ?? "",
    agentId ?? "",
    sourceKey ?? "",
  ].join("\u0000");
}

type LaneFeedbackState = {
  phase: StopFeedbackPhase;
  error: string | null;
};

const IDLE_FEEDBACK: LaneFeedbackState = { phase: "idle", error: null };

function formatPlainStopError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Could not confirm the turn stopped.";
  if (
    /^stop_failed:/i.test(trimmed) ||
    /still running after interrupt/i.test(trimmed)
  ) {
    return "Could not confirm the turn stopped. It may still be finishing.";
  }
  return trimmed;
}

export function useComposerStopCoordinator(
  contract: ChatContract,
  fallbackStop?: (() => Promise<void | StopResult> | void) | undefined,
  options?: {
    confirmationTimeoutMs?: number;
    stoppedLingerMs?: number;
  },
): ComposerStopCoordinator {
  const laneKey = composerStopLaneKey(contract);
  const stopHandler = contract.core.composer.stop ?? fallbackStop;
  const readonly = contract.core.composer.readonly;
  const inFlight = contract.core.lifecycle.inFlight;
  const confirmationTimeoutMs =
    options?.confirmationTimeoutMs ?? STOP_CONFIRMATION_TIMEOUT_MS;
  const stoppedLingerMs =
    options?.stoppedLingerMs ?? STOPPED_CONFIRMATION_LINGER_MS;

  const inFlightLanesRef = useRef<Set<string>>(new Set());
  const stopPhaseByLaneRef = useRef<Map<string, StopFeedbackPhase>>(new Map());
  const laneInFlightRef = useRef<Map<string, boolean>>(new Map());
  const prevInFlightByLaneRef = useRef<Map<string, boolean>>(new Map());
  laneInFlightRef.current.set(laneKey, inFlight);

  const [stoppingLanes, setStoppingLanes] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [feedbackByLane, setFeedbackByLane] = useState<
    ReadonlyMap<string, LaneFeedbackState>
  >(() => new Map());

  const confirmTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const lingerTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const errorToastIdByLaneRef = useRef<Map<string, string>>(new Map());

  const clearErrorToast = useCallback((key: string) => {
    const id = errorToastIdByLaneRef.current.get(key);
    if (id !== undefined) {
      errorToastIdByLaneRef.current.delete(key);
      dismissToast(id);
    }
  }, []);

  const clearConfirmTimer = useCallback((key: string) => {
    const t = confirmTimersRef.current.get(key);
    if (t !== undefined) {
      clearTimeout(t);
      confirmTimersRef.current.delete(key);
    }
  }, []);

  const clearLingerTimer = useCallback((key: string) => {
    const t = lingerTimersRef.current.get(key);
    if (t !== undefined) {
      clearTimeout(t);
      lingerTimersRef.current.delete(key);
    }
  }, []);

  const setLaneFeedback = useCallback(
    (key: string, next: LaneFeedbackState) => {
      if (next.phase === "idle" && next.error === null) {
        stopPhaseByLaneRef.current.delete(key);
      } else {
        stopPhaseByLaneRef.current.set(key, next.phase);
      }
      setFeedbackByLane((prev) => {
        const cur = prev.get(key) ?? IDLE_FEEDBACK;
        if (cur.phase === next.phase && cur.error === next.error) return prev;
        const map = new Map(prev);
        if (next.phase === "idle" && next.error === null) {
          map.delete(key);
        } else {
          map.set(key, next);
        }
        return map;
      });
    },
    [],
  );

  const markConfirmedStopped = useCallback(
    (key: string) => {
      clearConfirmTimer(key);
      clearLingerTimer(key);
      clearErrorToast(key);
      setLaneFeedback(key, { phase: "stopped", error: null });
      const timer = setTimeout(() => {
        lingerTimersRef.current.delete(key);
        setLaneFeedback(key, IDLE_FEEDBACK);
      }, stoppedLingerMs);
      lingerTimersRef.current.set(key, timer);
    },
    [
      clearConfirmTimer,
      clearErrorToast,
      clearLingerTimer,
      setLaneFeedback,
      stoppedLingerMs,
    ],
  );

  // Clean up timers on unmount.
  useEffect(() => {
    return () => {
      for (const t of confirmTimersRef.current.values()) clearTimeout(t);
      for (const t of lingerTimersRef.current.values()) clearTimeout(t);
      confirmTimersRef.current.clear();
      lingerTimersRef.current.clear();
    };
  }, []);

  const currentFeedback = feedbackByLane.get(laneKey) ?? IDLE_FEEDBACK;

  // React immediately when Nexus confirms the turn ended (`inFlight` flips false),
  // or when a brand-new turn starts (rising edge `false -> true`) while the transient
  // "Stopped" notice is visible.
  useEffect(() => {
    const prevInFlight = prevInFlightByLaneRef.current.get(laneKey) ?? false;
    prevInFlightByLaneRef.current.set(laneKey, inFlight);
    if (!inFlight) {
      if (
        currentFeedback.phase === "stopping" ||
        currentFeedback.phase === "failed"
      ) {
        if (!inFlightLanesRef.current.has(laneKey)) {
          markConfirmedStopped(laneKey);
        }
      }
    } else if (!prevInFlight && currentFeedback.phase === "stopped") {
      clearLingerTimer(laneKey);
      setLaneFeedback(laneKey, IDLE_FEEDBACK);
    }
  }, [
    clearLingerTimer,
    currentFeedback.phase,
    inFlight,
    laneKey,
    markConfirmedStopped,
    setLaneFeedback,
  ]);

  const stopping = stoppingLanes.has(laneKey);
  const canStop = Boolean(stopHandler) && !readonly;

  const dismissStopFeedback = useCallback(() => {
    clearConfirmTimer(laneKey);
    clearLingerTimer(laneKey);
    clearErrorToast(laneKey);
    setLaneFeedback(laneKey, IDLE_FEEDBACK);
  }, [
    clearConfirmTimer,
    clearErrorToast,
    clearLingerTimer,
    laneKey,
    setLaneFeedback,
  ]);

  const requestStop = useCallback(
    async (options?: {
      disabled?: boolean;
      stopHandler?: (() => Promise<void | StopResult> | void) | undefined;
    }) => {
      const handler = options?.stopHandler ?? stopHandler;
      if (
        options?.disabled ||
        readonly ||
        !handler ||
        inFlightLanesRef.current.has(laneKey) ||
        stopPhaseByLaneRef.current.get(laneKey) === "stopping"
      ) {
        return;
      }

      clearConfirmTimer(laneKey);
      clearLingerTimer(laneKey);
      inFlightLanesRef.current.add(laneKey);
      setStoppingLanes((prev) => {
        if (prev.has(laneKey)) return prev;
        const next = new Set(prev);
        next.add(laneKey);
        return next;
      });
      // optimistic "Stopping…" immediately on click.
      setLaneFeedback(laneKey, { phase: "stopping", error: null });

      let rpcResult: void | StopResult = undefined;
      let rpcError: unknown = null;
      let rpcErrorText: string | null = null;
      let settledIdleOnError = false;
      try {
        rpcResult = await handler();
      } catch (error) {
        const errMessage =
          error instanceof Error ? error.message : String(error ?? "");
        console.warn(
          "[lens:stop] interrupt returned error; awaiting turn settlement within stop window",
          error,
        );
        // A cancel error when the turn has already ended (or ends within the stop window)
        // must settle cleanly to "Stopped" with zero red toasts. Never surface a toast eagerly;
        // only report failure if the turn stays active past the confirmation window.
        const alreadyEnded =
          laneInFlightRef.current.get(laneKey) === false ||
          /requires an active native prompt request|no active native prompt/i.test(
            errMessage,
          );
        if (alreadyEnded) {
          settledIdleOnError = true;
        } else {
          rpcError = error;
          rpcErrorText = formatPlainStopError(errMessage);
        }
      } finally {
        inFlightLanesRef.current.delete(laneKey);
        setStoppingLanes((prev) => {
          if (!prev.has(laneKey)) return prev;
          const next = new Set(prev);
          next.delete(laneKey);
          return next;
        });
      }

      if (settledIdleOnError) {
        markConfirmedStopped(laneKey);
        return;
      }

      const confirmed =
        Boolean(
          rpcResult &&
            typeof rpcResult === "object" &&
            (rpcResult.alreadyIdle === true || rpcResult.stopped === true),
        ) || laneInFlightRef.current.get(laneKey) === false;

      if (confirmed) {
        markConfirmedStopped(laneKey);
        return;
      }

      // Stay in "Stopping…" until Nexus confirms turn end (even after an adapter cancel error,
      // because the turn may finish within the stop window), or surface visible "Didn't stop · Retry"
      // if the turn keeps running past the confirmation timeout.
      const timer = setTimeout(() => {
        confirmTimersRef.current.delete(laneKey);
        if (laneInFlightRef.current.get(laneKey) === true) {
          if (rpcError !== null) {
            surfaceUserActionError(rpcError, {
              action: "message.stop",
              area: "composer",
              message: rpcErrorText ?? "Could not stop the running turn.",
              technicalDetail: null,
              toastDedupeKey: laneKey,
              onToastId: (id) => {
                errorToastIdByLaneRef.current.set(laneKey, id);
              },
            });
          }
          setLaneFeedback(laneKey, {
            phase: "failed",
            error: rpcErrorText ?? "Stop didn't take",
          });
        } else {
          markConfirmedStopped(laneKey);
        }
      }, confirmationTimeoutMs);
      confirmTimersRef.current.set(laneKey, timer);
    },
    [
      clearConfirmTimer,
      clearLingerTimer,
      confirmationTimeoutMs,
      laneKey,
      markConfirmedStopped,
      readonly,
      setLaneFeedback,
      stopHandler,
    ],
  );

  const isStopping = useCallback(
    () => inFlightLanesRef.current.has(laneKey),
    [laneKey],
  );

  return useMemo<ComposerStopCoordinator>(
    () => ({
      laneKey,
      stopping,
      stopPhase: currentFeedback.phase,
      stopError: currentFeedback.error,
      canStop,
      isStopping,
      dismissStopFeedback,
      requestStop,
    }),
    [
      canStop,
      currentFeedback.error,
      currentFeedback.phase,
      dismissStopFeedback,
      isStopping,
      laneKey,
      requestStop,
      stopping,
    ],
  );
}

export function ComposerStopProvider({
  coordinator,
  children,
}: {
  coordinator: ComposerStopCoordinator;
  children: ReactNode;
}) {
  return (
    <ComposerStopContext.Provider value={coordinator}>
      {children}
    </ComposerStopContext.Provider>
  );
}

export function useSharedComposerStop(
  contract: ChatContract,
  fallbackStop?: (() => Promise<void | StopResult> | void) | undefined,
): ComposerStopCoordinator {
  const shared = useContext(ComposerStopContext);
  const local = useComposerStopCoordinator(contract, fallbackStop);
  const laneKey = composerStopLaneKey(contract);
  return shared && shared.laneKey === laneKey ? shared : local;
}

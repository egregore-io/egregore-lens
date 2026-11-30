import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ChatContract } from "@/ui/workbench/contracts";
import { surfaceUserActionError } from "@/stores/userActions";

export type ComposerStopCoordinator = {
  laneKey: string;
  stopping: boolean;
  canStop: boolean;
  isStopping: () => boolean;
  requestStop: (options?: {
    disabled?: boolean;
    stopHandler?: (() => Promise<void> | void) | undefined;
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

export function useComposerStopCoordinator(
  contract: ChatContract,
  fallbackStop?: (() => Promise<void> | void) | undefined,
): ComposerStopCoordinator {
  const laneKey = composerStopLaneKey(contract);
  const stopHandler = contract.core.composer.stop ?? fallbackStop;
  const readonly = contract.core.composer.readonly;

  const inFlightLanesRef = useRef<Set<string>>(new Set());
  const [stoppingLanes, setStoppingLanes] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const stopping = stoppingLanes.has(laneKey);
  const canStop = Boolean(stopHandler) && !readonly;

  const requestStop = useCallback(
    async (options?: {
      disabled?: boolean;
      stopHandler?: (() => Promise<void> | void) | undefined;
    }) => {
      const handler = options?.stopHandler ?? stopHandler;
      if (
        options?.disabled ||
        readonly ||
        !handler ||
        inFlightLanesRef.current.has(laneKey)
      ) {
        return;
      }

      inFlightLanesRef.current.add(laneKey);
      setStoppingLanes((prev) => {
        if (prev.has(laneKey)) return prev;
        const next = new Set(prev);
        next.add(laneKey);
        return next;
      });

      try {
        await handler();
      } catch (error) {
        surfaceUserActionError(error, {
          action: "message.stop",
          area: "composer",
          message: "Could not stop the running turn.",
        });
      } finally {
        inFlightLanesRef.current.delete(laneKey);
        setStoppingLanes((prev) => {
          if (!prev.has(laneKey)) return prev;
          const next = new Set(prev);
          next.delete(laneKey);
          return next;
        });
      }
    },
    [laneKey, readonly, stopHandler],
  );

  const isStopping = useCallback(
    () => inFlightLanesRef.current.has(laneKey),
    [laneKey],
  );

  return useMemo<ComposerStopCoordinator>(
    () => ({
      laneKey,
      stopping,
      canStop,
      isStopping,
      requestStop,
    }),
    [canStop, isStopping, laneKey, requestStop, stopping],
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
  fallbackStop?: (() => Promise<void> | void) | undefined,
): ComposerStopCoordinator {
  const shared = useContext(ComposerStopContext);
  const local = useComposerStopCoordinator(contract, fallbackStop);
  const laneKey = composerStopLaneKey(contract);
  return shared && shared.laneKey === laneKey ? shared : local;
}

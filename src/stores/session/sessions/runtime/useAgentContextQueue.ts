import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { useScaffoldState, useScaffoldStateStore } from "@/stores/ai/scaffolds";
import type { FileManagerState } from "@/lib/types";
import {
  drainQueuedAgentContext as drainQueuedAgentContextOperation,
  fileManagerPathsFromState,
  queueAgentContextFile,
  reconcileAgentContextQueueWithFileManagerState,
  refreshAgentContextFilesFromDisk as refreshAgentContextFilesFromDiskOperation,
  removeAgentContextFile,
  removePathFromSet,
  type AgentContextQueueState,
  type InvokeScaffold,
} from "./scaffolds";

export type AgentContextQueueRuntime = {
  queuedAgentContextPaths: Set<string>;
  queuedAgentContextRemovalPaths: Set<string>;
  queuedAgentContextPathsRef: MutableRefObject<Set<string>>;
  queuedAgentContextRemovalPathsRef: MutableRefObject<Set<string>>;
  setQueuedAgentContextPaths: (paths: Set<string>) => void;
  setQueuedAgentContextRemovalPaths: (paths: Set<string>) => void;
  queueFileForAgentContext(path: string): void;
  removeFileFromAgentContext(path: string): void;
  removeQueuedAgentContextPath(path: string): void;
  removeQueuedAgentContextRemovalPath(path: string): void;
  drainQueuedAgentContext(): Promise<void>;
  refreshAgentContextFilesFromDisk(): Promise<void>;
};

export function useAgentContextQueue({
  invokeScaffold,
  sessionId,
  sessionIdRef,
}: {
  invokeScaffold: InvokeScaffold;
  sessionId: string | null;
  sessionIdRef: MutableRefObject<string | null>;
}): AgentContextQueueRuntime {
  const { load } = useScaffoldStateStore();
  const fileManagerRecord = useScaffoldState<FileManagerState>(
    sessionId,
    "file_manager",
  );
  const [queuedAgentContextPaths, setQueuedAgentContextPaths] = useState(
    () => new Set<string>(),
  );
  const [
    queuedAgentContextRemovalPaths,
    setQueuedAgentContextRemovalPaths,
  ] = useState(() => new Set<string>());
  const queuedAgentContextPathsRef = useRef(queuedAgentContextPaths);
  const queuedAgentContextRemovalPathsRef = useRef(
    queuedAgentContextRemovalPaths,
  );

  const applyAgentContextQueueState = useCallback(
    (next: AgentContextQueueState) => {
      if (next.addPaths !== queuedAgentContextPathsRef.current) {
        queuedAgentContextPathsRef.current = next.addPaths;
        setQueuedAgentContextPaths(next.addPaths);
      }
      if (next.removalPaths !== queuedAgentContextRemovalPathsRef.current) {
        queuedAgentContextRemovalPathsRef.current = next.removalPaths;
        setQueuedAgentContextRemovalPaths(next.removalPaths);
      }
    },
    [],
  );

  const currentFileManagerOpenPaths = useCallback(() => {
    return fileManagerPathsFromState(fileManagerRecord.state);
  }, [fileManagerRecord.state]);

  const loadFileManagerOpenPaths = useCallback(
    async (targetSessionId: string) => {
      const record = await load(targetSessionId, "file_manager");
      return fileManagerPathsFromState(record?.state as FileManagerState | null);
    },
    [load],
  );

  const queueFileForAgentContext = useCallback(
    (path: string) => {
      applyAgentContextQueueState(
        queueAgentContextFile(
          {
            addPaths: queuedAgentContextPathsRef.current,
            removalPaths: queuedAgentContextRemovalPathsRef.current,
          },
          currentFileManagerOpenPaths(),
          path,
        ),
      );
    },
    [applyAgentContextQueueState, currentFileManagerOpenPaths],
  );

  const removeQueuedAgentContextPath = useCallback(
    (path: string) => {
      applyAgentContextQueueState({
        addPaths: removePathFromSet(queuedAgentContextPathsRef.current, path),
        removalPaths: queuedAgentContextRemovalPathsRef.current,
      });
    },
    [applyAgentContextQueueState],
  );

  const removeQueuedAgentContextRemovalPath = useCallback(
    (path: string) => {
      applyAgentContextQueueState({
        addPaths: queuedAgentContextPathsRef.current,
        removalPaths: removePathFromSet(
          queuedAgentContextRemovalPathsRef.current,
          path,
        ),
      });
    },
    [applyAgentContextQueueState],
  );

  const removeFileFromAgentContext = useCallback(
    (path: string) => {
      applyAgentContextQueueState(
        removeAgentContextFile(
          {
            addPaths: queuedAgentContextPathsRef.current,
            removalPaths: queuedAgentContextRemovalPathsRef.current,
          },
          currentFileManagerOpenPaths(),
          path,
        ),
      );
    },
    [applyAgentContextQueueState, currentFileManagerOpenPaths],
  );

  const refreshAgentContextFilesFromDisk = useCallback(async () => {
    await refreshAgentContextFilesFromDiskOperation({
      removalPaths: queuedAgentContextRemovalPathsRef.current,
      sessionId: sessionIdRef.current,
      invokeScaffold,
      loadFileManagerOpenPaths,
    });
  }, [invokeScaffold, loadFileManagerOpenPaths, sessionIdRef]);

  const drainQueuedAgentContext = useCallback(async () => {
    await drainQueuedAgentContextOperation({
      addPaths: queuedAgentContextPathsRef.current,
      removalPaths: queuedAgentContextRemovalPathsRef.current,
      sessionId: sessionIdRef.current,
      invokeScaffold,
      loadFileManagerOpenPaths,
      removeQueuedAdd: removeQueuedAgentContextPath,
      removeQueuedRemoval: removeQueuedAgentContextRemovalPath,
    });
  }, [
    invokeScaffold,
    loadFileManagerOpenPaths,
    removeQueuedAgentContextPath,
    removeQueuedAgentContextRemovalPath,
    sessionIdRef,
  ]);

  useEffect(() => {
    queuedAgentContextPathsRef.current = queuedAgentContextPaths;
  }, [queuedAgentContextPaths]);

  useEffect(() => {
    queuedAgentContextRemovalPathsRef.current =
      queuedAgentContextRemovalPaths;
  }, [queuedAgentContextRemovalPaths]);

  useEffect(() => {
    applyAgentContextQueueState(
      reconcileAgentContextQueueWithFileManagerState(
        {
          addPaths: queuedAgentContextPathsRef.current,
          removalPaths: queuedAgentContextRemovalPathsRef.current,
        },
        currentFileManagerOpenPaths(),
      ),
    );
  }, [applyAgentContextQueueState, currentFileManagerOpenPaths]);

  return {
    queuedAgentContextPaths,
    queuedAgentContextRemovalPaths,
    queuedAgentContextPathsRef,
    queuedAgentContextRemovalPathsRef,
    setQueuedAgentContextPaths,
    setQueuedAgentContextRemovalPaths,
    queueFileForAgentContext,
    removeFileFromAgentContext,
    removeQueuedAgentContextPath,
    removeQueuedAgentContextRemovalPath,
    drainQueuedAgentContext,
    refreshAgentContextFilesFromDisk,
  };
}

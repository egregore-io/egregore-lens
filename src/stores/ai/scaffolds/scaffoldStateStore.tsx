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
import { useLensRuntime } from "@/runtime";
import type { ScaffoldStateChangedPayload } from "@/runtime/types/events";

export type ScaffoldStateStatus =
  | "idle"
  | "loading"
  | "ready"
  | "stale"
  | "error";

export type ScaffoldStateRecord<T = unknown> = {
  sessionId: string;
  appspace?: string;
  scaffoldKey: string;
  state: T | null;
  status: ScaffoldStateStatus;
  revision?: number;
  updatedAt?: number;
  error?: string;
};

type ScaffoldStateContextValue = {
  records: Record<string, ScaffoldStateRecord>;
  apply(record: ScaffoldStateRecord): void;
  getRecord<T = unknown>(
    sessionId: string | null | undefined,
    scaffoldKey: string,
  ): ScaffoldStateRecord<T>;
  invoke(
    sessionId: string,
    scaffoldKey: string,
    operation: string,
    params?: Record<string, unknown>,
  ): Promise<unknown>;
  load(
    sessionId: string,
    scaffoldKey: string,
  ): Promise<ScaffoldStateRecord | null>;
  loadAll(sessionId: string): Promise<void>;
  markStale(
    sessionId: string,
    scaffoldKey: string,
    revision?: number | null,
  ): boolean;
  subscribe<T = unknown>(
    sessionId: string,
    scaffoldKey: string,
    callback: (record: ScaffoldStateRecord<T>) => void,
  ): () => void;
};

const ScaffoldStateContext = createContext<ScaffoldStateContextValue | null>(
  null,
);

const DEFAULT_APPSPACE = "egregore";

function stateKey(appspace: string | undefined, sessionId: string, scaffoldKey: string) {
  return `${appspace || DEFAULT_APPSPACE}:${sessionId}:${scaffoldKey}`;
}

function emptyRecord<T = unknown>(
  sessionId: string | null | undefined,
  scaffoldKey: string,
): ScaffoldStateRecord<T> {
  return {
    sessionId: sessionId ?? "",
    scaffoldKey,
    state: null,
    status: sessionId ? "idle" : "error",
  };
}

function findRecordKey(
  records: Record<string, ScaffoldStateRecord>,
  sessionId: string,
  scaffoldKey: string,
) {
  return Object.keys(records).find((key) => {
    const record = records[key];
    return record?.sessionId === sessionId && record.scaffoldKey === scaffoldKey;
  });
}

export function ScaffoldStateProvider({ children }: { children: ReactNode }) {
  const runtime = useLensRuntime();
  const [records, setRecords] = useState<Record<string, ScaffoldStateRecord>>({});
  const recordsRef = useRef(records);
  const subscribersRef = useRef<
    Map<string, Set<(record: ScaffoldStateRecord) => void>>
  >(new Map());

  useEffect(() => {
    recordsRef.current = records;
    for (const record of Object.values(records)) {
      const callbacks = subscribersRef.current.get(
        `${record.sessionId}:${record.scaffoldKey}`,
      );
      if (!callbacks) continue;
      for (const callback of callbacks) {
        callback(record);
      }
    }
  }, [records]);

  const apply = useCallback((record: ScaffoldStateRecord) => {
    setRecords((current) => ({
      ...current,
      [stateKey(record.appspace, record.sessionId, record.scaffoldKey)]: record,
    }));
  }, []);

  const markStale = useCallback(
    (
      sessionId: string,
      scaffoldKey: string,
      revision?: number | null,
    ): boolean => {
      let accepted = false;
      setRecords((current) => {
        const key = findRecordKey(current, sessionId, scaffoldKey);
        if (!key || !current[key]) return current;
        const existing = current[key];
        if (
          typeof revision === "number" &&
          typeof existing.revision === "number" &&
          revision < existing.revision
        ) {
          return current;
        }
        accepted = true;
        return {
          ...current,
          [key]: {
            ...existing,
            status: "stale",
            revision: revision ?? existing.revision,
          },
        };
      });
      return accepted;
    },
    [],
  );

  const subscribe = useCallback(
    <T,>(
      sessionId: string,
      scaffoldKey: string,
      callback: (record: ScaffoldStateRecord<T>) => void,
    ) => {
      const key = `${sessionId}:${scaffoldKey}`;
      const callbacks = subscribersRef.current.get(key) ?? new Set();
      callbacks.add(callback as (record: ScaffoldStateRecord) => void);
      subscribersRef.current.set(key, callbacks);
      const current = recordsRef.current[
        findRecordKey(recordsRef.current, sessionId, scaffoldKey) ?? ""
      ] as ScaffoldStateRecord<T> | undefined;
      if (current) callback(current);
      return () => {
        const existing = subscribersRef.current.get(key);
        if (!existing) return;
        existing.delete(callback as (record: ScaffoldStateRecord) => void);
        if (existing.size === 0) subscribersRef.current.delete(key);
      };
    },
    [],
  );

  const load = useCallback(async (sessionId: string, scaffoldKey: string) => {
    setRecords((current) => {
      const existingKey =
        findRecordKey(current, sessionId, scaffoldKey) ||
        stateKey(DEFAULT_APPSPACE, sessionId, scaffoldKey);
      const existing = current[existingKey] ?? emptyRecord(sessionId, scaffoldKey);
      return {
        ...current,
        [existingKey]: {
          ...existing,
          status: existing.status === "ready" ? "stale" : "loading",
          error: undefined,
        },
      };
    });

    try {
      const result = await runtime.scaffolds.getState(sessionId, scaffoldKey);
      const key = stateKey(result.appspace, result.session_id, result.scaffold_key);
      const record: ScaffoldStateRecord = {
        sessionId: result.session_id,
        appspace: result.appspace,
        scaffoldKey: result.scaffold_key,
        state: result.state,
        status: "ready",
        revision: result.metadata.revision ?? undefined,
        updatedAt: Date.now(),
      };
      setRecords((current) => {
        const previousKey = findRecordKey(current, sessionId, scaffoldKey);
        const next = { ...current };
        if (previousKey && previousKey !== key) {
          delete next[previousKey];
        }
        next[key] = record;
        return next;
      });
      return record;
    } catch (error) {
      setRecords((current) => {
        const key =
          findRecordKey(current, sessionId, scaffoldKey) ||
          stateKey(DEFAULT_APPSPACE, sessionId, scaffoldKey);
        const existing = current[key] ?? emptyRecord(sessionId, scaffoldKey);
        return {
          ...current,
          [key]: {
            ...existing,
            status: "error",
            error: error instanceof Error ? error.message : String(error),
          },
        };
      });
      return null;
    }
  }, [runtime]);

  const loadAll = useCallback(async (sessionId: string) => {
    if (!runtime.capabilities.supportsBackendBridge) return;
    try {
      const result = await runtime.scaffolds.listStates(sessionId);
      setRecords((current) => {
        const next = { ...current };
        for (const scaffold of result.scaffolds) {
          next[stateKey(result.appspace, result.session_id, scaffold.scaffold_key)] = {
            sessionId: result.session_id,
            appspace: result.appspace,
            scaffoldKey: scaffold.scaffold_key,
            state: scaffold.state,
            status: "ready",
            revision: scaffold.metadata.revision ?? undefined,
            updatedAt: Date.now(),
          };
        }
        return next;
      });
    } catch {
      // The scaffold panel can render without backend state in browser preview.
    }
  }, [runtime]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void runtime.scaffolds.onStateChanged((payload: ScaffoldStateChangedPayload) => {
      if (cancelled) return;
      const sessionId = payload.session_id;
      const scaffoldKey = payload.scaffold_key;
      if (!sessionId || !scaffoldKey) return;
      const existingKey = findRecordKey(
        recordsRef.current,
        sessionId,
        scaffoldKey,
      );
      if (!existingKey) return;
      if (!markStale(sessionId, scaffoldKey, payload.revision)) return;
      void load(sessionId, scaffoldKey);
    }).then((dispose) => {
      if (cancelled) {
        dispose();
        return;
      }
      unlisten = dispose;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [load, markStale, runtime]);

  const getRecord = useCallback(
    <T,>(sessionId: string | null | undefined, scaffoldKey: string) => {
      if (!sessionId) return emptyRecord<T>(sessionId, scaffoldKey);
      const key = findRecordKey(records, sessionId, scaffoldKey);
      return (key ? records[key] : emptyRecord<T>(sessionId, scaffoldKey)) as ScaffoldStateRecord<T>;
    },
    [records],
  );

  const invoke = useCallback(
    async (
      sessionId: string,
      scaffoldKey: string,
      operation: string,
      params: Record<string, unknown> = {},
    ) => {
      const result = await runtime.scaffolds.invoke(
        scaffoldKey,
        operation,
        params,
        sessionId,
      );
      if (result.state_invalidated !== false) {
        void load(sessionId, scaffoldKey);
      }
      return result.result;
    },
    [load, runtime],
  );

  const value = useMemo<ScaffoldStateContextValue>(
    () => ({
      records,
      apply,
      getRecord,
      invoke,
      load,
      loadAll,
      markStale,
      subscribe,
    }),
    [apply, getRecord, invoke, load, loadAll, markStale, records, subscribe],
  );

  return (
    <ScaffoldStateContext.Provider value={value}>
      {children}
    </ScaffoldStateContext.Provider>
  );
}

export function useScaffoldState<T = unknown>(
  sessionId: string | null | undefined,
  scaffoldKey: string,
): ScaffoldStateRecord<T> {
  const store = useScaffoldStateStore();
  const { getRecord, load } = store;
  const record = getRecord<T>(sessionId, scaffoldKey);
  useEffect(() => {
    if (!sessionId || !scaffoldKey) return;
    void load(sessionId, scaffoldKey);
  }, [scaffoldKey, sessionId, load]);
  return record;
}

export function useScaffoldControl(
  sessionId: string | null | undefined,
  scaffoldKey: string,
) {
  const store = useScaffoldStateStore();
  const { invoke } = store;
  return useMemo(
    () => ({
      invoke(operation: string, params?: Record<string, unknown>) {
        if (!sessionId) {
          return Promise.reject(
            new Error(`Cannot invoke ${scaffoldKey}: no session is bound.`),
          );
        }
        return invoke(sessionId, scaffoldKey, operation, params);
      },
    }),
    [invoke, scaffoldKey, sessionId],
  );
}

export function useScaffoldStateStore() {
  const store = useContext(ScaffoldStateContext);
  if (!store) {
    throw new Error("useScaffoldStateStore must be used inside ScaffoldStateProvider");
  }
  return store;
}

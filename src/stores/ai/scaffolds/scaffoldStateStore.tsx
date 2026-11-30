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
import { subscribeBusKind } from "@/stores/bus/busRouter";
import { registerSessionCacheEvictor } from "@/stores/session/sessions/runtime/session";
import {
  acquireReader,
  hasReader,
  readerRefKey,
  releaseReader,
  type ReaderRefs,
} from "./scaffoldReaderRefs";

export const MAX_UNWATCHED_SCAFFOLD_RECORDS = 16;

/** Drop unwatched scaffold records beyond `maxUnwatched`, evicting oldest first. */
export function pruneUnwatchedScaffoldRecords(
  records: Record<string, ScaffoldStateRecord>,
  readerRefs: ReaderRefs,
  maxUnwatched: number = MAX_UNWATCHED_SCAFFOLD_RECORDS,
): Record<string, ScaffoldStateRecord> {
  const unwatched: Array<[string, number]> = [];
  for (const [key, record] of Object.entries(records)) {
    if (!hasReader(readerRefs, record.sessionId, record.scaffoldKey)) {
      unwatched.push([key, record.updatedAt ?? 0]);
    }
  }
  if (unwatched.length <= maxUnwatched) return records;
  unwatched.sort((a, b) => a[1] - b[1]);
  const toDrop = unwatched.length - maxUnwatched;
  const next = { ...records };
  for (let i = 0; i < toDrop; i += 1) {
    delete next[unwatched[i]![0]];
  }
  return next;
}

export interface ScaffoldStateFactDeps {
  hasReader: (sessionId: string, scaffoldKey: string) => boolean;
  hasRecord: (sessionId: string, scaffoldKey: string) => boolean;
  markStale: (sessionId: string, scaffoldKey: string) => boolean;
  load: (sessionId: string, scaffoldKey: string) => void;
}

// Pure: a scaffold bus fact (`scaffold.op.complete` or `scaffold.state.changed`)
// → mark the watched record stale + re-pull. Facts are by-reference (no state, no
// revision), so we always re-pull on a real change. `scaffold.op.complete` carries
// `scaffold_type` (no `scaffold_key`); for the standard scaffolds the key == type,
// so fall back to it.
export function applyScaffoldStateFact(payload: unknown, deps: ScaffoldStateFactDeps): void {
  const p = (payload ?? {}) as { session_id?: string; scaffold_key?: string; scaffold_type?: string };
  const sessionId = p.session_id;
  const scaffoldKey = p.scaffold_key ?? p.scaffold_type;
  if (!sessionId || !scaffoldKey) return;
  if (!deps.hasReader(sessionId, scaffoldKey)) return; // gate: only watched scaffolds
  if (!deps.hasRecord(sessionId, scaffoldKey)) return;
  if (!deps.markStale(sessionId, scaffoldKey)) return;
  deps.load(sessionId, scaffoldKey);
}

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
  /** Register a live reader of a scaffold. The first reader triggers the initial
   * load; backend-change refreshes are delivered only while ≥1 reader is held.
   * Returns a release function to call on unmount. `scaffoldKey` may be the
   * session wildcard ("*") to follow every scaffold of a session. Acquiring a
   * reader never blocks rendering — it is a side effect of reading. */
  acquire(sessionId: string, scaffoldKey: string): () => void;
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
    options?: { actionId?: string },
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
  // Live reader ref-counts per `sessionId:scaffoldKey` — the source of truth for
  // "is this scaffold being watched". Gates backend-change refreshes so an
  // unwatched scaffold stops streaming.
  const readerRefsRef = useRef<ReaderRefs>(new Map());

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
    setRecords((current) =>
      pruneUnwatchedScaffoldRecords(
        {
          ...current,
          [stateKey(record.appspace, record.sessionId, record.scaffoldKey)]: record,
        },
        readerRefsRef.current,
      ),
    );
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
        return pruneUnwatchedScaffoldRecords(next, readerRefsRef.current);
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
        return pruneUnwatchedScaffoldRecords(next, readerRefsRef.current);
      });
    } catch {
      // The scaffold panel can render without backend state in browser preview.
    }
  }, [runtime]);

  const acquire = useCallback(
    (sessionId: string, scaffoldKey: string) => {
      const key = readerRefKey(sessionId, scaffoldKey);
      const isFirst = acquireReader(readerRefsRef.current, key);
      // First reader pulls the initial state: a wildcard reader (whole session)
      // via loadAll, a keyed reader just its scaffold. Acquiring never blocks
      // render — the surface shows its empty state until the load resolves.
      if (isFirst && sessionId) {
        if (scaffoldKey === "*") void loadAll(sessionId);
        else void load(sessionId, scaffoldKey);
      }
      return () => {
        const becameEmpty = releaseReader(readerRefsRef.current, key);
        if (becameEmpty) {
          setRecords((current) =>
            pruneUnwatchedScaffoldRecords(current, readerRefsRef.current),
          );
        }
      };
    },
    [load, loadAll],
  );

  useEffect(() => {
    return registerSessionCacheEvictor((evictedSessionId) => {
      setRecords((current) => {
        let changed = false;
        const next = { ...current };
        for (const [key, record] of Object.entries(current)) {
          if (record.sessionId === evictedSessionId) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : current;
      });
    });
  }, []);

  useEffect(() => {
    // Subscription gate lives in the pure handler: only watched scaffolds with an
    // existing record go stale + re-pull. Facts are by-reference (no state).
    // `scaffold.op.complete` fires after every scaffold operation (the reliable
    // signal); `scaffold.state.changed` is the finer diff-only fact. Either → re-pull.
    const onFact = (payload: unknown) =>
      applyScaffoldStateFact(payload, {
        hasReader: (s, k) => hasReader(readerRefsRef.current, s, k),
        hasRecord: (s, k) => !!findRecordKey(recordsRef.current, s, k),
        markStale: (s, k) => markStale(s, k),
        load: (s, k) => void load(s, k),
      });
    const unsubOp = subscribeBusKind("scaffold.op.complete", onFact);
    const unsubState = subscribeBusKind("scaffold.state.changed", onFact);
    return () => {
      unsubOp();
      unsubState();
    };
  }, [load, markStale]);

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
      options?: { actionId?: string },
    ) => {
      const result = options?.actionId
        ? await runtime.scaffolds.invoke(
            scaffoldKey,
            operation,
            params,
            sessionId,
            null,
            options.actionId,
          )
        : await runtime.scaffolds.invoke(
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
      acquire,
      apply,
      getRecord,
      invoke,
      load,
      loadAll,
      markStale,
      subscribe,
    }),
    [acquire, apply, getRecord, invoke, load, loadAll, markStale, records, subscribe],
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
  const { getRecord, acquire } = store;
  const record = getRecord<T>(sessionId, scaffoldKey);
  useEffect(() => {
    if (!sessionId || !scaffoldKey) return;
    return acquire(sessionId, scaffoldKey);
  }, [scaffoldKey, sessionId, acquire]);
  return record;
}

export function useScaffoldControl(
  sessionId: string | null | undefined,
  scaffoldKey: string,
) {
  const store = useScaffoldStateStore();
  const { invoke, load } = store;
  return useMemo(
    () => ({
      invoke(
        operation: string,
        params?: Record<string, unknown>,
        options?: { actionId?: string },
      ) {
        if (!sessionId) {
          return Promise.reject(
            new Error(`Cannot invoke ${scaffoldKey}: no session is bound.`),
          );
        }
        return invoke(sessionId, scaffoldKey, operation, params, options);
      },
      refresh() {
        if (!sessionId) {
          return Promise.reject(
            new Error(`Cannot refresh ${scaffoldKey}: no session is bound.`),
          );
        }
        return load(sessionId, scaffoldKey);
      },
    }),
    [invoke, load, scaffoldKey, sessionId],
  );
}

export function useScaffoldStateStore() {
  const store = useContext(ScaffoldStateContext);
  if (!store) {
    throw new Error("useScaffoldStateStore must be used inside ScaffoldStateProvider");
  }
  return store;
}

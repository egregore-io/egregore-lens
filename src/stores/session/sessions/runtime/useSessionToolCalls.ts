import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import type { ToolCallChip } from "@/lib/types";
import { registerSessionCacheEvictor } from "./session";

const FALLBACK_TOOL_CALL_SESSION = "__lens_active_tool_calls__";
export const MAX_CACHED_TOOL_CALL_SESSIONS = 6;

function setToolCallCacheEntry(
  cache: Map<string, ToolCallChip[]>,
  key: string,
  value: ToolCallChip[],
  activeKey: string,
): void {
  // Refresh LRU insertion order.
  cache.delete(key);
  cache.set(key, value);
  for (const candidateKey of [...cache.keys()]) {
    if (cache.size <= MAX_CACHED_TOOL_CALL_SESSIONS) break;
    if (candidateKey === key || candidateKey === activeKey) continue;
    cache.delete(candidateKey);
  }
}

export type UpdateToolCalls = (
  nextOrUpdater:
    | ToolCallChip[]
    | ((previous: ToolCallChip[]) => ToolCallChip[]),
) => void;

export type UpdateToolCallsForSession = (
  targetSessionId: string | null | undefined,
  nextOrUpdater:
    | ToolCallChip[]
    | ((previous: ToolCallChip[]) => ToolCallChip[]),
) => void;

export function useSessionToolCalls({
  sessionId,
  sessionIdRef,
}: {
  sessionId: string | null;
  sessionIdRef: MutableRefObject<string | null>;
}) {
  const [toolCalls, setToolCalls] = useState<ToolCallChip[]>([]);
  const toolCallsRef = useRef(toolCalls);
  const toolCallsBySessionRef = useRef(new Map<string, ToolCallChip[]>());

  const toolCallSessionKey = useCallback((id?: string | null) => {
    return id || sessionIdRef.current || FALLBACK_TOOL_CALL_SESSION;
  }, [sessionIdRef]);

  const toolCallsForSession = useCallback(
    (id?: string | null) => {
      return toolCallsBySessionRef.current.get(toolCallSessionKey(id)) ?? [];
    },
    [toolCallSessionKey],
  );

  const updateToolCallsForSession = useCallback<UpdateToolCallsForSession>(
    (targetSessionId, nextOrUpdater) => {
      const key = toolCallSessionKey(targetSessionId);
      const previous = toolCallsBySessionRef.current.get(key) ?? [];
      const next =
        typeof nextOrUpdater === "function"
          ? nextOrUpdater(previous)
          : nextOrUpdater;
      setToolCallCacheEntry(
        toolCallsBySessionRef.current,
        key,
        next,
        toolCallSessionKey(sessionIdRef.current),
      );
      if (key !== toolCallSessionKey(sessionIdRef.current)) return;
      toolCallsRef.current = next;
      setToolCalls((current) => (current === next ? current : next));
    },
    [sessionIdRef, toolCallSessionKey],
  );

  const updateToolCalls = useCallback<UpdateToolCalls>(
    (nextOrUpdater) => {
      updateToolCallsForSession(sessionIdRef.current, nextOrUpdater);
    },
    [sessionIdRef, updateToolCallsForSession],
  );

  useEffect(() => {
    const nextToolCalls = toolCallsForSession(sessionId);
    toolCallsRef.current = nextToolCalls;
    setToolCalls(nextToolCalls);
  }, [sessionId, toolCallsForSession]);

  useEffect(() => {
    toolCallsRef.current = toolCalls;
    const activeKey = toolCallSessionKey(sessionIdRef.current);
    setToolCallCacheEntry(
      toolCallsBySessionRef.current,
      activeKey,
      toolCalls,
      activeKey,
    );
  }, [sessionId, sessionIdRef, toolCallSessionKey, toolCalls]);

  useEffect(() => {
    return registerSessionCacheEvictor((evictedSessionId) => {
      toolCallsBySessionRef.current.delete(evictedSessionId);
      if (evictedSessionId === sessionIdRef.current) {
        toolCallsRef.current = [];
        setToolCalls([]);
      }
    });
  }, [sessionIdRef]);

  return {
    toolCalls,
    toolCallsRef,
    toolCallsBySessionRef,
    toolCallsForSession,
    toolCallSessionKey,
    updateToolCalls,
    updateToolCallsForSession,
  };
}

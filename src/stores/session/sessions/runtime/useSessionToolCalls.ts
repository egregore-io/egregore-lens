import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import type { ToolCallChip } from "@/lib/types";

const FALLBACK_TOOL_CALL_SESSION = "__lens_active_tool_calls__";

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
      toolCallsBySessionRef.current.set(key, next);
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
    toolCallsBySessionRef.current.set(
      toolCallSessionKey(sessionIdRef.current),
      toolCalls,
    );
  }, [sessionId, sessionIdRef, toolCallSessionKey, toolCalls]);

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

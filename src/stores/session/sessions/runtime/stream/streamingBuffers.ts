import {
  useCallback,
  useRef,
  useState,
  type MutableRefObject,
} from "react";

// Opaque reasoning is the only remaining streaming "buffer": providers that
// hide their reasoning emit no text, just the fact that hidden thinking is
// happening. Text/reasoning/thought deltas all render as live response
// segments keyed by their committed component ids (one pipeline) — the
// legacy per-channel string buffers and their vestigial rAF batching are
// gone with the token event path.

export type SessionStreamingBuffers = {
  clearStreamingDisplay: (sessionId?: string | null) => void;
  markStreamingOpaqueReasoning: (sessionId?: string | null) => void;
  setStreamingSessionId: (sessionId: string | null) => void;
  streamingOpaqueReasoning: boolean;
  streamingOpaqueReasoningStartedAtRef: MutableRefObject<number | null>;
};

type OpaqueReasoningState = {
  active: boolean;
  startedAt: number | null;
};

const FALLBACK_SESSION_KEY = "__lens_active_stream__";

export function useSessionStreamingBuffers(): SessionStreamingBuffers {
  const [streamingOpaqueReasoning, setStreamingOpaqueReasoning] = useState(false);
  const activeSessionKeyRef = useRef(FALLBACK_SESSION_KEY);
  const stateBySessionRef = useRef(new Map<string, OpaqueReasoningState>());
  const streamingOpaqueReasoningStartedAtRef = useRef<number | null>(null);

  const sessionKey = useCallback((sessionId?: string | null) => {
    return sessionId || activeSessionKeyRef.current || FALLBACK_SESSION_KEY;
  }, []);

  const stateForSession = useCallback(
    (sessionId?: string | null) => {
      const key = sessionKey(sessionId);
      const existing = stateBySessionRef.current.get(key);
      if (existing) return existing;
      const created: OpaqueReasoningState = { active: false, startedAt: null };
      stateBySessionRef.current.set(key, created);
      return created;
    },
    [sessionKey],
  );

  const publishActive = useCallback(
    (state: OpaqueReasoningState) => {
      streamingOpaqueReasoningStartedAtRef.current = state.startedAt;
      setStreamingOpaqueReasoning(state.active);
    },
    [],
  );

  const setStreamingSessionId = useCallback(
    (sessionId: string | null) => {
      activeSessionKeyRef.current = sessionId || FALLBACK_SESSION_KEY;
      publishActive(stateForSession(sessionId));
    },
    [publishActive, stateForSession],
  );

  const markStreamingOpaqueReasoning = useCallback(
    (sessionId?: string | null) => {
      const state = stateForSession(sessionId);
      if (state.startedAt === null) state.startedAt = Date.now();
      state.active = true;
      if (sessionKey(sessionId) === activeSessionKeyRef.current) {
        publishActive(state);
      }
    },
    [publishActive, sessionKey, stateForSession],
  );

  const clearStreamingDisplay = useCallback(
    (sessionId?: string | null) => {
      const key = sessionKey(sessionId);
      const cleared: OpaqueReasoningState = { active: false, startedAt: null };
      stateBySessionRef.current.set(key, cleared);
      if (key === activeSessionKeyRef.current) publishActive(cleared);
    },
    [publishActive, sessionKey],
  );

  return {
    clearStreamingDisplay,
    markStreamingOpaqueReasoning,
    setStreamingSessionId,
    streamingOpaqueReasoning,
    streamingOpaqueReasoningStartedAtRef,
  };
}

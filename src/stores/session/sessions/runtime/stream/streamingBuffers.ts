import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";

export type SessionStreamingBuffers = {
  appendStreamingDelta: (delta: string, sessionId?: string | null) => void;
  appendStreamingReasoningDelta: (delta: string, sessionId?: string | null) => void;
  appendStreamingThoughtDelta: (delta: string, sessionId?: string | null) => void;
  clearStreamingDisplay: (sessionId?: string | null) => void;
  markStreamingOpaqueReasoning: (sessionId?: string | null) => void;
  setStreamingSessionId: (sessionId: string | null) => void;
  streaming: string;
  streamingBufferRef: MutableRefObject<string>;
  streamingOpaqueReasoning: boolean;
  streamingOpaqueReasoningStartedAtRef: MutableRefObject<number | null>;
  streamingReasoning: string;
  streamingReasoningStartedAtRef: MutableRefObject<number | null>;
  streamingThought: string;
  streamingThoughtStartedAtRef: MutableRefObject<number | null>;
};

type StreamingSessionBuffers = {
  streaming: string;
  streamingBuffer: string;
  streamingText: string;
  streamingReasoning: string;
  streamingReasoningBuffer: string;
  streamingReasoningStartedAt: number | null;
  streamingOpaqueReasoning: boolean;
  streamingOpaqueReasoningStartedAt: number | null;
  streamingThought: string;
  streamingThoughtBuffer: string;
  streamingThoughtStartedAt: number | null;
};

function emptyBuffers(): StreamingSessionBuffers {
  return {
    streaming: "",
    streamingBuffer: "",
    streamingText: "",
    streamingReasoning: "",
    streamingReasoningBuffer: "",
    streamingReasoningStartedAt: null,
    streamingOpaqueReasoning: false,
    streamingOpaqueReasoningStartedAt: null,
    streamingThought: "",
    streamingThoughtBuffer: "",
    streamingThoughtStartedAt: null,
  };
}

const FALLBACK_SESSION_KEY = "__lens_active_stream__";

export function useSessionStreamingBuffers(): SessionStreamingBuffers {
  const [streaming, setStreaming] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [streamingOpaqueReasoning, setStreamingOpaqueReasoning] = useState(false);
  const [streamingThought, setStreamingThought] = useState("");

  const activeSessionKeyRef = useRef(FALLBACK_SESSION_KEY);
  const buffersBySessionRef = useRef(new Map<string, StreamingSessionBuffers>());
  const streamingBufferRef = useRef("");
  const streamingFrameRef = useRef<number | null>(null);
  const streamingReasoningFrameRef = useRef<number | null>(null);
  const streamingReasoningStartedAtRef = useRef<number | null>(null);
  const streamingOpaqueReasoningStartedAtRef = useRef<number | null>(null);
  const streamingThoughtFrameRef = useRef<number | null>(null);
  const streamingThoughtStartedAtRef = useRef<number | null>(null);

  const sessionKey = useCallback((sessionId?: string | null) => {
    return sessionId || activeSessionKeyRef.current || FALLBACK_SESSION_KEY;
  }, []);

  const buffersForSession = useCallback((sessionId?: string | null) => {
    const key = sessionKey(sessionId);
    const existing = buffersBySessionRef.current.get(key);
    if (existing) return existing;
    const created = emptyBuffers();
    buffersBySessionRef.current.set(key, created);
    return created;
  }, [sessionKey]);

  const isActiveSession = useCallback(
    (sessionId?: string | null) => sessionKey(sessionId) === activeSessionKeyRef.current,
    [sessionKey],
  );

  const syncActiveRefs = useCallback((buffers: StreamingSessionBuffers) => {
    streamingBufferRef.current = buffers.streamingBuffer;
    streamingReasoningStartedAtRef.current = buffers.streamingReasoningStartedAt;
    streamingOpaqueReasoningStartedAtRef.current =
      buffers.streamingOpaqueReasoningStartedAt;
    streamingThoughtStartedAtRef.current = buffers.streamingThoughtStartedAt;
  }, []);

  const publishActiveBuffers = useCallback(
    (buffers: StreamingSessionBuffers) => {
      syncActiveRefs(buffers);
      setStreaming(buffers.streaming);
      setStreamingReasoning(buffers.streamingReasoning);
      setStreamingOpaqueReasoning(buffers.streamingOpaqueReasoning);
      setStreamingThought(buffers.streamingThought);
    },
    [syncActiveRefs],
  );

  const setStreamingSessionId = useCallback(
    (sessionId: string | null) => {
      activeSessionKeyRef.current = sessionId || FALLBACK_SESSION_KEY;
      publishActiveBuffers(buffersForSession(sessionId));
    },
    [buffersForSession, publishActiveBuffers],
  );

  const flushStreamingBuffer = useCallback((sessionId?: string | null) => {
    streamingFrameRef.current = null;
    const buffers = buffersForSession(sessionId);
    const buffered = buffers.streamingBuffer;
    if (!buffered) return;
    buffers.streamingBuffer = "";
    buffers.streaming = buffers.streamingText;
    if (isActiveSession(sessionId)) publishActiveBuffers(buffers);
  }, [buffersForSession, isActiveSession, publishActiveBuffers]);

  const appendStreamingDelta = useCallback(
    (delta: string, sessionId?: string | null) => {
      if (!delta) return;
      const buffers = buffersForSession(sessionId);
      buffers.streamingText += delta;
      buffers.streamingBuffer += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingBuffer(sessionId);
    },
    [buffersForSession, flushStreamingBuffer],
  );

  const flushStreamingReasoningBuffer = useCallback((sessionId?: string | null) => {
    streamingReasoningFrameRef.current = null;
    const buffers = buffersForSession(sessionId);
    const buffered = buffers.streamingReasoningBuffer;
    if (!buffered) return;
    buffers.streamingReasoningBuffer = "";
    buffers.streamingReasoning += buffered;
    if (isActiveSession(sessionId)) publishActiveBuffers(buffers);
  }, [buffersForSession, isActiveSession, publishActiveBuffers]);

  const appendStreamingReasoningDelta = useCallback(
    (delta: string, sessionId?: string | null) => {
      if (!delta) return;
      const buffers = buffersForSession(sessionId);
      if (buffers.streamingReasoningStartedAt === null) {
        buffers.streamingReasoningStartedAt = Date.now();
      }
      buffers.streamingReasoningBuffer += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingReasoningBuffer(sessionId);
    },
    [buffersForSession, flushStreamingReasoningBuffer],
  );

  const markStreamingOpaqueReasoning = useCallback((sessionId?: string | null) => {
    const buffers = buffersForSession(sessionId);
    if (buffers.streamingOpaqueReasoningStartedAt === null) {
      buffers.streamingOpaqueReasoningStartedAt = Date.now();
    }
    buffers.streamingOpaqueReasoning = true;
    if (isActiveSession(sessionId)) publishActiveBuffers(buffers);
  }, [buffersForSession, isActiveSession, publishActiveBuffers]);

  const flushStreamingThoughtBuffer = useCallback((sessionId?: string | null) => {
    streamingThoughtFrameRef.current = null;
    const buffers = buffersForSession(sessionId);
    const buffered = buffers.streamingThoughtBuffer;
    if (!buffered) return;
    buffers.streamingThoughtBuffer = "";
    buffers.streamingThought += buffered;
    if (isActiveSession(sessionId)) publishActiveBuffers(buffers);
  }, [buffersForSession, isActiveSession, publishActiveBuffers]);

  const appendStreamingThoughtDelta = useCallback(
    (delta: string, sessionId?: string | null) => {
      if (!delta) return;
      const buffers = buffersForSession(sessionId);
      if (buffers.streamingThoughtStartedAt === null) {
        buffers.streamingThoughtStartedAt = Date.now();
      }
      buffers.streamingThoughtBuffer += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingThoughtBuffer(sessionId);
    },
    [buffersForSession, flushStreamingThoughtBuffer],
  );

  const clearStreamingDisplay = useCallback((sessionId?: string | null) => {
    const buffers = emptyBuffers();
    const key = sessionKey(sessionId);
    buffersBySessionRef.current.set(key, buffers);
    if (streamingFrameRef.current != null) {
      window.cancelAnimationFrame(streamingFrameRef.current);
      streamingFrameRef.current = null;
    }
    if (streamingReasoningFrameRef.current != null) {
      window.cancelAnimationFrame(streamingReasoningFrameRef.current);
      streamingReasoningFrameRef.current = null;
    }
    if (streamingThoughtFrameRef.current != null) {
      window.cancelAnimationFrame(streamingThoughtFrameRef.current);
      streamingThoughtFrameRef.current = null;
    }
    if (key === activeSessionKeyRef.current) publishActiveBuffers(buffers);
  }, [publishActiveBuffers, sessionKey]);

  useEffect(() => {
    return () => {
      if (streamingFrameRef.current != null) {
        window.cancelAnimationFrame(streamingFrameRef.current);
        streamingFrameRef.current = null;
      }
      if (streamingReasoningFrameRef.current != null) {
        window.cancelAnimationFrame(streamingReasoningFrameRef.current);
        streamingReasoningFrameRef.current = null;
      }
      if (streamingThoughtFrameRef.current != null) {
        window.cancelAnimationFrame(streamingThoughtFrameRef.current);
        streamingThoughtFrameRef.current = null;
      }
    };
  }, []);

  return {
    appendStreamingDelta,
    appendStreamingReasoningDelta,
    appendStreamingThoughtDelta,
    clearStreamingDisplay,
    markStreamingOpaqueReasoning,
    setStreamingSessionId,
    streaming,
    streamingBufferRef,
    streamingOpaqueReasoning,
    streamingOpaqueReasoningStartedAtRef,
    streamingReasoning,
    streamingReasoningStartedAtRef,
    streamingThought,
    streamingThoughtStartedAtRef,
  };
}

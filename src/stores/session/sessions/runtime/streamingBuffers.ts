import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from "react";

export type SessionStreamingBuffers = {
  appendStreamingDelta: (delta: string) => void;
  appendStreamingReasoningDelta: (delta: string) => void;
  appendStreamingThoughtDelta: (delta: string) => void;
  clearStreamingDisplay: () => void;
  markStreamingOpaqueReasoning: () => void;
  streaming: string;
  streamingBufferRef: MutableRefObject<string>;
  streamingOpaqueReasoning: boolean;
  streamingOpaqueReasoningStartedAtRef: MutableRefObject<number | null>;
  streamingReasoning: string;
  streamingReasoningStartedAtRef: MutableRefObject<number | null>;
  streamingThought: string;
  streamingThoughtStartedAtRef: MutableRefObject<number | null>;
};

export function useSessionStreamingBuffers(): SessionStreamingBuffers {
  const [streaming, setStreaming] = useState("");
  const [streamingReasoning, setStreamingReasoning] = useState("");
  const [streamingOpaqueReasoning, setStreamingOpaqueReasoning] = useState(false);
  const [streamingThought, setStreamingThought] = useState("");

  const streamingBufferRef = useRef("");
  const streamingTextRef = useRef("");
  const streamingFrameRef = useRef<number | null>(null);
  const streamingReasoningBufferRef = useRef("");
  const streamingReasoningFrameRef = useRef<number | null>(null);
  const streamingReasoningStartedAtRef = useRef<number | null>(null);
  const streamingOpaqueReasoningStartedAtRef = useRef<number | null>(null);
  const streamingThoughtBufferRef = useRef("");
  const streamingThoughtFrameRef = useRef<number | null>(null);
  const streamingThoughtStartedAtRef = useRef<number | null>(null);

  const flushStreamingBuffer = useCallback(() => {
    streamingFrameRef.current = null;
    const buffered = streamingBufferRef.current;
    if (!buffered) return;
    streamingBufferRef.current = "";
    setStreaming(streamingTextRef.current);
  }, []);

  const appendStreamingDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      streamingTextRef.current += delta;
      streamingBufferRef.current += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingBuffer();
    },
    [flushStreamingBuffer],
  );

  const flushStreamingReasoningBuffer = useCallback(() => {
    streamingReasoningFrameRef.current = null;
    const buffered = streamingReasoningBufferRef.current;
    if (!buffered) return;
    streamingReasoningBufferRef.current = "";
    setStreamingReasoning((current) => current + buffered);
  }, []);

  const appendStreamingReasoningDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      if (streamingReasoningStartedAtRef.current === null) {
        streamingReasoningStartedAtRef.current = Date.now();
      }
      streamingReasoningBufferRef.current += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingReasoningBuffer();
    },
    [flushStreamingReasoningBuffer],
  );

  const markStreamingOpaqueReasoning = useCallback(() => {
    if (streamingOpaqueReasoningStartedAtRef.current === null) {
      streamingOpaqueReasoningStartedAtRef.current = Date.now();
    }
    setStreamingOpaqueReasoning(true);
  }, []);

  const flushStreamingThoughtBuffer = useCallback(() => {
    streamingThoughtFrameRef.current = null;
    const buffered = streamingThoughtBufferRef.current;
    if (!buffered) return;
    streamingThoughtBufferRef.current = "";
    setStreamingThought((current) => current + buffered);
  }, []);

  const appendStreamingThoughtDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      if (streamingThoughtStartedAtRef.current === null) {
        streamingThoughtStartedAtRef.current = Date.now();
      }
      streamingThoughtBufferRef.current += delta;
      // BUFFER=0 (test): flush immediately instead of coalescing on rAF.
      flushStreamingThoughtBuffer();
    },
    [flushStreamingThoughtBuffer],
  );

  const clearStreamingDisplay = useCallback(() => {
    streamingBufferRef.current = "";
    streamingTextRef.current = "";
    streamingReasoningBufferRef.current = "";
    streamingThoughtBufferRef.current = "";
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
    setStreaming("");
    setStreamingReasoning("");
    setStreamingOpaqueReasoning(false);
    streamingReasoningStartedAtRef.current = null;
    streamingOpaqueReasoningStartedAtRef.current = null;
    setStreamingThought("");
    streamingThoughtStartedAtRef.current = null;
  }, []);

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

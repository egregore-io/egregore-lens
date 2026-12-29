/**
 * Dedicated Web Worker shell for Lens's live agent stream.
 *
 * Receives raw pushes and answers worker-initiated observe_tail,
 * session_transcript, and chat_cache_read invokes directly over a transferred
 * MessagePort from Electron main (or WebSocket on phone). All logic lives in
 * the pure `liveStreamReducer.ts` module.
 */

import {
  FLOWING_TEXT_PATCH_INTERVAL_MS,
  adaptSessionStreamMutation,
  admitsRawStreamMutation,
  applyLiveStreamEvent,
  beginLaneRead,
  createLiveStreamState,
  flushLiveStreamPatches,
  normalizeReadReply,
  setLiveStreamAuthority,
  type RawStreamInput,
} from "./liveStreamReducer";

type MainInvokePending = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

type WorkerScopeLike = {
  postMessage: (message: unknown) => void;
  addEventListener: (
    type: "message",
    listener: (event: MessageEvent) => void,
  ) => void;
};

const maybeWorkerScope = globalThis as unknown as Partial<WorkerScopeLike> & {
  window?: unknown;
  document?: unknown;
};

const workerPostMessage = maybeWorkerScope.postMessage;
const workerAddEventListener = maybeWorkerScope.addEventListener;

function postToUi(message: unknown): void {
  if (typeof workerPostMessage === "function") {
    workerPostMessage.call(maybeWorkerScope, message);
  }
}

let state = createLiveStreamState();
let port: MessagePort | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let nextInvokeId = 1;
let resetEpoch = 0;
const pendingInvokes = new Map<number, MainInvokePending>();

function emitIfReady(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const now = Date.now();
  const batch = flushLiveStreamPatches(state, now);
  if (batch) {
    postToUi({ type: "patch", batch });
    return;
  }
  if (!state.awaitingFrameAck && (state.dirtyChatLanes.size > 0 || state.dirtyRailLanes.size > 0)) {
    const remaining = Math.max(0, FLOWING_TEXT_PATCH_INTERVAL_MS - (now - state.lastFlowingEmitAt));
    scheduleFlush(remaining);
  }
}

function scheduleFlush(delayMs?: number): void {
  const want = delayMs ?? (state.immediatePending ? 0 : FLOWING_TEXT_PATCH_INTERVAL_MS);
  if (flushTimer !== null && want > 0) return;
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(emitIfReady, want);
}

function invokeMain(
  cmd:
    | "nexus.observe_tail"
    | "nexus.session_transcript"
    | "nexus.chat_cache_read"
    | "chat_cache_read",
  args: unknown,
): Promise<unknown> {
  if (!port) return Promise.reject(new Error("stream_port_not_attached"));
  const id = nextInvokeId++;
  return new Promise((resolve, reject) => {
    pendingInvokes.set(id, { resolve, reject });
    port!.postMessage({ type: "invoke", id, cmd, args });
  });
}

function handlePortMessage(event: MessageEvent): void {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "invoke-reply") {
    const entry = pendingInvokes.get(msg.id);
    if (!entry) return;
    pendingInvokes.delete(msg.id);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new Error(String(msg.error ?? "invoke_failed")));
    return;
  }
  if (msg.type === "event" && msg.payload) {
    const raw = msg.payload as Record<string, unknown>;
    if (raw && typeof raw === "object") {
      if (!admitsRawStreamMutation(state, raw)) return;
      const events =
        "type" in raw
          ? [raw as RawStreamInput]
          : adaptSessionStreamMutation(raw);
      if (events.length > 0) {
        for (const event of events) applyLiveStreamEvent(state, event);
        scheduleFlush();
      }
    }
  }
}

function handleUiMessage(event: MessageEvent): void {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "attach-port" && event.ports[0]) {
    port?.close();
    for (const entry of pendingInvokes.values()) {
      entry.reject(new Error("stream_port_replaced"));
    }
    pendingInvokes.clear();
    port = event.ports[0];
    port.onmessage = handlePortMessage;
    port.start();
    postToUi({ type: "port-attached" });
    return;
  }

  if (msg.type === "heartbeat") {
    postToUi({ type: "heartbeat-ack", nonce: msg.nonce, stats: state.stats });
    return;
  }

  if (msg.type === "set-visible" || msg.type === "set_visible") {
    applyLiveStreamEvent(state, { ...msg, type: "set_visible" } as RawStreamInput);
    scheduleFlush();
    return;
  }

  if (msg.type === "frame-ack" || msg.type === "frame_ack") {
    applyLiveStreamEvent(state, { ...msg, type: "frame_ack" } as RawStreamInput);
    emitIfReady();
    return;
  }

  if (msg.type === "stream_event") {
    applyLiveStreamEvent(state, msg as RawStreamInput);
    scheduleFlush();
    return;
  }

  if (msg.type === "read") {
    const { laneEpoch, startedAtRev, readMetaSeq, turnReadSeq } = beginLaneRead(
      state,
      msg.laneKey,
      msg.agentId,
    );
    const capturedResetEpoch = resetEpoch;
    void invokeMain(msg.cmd, msg.args).then(
      (value) => {
        if (capturedResetEpoch !== resetEpoch) return;
        if (
          value &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          !admitsRawStreamMutation(state, value)
        ) {
          return;
        }
        const normalized = normalizeReadReply(value, msg.cmd);
        applyLiveStreamEvent(state, {
          type: "read_reply",
          laneKey: msg.laneKey,
          agentId: msg.agentId,
          command: msg.cmd,
          rows: normalized.rows,
          ...(normalized.cursor !== undefined ? { cursor: normalized.cursor } : {}),
          ...(normalized.hasBefore !== undefined ? { hasBefore: normalized.hasBefore } : {}),
          ...(normalized.hasAfter !== undefined ? { hasAfter: normalized.hasAfter } : {}),
          ...(normalized.turnActive !== undefined ? { turnActive: normalized.turnActive } : {}),
          ...(normalized.turnFailed !== undefined ? { turnFailed: normalized.turnFailed } : {}),
          laneEpoch,
          startedAtRev,
          readMetaSeq,
          turnReadSeq,
        });
        scheduleFlush(0);
      },
      (err) => {
        if (capturedResetEpoch !== resetEpoch) return;
        postToUi({ type: "read-error", laneKey: msg.laneKey, cmd: msg.cmd, error: String(err) });
      },
    );
    return;
  }

  if (msg.type === "set_authority") {
    if (typeof msg.clientEpoch === "number" && msg.clientEpoch > state.clientEpoch) {
      state.clientEpoch = msg.clientEpoch;
    }
    const reset = setLiveStreamAuthority(state, {
      gateway: typeof msg.gateway === "string" ? msg.gateway : null,
      sourceGeneration: typeof msg.sourceGeneration === "string" ? msg.sourceGeneration : null,
      viewer: typeof msg.viewer === "string" ? msg.viewer : null,
      awaitingProof: Boolean(msg.awaitingProof),
    });
    if (reset) {
      resetEpoch += 1;
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      for (const entry of pendingInvokes.values()) {
        entry.reject(new Error("stream_authority_changed"));
      }
      pendingInvokes.clear();
      postToUi({
        type: "authority-reset",
        epoch: state.authorityEpoch,
        authorityEpoch: state.authorityEpoch,
        clientEpoch: state.clientEpoch,
      });
    }
    return;
  }

  if (msg.type === "reset") {
    resetEpoch += 1;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    for (const entry of pendingInvokes.values()) {
      entry.reject(new Error("stream_worker_reset"));
    }
    pendingInvokes.clear();
    const prevAuth = state.authority;
    const prevFenced = state.fencedGenerations;
    const nextEpoch = state.authorityEpoch + 1;
    const nextClientEpoch =
      typeof msg.clientEpoch === "number"
        ? Math.max(state.clientEpoch, msg.clientEpoch)
        : state.clientEpoch;
    state = createLiveStreamState();
    state.authority = prevAuth;
    state.fencedGenerations = prevFenced;
    state.authorityEpoch = nextEpoch;
    state.clientEpoch = nextClientEpoch;
    postToUi({
      type: "reset-ok",
      authorityEpoch: state.authorityEpoch,
      clientEpoch: state.clientEpoch,
    });
  }
}

if (
  typeof maybeWorkerScope.window === "undefined" &&
  typeof maybeWorkerScope.document === "undefined" &&
  typeof workerPostMessage === "function" &&
  typeof workerAddEventListener === "function"
) {
  workerAddEventListener.call(maybeWorkerScope, "message", handleUiMessage);
}

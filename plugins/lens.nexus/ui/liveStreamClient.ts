/**
 * UI-side client for the dedicated live-stream Web Worker.
 *
 * Keeps the renderer main thread strictly limited to:
 * - Sending visible-lane changes and frame acks
 * - Applying small change-only rail summaries & bounded visible-chat patches
 * - Silent heartbeat watchdog with automatic worker restart
 */

import {
  applyChatPatchToRows,
  type ChatPatchChunk,
  type EmittedPatchBatch,
  type LiveStreamReducerState,
  type RailSummary,
  type ReducedStreamRow,
  type StreamAuthority,
  type StreamCursor,
} from "./liveStreamReducer";

export type WorkerChatState = {
  readonly laneKey: string;
  readonly rev: number;
  readonly rows: ReadonlyMap<string, ReducedStreamRow>;
  readonly orderIds: readonly string[];
  readonly hasBefore: boolean;
  readonly hasAfter: boolean;
  readonly cursor: StreamCursor | null;
  readonly turnActive: boolean;
  readonly turnFailed: boolean;
};

type LiveStreamStats = LiveStreamReducerState["stats"];

export type LiveStreamReadError = {
  readonly laneKey: string;
  readonly cmd: string;
  readonly error: string;
};

export type LiveStreamClientOptions = {
  createWorker?: () => Worker;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  scheduleFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  now?: () => number;
  onRestart?: (attempt: number) => void;
  /** Called whenever a restarted worker needs a fresh transferred MessagePort. */
  onPortNeeded?: (attempt: number) => void;
  onListenerError?: (error: unknown) => void;
};

type RailListener = (summary: RailSummary) => void;
type ChatListener = (patch: ChatPatchChunk) => void;
type ChatStateListener = (state: WorkerChatState) => void;
type StatsListener = (stats: LiveStreamStats) => void;
type ReadErrorListener = (error: LiveStreamReadError) => void;

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 12_000;

export class LiveStreamClient {
  private readonly createWorker: () => Worker;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly scheduleFrame: (cb: () => void) => number;
  private readonly cancelFrame: (id: number) => void;
  private readonly now: () => number;
  private readonly onRestart?: (attempt: number) => void;
  private readonly onPortNeeded?: (attempt: number) => void;
  private readonly onListenerError?: (error: unknown) => void;

  private worker: Worker | null = null;
  private pendingPort: MessagePort | null = null;
  private disposed = false;
  private visibleLanes: string[] = [];
  private visibleRowLimit: number | undefined;
  private railByLane = new Map<string, RailSummary>();
  private railListeners = new Map<string, Set<RailListener>>();
  private railAnyListeners = new Set<RailListener>();
  private railResetListeners = new Set<() => void>();
  private lastAuthority: StreamAuthority | null = null;
  private clientEpoch = 0;
  private minAuthorityEpoch = 0;
  private chatListeners = new Map<string, Set<ChatListener>>();
  private chatStates = new Map<
    string,
    {
      rows: Map<string, ReducedStreamRow>;
      orderIds: string[];
      rev: number;
      hasBefore: boolean;
      hasAfter: boolean;
      cursor: StreamCursor | null;
      turnActive: boolean;
      turnFailed: boolean;
      snapshot: WorkerChatState;
    }
  >();
  private chatStateListeners = new Map<string, Set<ChatStateListener>>();
  private visibleLaneSet = new Set<string>();
  private laneEpochs = new Map<string, number>();
  private statsListeners = new Set<StatsListener>();
  private readErrorListeners = new Set<ReadErrorListener>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeartbeatAckAt = 0;
  private heartbeatNonce = 0;
  private restartAttempts = 0;
  private ackFrameId: number | null = null;
  private ackSecondFrameId: number | null = null;
  private pendingAckSeq: number | null = null;
  private readonly usesDefaultScheduler: boolean;

  constructor(options: LiveStreamClientOptions = {}) {
    this.createWorker =
      options.createWorker ??
      (() =>
        new Worker(new URL("./liveStream.worker.ts", import.meta.url), {
          type: "module",
        }));
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.usesDefaultScheduler = !options.scheduleFrame;
    this.scheduleFrame =
      options.scheduleFrame ??
      ((cb) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : Number(setTimeout(cb, 16))));
    this.cancelFrame =
      options.cancelFrame ??
      ((id) => {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
        else clearTimeout(id);
      });
    this.now = options.now ?? (() => Date.now());
    this.onRestart = options.onRestart;
    this.onPortNeeded = options.onPortNeeded;
    this.onListenerError = options.onListenerError;
  }

  start(): void {
    if (this.disposed || this.worker) return;
    this.spawnWorker();
    this.heartbeatTimer = setInterval(() => this.checkHeartbeat(), this.heartbeatIntervalMs);
  }

  attachPort(port: MessagePort): void {
    if (this.disposed) {
      port.close();
      return;
    }
    this.pendingPort = port;
    if (!this.worker) return;
    this.pendingPort = null;
    this.worker.postMessage({ type: "attach-port" }, [port]);
  }

  private postVisibleLanes(): void {
    const laneEpochs: Record<string, number> = {};
    for (const laneKey of this.visibleLanes) {
      laneEpochs[laneKey] = this.laneEpochs.get(laneKey) ?? 0;
    }
    this.worker?.postMessage({
      type: "set_visible",
      lanes: this.visibleLanes,
      ...(typeof this.visibleRowLimit === "number" ? { rowLimit: this.visibleRowLimit } : {}),
      laneEpochs,
    });
  }

  setVisibleLanes(lanes: readonly string[], rowLimit?: number): void {
    const prevVisible = this.visibleLaneSet;
    const nextVisible = new Set(lanes);
    for (const laneKey of prevVisible) {
      if (!nextVisible.has(laneKey)) {
        this.laneEpochs.set(laneKey, (this.laneEpochs.get(laneKey) ?? 0) + 1);
      }
    }
    for (const laneKey of nextVisible) {
      if (!prevVisible.has(laneKey)) {
        this.laneEpochs.set(laneKey, (this.laneEpochs.get(laneKey) ?? 0) + 1);
      }
    }
    this.visibleLanes = [...nextVisible];
    this.visibleLaneSet = nextVisible;
    if (typeof rowLimit === "number") {
      this.visibleRowLimit = rowLimit;
    }
    // Closed chats hold zero retained row maps in UI memory.
    for (const laneKey of [...this.chatStates.keys()]) {
      if (!this.visibleLaneSet.has(laneKey)) {
        this.chatStates.delete(laneKey);
      }
    }
    this.postVisibleLanes();
  }

  getChatState(laneKey: string): WorkerChatState | undefined {
    return this.chatStates.get(laneKey)?.snapshot;
  }

  subscribeChatState(laneKey: string, listener: ChatStateListener): () => void {
    let set = this.chatStateListeners.get(laneKey);
    if (!set) {
      set = new Set();
      this.chatStateListeners.set(laneKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.chatStateListeners.delete(laneKey);
    };
  }

  requestRead(
    laneKey: string,
    agentId: string,
    cmd:
      | "nexus.observe_tail"
      | "nexus.session_transcript"
      | "nexus.chat_cache_read"
      | "chat_cache_read",
    args: unknown = {},
  ): void {
    this.worker?.postMessage({ type: "read", laneKey, agentId, cmd, args });
  }

  getRailSummary(laneKey: string): RailSummary | undefined {
    return this.railByLane.get(laneKey);
  }

  setAuthority(authority: StreamAuthority): void {
    const prev = this.lastAuthority;
    const identityChanged =
      prev !== null &&
      ((prev.gateway !== null && prev.gateway !== authority.gateway) ||
        (prev.viewer !== null && prev.viewer !== authority.viewer) ||
        (prev.sourceGeneration !== null &&
          authority.sourceGeneration !== null &&
          prev.sourceGeneration !== authority.sourceGeneration));
    this.lastAuthority = authority;
    if (identityChanged) {
      this.clientEpoch += 1;
      this.clearRailCache();
    }
    this.worker?.postMessage({ type: "set_authority", clientEpoch: this.clientEpoch, ...authority });
  }

  reset(): void {
    this.clientEpoch += 1;
    this.clearRailCache();
    this.worker?.postMessage({ type: "reset", clientEpoch: this.clientEpoch });
    if (this.visibleLanes.length > 0 || typeof this.visibleRowLimit === "number") {
      this.postVisibleLanes();
    }
  }

  subscribeRailReset(listener: () => void): () => void {
    this.railResetListeners.add(listener);
    return () => this.railResetListeners.delete(listener);
  }

  private clearRailCache(): void {
    if (this.railByLane.size === 0 && this.chatStates.size === 0) return;
    this.railByLane.clear();
    this.chatStates.clear();
    for (const listener of this.railResetListeners) {
      this.notifySafe(listener);
    }
  }

  subscribeRail(laneKey: string, listener: RailListener): () => void {
    let set = this.railListeners.get(laneKey);
    if (!set) {
      set = new Set();
      this.railListeners.set(laneKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.railListeners.delete(laneKey);
    };
  }

  subscribeRailAny(listener: RailListener): () => void {
    this.railAnyListeners.add(listener);
    return () => this.railAnyListeners.delete(listener);
  }

  subscribeChat(laneKey: string, listener: ChatListener): () => void {
    let set = this.chatListeners.get(laneKey);
    if (!set) {
      set = new Set();
      this.chatListeners.set(laneKey, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.chatListeners.delete(laneKey);
    };
  }

  subscribeStats(listener: StatsListener): () => void {
    this.statsListeners.add(listener);
    return () => this.statsListeners.delete(listener);
  }

  subscribeReadError(listener: ReadErrorListener): () => void {
    this.readErrorListeners.add(listener);
    return () => this.readErrorListeners.delete(listener);
  }

  getRestartAttempts(): number {
    return this.restartAttempts;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ackFrameId !== null) {
      this.cancelFrame(this.ackFrameId);
      this.ackFrameId = null;
    }
    if (this.ackSecondFrameId !== null) {
      this.cancelFrame(this.ackSecondFrameId);
      this.ackSecondFrameId = null;
    }
    this.pendingPort?.close();
    this.pendingPort = null;
    this.worker?.terminate();
    this.worker = null;
    this.railListeners.clear();
    this.railAnyListeners.clear();
    this.railResetListeners.clear();
    this.railByLane.clear();
    this.chatListeners.clear();
    this.chatStates.clear();
    this.chatStateListeners.clear();
    this.visibleLaneSet.clear();
    this.laneEpochs.clear();
    this.statsListeners.clear();
    this.readErrorListeners.clear();
  }

  private spawnWorker(): void {
    const worker = this.createWorker();
    this.worker = worker;
    this.lastHeartbeatAckAt = this.now();
    worker.onmessage = (event: MessageEvent) => this.handleWorkerMessage(event);
    worker.onerror = () => this.restartWorker();
    if (this.pendingPort) {
      const port = this.pendingPort;
      this.pendingPort = null;
      worker.postMessage({ type: "attach-port" }, [port]);
    }
    if (this.lastAuthority) {
      worker.postMessage({ type: "set_authority", clientEpoch: this.clientEpoch, ...this.lastAuthority });
    } else if (this.clientEpoch > 0) {
      worker.postMessage({ type: "reset", clientEpoch: this.clientEpoch });
    }
    if (this.visibleLanes.length > 0 || typeof this.visibleRowLimit === "number") {
      this.postVisibleLanes();
    }
  }

  private restartWorker(): void {
    if (this.disposed) return;
    if (this.ackFrameId !== null) {
      this.cancelFrame(this.ackFrameId);
      this.ackFrameId = null;
    }
    if (this.ackSecondFrameId !== null) {
      this.cancelFrame(this.ackSecondFrameId);
      this.ackSecondFrameId = null;
    }
    this.pendingAckSeq = null;
    this.clientEpoch += 1;
    this.minAuthorityEpoch = 0;
    this.clearRailCache();
    try {
      this.worker?.terminate();
    } catch (error) {
      this.onListenerError?.(error);
    }
    this.worker = null;
    this.restartAttempts += 1;
    this.onRestart?.(this.restartAttempts);
    this.spawnWorker();
    // Explicitly request a fresh transferred MessagePort because the prior port died with the worker.
    this.onPortNeeded?.(this.restartAttempts);
  }

  private checkHeartbeat(): void {
    if (this.disposed || !this.worker) return;
    const elapsed = this.now() - this.lastHeartbeatAckAt;
    if (elapsed >= this.heartbeatTimeoutMs) {
      this.restartWorker();
      return;
    }
    this.heartbeatNonce += 1;
    this.worker.postMessage({ type: "heartbeat", nonce: this.heartbeatNonce });
  }

  private notifySafe(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.onListenerError?.(error);
    }
  }

  private handleWorkerMessage(event: MessageEvent): void {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "heartbeat-ack") {
      this.lastHeartbeatAckAt = this.now();
      if (msg.stats) {
        for (const listener of this.statsListeners) {
          this.notifySafe(() => listener(msg.stats as LiveStreamStats));
        }
      }
      return;
    }

    if (msg.type === "read-error") {
      const laneKey = String(msg.laneKey ?? "");
      if (
        (typeof msg.clientEpoch === "number" && msg.clientEpoch < this.clientEpoch) ||
        (typeof msg.authorityEpoch === "number" && msg.authorityEpoch < this.minAuthorityEpoch)
      ) {
        return;
      }
      if (!this.visibleLaneSet.has(laneKey)) return;
      const expectedLaneEpoch = this.laneEpochs.get(laneKey) ?? 0;
      if (typeof msg.laneEpoch === "number" && msg.laneEpoch < expectedLaneEpoch) {
        return;
      }
      const payload: LiveStreamReadError = {
        laneKey,
        cmd: String(msg.cmd ?? ""),
        error: String(msg.error ?? "read_failed"),
      };
      for (const listener of this.readErrorListeners) {
        this.notifySafe(() => listener(payload));
      }
      return;
    }

    if (msg.type === "authority-reset" || msg.type === "reset-ok") {
      if (typeof msg.authorityEpoch === "number" && msg.authorityEpoch > this.minAuthorityEpoch) {
        this.minAuthorityEpoch = msg.authorityEpoch;
      }
      this.clearRailCache();
      return;
    }

    if (msg.type === "patch" && msg.batch) {
      const batch = msg.batch as EmittedPatchBatch;
      if (
        (typeof batch.clientEpoch === "number" && batch.clientEpoch < this.clientEpoch) ||
        (typeof batch.authorityEpoch === "number" && batch.authorityEpoch < this.minAuthorityEpoch)
      ) {
        return;
      }
      this.applyBatch(batch);
    }
  }

  private applyBatch(batch: EmittedPatchBatch): void {
    for (const summary of batch.rail) {
      this.railByLane.set(summary.laneKey, summary);
      const laneListeners = this.railListeners.get(summary.laneKey);
      if (laneListeners) {
        for (const listener of laneListeners) {
          this.notifySafe(() => listener(summary));
        }
      }
      for (const listener of this.railAnyListeners) {
        this.notifySafe(() => listener(summary));
      }
    }

    for (const patch of batch.chats) {
      const expectedLaneEpoch = this.laneEpochs.get(patch.laneKey) ?? 0;
      if (patch.laneEpoch !== undefined && patch.laneEpoch < expectedLaneEpoch) {
        continue;
      }
      if (this.visibleLaneSet.has(patch.laneKey)) {
        let entry = this.chatStates.get(patch.laneKey);
        if (!entry) {
          const rows = new Map<string, ReducedStreamRow>();
          entry = {
            rows,
            orderIds: [],
            rev: 0,
            hasBefore: false,
            hasAfter: false,
            cursor: null,
            turnActive: false,
            turnFailed: false,
            snapshot: {
              laneKey: patch.laneKey,
              rev: 0,
              rows,
              orderIds: [],
              hasBefore: false,
              hasAfter: false,
              cursor: null,
              turnActive: false,
              turnFailed: false,
            },
          };
          this.chatStates.set(patch.laneKey, entry);
        }
        applyChatPatchToRows(entry.rows, patch);
        if (patch.orderIds) entry.orderIds = [...patch.orderIds];
        entry.rev = patch.rev;
        if (typeof patch.hasBefore === "boolean") entry.hasBefore = patch.hasBefore;
        if (typeof patch.hasAfter === "boolean") entry.hasAfter = patch.hasAfter;
        if (patch.cursor !== undefined) entry.cursor = patch.cursor;
        if (typeof patch.turnActive === "boolean") entry.turnActive = patch.turnActive;
        if (typeof patch.turnFailed === "boolean") entry.turnFailed = patch.turnFailed;
        entry.snapshot = {
          laneKey: patch.laneKey,
          rev: entry.rev,
          rows: new Map(entry.rows),
          orderIds: entry.orderIds,
          hasBefore: entry.hasBefore,
          hasAfter: entry.hasAfter,
          cursor: entry.cursor,
          turnActive: entry.turnActive,
          turnFailed: entry.turnFailed,
        };
        const stateListeners = this.chatStateListeners.get(patch.laneKey);
        if (stateListeners) {
          const snap = entry.snapshot;
          for (const listener of stateListeners) {
            this.notifySafe(() => listener(snap));
          }
        }
      }
      const listeners = this.chatListeners.get(patch.laneKey);
      if (!listeners) continue;
      for (const listener of listeners) {
        this.notifySafe(() => listener(patch));
      }
    }

    this.pendingAckSeq = Math.max(this.pendingAckSeq ?? 0, batch.seq);
    if (this.ackFrameId === null) {
      const sendAck = () => {
        this.ackFrameId = null;
        this.ackSecondFrameId = null;
        if (this.pendingAckSeq !== null && this.worker) {
          const seq = this.pendingAckSeq;
          this.pendingAckSeq = null;
          this.worker.postMessage({ type: "frame_ack", seq });
        }
      };
      if (this.usesDefaultScheduler) {
        // Double rAF guarantees the frame ack fires after paint rather than before it.
        this.ackFrameId = this.scheduleFrame(() => {
          if (this.disposed || !this.worker) return;
          this.ackSecondFrameId = this.scheduleFrame(sendAck);
        });
      } else {
        this.ackFrameId = this.scheduleFrame(sendAck);
      }
    }
  }
}

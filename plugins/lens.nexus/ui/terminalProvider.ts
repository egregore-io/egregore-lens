/**
 * Nexus terminal provider — bridges the plugin terminal plane to the local
 * daemon terminal socket via the backend verbs + the `events:terminal` stream.
 *
 * connect(): subscribe ctx.events.on("terminal") -> terminal_attach; filter by
 * attachId -> decode base64 raw PTY bytes to Uint8Array in onOutput. write/resize/
 * close route through terminal_input/resize/detach. The DECODE lives here (not the
 * renderer): TerminalPane feeds whatever bytes onOutput delivers straight to Ghostty.
 * No observe_tail, no AG-UI text, no raw runtime listen (uses the typed ctx.events).
 */

import type { Unsubscribe } from "./plugin-api";
import { emitNexusPluginLog } from "./chatStreamLog";
import { reportLaneAttention } from "./laneAttention";
import { type BridgeLiveHub } from "./bridgeChatReader";
import { isBridgeFeatureEnabled } from "./bridgeSwitches";
import type {
  TerminalConnection,
  TerminalExit,
  TerminalProvider,
} from "@/ui/terminal/provider/terminalProviderRegistry";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";

export type NexusTerminalDeps = {
  backend: { invoke<T = unknown>(verb: string, args?: object): Promise<T> };
  events: { on(stream: "terminal", handler: (event: unknown) => void): Unsubscribe };
  bridgeLive?: BridgeLiveHub;
};

function canUseLocalBridgeTerminal(
  bridgeLive: BridgeLiveHub | undefined,
  args: ReturnType<typeof attachArgs>,
): bridgeLive is BridgeLiveHub {
  if (!bridgeLive) return false;
  if ("node" in args && args.node) return false;
  if (!isBridgeFeatureEnabled("agents") && !isBridgeFeatureEnabled("send")) return false;
  return (
    bridgeLive.isAvailable() &&
    bridgeLive.hasCapability("terminal") &&
    bridgeLive.hasCapability("operator_proof")
  );
}

function createBridgeTerminalDeps(bridgeLive: BridgeLiveHub): NexusTerminalDeps {
  const attachedIds = new Set<string>();
  return {
    backend: {
      async invoke<T = unknown>(verb: string, rawArgs?: object): Promise<T> {
        const params = (rawArgs ?? {}) as Record<string, unknown>;
        switch (verb) {
          case "terminal_attach": {
            const target: Record<string, unknown> = {};
            if (typeof params.sessionId === "string" && params.sessionId.trim()) {
              target.sessionId = params.sessionId.trim();
            }
            if (typeof params.agentId === "string" && params.agentId.trim()) {
              target.agentId = params.agentId.trim();
            }
            if (typeof params.name === "string" && params.name.trim()) {
              target.name = params.name.trim();
            }
            const res = (await bridgeLive.request("terminal.attach", {
              ...target,
              ...(typeof params.cols === "number" ? { cols: params.cols } : {}),
              ...(typeof params.rows === "number" ? { rows: params.rows } : {}),
            })) as { attachId: string };
            if (res?.attachId) attachedIds.add(res.attachId);
            return res as T;
          }
          case "terminal_start":
            return (await bridgeLive.request("terminal.start", {
              attachId: params.attachId,
            })) as T;
          case "terminal_input":
            return (await bridgeLive.request("terminal.input", {
              attachId: params.attachId,
              data: params.data,
            })) as T;
          case "terminal_resize":
            return (await bridgeLive.request("terminal.resize", {
              attachId: params.attachId,
              cols: params.cols,
              rows: params.rows,
            })) as T;
          case "terminal_detach": {
            const aid = typeof params.attachId === "string" ? params.attachId : "";
            if (aid) attachedIds.delete(aid);
            return (await bridgeLive.request("terminal.detach", {
              attachId: params.attachId,
            })) as T;
          }
          default:
            throw new Error(`Unsupported local bridge terminal verb: ${verb}`);
        }
      },
    },
    events: {
      on(_stream: "terminal", handler: (event: unknown) => void): Unsubscribe {
        return bridgeLive.onBridgeEvent((ev) => {
          if (ev.type === "event" && ev.event === "terminal.event") {
            handler(ev.data);
          } else if (ev.type === "status" && !ev.status.available) {
            for (const aid of attachedIds) {
              handler({
                attachId: aid,
                seq: 0,
                kind: "error",
                message: "Lost connection to local Nexus bridge.",
              });
            }
          }
        });
      },
    },
  };
}

type TerminalOutputEvent = {
  attachId: string;
  seq: number;
  kind: "output" | "resize" | "exit" | "error";
  chunk?: string;
  message?: string;
  cols?: number;
  rows?: number;
  exitCode?: number | null;
  signal?: number | null;
};

/** The daemon's dedicated Output frame pairs an OSC title with the same OSC
 * notification, or resets the title to Nexus when the hold clears. */
function deliveryHold(event: TerminalOutputEvent): boolean | undefined {
  if (event.kind === "exit" || event.kind === "error") return false;
  const chunk = event.chunk;
  // First six bytes of an OSC Nexus title are ESC ] 0 ; N e.
  if (event.kind !== "output" || !chunk?.startsWith("G10wO05l") || chunk.length > 8192) return;
  const notice = safeAtob(chunk, "terminal.delivery_hold", {
    attachId: event.attachId,
    seq: event.seq,
  });
  if (notice === null) return undefined;
  if (notice === "\x1b]0;Nexus\x07") return false;
  const match = /^\x1b\]0;Nexus: ([^\x07\x1b]+)\x07\x1b\]9;Nexus: \1\x07$/.exec(notice);
  return match ? match[1].startsWith("bus message waiting:") : undefined;
}

const ATTACH_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000, 2500, 2250];
const ATTACH_RETRY_MAX_MS = 10_000;
const ATTACH_ATTEMPT_TIMEOUT_MS = 6_000;
const START_TIMEOUT_MS = 8_000;
const MAX_SCREEN_TAIL_CHARS = 4_096;
const MAX_ATTACHED_TERMINAL_SNAPSHOTS = 64;

export type AttachedTerminalScreenSnapshot =
  | { readonly attached: false }
  | {
      readonly attached: true;
      readonly attachId: string;
      readonly screenTail: string;
      readonly lastOutputAtMs: number | null;
      readonly deliveryHeld: boolean;
      readonly cols: number | null;
      readonly rows: number | null;
      readonly exited: boolean;
    };

type ActiveTerminalHandle = {
  attachId: string;
  screenTail: string;
  lastOutputAtMs: number | null;
  deliveryHeld: boolean;
  cols: number | null;
  rows: number | null;
  exited: boolean;
  closed: boolean;
  write: (data: string) => Promise<void>;
  resize: (cols: number, rows: number) => Promise<void>;
};

type OpenSessionTerminalEntry = {
  readonly endpoint: TerminalEndpointRef;
  readonly target: {
    readonly gatewayUrl: string;
    readonly agentId: string;
    readonly sessionId: string;
    readonly node: string | null;
  };
};

const NOT_ATTACHED_SNAPSHOT: AttachedTerminalScreenSnapshot = Object.freeze({ attached: false });
const activeTerminalHandles = new Map<string, ActiveTerminalHandle>();
const openSessionTerminals = new Map<string, OpenSessionTerminalEntry>();
const openSessionTerminalListeners = new Set<() => void>();
const attachedTerminalSnapshots = new Map<string, AttachedTerminalScreenSnapshot>();
const attachedTerminalListeners = new Set<() => void>();

function notifyOpenSessionTerminalListeners(): void {
  for (const listener of openSessionTerminalListeners) {
    try {
      listener();
    } catch {
      /* Open-endpoint observers must never disrupt terminal streaming. */
    }
  }
}

/** Snapshot of currently open exact-session agent terminal endpoints (never opens new ones). */
export function listOpenSessionTerminalEndpoints(): readonly OpenSessionTerminalEntry[] {
  return [...openSessionTerminals.values()];
}

export function subscribeOpenSessionTerminalEndpoints(listener: () => void): () => void {
  openSessionTerminalListeners.add(listener);
  return () => {
    openSessionTerminalListeners.delete(listener);
  };
}

function notifyAttachedTerminalListeners(): void {
  for (const listener of attachedTerminalListeners) {
    try {
      listener();
    } catch {
      /* Snapshot observers must never disrupt terminal streaming. */
    }
  }
}

function publishTerminalSnapshot(sessionId: string, handle: ActiveTerminalHandle): void {
  // A replaced attachment can still drain output or receive a late exit.
  if (activeTerminalHandles.get(sessionId) !== handle) return;
  attachedTerminalSnapshots.set(
    sessionId,
    Object.freeze({
      attached: true,
      attachId: handle.attachId,
      screenTail: handle.screenTail,
      lastOutputAtMs: handle.lastOutputAtMs,
      deliveryHeld: handle.deliveryHeld,
      cols: handle.cols,
      rows: handle.rows,
      exited: handle.exited,
    }),
  );
  notifyAttachedTerminalListeners();
}

/**
 * Strip ANSI CSI/OSC escape sequences and keep a bounded plain-text tail for
 * read-only harness wedge checks. Never executes or mutates PTY state.
 */
export function stripAnsiForScreenTail(raw: string): string {
  // Strip OSC sequences, CSI sequences, and remaining two-byte ESC sequences.
  const withoutEsc = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  return withoutEsc.length > MAX_SCREEN_TAIL_CHARS
    ? withoutEsc.slice(-MAX_SCREEN_TAIL_CHARS)
    : withoutEsc;
}

/**
 * Strictly read-only, bounded snapshot of an ALREADY-attached terminal for `sessionId`.
 * Returns `{ attached: false }` when no terminal is attached — never creates an attachment.
 */
export function readAttachedTerminalScreenSnapshot(
  sessionId: string | null | undefined,
): AttachedTerminalScreenSnapshot {
  const clean = sessionId?.trim();
  if (!clean) return NOT_ATTACHED_SNAPSHOT;
  return attachedTerminalSnapshots.get(clean) ?? NOT_ATTACHED_SNAPSHOT;
}

export function subscribeAttachedTerminalSnapshots(listener: () => void): () => void {
  attachedTerminalListeners.add(listener);
  return () => {
    attachedTerminalListeners.delete(listener);
  };
}

/**
 * Operator-initiated SIGWINCH redraw on an ALREADY-attached terminal (never auto-attaches).
 * Sends a bounded resize pulse (`cols-1 -> cols`) when dimensions are known, plus optional Ctrl+L.
 */
export async function redrawAttachedTerminal(
  sessionId: string,
  options?: { sendCtrlL?: boolean },
): Promise<boolean> {
  const handle = activeTerminalHandles.get(sessionId.trim());
  if (!handle || handle.closed || handle.exited) return false;
  if (handle.cols && handle.rows && handle.cols > 2) {
    await handle.resize(handle.cols - 1, handle.rows);
    await handle.resize(handle.cols, handle.rows);
  }
  if (options?.sendCtrlL) {
    await handle.write("\x0c");
  }
  return true;
}

/**
 * Operator-initiated keystroke nudge on an ALREADY-attached terminal (never auto-attaches).
 */
export async function sendAttachedTerminalKey(
  sessionId: string,
  data: string,
): Promise<boolean> {
  const handle = activeTerminalHandles.get(sessionId.trim());
  if (!handle || handle.closed || handle.exited) return false;
  await handle.write(data);
  return true;
}

export function _resetAttachedTerminalSnapshotsForTest(): void {
  activeTerminalHandles.clear();
  openSessionTerminals.clear();
  openSessionTerminalListeners.clear();
  attachedTerminalSnapshots.clear();
  attachedTerminalListeners.clear();
}

export function createNexusTerminalProvider(
  deps: NexusTerminalDeps,
): TerminalProvider {
  return {
    async connect(endpoint: TerminalEndpointRef): Promise<TerminalConnection> {
      const args = attachArgs(endpoint.endpointId);
      const transportDeps: NexusTerminalDeps = canUseLocalBridgeTerminal(deps.bridgeLive, args)
        ? createBridgeTerminalDeps(deps.bridgeLive)
        : deps;
      const trackedSessionId = "sessionId" in args ? args.sessionId.trim() : null;
      const openSessionKey = "sessionId" in args ? endpoint.endpointId : null;
      const trackedTarget =
        "sessionId" in args
          ? {
              gatewayUrl: args.expectedGatewayUrl,
              agentId: args.agentId,
              sessionId: args.sessionId,
              node: args.node ?? null,
            }
          : null;
      const textDecoder = new TextDecoder("utf-8", { fatal: false });
      let trackedHandle: ActiveTerminalHandle | null = null;
      let attachId: string | undefined;
      let closed = false;
      // Notice frames can arrive before IPC returns the new attach id. Keep
      // only the current boolean evidence, never another terminal's content.
      const initialHolds = new Set<string>();
      const initialExits = new Map<string, TerminalExit>();
      const initialErrors = new Map<string, string>();

      const outputListeners = new Set<(data: Uint8Array) => void>();
      const sizeListeners = new Set<(size: { cols: number; rows: number }) => void>();
      const exitListeners = new Set<(exit: TerminalExit) => void>();
      const errorListeners = new Set<(message: string) => void>();
      // The daemon declares the pty's authoritative size on attach (before the screen
      // snapshot). Buffer the latest so a listener subscribing after the frame still sees it.
      let declaredSize: { cols: number; rows: number } | null = null;
      let exited: TerminalExit | null = null;
      let lastError: string | null = null;
      let releaseHold: (() => void) | undefined;
      const setHeld = (held: boolean) => {
        if (trackedHandle && trackedSessionId) {
          if (trackedHandle.deliveryHeld !== held) {
            trackedHandle.deliveryHeld = held;
            publishTerminalSnapshot(trackedSessionId, trackedHandle);
          }
        }
        if (held) {
          releaseHold ??= reportLaneAttention(endpoint.endpointId, "held");
        } else {
          releaseHold?.();
          releaseHold = undefined;
        }
      };
      const toTerminalExit = (event: TerminalOutputEvent): TerminalExit => ({
        exitCode: typeof event.exitCode === "number" ? event.exitCode : null,
        signal: typeof event.signal === "number" ? event.signal : null,
      });
      let off: Unsubscribe = () => undefined;
      const markExited = (exit: TerminalExit) => {
        if (closed) return;
        closed = true;
        exited = exit;
        if (trackedHandle && trackedSessionId) {
          trackedHandle.exited = true;
          trackedHandle.closed = true;
          publishTerminalSnapshot(trackedSessionId, trackedHandle);
        }
        setHeld(false);
        const pending = [...exitListeners];
        outputListeners.clear();
        sizeListeners.clear();
        exitListeners.clear();
        errorListeners.clear();
        off();
        for (const listener of pending) listener(exit);
      };
      const emitError = (message: string) => {
        const clean = message.trim() || "Terminal connection error.";
        lastError = clean;
        for (const listener of [...errorListeners]) listener(clean);
      };
      const SYNC_CHUNK_B64_LIMIT = 4096;
      const OUTPUT_SLICE_BUDGET_MS = 4;
      const COALESCE_QUEUE_THRESHOLD = 256;
      type QueuedOutputItem =
        | {
            kind: "raw";
            chunk: string;
            attachId?: string;
            seq?: number;
            held: boolean | undefined;
          }
        | {
            kind: "bytes";
            bytes: Uint8Array;
            held: boolean | undefined;
          };
      const pendingOutput: QueuedOutputItem[] = [];
      let outputDrainScheduled = false;
      let pendingExitAfterDrain: TerminalExit | null = null;

      const decodeQueuedItem = (item: QueuedOutputItem): Uint8Array | null =>
        item.kind === "bytes"
          ? item.bytes
          : base64ToBytes(item.chunk, {
              attachId: item.attachId,
              seq: item.seq,
            });

      // Lossless backpressure coalescing: never drop queued terminal output.
      // When burst volume exceeds COALESCE_QUEUE_THRESHOLD, compact adjacent
      // chunks sharing the same `held` boundary into a single contiguous byte
      // buffer so memory/queue-length stay bounded with zero data loss.
      const coalescePendingOutput = () => {
        if (pendingOutput.length < COALESCE_QUEUE_THRESHOLD) return;
        const compacted: QueuedOutputItem[] = [];
        let runHeld: boolean | undefined;
        let runBuffers: Uint8Array[] = [];
        let runTotalBytes = 0;

        const flushRun = () => {
          if (runBuffers.length === 0) return;
          if (runBuffers.length === 1) {
            compacted.push({ kind: "bytes", bytes: runBuffers[0]!, held: runHeld });
          } else {
            const merged = new Uint8Array(runTotalBytes);
            let offset = 0;
            for (const buf of runBuffers) {
              merged.set(buf, offset);
              offset += buf.byteLength;
            }
            compacted.push({ kind: "bytes", bytes: merged, held: runHeld });
          }
          runBuffers = [];
          runTotalBytes = 0;
        };

        for (const item of pendingOutput) {
          const decoded = decodeQueuedItem(item);
          if (decoded === null || decoded.byteLength === 0) continue;
          if (runBuffers.length > 0 && item.held !== runHeld) {
            flushRun();
          }
          if (runBuffers.length === 0) {
            runHeld = item.held;
          }
          runBuffers.push(decoded);
          runTotalBytes += decoded.byteLength;
        }
        flushRun();
        pendingOutput.length = 0;
        for (const item of compacted) pendingOutput.push(item);
      };

      const deliverOutputChunk = (
        item: QueuedOutputItem,
        deferSnapshotPublish: boolean,
      ): boolean => {
        const bytes = decodeQueuedItem(item);
        if (bytes === null) return false;
        let snapshotDirty = false;
        if (trackedHandle && trackedSessionId && item.held === undefined) {
          const tailSlice =
            bytes.byteLength > MAX_SCREEN_TAIL_CHARS * 4
              ? bytes.subarray(bytes.byteLength - MAX_SCREEN_TAIL_CHARS * 4)
              : bytes;
          const decoded = stripAnsiForScreenTail(textDecoder.decode(tailSlice, { stream: true }));
          if (decoded) {
            const combined = trackedHandle.screenTail + decoded;
            trackedHandle.screenTail =
              combined.length > MAX_SCREEN_TAIL_CHARS
                ? combined.slice(-MAX_SCREEN_TAIL_CHARS)
                : combined;
            trackedHandle.lastOutputAtMs = Date.now();
            if (!deferSnapshotPublish) {
              publishTerminalSnapshot(trackedSessionId, trackedHandle);
            } else {
              snapshotDirty = true;
            }
          }
        }
        for (const listener of outputListeners) listener(bytes);
        return snapshotDirty;
      };

      const scheduleOutputDrain = () => {
        if (outputDrainScheduled || closed) return;
        outputDrainScheduled = true;
        const run = () => {
          outputDrainScheduled = false;
          if (closed) {
            pendingOutput.length = 0;
            pendingExitAfterDrain = null;
            return;
          }
          const start = typeof performance !== "undefined" ? performance.now() : Date.now();
          let snapshotDirty = false;
          let processed = 0;
          while (processed < pendingOutput.length) {
            const item = pendingOutput[processed]!;
            processed += 1;
            if (deliverOutputChunk(item, true)) snapshotDirty = true;
            const now = typeof performance !== "undefined" ? performance.now() : Date.now();
            if (processed < pendingOutput.length && now - start >= OUTPUT_SLICE_BUDGET_MS) {
              break;
            }
          }
          if (processed > 0) {
            pendingOutput.splice(0, processed);
          }
          if (snapshotDirty && trackedHandle && trackedSessionId) {
            publishTerminalSnapshot(trackedSessionId, trackedHandle);
          }
          if (pendingOutput.length > 0 && !closed) {
            scheduleOutputDrain();
          } else if (pendingExitAfterDrain && !closed) {
            const exit = pendingExitAfterDrain;
            pendingExitAfterDrain = null;
            markExited(exit);
          }
        };
        const useRaf =
          typeof requestAnimationFrame === "function" &&
          (typeof document === "undefined" || document.visibilityState !== "hidden");
        if (useRaf) {
          requestAnimationFrame(() => run());
        } else {
          setTimeout(run, 0);
        }
      };

      off = transportDeps.events.on("terminal", (raw) => {
        if (closed) return;
        const event = raw as TerminalOutputEvent;
        if (attachId !== undefined && event.attachId !== attachId) return;
        const held = "sessionId" in args ? deliveryHold(event) : undefined;
        if (attachId === undefined) {
          if (held === true) initialHolds.add(event.attachId);
          if (held === false) initialHolds.delete(event.attachId);
          if (event.kind === "error" && typeof event.message === "string") {
            initialErrors.set(event.attachId, event.message);
          }
          if (event.kind === "exit") initialExits.set(event.attachId, toTerminalExit(event));
          return;
        }
        if (held !== undefined) setHeld(held);
        if (event.kind === "output" && typeof event.chunk === "string") {
          const item: QueuedOutputItem = {
            kind: "raw",
            chunk: event.chunk,
            attachId: event.attachId,
            seq: event.seq,
            held,
          };
          if (pendingOutput.length === 0 && event.chunk.length <= SYNC_CHUNK_B64_LIMIT) {
            deliverOutputChunk(item, false);
          } else {
            pendingOutput.push(item);
            if (pendingOutput.length >= COALESCE_QUEUE_THRESHOLD) {
              coalescePendingOutput();
            }
            scheduleOutputDrain();
          }
        } else if (
          event.kind === "resize" &&
          typeof event.cols === "number" &&
          typeof event.rows === "number"
        ) {
          declaredSize = { cols: event.cols, rows: event.rows };
          if (trackedHandle && trackedSessionId) {
            trackedHandle.cols = event.cols;
            trackedHandle.rows = event.rows;
            publishTerminalSnapshot(trackedSessionId, trackedHandle);
          }
          for (const listener of sizeListeners) listener(declaredSize);
        } else if (event.kind === "error") {
          emitError(typeof event.message === "string" ? event.message : "Terminal connection error.");
        } else if (event.kind === "exit") {
          const exit = toTerminalExit(event);
          if (pendingOutput.length > 0) {
            pendingExitAfterDrain = exit;
          } else {
            markExited(exit);
          }
        }
      });

      try {
        if (off?.ready) await off.ready;
        ({ attachId } = await attachWithManifestRetry(transportDeps, args));
        if (trackedSessionId && attachId) {
          if (
            activeTerminalHandles.size >= MAX_ATTACHED_TERMINAL_SNAPSHOTS &&
            !activeTerminalHandles.has(trackedSessionId)
          ) {
            const oldestKey = activeTerminalHandles.keys().next().value;
            if (oldestKey) {
              activeTerminalHandles.delete(oldestKey);
              attachedTerminalSnapshots.delete(oldestKey);
            }
          }
          const boundAttachId = attachId;
          trackedHandle = {
            attachId: boundAttachId,
            screenTail: "",
            lastOutputAtMs: null,
            deliveryHeld: initialHolds.has(boundAttachId),
            cols: null,
            rows: null,
            exited: false,
            closed: false,
            write: async (data: string) => {
              await transportDeps.backend.invoke("terminal_input", {
                attachId: boundAttachId,
                data: bytesToBase64(new TextEncoder().encode(data)),
              });
            },
            resize: async (cols: number, rows: number) => {
              const result = await transportDeps.backend.invoke<{ ok?: boolean }>("terminal_resize", {
                attachId: boundAttachId,
                cols,
                rows,
              });
              if (result?.ok !== true) {
                throw new Error("Terminal resize was not acknowledged.");
              }
            },
          };
          activeTerminalHandles.set(trackedSessionId, trackedHandle);
          publishTerminalSnapshot(trackedSessionId, trackedHandle);
        }
        if (openSessionKey && trackedTarget) {
          openSessionTerminals.set(openSessionKey, { endpoint, target: trackedTarget });
          notifyOpenSessionTerminalListeners();
        }
        const earlyError = initialErrors.get(attachId);
        initialErrors.clear();
        if (earlyError) {
          lastError = earlyError;
        }
        const earlyExit = initialExits.get(attachId);
        initialExits.clear();
        if (earlyExit) {
          initialHolds.clear();
          markExited(earlyExit);
        } else {
          setHeld(initialHolds.has(attachId));
          initialHolds.clear();
        }
      } catch (error) {
        closed = true;
        off();
        throw error;
      }
      let startPromise: Promise<void> | null = null;
      return {
        // Reattachment must retain exact runtime selectors. A legacy name can resolve to a
        // replacement runtime, so it never gains automatic fresh-source restoration authority.
        replayStrategy: "sessionId" in args ? "fresh-connection" : undefined,
        start() {
          if (closed) return Promise.reject(new Error(lastError || "Terminal attachment is already closed."));
          if (!outputListeners.size || !sizeListeners.size) return Promise.reject(new Error("Terminal output listeners are not ready."));
          startPromise ??= withTimeout(
            transportDeps.backend.invoke<{ ok: boolean }>("terminal_start", { attachId }),
            START_TIMEOUT_MS,
            "Timed out waiting for terminal stream to start.",
          ).then((result) => {
            if (closed) throw new Error(lastError || "Terminal attachment is already closed.");
            if (result?.ok !== true) throw new Error("Terminal stream readiness was not confirmed.");
          });
          return startPromise;
        },
        onOutput(listener) {
          if (closed) return () => undefined;
          const wrapped = (data: Uint8Array) => listener(data);
          outputListeners.add(wrapped);
          return () => outputListeners.delete(wrapped);
        },
        onSize(listener) {
          if (closed) return () => undefined;
          sizeListeners.add(listener);
          if (declaredSize) listener(declaredSize);
          return () => sizeListeners.delete(listener);
        },
        onExit(listener) {
          if (exited) {
            listener(exited);
            return () => undefined;
          }
          if (closed) return () => undefined;
          exitListeners.add(listener);
          return () => exitListeners.delete(listener);
        },
        onError(listener) {
          if (lastError) {
            listener(lastError);
          }
          if (closed) return () => undefined;
          errorListeners.add(listener);
          return () => errorListeners.delete(listener);
        },
        write(data: string) {
          if (closed) return;
          void transportDeps.backend.invoke("terminal_input", {
            attachId,
            data: bytesToBase64(new TextEncoder().encode(data)),
          });
        },
        resize(cols: number, rows: number) {
          if (closed) {
            return Promise.reject(
              new Error(lastError || "Terminal attachment is already closed."),
            );
          }
          return transportDeps.backend
            .invoke<{ ok?: boolean }>("terminal_resize", { attachId, cols, rows })
            .then((result) => {
              if (result?.ok !== true) {
                throw new Error("Terminal resize was not acknowledged.");
              }
            });
        },
        close() {
          const wasClosed = closed;
          closed = true;
          pendingOutput.length = 0;
          pendingExitAfterDrain = null;
          if (openSessionKey && openSessionTerminals.get(openSessionKey)?.endpoint === endpoint) {
            openSessionTerminals.delete(openSessionKey);
            notifyOpenSessionTerminalListeners();
          }
          if (trackedSessionId && trackedHandle) {
            trackedHandle.closed = true;
            if (activeTerminalHandles.get(trackedSessionId) === trackedHandle) {
              activeTerminalHandles.delete(trackedSessionId);
              attachedTerminalSnapshots.delete(trackedSessionId);
              notifyAttachedTerminalListeners();
            }
          }
          // Exit already released the transport, but the view still owned its snapshot.
          if (wasClosed) return;
          setHeld(false);
          outputListeners.clear();
          sizeListeners.clear();
          exitListeners.clear();
          errorListeners.clear();
          off();
          void transportDeps.backend.invoke("terminal_detach", { attachId });
        },
      };
    },
  };
}

async function attachWithManifestRetry(
  deps: NexusTerminalDeps,
  args: ReturnType<typeof attachArgs>,
): Promise<{ attachId: string }> {
  const deadline = Date.now() + ATTACH_RETRY_MAX_MS;
  let attempt = 0;
  for (;;) {
    const attemptTimeout = Math.min(
      ATTACH_ATTEMPT_TIMEOUT_MS,
      Math.max(1, deadline - Date.now()),
    );
    try {
      return await withTimeout(
        deps.backend.invoke<{ attachId: string }>("terminal_attach", args),
        attemptTimeout,
        "Timed out attaching to terminal.",
        (late) => {
          if (late?.attachId) {
            void Promise.resolve(
              deps.backend.invoke("terminal_detach", { attachId: late.attachId }),
            ).catch(() => undefined);
          }
        },
      );
    } catch (error) {
      const remaining = deadline - Date.now();
      if (!isRetryableAttachError(error) || remaining <= 0) {
        throw error;
      }
      const delay = Math.min(
        ATTACH_RETRY_DELAYS_MS[
          Math.min(attempt, ATTACH_RETRY_DELAYS_MS.length - 1)
        ]!,
        remaining,
      );
      attempt += 1;
      await sleep(delay);
    }
  }
}

function isRetryableAttachError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no live terminal|no PTY-backed runtime|manifest|not accepting connections|connection refused|restarting/i.test(
    message,
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, ms);
    promise.then(
      (value) => {
        globalThis.clearTimeout(timer);
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        resolve(value);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function attachArgs(endpointId: string): { name: string } | { expectedGatewayUrl: string; agentId: string; sessionId: string; node?: string } {
  if (endpointId.startsWith("session:")) {
    const tuple: unknown = JSON.parse(endpointId.slice("session:".length));
    if (
      !Array.isArray(tuple) ||
      (tuple.length !== 3 && tuple.length !== 4) ||
      !tuple.every((value) => typeof value === "string" && value.trim())
    ) {
      throw new Error("Nexus terminal requires a Gateway, agent ID and session ID");
    }
    const [expectedGatewayUrl, agentId, sessionId, node] = tuple as [
      string,
      string,
      string,
      string?,
    ];
    const cleanNode = node?.trim().toLowerCase() || undefined;
    return cleanNode
      ? { expectedGatewayUrl, agentId, sessionId, node: cleanNode }
      : { expectedGatewayUrl, agentId, sessionId };
  }
  // Persisted legacy endpoints contain a name (with or without the agent: prefix).
  const name = endpointId.startsWith("agent:")
    ? endpointId.slice("agent:".length)
    : endpointId;
  const clean = name.trim();
  if (!clean) {
    throw new Error(`Nexus terminal requires an agent endpoint: ${endpointId}`);
  }
  return { name: clean };
}

function safeAtob(
  b64: string,
  source: string,
  meta?: { attachId?: string; seq?: number },
): string | null {
  const cleaned = b64.replace(/\s+/g, "");
  const rem = cleaned.length % 4;
  if (rem === 1) {
    emitNexusPluginLog({
      component: "lens.nexus.terminal",
      event: "terminal.base64_decode_failed",
      level: "warn",
      outcome: "skip",
      summary: `Skipped malformed terminal base64 chunk (${source})`,
      data: {
        source,
        chunkLength: b64.length,
        ...(meta?.attachId ? { attachId: meta.attachId } : {}),
        ...(typeof meta?.seq === "number" ? { seq: meta.seq } : {}),
      },
    });
    return null;
  }
  const padded = rem === 0 ? cleaned : cleaned + "=".repeat(4 - rem);
  try {
    return atob(padded);
  } catch (error) {
    emitNexusPluginLog({
      component: "lens.nexus.terminal",
      event: "terminal.base64_decode_failed",
      level: "warn",
      outcome: "skip",
      summary: `Skipped malformed terminal base64 chunk (${source})`,
      data: {
        source,
        chunkLength: b64.length,
        error: error instanceof Error ? error.message : String(error),
        ...(meta?.attachId ? { attachId: meta.attachId } : {}),
        ...(typeof meta?.seq === "number" ? { seq: meta.seq } : {}),
      },
    });
    return null;
  }
}

function base64ToBytes(
  b64: string,
  meta?: { attachId?: string; seq?: number },
): Uint8Array | null {
  const binary = safeAtob(b64, "terminal.output", meta);
  if (binary === null) return null;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

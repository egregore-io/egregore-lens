// Persistent local socket client for the Nexus Lens bridge live stream (`lens-bridge.sock`).
// Implements the bridge handshake (`hello` + operator proof), capability gating
// (`live_wal` + `liveStatus === "connected"`), `live.subscribe` with per-WAL offsets,
// base64 piece reassembly, and bounded reconnect backoff.
import { randomUUID } from "node:crypto";
import { createOperatorSigner, type Register, type SignedOperatorProof } from "./operatorProof";
export { canonicalJson, canonicalTargetDigest, type OperatorKeyAttestation, type SignedOperatorProof } from "./operatorProof";
import { readFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { askNexus, desktopSigner, enrollDesktop, nexusEndpoint, object, type NexusCall } from "./nexusSocket";

const MAX_FRAME = 16 * 1024 * 1024;
const AGAIN_MS = [250, 1000, 5000, 15_000, 60_000];
const HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export class BridgeRequestError extends Error {
  readonly kind?: string;
  readonly code?: number;
  readonly data?: unknown;
  constructor(message: string, kind?: string, code?: number, data?: unknown) {
    super(message);
    this.name = "BridgeRequestError";
    if (kind) this.kind = kind;
    if (typeof code === "number" && Number.isFinite(code)) this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export type BridgeLiveRequestEnvelope =
  | { ok: true; result: unknown }
  | { ok: false; error: string; kind?: string; code?: number; data?: unknown };

export type BridgeRequestOptions = {
  timeoutMs?: number;
  /** Commands are never queued while disconnected and timeout as "unknown", never "failed". */
  command?: boolean;
};

const COMMAND_METHODS = new Set(["core.command", "live.command", "session.compact"]);
const OPERATOR_PROOF_METHODS = new Set([
  "live.command",
  "live.command.status",
  "session.compact",
]);
export type BridgeEndpoint = {
  version: number;
  transport: string;
  path: string;
  capabilities?: string[];
  maxPieceBytes?: number;
  pid?: number;
};

export type BridgeLiveStatus =
  | {
      available: true;
      daemonBootId: string;
      capabilities: readonly string[];
      liveStatus: "connected";
    }
  | {
      available: false;
      reason: string;
      daemonBootId?: string;
      liveStatus?: string;
    };

export type BridgeWalErrorEntry = {
  walKey?: string;
  sessionId?: string | null;
  path?: string;
  reason?: string;
  message?: string;
  corruptedLines?: number;
};

export type BridgeLiveEvent =
  | { type: "status"; status: BridgeLiveStatus }
  | {
      type: "subscribed";
      daemonBootId: string;
      cutoffSeq: number;
      snapshot: Record<string, unknown> | null;
      replay: Array<{
        walKey: string;
        frames: Record<string, unknown>[];
        nextOffset: number;
        truncated?: boolean;
      }>;
      walErrors?: BridgeWalErrorEntry[];
    }
  | { type: "event"; event: string; data: Record<string, unknown> }
  | { type: "gap"; reason: string };

export type BridgeLiveOptions = {
  nexusHome: string;
  /** Optional override for reading the bridge endpoint (used in tests). */
  readBridgeEndpoint?: () => Promise<BridgeEndpoint | null>;
  registerOperatorPubkey?: Register;
  /** Optional reconnect schedule override (used in tests). */
  retryScheduleMs?: readonly number[];
  onEvent: (event: BridgeLiveEvent) => void;
};

function encodeFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.length > MAX_FRAME) {
    throw new Error("Bridge frame exceeds 16 MiB limit");
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

export async function readLocalBridgeEndpoint(nexusHome: string): Promise<BridgeEndpoint | null> {
  try {
    const raw = await readFile(join(nexusHome, "lens-bridge", "lens-bridge-endpoint.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!object(parsed)) return null;
    if ((parsed.version ?? 1) !== 1 || typeof parsed.path !== "string" || !parsed.path) return null;
    if (process.platform === "win32") {
      if (!/^\\\\\.\\pipe\\/.test(parsed.path)) return null;
    } else if (!isAbsolute(parsed.path)) {
      return null;
    }
    return {
      version: Number(parsed.version ?? 1),
      transport: String(parsed.transport ?? "unix"),
      path: parsed.path,
      capabilities: Array.isArray(parsed.capabilities)
        ? parsed.capabilities.filter((c): c is string => typeof c === "string")
        : undefined,
      maxPieceBytes: typeof parsed.maxPieceBytes === "number" ? parsed.maxPieceBytes : undefined,
      pid: typeof parsed.pid === "number" ? parsed.pid : undefined,
    };
  } catch {
    return null;
  }
}

export function createBridgeLiveClient(options: BridgeLiveOptions) {
  const retrySchedule = options.retryScheduleMs ?? AGAIN_MS;
  const getEndpoint = options.readBridgeEndpoint ?? (() => readLocalBridgeEndpoint(options.nexusHome));
  const signer = options.registerOperatorPubkey ? createOperatorSigner() : desktopSigner;
  async function proof(action: string, target: unknown): Promise<SignedOperatorProof> {
    try {
      const att = options.registerOperatorPubkey
        ? await signer.enroll(options.nexusHome, options.registerOperatorPubkey)
        : await enrollDesktop(await nexusEndpoint(options.nexusHome));
      if (action !== "bridge.connect" && lastBootId && att.daemonBootId !== lastBootId) throw new Error();
      return signer.proof(att, action, target);
    } catch {
      throw new BridgeRequestError("Could not verify desktop identity", "not_sent");
    }
  }

  let socket: Socket | undefined;
  let liveSocket: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failures = 0;
  let lastBootId: string | null = null;
  const walOffsets = new Map<string, number>();
  const walKeySessions = new Map<string, string>();

  async function signOperatorRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const callId =
      typeof params.callId === "string" && params.callId.trim()
        ? params.callId.trim()
        : randomUUID();
    const isCompact = method === "session.compact";
    const proofAction = isCompact ? "live.command" : method;
    let compactInnerParams: Record<string, unknown> = {};
    if (isCompact) {
      if (object(params.params)) {
        compactInnerParams = params.params;
      } else {
        for (const [k, v] of Object.entries(params)) {
          if (k !== "callId" && k !== "operatorProof" && k !== "method" && v !== undefined) {
            compactInnerParams[k] = v;
          }
        }
      }
    }
    const signedTarget =
      method === "live.command"
        ? {
            callId,
            method: typeof params.method === "string" ? params.method.trim() : "",
            params: object(params.params) ? params.params : {},
          }
        : isCompact
          ? {
              callId,
              method: "chat.compact",
              params: compactInnerParams,
            }
          : { callId };
    const operatorProof = await proof(proofAction, signedTarget);
    if (method === "live.command") {
      return {
        callId,
        method: typeof params.method === "string" ? params.method.trim() : "",
        params: object(params.params) ? params.params : {},
        operatorProof,
      };
    }
    if (isCompact) {
      return {
        callId,
        params: compactInnerParams,
        operatorProof,
      };
    }
    return {
      callId,
      operatorProof,
    };
  }

  type PendingRequest = {
    id: string;
    method: string;
    params: Record<string, unknown>;
    isCommand: boolean;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  const pendingRequests = new Map<string, PendingRequest>();
  const queuedRequests: PendingRequest[] = [];

  function clearPending(map: Map<string, PendingRequest>, err: Error) {
    for (const req of map.values()) {
      clearTimeout(req.timer);
      if (req.isCommand) {
        req.reject(
          new BridgeRequestError(
            "Outcome is not known: the bridge connection closed before Nexus answered",
            "unknown",
          ),
        );
      } else {
        req.reject(err);
      }
    }
    map.clear();
  }

  function clearQueued(err: Error) {
    while (queuedRequests.length > 0) {
      const req = queuedRequests.shift()!;
      clearTimeout(req.timer);
      req.reject(err);
    }
  }

  async function sendLocalFrame(target: Socket, req: PendingRequest) {
    try {
      const body = { method: req.method, params: req.params };
      const operatorProof = await proof("bridge.connect", body);
      if (!pendingRequests.has(req.id) || liveSocket !== target || stopped) return;
      target.write(encodeFrame({ id: req.id, ...body, operatorProof }));
    } catch (error) {
      pendingRequests.delete(req.id);
      clearTimeout(req.timer);
      req.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  function dispatchQueued(target: Socket) {
    while (queuedRequests.length > 0 && liveSocket === target && !stopped) {
      const req = queuedRequests.shift()!;
      pendingRequests.set(req.id, req);
      void sendLocalFrame(target, req);
    }
  }

  function recordWalOffset(frame: Record<string, unknown>, fallbackWalKey?: string) {
    const walKey =
      typeof frame.walKey === "string" && frame.walKey
        ? frame.walKey
        : fallbackWalKey ?? null;
    const walOffset = typeof frame.walOffset === "number" && Number.isFinite(frame.walOffset)
      ? frame.walOffset
      : null;
    if (walKey && walOffset !== null) {
      const prev = walOffsets.get(walKey) ?? 0;
      if (walOffset > prev) walOffsets.set(walKey, walOffset);
    }
    const frameSessionId =
      typeof frame.sessionId === "string" && frame.sessionId
        ? frame.sessionId
        : object(frame.data) && typeof frame.data.sessionId === "string" && frame.data.sessionId
          ? frame.data.sessionId
          : null;
    if (walKey && frameSessionId) {
      walKeySessions.set(walKey, frameSessionId);
    }
  }

  function emitStatus(status: BridgeLiveStatus) {
    if (!stopped) options.onEvent({ type: "status", status });
  }

  async function runSession(): Promise<void> {
    const endpoint = await getEndpoint();
    if (stopped) return;
    if (!endpoint) {
      emitStatus({ available: false, reason: "bridge_endpoint_missing" });
      clearQueued(new BridgeRequestError("bridge_endpoint_missing", "bridge_endpoint_missing"));
      throw new Error("bridge_endpoint_missing");
    }

    const operatorProof = await proof("bridge.connect", { action: "bridge.connect" }).catch(error => {
      emitStatus({ available: false, reason: "desktop_enrollment_failed" });
      throw error;
    });
    if (stopped) return;
    await new Promise<void>((resolve, reject) => {
      const own = (socket = connect({ path: endpoint.path }));
      let bytes = Buffer.alloc(0);
      let phase: "hello" | "subscribing" | "live" = "hello";
      let subscribeId = "";
      let daemonBootId = "";
      let advertisedCapabilities: string[] = [];
      let finished = false;
      const pieceBuffers = new Map<string, { chunks: Buffer[]; total: number }>();

      const handshakeTimer = setTimeout(() => {
        if (phase !== "live") fail(new Error("bridge_handshake_timeout"));
      }, HANDSHAKE_TIMEOUT_MS);
      (handshakeTimer as { unref?(): void }).unref?.();

      const finish = (err?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(handshakeTimer);
        if (liveSocket === own) liveSocket = undefined;
        const closeErr = err ?? new BridgeRequestError("bridge_socket_closed", "bridge_socket_closed");
        clearPending(pendingRequests, closeErr);
        if (err) clearQueued(closeErr);
        own.destroy();
        if (socket === own) socket = undefined;
        if (err) reject(err);
        else resolve();
      };
      // Report only local categories. Refusal bodies can include private diagnostics.
      const fail = (err: Error, reported = false) => {
        if (!finished && !reported && !stopped) {
          const reason = [
            "bridge_hello_refused", "bridge_boot_changed", "bridge_handshake_timeout",
            "bridge_socket_error", "bridge_socket_closed", "bridge_subscription_proof_failed",
          ].includes(err.message) ? err.message : "bridge_protocol_error";
          emitStatus({ available: false, reason });
        }
        finish(err);
      };

      own.once("error", () => fail(new Error("bridge_socket_error")));
      own.once("close", () => (stopped ? finish() : fail(new Error("bridge_socket_closed"))));

      own.once("connect", () => {
        own.write(
          encodeFrame({
            type: "hello",
            version: 1,
            auth: { kind: "operator", name: "operator", operatorProof },
          }),
        );
      });

      function subscribe(params: Record<string, unknown>) {
        const id = subscribeId;
        const body = { method: "live.subscribe", params };
        void proof("bridge.connect", body).then(signed => {
          if (finished || stopped || subscribeId !== id) return;
          if (signed.daemonBootId !== daemonBootId) return fail(new Error("bridge_boot_changed"));
          own.write(encodeFrame({ id, ...body, operatorProof: signed }));
        }).catch(() => fail(new Error("bridge_subscription_proof_failed")));
      }

      function handleParsed(msg: Record<string, unknown>) {
        // Reassemble chunked responses (`piece: { index, total, more, encoding: "base64", data }`)
        if (typeof msg.id === "string" && object(msg.piece)) {
          const piece = msg.piece;
          if (piece.encoding !== "base64" || typeof piece.data !== "string") {
            return fail(new Error("bridge_invalid_piece"));
          }
          const index = Number(piece.index ?? 0);
          const total = Number(piece.total ?? 1);
          const more = Boolean(piece.more);
          let entry = pieceBuffers.get(msg.id);
          if (!entry) {
            entry = { chunks: [], total };
            pieceBuffers.set(msg.id, entry);
          }
          entry.chunks[index] = Buffer.from(piece.data, "base64");
          if (!more) {
            pieceBuffers.delete(msg.id);
            try {
              const joined = Buffer.concat(entry.chunks.filter(Boolean)).toString("utf8");
              const reassembled: unknown = JSON.parse(joined);
              if (object(reassembled)) {
                if ("result" in reassembled || "error" in reassembled) {
                  handleParsed({ id: msg.id, ...reassembled });
                } else {
                  handleParsed({ id: msg.id, result: reassembled });
                }
              }
            } catch {
              return fail(new Error("bridge_invalid_reassembled_piece"));
            }
          }
          return;
        }

        if (phase === "hello") {
          if (msg.type !== "hello" || msg.version !== 1) {
            emitStatus({ available: false, reason: "unexpected_hello" });
            return fail(new Error("unexpected_hello"), true);
          }
          if (msg.error != null) return fail(new Error("bridge_hello_refused"));
          const capabilities = Array.isArray(msg.capabilities)
            ? msg.capabilities.filter((c): c is string => typeof c === "string")
            : [];
          const liveStatus = typeof msg.liveStatus === "string" ? msg.liveStatus : "disabled";
          daemonBootId = typeof msg.daemonBootId === "string" ? msg.daemonBootId : "";
          if (daemonBootId !== operatorProof.daemonBootId) return fail(new Error("bridge_boot_changed"));
          const hasWal = capabilities.includes("live_wal");

          if (!hasWal || liveStatus !== "connected") {
            const reason =
              typeof msg.liveReason === "string" && msg.liveReason
                ? msg.liveReason
                : !hasWal
                  ? "missing_live_wal"
                  : `live_${liveStatus}`;
            emitStatus({ available: false, reason, daemonBootId, liveStatus });
            return fail(new Error(reason), true);
          }

          advertisedCapabilities = capabilities;

          if (lastBootId && daemonBootId && lastBootId !== daemonBootId) {
            walOffsets.clear();
            walKeySessions.clear();
          }
          lastBootId = daemonBootId;

          phase = "subscribing";
          subscribeId = randomUUID();
          const fromOffsets: Record<string, number> = {};
          for (const [k, v] of walOffsets.entries()) fromOffsets[k] = v;
          subscribe(Object.keys(fromOffsets).length ? { fromOffsets } : {});
          return;
        }

        if (phase === "subscribing" && msg.id === subscribeId) {
          if (object(msg.error)) {
            const kind = typeof msg.error.kind === "string" ? msg.error.kind : "subscribe_failed";
            emitStatus({ available: false, reason: kind, daemonBootId });
            return fail(new Error(kind), true);
          }
          const result = object(msg.result) ? msg.result : null;
          if (!result || result.subscribed !== true) {
            emitStatus({ available: false, reason: "invalid_subscribe_response", daemonBootId });
            return fail(new Error("invalid_subscribe_response"), true);
          }

          clearTimeout(handshakeTimer);
          phase = "live";
          liveSocket = own;
          failures = 0;

          const replayRaw = Array.isArray(result.replay) ? result.replay : [];
          const replay: Array<{
            walKey: string;
            frames: Record<string, unknown>[];
            nextOffset: number;
            truncated?: boolean;
          }> = [];
          for (const item of replayRaw) {
            if (!object(item) || typeof item.walKey !== "string") continue;
            const frames = Array.isArray(item.frames) ? item.frames.filter(object) : [];
            const nextOffset = typeof item.nextOffset === "number" ? item.nextOffset : 0;
            if (nextOffset > (walOffsets.get(item.walKey) ?? 0)) {
              walOffsets.set(item.walKey, nextOffset);
            }
            if (typeof item.sessionId === "string" && item.sessionId) {
              walKeySessions.set(item.walKey, item.sessionId);
            }
            for (const f of frames) recordWalOffset(f, item.walKey);
            replay.push({
              walKey: item.walKey,
              frames,
              nextOffset,
              ...(item.truncated === true ? { truncated: true } : {}),
            });
          }

          const walErrorsRaw = Array.isArray(result.walErrors) ? result.walErrors : [];
          const walErrors: BridgeWalErrorEntry[] = [];
          for (const entry of walErrorsRaw) {
            if (!object(entry)) continue;
            walErrors.push({
              ...(typeof entry.walKey === "string" ? { walKey: entry.walKey } : {}),
              ...(typeof entry.sessionId === "string" || entry.sessionId === null
                ? { sessionId: entry.sessionId }
                : {}),
              ...(typeof entry.path === "string" ? { path: entry.path } : {}),
              ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
              ...(typeof entry.message === "string" ? { message: entry.message } : {}),
              ...(typeof entry.corruptedLines === "number"
                ? { corruptedLines: entry.corruptedLines }
                : {}),
            });
          }

          emitStatus({
            available: true,
            daemonBootId,
            capabilities: advertisedCapabilities,
            liveStatus: "connected",
          });
          options.onEvent({
            type: "subscribed",
            daemonBootId,
            cutoffSeq: typeof result.cutoffSeq === "number" ? result.cutoffSeq : 0,
            snapshot: object(result.snapshot) ? result.snapshot : null,
            replay,
            ...(walErrors.length > 0 ? { walErrors } : {}),
          });
          dispatchQueued(own);
          return;
        }

        if (typeof msg.id === "string" && pendingRequests.has(msg.id)) {
          const req = pendingRequests.get(msg.id)!;
          pendingRequests.delete(msg.id);
          clearTimeout(req.timer);
          if (object(msg.error)) {
            const kind = typeof msg.error.kind === "string" ? msg.error.kind : undefined;
            const code = typeof msg.error.code === "number" ? msg.error.code : undefined;
            const data = "data" in msg.error ? msg.error.data : undefined;
            const message =
              typeof msg.error.message === "string" && msg.error.message
                ? msg.error.message
                : kind ?? "bridge_request_failed";
            req.reject(new BridgeRequestError(message, kind, code, data));
          } else {
            req.resolve(msg.result);
          }
          return;
        }

        if (typeof msg.event === "string" && object(msg.data)) {
          if (msg.event === "live.gap") {
            const reason = typeof msg.data.reason === "string" ? msg.data.reason : "gap";
            walOffsets.clear();
            if (liveSocket === own) liveSocket = undefined;
            options.onEvent({ type: "gap", reason });
            // Re-subscribe from empty offsets so subscribers rebuild cleanly from snapshot + replay.
            phase = "subscribing";
            subscribeId = randomUUID();
            subscribe({});
            return;
          }
          recordWalOffset(msg.data);
          options.onEvent({ type: "event", event: msg.event, data: msg.data });
        }
      }

      own.on("data", (chunk: Buffer) => {
        bytes = Buffer.concat([bytes, chunk]);
        while (bytes.length >= 4) {
          const size = bytes.readUInt32BE();
          if (!size || size > MAX_FRAME) return fail(new Error("bridge_frame_too_large"));
          if (bytes.length < 4 + size) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(bytes.subarray(4, 4 + size).toString("utf8"));
          } catch {
            return fail(new Error("bridge_invalid_json"));
          }
          bytes = bytes.subarray(4 + size);
          if (!object(parsed)) return fail(new Error("bridge_non_object_frame"));
          handleParsed(parsed);
        }
      });
    });
  }

  async function direct(call: NexusCall, timeoutMs: number, mutation: boolean) {
    const boot = lastBootId;
    const session = liveSocket;
    const endpoint = await nexusEndpoint(options.nexusHome).catch(() => null);
    if (!endpoint || (boot && boot !== endpoint.daemonBootId)) {
      throw new BridgeRequestError("Nexus changed before sending", "not_sent");
    }
    const response = await askNexus(endpoint, call, undefined, timeoutMs,
      () => !stopped && (!mutation || (session === liveSocket && !!session && !session.destroyed)))
      .catch(error => {
        const kind = error?.kind === "not_sent" ? "not_sent" : mutation ? "unknown" : "unavailable";
        throw new BridgeRequestError("Local Nexus did not answer", kind);
      });
    if (response.error) {
      const { message, code, data } = response.error;
      const kind = object(data) && typeof data.code === "string" ? data.code : "nexus_error";
      throw new BridgeRequestError(message, kind, code, data);
    }
    return response.result;
  }

  function scheduleNext() {
    if (stopped) return;
    const wait = retrySchedule[Math.min(failures++, retrySchedule.length - 1)] ?? 60_000;
    timer = setTimeout(startLoop, wait);
    (timer as { unref?(): void }).unref?.();
  }

  function startLoop() {
    if (stopped) return;
    runSession().catch(() => {
      scheduleNext();
    });
  }

  return {
    start() {
      stopped = false;
      startLoop();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      liveSocket = undefined;
      const stopErr = new BridgeRequestError("bridge_stopped", "bridge_stopped");
      clearQueued(stopErr);
      clearPending(pendingRequests, stopErr);
      socket?.destroy();
      socket = undefined;
    },
    async request(
      method: string,
      params: Record<string, unknown> = {},
      timeoutOrOptions: number | BridgeRequestOptions = DEFAULT_REQUEST_TIMEOUT_MS,
    ): Promise<unknown> {
      const opts: BridgeRequestOptions =
        typeof timeoutOrOptions === "number" ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
      const timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      const isCommand = Boolean(opts.command) || COMMAND_METHODS.has(method);
      const needsOperatorProof = OPERATOR_PROOF_METHODS.has(method);
      if (stopped) {
        throw new BridgeRequestError(
          isCommand ? "The bridge is stopped; the command was not sent" : "bridge_stopped",
          isCommand ? "not_sent" : "bridge_stopped",
        );
      }
      if ((isCommand || needsOperatorProof) && (!liveSocket || liveSocket.destroyed)) {
        throw new BridgeRequestError(
          "The bridge is not connected; the command was not sent",
          "not_sent",
        );
      }
      const wireParams = needsOperatorProof
        ? await signOperatorRequest(method, params)
        : params;
      if (stopped || ((isCommand || needsOperatorProof) && (!liveSocket || liveSocket.destroyed))) {
        throw new BridgeRequestError(
          "The bridge disconnected before the command was sent",
          "not_sent",
        );
      }
      // Privileged calls must arrive from Electron itself so the daemon can verify its PID.
      if (method === "core.query" || method === "core.command") {
        const call: NexusCall = method === "core.query"
          ? { mode: "query", method: String(params.method), params: params.params ?? {} }
          : { mode: "command", kind: String(params.kind), params: params.params ?? {},
              commandId: String(params.commandId ?? randomUUID()), idempotencyKey: String(params.idempotencyKey ?? randomUUID()) };
        return direct(call, timeoutMs, isCommand);
      }
      if (needsOperatorProof) {
        const compact = method === "session.compact";
        return direct({
          mode: "query", method: compact ? "live.command" : method,
          params: compact ? {
            callId: wireParams.callId, method: "chat.compact",
            params: wireParams.params, operatorProof: wireParams.operatorProof,
          } : wireParams,
        }, timeoutMs, isCommand);
      }
      return await new Promise<unknown>((resolve, reject) => {
        const id = randomUUID();
        const reqTimer = setTimeout(() => {
          pendingRequests.delete(id);
          const idx = queuedRequests.findIndex((item) => item.id === id);
          if (idx >= 0) queuedRequests.splice(idx, 1);
          if (isCommand) {
            reject(
              new BridgeRequestError(
                "Outcome is not known: Nexus did not answer before the timeout",
                "unknown",
              ),
            );
          } else {
            reject(new BridgeRequestError("bridge_request_timeout", "timeout"));
          }
        }, timeoutMs);
        (reqTimer as { unref?(): void }).unref?.();

        const req: PendingRequest = {
          id,
          method,
          params: wireParams,
          isCommand,
          resolve,
          reject,
          timer: reqTimer,
        };
        if (liveSocket && !liveSocket.destroyed) {
          pendingRequests.set(id, req);
          void sendLocalFrame(liveSocket, req);
          return;
        }
        queuedRequests.push(req);
      });
    },
    currentOffsets(): Readonly<Record<string, number>> {
      return Object.fromEntries(walOffsets.entries());
    },
    /** Drop carried-over WAL offsets when no renderer reader holds the prefix before them. */
    resetOffsets(sessionId?: string): void {
      if (!sessionId) {
        walOffsets.clear();
        walKeySessions.clear();
        return;
      }
      const prefix = `${sessionId}:`;
      for (const key of [...walOffsets.keys()]) {
        const knownSession = walKeySessions.get(key);
        if (
          knownSession === sessionId ||
          knownSession === undefined ||
          key === sessionId ||
          key.startsWith(prefix)
        ) {
          walOffsets.delete(key);
          walKeySessions.delete(key);
        }
      }
    },
  };
}

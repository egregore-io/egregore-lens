// Persistent local socket client for the Nexus Lens bridge live stream (`lens-bridge.sock`).
// Implements the bridge handshake (`hello` + operator proof), capability gating
// (`live_wal` + `liveStatus === "connected"`), `live.subscribe` with per-WAL offsets,
// base64 piece reassembly, and bounded reconnect backoff.
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import { askNexus, nexusEndpoint, object } from "./nexusSocket";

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
  "terminal.attach",
]);
const ATTESTATION_REFRESH_MARGIN_MS = 60_000;

export type OperatorKeyAttestation = {
  daemonBootId: string;
  pubkey: string;
  pid: number;
  issuedAtMs: number;
  expiresAtMs: number;
  sig: string;
};

export type SignedOperatorProof = {
  daemonBootId: string;
  action: string;
  targetDigest: string;
  nonce: string;
  issuedAtMs: number;
  attestation: OperatorKeyAttestation;
  sig: string;
};

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return "null";
}

export function canonicalTargetDigest(target: unknown): string {
  return createHash("sha256").update(canonicalJson(target), "utf8").digest("hex");
}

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

export type BridgeOmittedPrefixEntry = {
  walKey?: string;
  sessionId?: string | null;
  requestedOffset?: number;
  availableFrom?: number;
  reason?: string;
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
        omittedPrefix?: boolean;
        omittedBeforeOffset?: number;
      }>;
      walErrors?: BridgeWalErrorEntry[];
      omittedPrefixes?: BridgeOmittedPrefixEntry[];
    }
  | { type: "event"; event: string; data: Record<string, unknown> }
  | { type: "gap"; reason: string };

export type BridgeLiveOptions = {
  nexusHome: string;
  /** Optional override for reading the bridge endpoint (used in tests). */
  readBridgeEndpoint?: () => Promise<BridgeEndpoint | null>;
  /** Optional override for fetching the in-memory operator proof (used in tests). */
  fetchOperatorToken?: () => Promise<string | null>;
  /** Optional override for registering the per-boot Ed25519 operator pubkey (used in tests). */
  registerOperatorPubkey?: (
    pubkeyBase64: string,
  ) => Promise<{ daemonBootId: string; attestation: OperatorKeyAttestation } | null>;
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

export async function fetchLocalOperatorToken(nexusHome: string): Promise<string | null> {
  try {
    const endpoint = await nexusEndpoint(nexusHome);
    const answer = await askNexus(endpoint, {
      mode: "query",
      method: "local.operator.token",
      params: {},
    });
    if ("error" in answer && answer.error) return null;
    const result = answer.result;
    if (typeof result === "string" && result.trim()) return result.trim();
    if (object(result) && typeof result.token === "string" && result.token.trim()) {
      return result.token.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export async function registerLocalOperatorPubkey(
  nexusHome: string,
  pubkeyBase64: string,
): Promise<{ daemonBootId: string; attestation: OperatorKeyAttestation } | null> {
  try {
    const endpoint = await nexusEndpoint(nexusHome);
    const answer = await askNexus(endpoint, {
      mode: "query",
      method: "local.operator.proof.register",
      params: { pubkey: pubkeyBase64 },
    });
    if ("error" in answer && answer.error) return null;
    const result = answer.result;
    if (!object(result) || !object(result.attestation)) return null;
    const att = result.attestation;
    const daemonBootId =
      typeof result.daemonBootId === "string" && result.daemonBootId.trim()
        ? result.daemonBootId.trim()
        : typeof att.daemonBootId === "string"
          ? att.daemonBootId.trim()
          : "";
    if (
      !daemonBootId ||
      typeof att.pubkey !== "string" ||
      typeof att.pid !== "number" ||
      typeof att.issuedAtMs !== "number" ||
      typeof att.expiresAtMs !== "number" ||
      typeof att.sig !== "string"
    ) {
      return null;
    }
    return {
      daemonBootId,
      attestation: {
        daemonBootId: att.daemonBootId as string,
        pubkey: att.pubkey,
        pid: att.pid,
        issuedAtMs: att.issuedAtMs,
        expiresAtMs: att.expiresAtMs,
        sig: att.sig,
      },
    };
  } catch {
    return null;
  }
}

export function createBridgeLiveClient(options: BridgeLiveOptions) {
  const retrySchedule = options.retryScheduleMs ?? AGAIN_MS;
  const getEndpoint = options.readBridgeEndpoint ?? (() => readLocalBridgeEndpoint(options.nexusHome));
  const getToken = options.fetchOperatorToken ?? (() => fetchLocalOperatorToken(options.nexusHome));
  const registerPubkey =
    options.registerOperatorPubkey ??
    ((pubkey: string) => registerLocalOperatorPubkey(options.nexusHome, pubkey));

  let socket: Socket | undefined;
  let liveSocket: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let failures = 0;
  let lastBootId: string | null = null;
  let lastWalIncarnation: string | null = null;
  const walOffsets = new Map<string, number>();
  const walKeySessions = new Map<string, string>();

  let operatorKeyPair: { privateKey: KeyObject; pubkeyBase64: string } | null = null;
  let cachedAttestation: { daemonBootId: string; attestation: OperatorKeyAttestation } | null = null;
  let registerInFlight: Promise<{ daemonBootId: string; attestation: OperatorKeyAttestation } | null> | null =
    null;

  function ensureOperatorKeyPair(): { privateKey: KeyObject; pubkeyBase64: string } {
    if (operatorKeyPair) return operatorKeyPair;
    const pair = generateKeyPairSync("ed25519");
    const spkiDer = pair.publicKey.export({ type: "spki", format: "der" });
    const rawPubkey = Buffer.from(spkiDer).subarray(-32);
    operatorKeyPair = {
      privateKey: pair.privateKey,
      pubkeyBase64: rawPubkey.toString("base64"),
    };
    return operatorKeyPair;
  }

  async function ensureOperatorAttestation(): Promise<{
    daemonBootId: string;
    attestation: OperatorKeyAttestation;
    privateKey: KeyObject;
  } | null> {
    const keyPair = ensureOperatorKeyPair();
    const nowMs = Date.now();
    if (
      cachedAttestation &&
      (!lastBootId || cachedAttestation.daemonBootId === lastBootId) &&
      cachedAttestation.attestation.expiresAtMs - ATTESTATION_REFRESH_MARGIN_MS > nowMs
    ) {
      return {
        daemonBootId: cachedAttestation.daemonBootId,
        attestation: cachedAttestation.attestation,
        privateKey: keyPair.privateKey,
      };
    }
    if (!registerInFlight) {
      registerInFlight = registerPubkey(keyPair.pubkeyBase64)
        .then((res) => {
          if (res) cachedAttestation = res;
          return res;
        })
        .catch(() => null)
        .finally(() => {
          registerInFlight = null;
        });
    }
    const res = await registerInFlight;
    if (!res) return null;
    if (lastBootId && res.daemonBootId !== lastBootId) {
      cachedAttestation = null;
      return null;
    }
    return {
      daemonBootId: res.daemonBootId,
      attestation: res.attestation,
      privateKey: keyPair.privateKey,
    };
  }

  async function signOperatorRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const att = await ensureOperatorAttestation();
    if (!att) {
      throw new BridgeRequestError(
        "Could not verify operator proof with Nexus; the command was not sent",
        "not_sent",
      );
    }
    const callId =
      typeof params.callId === "string" && params.callId.trim()
        ? params.callId.trim()
        : randomUUID();
    // `session.compact` and `terminal.attach` are translated by nexus-lens into `live.command`
    // (`chat.compact` / `terminal.endpoint`), so their operator proofs MUST sign
    // action="live.command" over `{ callId, method, params }`.
    const isCompact = method === "session.compact";
    const isTerminalAttach = method === "terminal.attach";
    const proofAction = isCompact || isTerminalAttach ? "live.command" : method;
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
    const terminalTarget: Record<string, unknown> = {};
    if (isTerminalAttach) {
      const source = object(params.target) ? params.target : params;
      for (const key of ["sessionId", "agentId", "name"]) {
        const val = source[key];
        if (typeof val === "string" && val.trim()) {
          terminalTarget[key] = val.trim();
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
          : isTerminalAttach
            ? {
                callId,
                method: "terminal.endpoint",
                params: terminalTarget,
              }
            : { callId };
    const targetDigest = canonicalTargetDigest(signedTarget);
    const nonce = randomUUID();
    const issuedAtMs = Date.now();
    const signingBytes = Buffer.from(
      `nexus-operator-proof-v1\n${att.daemonBootId}\n${proofAction}\n${targetDigest}\n${nonce}\n${issuedAtMs}`,
      "utf8",
    );
    const sig = cryptoSign(null, signingBytes, att.privateKey).toString("base64");
    const operatorProof: SignedOperatorProof = {
      daemonBootId: att.daemonBootId,
      action: proofAction,
      targetDigest,
      nonce,
      issuedAtMs,
      attestation: att.attestation,
      sig,
    };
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
    if (isTerminalAttach) {
      return {
        callId,
        target: terminalTarget,
        ...(typeof params.cols === "number" && Number.isInteger(params.cols) && params.cols > 0
          ? { cols: params.cols }
          : {}),
        ...(typeof params.rows === "number" && Number.isInteger(params.rows) && params.rows > 0
          ? { rows: params.rows }
          : {}),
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

  function dispatchQueued(target: Socket) {
    while (queuedRequests.length > 0 && liveSocket === target && !stopped) {
      const req = queuedRequests.shift()!;
      pendingRequests.set(req.id, req);
      try {
        target.write(encodeFrame({ id: req.id, method: req.method, params: req.params }));
      } catch (err) {
        pendingRequests.delete(req.id);
        clearTimeout(req.timer);
        req.reject(err instanceof Error ? err : new Error(String(err)));
      }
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

    const token = await getToken();
    if (stopped) return;
    if (!token) {
      emitStatus({ available: false, reason: "operator_token_unavailable" });
      clearQueued(new BridgeRequestError("operator_token_unavailable", "operator_token_unavailable"));
      throw new Error("operator_token_unavailable");
    }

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
      const fail = (err: Error) => finish(err);

      own.once("error", () => fail(new Error("bridge_socket_error")));
      own.once("close", () => (stopped ? finish() : fail(new Error("bridge_socket_closed"))));

      own.once("connect", () => {
        own.write(
          encodeFrame({
            type: "hello",
            version: 1,
            auth: { kind: "operator", name: "operator", token },
          }),
        );
      });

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
            return fail(new Error("unexpected_hello"));
          }
          const capabilities = Array.isArray(msg.capabilities)
            ? msg.capabilities.filter((c): c is string => typeof c === "string")
            : [];
          const liveStatus = typeof msg.liveStatus === "string" ? msg.liveStatus : "disabled";
          daemonBootId = typeof msg.daemonBootId === "string" ? msg.daemonBootId : "";
          const hasWal = capabilities.includes("live_wal");

          if (!hasWal || liveStatus !== "connected") {
            const reason =
              typeof msg.liveReason === "string" && msg.liveReason
                ? msg.liveReason
                : !hasWal
                  ? "missing_live_wal"
                  : `live_${liveStatus}`;
            emitStatus({ available: false, reason, daemonBootId, liveStatus });
            return fail(new Error(reason));
          }

          advertisedCapabilities = capabilities;

          const walIncarnation =
            typeof msg.walIncarnation === "string" ? msg.walIncarnation : "";
          if (
            (lastBootId && daemonBootId && lastBootId !== daemonBootId) ||
            (lastWalIncarnation && walIncarnation && lastWalIncarnation !== walIncarnation)
          ) {
            walOffsets.clear();
            walKeySessions.clear();
            cachedAttestation = null;
          }
          lastBootId = daemonBootId;
          lastWalIncarnation = walIncarnation;

          phase = "subscribing";
          subscribeId = randomUUID();
          const fromOffsets: Record<string, number> = {};
          for (const [k, v] of walOffsets.entries()) fromOffsets[k] = v;
          own.write(
            encodeFrame({
              id: subscribeId,
              method: "live.subscribe",
              params: Object.keys(fromOffsets).length ? { fromOffsets } : {},
            }),
          );
          return;
        }

        if (phase === "subscribing" && msg.id === subscribeId) {
          if (object(msg.error)) {
            const kind = typeof msg.error.kind === "string" ? msg.error.kind : "subscribe_failed";
            emitStatus({ available: false, reason: kind, daemonBootId });
            return fail(new Error(kind));
          }
          const result = object(msg.result) ? msg.result : null;
          if (!result || result.subscribed !== true) {
            emitStatus({ available: false, reason: "invalid_subscribe_response", daemonBootId });
            return fail(new Error("invalid_subscribe_response"));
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
            omittedPrefix?: boolean;
            omittedBeforeOffset?: number;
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
              ...(item.omittedPrefix === true ? { omittedPrefix: true } : {}),
              ...(typeof item.omittedBeforeOffset === "number"
                ? { omittedBeforeOffset: item.omittedBeforeOffset }
                : {}),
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

          const omittedRaw = Array.isArray(result.omittedPrefixes) ? result.omittedPrefixes : [];
          const omittedPrefixes: BridgeOmittedPrefixEntry[] = [];
          for (const entry of omittedRaw) {
            if (!object(entry)) continue;
            omittedPrefixes.push({
              ...(typeof entry.walKey === "string" ? { walKey: entry.walKey } : {}),
              ...(typeof entry.sessionId === "string" || entry.sessionId === null
                ? { sessionId: entry.sessionId }
                : {}),
              ...(typeof entry.requestedOffset === "number"
                ? { requestedOffset: entry.requestedOffset }
                : {}),
              ...(typeof entry.availableFrom === "number"
                ? { availableFrom: entry.availableFrom }
                : {}),
              ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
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
            ...(omittedPrefixes.length > 0 ? { omittedPrefixes } : {}),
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
            own.write(
              encodeFrame({
                id: subscribeId,
                method: "live.subscribe",
                params: {},
              }),
            );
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
          try {
            liveSocket.write(encodeFrame({ id, method, params: wireParams }));
          } catch (err) {
            pendingRequests.delete(id);
            clearTimeout(reqTimer);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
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

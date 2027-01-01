// One request of the person at this computer per connection to the local Nexus. It uses the same length-prefixed JSON on
// Unix sockets and on Windows byte-mode named pipes. The endpoint's token stays in here: it is never logged nor in an error.
import { createOperatorSigner, type SignedOperatorProof, type OperatorKeyAttestation } from "./operatorProof";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { isAbsolute, join } from "node:path";
import { LensStoreError, type LensRow } from "@/threads/storage/transport";

const MAX_FRAME = 16 * 1024 * 1024;
const WAIT_MS = 10_000;
export type Endpoint = { path: string; token: string; daemonBootId: string; nodeId?: string | null };
export type NexusCall =
  | { mode: "query"; method: string; params: unknown }
  /** Nexus does one number once, and gives the answer of the first time again. */
  | { mode: "command"; commandId: string; kind: string; params: unknown; idempotencyKey: string };
/** `kind: "not_sent"`: nothing left this computer's Lens. Any other failure leaves open whether Nexus did it. */
const unreached = () => new LensStoreError("not_sent", "The local Nexus did not answer");
const unavailable = () => new LensStoreError("unavailable", "The local Nexus did not answer");
const malformed = () => new LensStoreError("invalid_response", "Unexpected answer of the local Nexus");

export function object(value: unknown): value is LensRow {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function nexusEndpoint(home: string): Promise<Endpoint> {
  try {
    const file = JSON.parse(await readFile(join(home, "daemon-ipc-endpoint.json"), "utf8"));
    const win32 = process.platform === "win32";
    let validPath = false;
    if (typeof file.path === "string") {
      if (win32) {
        const match = /^\\\\\.\\pipe\\([^\\/:\0]+)$/i.exec(file.path);
        validPath = match !== null && match[1] !== "." && match[1] !== "..";
      } else {
        validPath = isAbsolute(file.path);
      }
    }
    const validBootId = !win32 || (typeof file.daemonBootId === "string" && file.daemonBootId.length > 0);
    if ((file.version ?? 1) !== 1 || typeof file.token !== "string" || !file.token || !validPath || !validBootId) {
      throw unreached();
    }
    return file;
  } catch {
    throw unreached();
  }
}

/** One request, ready to be written. `name`: what the person is called there; Nexus proves who it is by itself. */
function encodeRequest({ token }: Endpoint, call: NexusCall, name = "operator", operatorProof?: SignedOperatorProof) {
  const requestId = randomUUID();
  const body = Buffer.from(JSON.stringify({
    version: 1, token, requestId,
    caller: { name, project: "default", sessionId: "local-operator", runtimeId: "local-operator",
      kind: "human", locality: "local", tier: "admin" },
    call, operatorProof,
  }));
  if (body.length > MAX_FRAME) throw new LensStoreError("invalid_params", "Storage request exceeds the IPC frame limit");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return { requestId, frame: Buffer.concat([header, body]) };
}

export const desktopSigner = createOperatorSigner();

class MissingDesktopRegistration extends LensStoreError {
  readonly missingDesktopRegistration = true;
  constructor() { super("not_sent", "This Nexus lacks desktop registration"); }
}

export async function enrollDesktop(endpoint: Endpoint) {
  if (!endpoint.daemonBootId) throw unreached();
  return desktopSigner.enroll(JSON.stringify([endpoint.path, endpoint.daemonBootId]), async pubkey => {
    const { requestId, frame } = encodeRequest(endpoint, {
      mode: "query", method: "local.operator.proof.register", params: { pubkey },
    });
    const answer = await exchange(endpoint.path, frame);
    // Only the exact registration reply can prove a missing capability.
    if (object(answer) && answer.version === 1 && answer.requestId === requestId &&
        object(answer.error) && answer.error.code === -32601 && !("result" in answer)) {
      throw new MissingDesktopRegistration();
    }
    if (!object(answer) || answer.version !== 1 || answer.requestId !== requestId || answer.error ||
        !object(answer.result) || answer.result.daemonBootId !== endpoint.daemonBootId ||
        !object(answer.result.attestation)) return null;
    return { daemonBootId: endpoint.daemonBootId, attestation: answer.result.attestation as OperatorKeyAttestation };
  }).catch(error => {
    if (error instanceof MissingDesktopRegistration) throw error;
    throw unreached();
  });
}

export async function registerDesktop(home: string): Promise<void> {
  await enrollDesktop(await nexusEndpoint(home));
}

/** Main process only. The SDK retains its endpoint, authorization and cancellation checks. */
export function sdkDesktopProof(home: string) {
  return async (action: string, target: unknown, daemonBootId: string) => {
    if (!["daemon.ipc", "live.command", "live.command.status"].includes(action)) throw unreached();
    const endpoint = await nexusEndpoint(home);
    if (endpoint.daemonBootId !== daemonBootId) throw unreached();
    const att = await enrollDesktop(endpoint);
    return desktopSigner.proof(att, action, target);
  };
}

export async function requestFrame(endpoint: Endpoint, call: NexusCall, name = "operator") {
  const snapshot = JSON.parse(JSON.stringify(call)) as NexusCall;
  const att = await enrollDesktop(endpoint);
  return encodeRequest(endpoint, snapshot, name, desktopSigner.proof(att, "daemon.ipc", snapshot));
}

function exchange(path: string, frame: Buffer, timeoutMs = WAIT_MS, active?: () => boolean): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const deadlineAt = Date.now() + timeoutMs;
    let settled = false;
    let written = false;
    let socket: ReturnType<typeof connect> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = 25;
    let attempt = 0;

    const deadline = setTimeout(() => fail(new LensStoreError("timeout", "Local storage timed out")), timeoutMs);

    function cleanup() {
      clearTimeout(deadline);
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    }

    function fail(error: LensStoreError) {
      if (settled) return;
      settled = true;
      cleanup();
      socket?.destroy();
      reject(error);
    }
    function connectAttempt() {
      if (settled) return;
      const currentAttempt = ++attempt;
      const currentSocket = connect({ path });
      socket = currentSocket;
      const prefix = Buffer.alloc(4);
      let used = 0;
      let payload: Buffer | undefined;

      const onError = (err: NodeJS.ErrnoException) => {
        if (settled || currentAttempt !== attempt) return;
        const retryable = process.platform === "win32" && !written && (err?.code === "EBUSY" || err?.code === "ENOENT");
        if (retryable) {
          const remaining = deadlineAt - Date.now();
          if (remaining > 0) {
            attempt++;
            currentSocket.destroy();
            const delay = Math.min(retryDelay, remaining);
            retryDelay = Math.min(retryDelay * 2, 200);
            retryTimer = setTimeout(() => {
              retryTimer = null;
              connectAttempt();
            }, delay);
            return;
          }
        }
        fail(written ? unavailable() : unreached());
      };

      const onClose = () => {
        if (settled || currentAttempt !== attempt) return;
        fail(written ? unavailable() : unreached());
      };

      currentSocket.once("error", onError);
      currentSocket.once("close", onClose);
      currentSocket.once("connect", () => {
        if (settled || currentAttempt !== attempt) return;
        if (active && !active()) return fail(unreached());
        written = true;
        currentSocket.write(frame);
      });
      currentSocket.on("data", (chunk: Buffer) => {
        if (settled || currentAttempt !== attempt) return;
        if (!payload) {
          const n = chunk.copy(prefix, used);
          used += n;
          if (used < 4) return;
          const size = prefix.readUInt32BE();
          if (size === 0 || size > MAX_FRAME) return fail(malformed());
          payload = Buffer.allocUnsafe(size);
          used = 0;
          chunk = chunk.subarray(n);
        }
        if (used + chunk.length > payload.length) return fail(malformed());
        used += chunk.copy(payload, used);
        if (used !== payload.length) return;
        try {
          const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
          settled = true;
          cleanup();
          currentSocket.destroy();
          resolve(decoded);
        } catch {
          fail(malformed());
        }
      });
    }

    connectAttempt();
  });
}

/** The answer of Nexus, or its refusal. */
export async function askNexus(endpoint: Endpoint, call: NexusCall, name?: string, timeoutMs?: number, active?: () => boolean):
  Promise<{ result: unknown; error?: undefined } | { error: { code: number; message: string; data?: unknown }; result?: undefined }> {
  // Enrollment may be shared with longer-lived requests. Stop waiting for this
  // caller without cancelling their registration or ever sending a late call.
  const budget = timeoutMs ?? WAIT_MS;
  const end = performance.now() + budget;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(unreached()), budget);
  });
  const { requestId, frame } = await Promise.race([requestFrame(endpoint, call, name), deadline])
    .finally(() => clearTimeout(timer));
  const remaining = end - performance.now();
  if (remaining <= 0) throw unreached();
  const answer = await exchange(endpoint.path, frame, remaining, () => performance.now() < end && (!active || active()));
  if (!object(answer) || answer.version !== 1 || answer.requestId !== requestId) throw malformed();
  if (object(answer.error)) return { error: { code: Number(answer.error.code), message: String(answer.error.message ?? ""), data: answer.error.data } };
  if ("error" in answer || !("result" in answer)) throw malformed();
  return { result: answer.result };
}

/** The pre-enrollment daemon only implements the original boot-scoped
 * protocol. Keep this handoff separate from ordinary signed requests.
 * No arbitrary method, caller, endpoint or frame comes from the renderer. */
export async function olderDaemonConnection(home: string, boot: string, pid: number) {
  const endpoint = await nexusEndpoint(home);
  if (!boot || endpoint.daemonBootId !== boot || !Number.isSafeInteger(pid) || pid <= 1 ||
      endpoint.path !== join(home, "daemon-ipc.sock")) throw unreached();
  const query = async (call: NexusCall, active: () => boolean) => {
    const { requestId, frame } = encodeRequest(endpoint, call);
    const answer = await exchange(endpoint.path, frame, 3000, active);
    if (!object(answer) || answer.version !== 1 || answer.requestId !== requestId ||
        "error" in answer || !object(answer.result)) throw malformed();
    return answer.result;
  };
  return {
    async members(active: () => boolean) {
      return (await query({ mode: "query", method: "members", params: { includeOffline: false, includeDead: false } }, active)).members;
    },
    async stop(active: () => boolean) {
      const reply = await query({ mode: "query", method: "local.daemon.shutdown", params: { processId: pid } }, active);
      if (reply.accepted !== true) throw unavailable();
    },
  };
}

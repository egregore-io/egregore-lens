// One request of the person at this computer per connection to the local Nexus. It uses the same length-prefixed JSON on
// Unix sockets and on Windows byte-mode named pipes. The endpoint's token stays in here: it is never logged nor in an error.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { isAbsolute, join } from "node:path";
import { LensStoreError, type LensRow } from "@/threads/storage/transport";

const MAX_FRAME = 16 * 1024 * 1024;
const WAIT_MS = 10_000;
export type Endpoint = { path: string; token: string; daemonBootId: string };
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
export function requestFrame({ token }: Endpoint, call: NexusCall, name = "operator") {
  const requestId = randomUUID();
  const body = Buffer.from(JSON.stringify({
    version: 1, token, requestId,
    caller: { name, project: "default", sessionId: "local-operator", runtimeId: "local-operator",
      kind: "human", locality: "local", tier: "admin" },
    call,
  }));
  if (body.length > MAX_FRAME) throw new LensStoreError("invalid_params", "Storage request exceeds the IPC frame limit");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return { requestId, frame: Buffer.concat([header, body]) };
}

function exchange(path: string, frame: Buffer, retryPipe: boolean): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const deadlineAt = Date.now() + WAIT_MS;
    let settled = false;
    let written = false;
    let socket: ReturnType<typeof connect> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelay = 25;
    let attempt = 0;

    const deadline = setTimeout(() => fail(new LensStoreError("timeout", "Local storage timed out")), WAIT_MS);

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
        const retryable = retryPipe && process.platform === "win32" && !written && (err?.code === "EBUSY" || err?.code === "ENOENT");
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
export async function askNexus(endpoint: Endpoint, call: NexusCall, name?: string):
  Promise<{ result: unknown; error?: undefined } | { error: { code: number; message: string }; result?: undefined }> {
  const { requestId, frame } = requestFrame(endpoint, call, name);
  const inspection = call.mode === "query" && call.method === "plugin.list";
  const answer = await exchange(endpoint.path, frame, !inspection);
  if (!object(answer) || answer.version !== 1 || answer.requestId !== requestId) throw malformed();
  if (object(answer.error)) return { error: { code: Number(answer.error.code), message: String(answer.error.message ?? "") } };
  if ("error" in answer || !("result" in answer)) throw malformed();
  return { result: answer.result };
}

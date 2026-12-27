import type { LensInvokeEnvelope } from "@/types/electron";
import commands from "../../electron/mobileReplica.json";
import {
  digestText,
  phoneCacheActive,
  phoneRead,
  phoneVerifyAndEncodeReplica,
  phoneWrite,
  phoneWriteEncoded,
  subscribePhoneCacheReset,
} from "./phoneCache";

export type ReplicaRequest = { v: 1; base: string | null };
type Replica = { v: number; base?: string; revision: string; ops?: unknown[] };
type Row = { revision: string; value: unknown };
type Result<T> = LensInvokeEnvelope<T> & { replica?: Replica };
/** The live tail of a chat: what the phone holds is one of the same chat, whatever else the call asks for. */
const TAIL = "nexus.observe_tail";
const held = (command: string) => commands.includes(command) || command === TAIL;
const keyOf = (command: string, args: Record<string, unknown>) => "base:" + JSON.stringify([command, command === TAIL
  ? [args.agentId ?? args.name, args.sessionId ?? null, args.node ?? null, args.gateway ?? args.expectedGatewayUrl ?? null] : args]);
const pending = new Map<string, symbol>();
subscribePhoneCacheReset(() => pending.clear());

export async function readReplica<T>(command: string, args: Record<string, unknown> = {}): Promise<T | undefined> {
  if (!phoneCacheActive() || !commands.includes(command)) return;
  const row = await phoneRead<Row>(keyOf(command, args));
  if (row && await digestText(JSON.stringify(row.value)) === row.revision) return row.value as T;
}

// The cached object is a detached IDB decode, never a reference to UI state.
// Changes target own object keys and splice arrays in post-edit coordinates.
function patch(value: unknown, ops: unknown[]) {
  if (!Array.isArray(ops) || ops.length > 64) throw Error();
  const box: Record<string, unknown> = { root: value };
  for (const op of ops) {
    if (!Array.isArray(op) || !Array.isArray(op[0]) || op[0].length > 4) throw Error();
    let object = box, key = "root";
    for (const part of op[0]) {
      if (typeof part !== "string" || ["__proto__", "prototype", "constructor"].includes(part)) throw Error();
      const next = object[key];
      if (!next || typeof next !== "object" || Array.isArray(next) ||
          !Object.prototype.hasOwnProperty.call(next, part)) throw Error();
      object = next as Record<string, unknown>;
      key = part;
    }
    if (op.length === 2) object[key] = op[1];
    else {
      const rows = object[key];
      const [, start, count, items] = op;
      if (op.length !== 4 || !Array.isArray(rows) || !Array.isArray(items) || items.length > 8192 ||
          !Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count < 0 ||
          start + count > rows.length || rows.length - count + items.length > 8192) throw Error();
      rows.splice(start, count, ...items);
    }
  }
  return box.root;
}

export async function replicate<T>(
  command: string, args: Record<string, unknown>,
  fetch: (hint?: ReplicaRequest) => Promise<Result<T>>,
): Promise<LensInvokeEnvelope<T>> {
  if (!phoneCacheActive() || !held(command)) return fetch();
  const key = keyOf(command, args);
  if (key.length > 16384) return fetch();
  const marker = Symbol();
  pending.set(key, marker);
  try {
    const row = await phoneRead<Row>(key);
    for (const base of [row?.revision ?? null, null]) {
      const reply = await fetch({ v: 1, base });
      if (!reply.__lensInvokeResult) return reply;
      const { replica, value } = reply;
      if (replica?.v !== 1) return { __lensInvokeResult: true, value };
      let result: unknown = value;
      let encodedRow: Uint8Array | undefined;
      try {
        if (replica.ops !== undefined) {
          if (!row || !base || replica.base !== base) throw Error();
          result = patch(row.value, replica.ops);
        }
        const offloaded = await phoneVerifyAndEncodeReplica(replica.revision, result);
        if (offloaded !== undefined) {
          if (!offloaded.match) throw Error();
          encodedRow = offloaded.bytes;
        } else if (await digestText(JSON.stringify(result)) !== replica.revision) {
          throw Error();
        }
      } catch {
        if (base) continue; // Exactly one full repair, only on malformed deltas.
        throw new Error("Invalid Lens snapshot.");
      }
      if (pending.get(key) === marker && base !== replica.revision) {
        if (encodedRow) void phoneWriteEncoded(key, encodedRow);
        else void phoneWrite(key, { revision: replica.revision, value: result });
      }
      return { __lensInvokeResult: true, value: result as T };
    }
    throw new Error("Missing Lens snapshot.");
  } finally {
    if (pending.get(key) === marker) pending.delete(key);
  }
}

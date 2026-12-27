import { randomUUID } from "node:crypto";
import { tables } from "@/threads/storage/discussionTables";
import { checkRules } from "@/threads/storage/rules";
import { INBOX, LensStoreError, transport, type LensRow, type LensStoreTransport } from "@/threads/storage/transport";
import { pluginEvents, type Subscribe } from "./pluginEvents";
import { readOnce } from "./readOnce";

export type PluginCall = (method: "read" | "batch" | "changes" | "receipt" | "tables", args: LensRow) => Promise<unknown>;
const SLICE = 512 * 1024;
const MAX_BYTES = 16 * 1024 * 1024;
const malformed = () => new LensStoreError("invalid_response", "Invalid bridge response");
const moved = () => new LensStoreError("stale_position", "Storage changed during the read");

function object(value: unknown): LensRow {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
  return value as LensRow;
}

async function sendBatch(call: PluginCall, request: LensRow) {
  const bytes = Buffer.from(JSON.stringify(request));
  if (bytes.length > MAX_BYTES) throw new LensStoreError("invalid_params", "Batch exceeds 16 MiB");
  if (bytes.length <= SLICE) return call("batch", request);
  const id = randomUUID();
  for (let offset = 0; offset < bytes.length; offset += SLICE) {
    const data = bytes.subarray(offset, offset + SLICE).toString("base64");
    const response = object(await call("batch", { piece: { id, offset, length: bytes.length, data } }));
    if (offset + SLICE >= bytes.length) return response;
    if (response.received !== offset + SLICE) throw malformed();
  }
  throw malformed();
}

async function readPage(call: PluginCall, request: LensRow) {
  const first = object(await call("read", request));
  if (!first.piece) return first;
  const length = object(first.piece).length;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 1 || length > MAX_BYTES) throw malformed();
  const bytes = Buffer.alloc(length);
  for (let offset = 0; offset < length; offset += SLICE) {
    const page = offset ? object(await call("read", { ...request, piece: { offset, seq: first.seq } })) : first;
    if (page.seq !== first.seq || page.bootEpoch !== first.bootEpoch || page.revision !== first.revision) throw moved();
    const piece = object(page.piece);
    if (piece.length !== length || piece.offset !== offset || typeof piece.data !== "string") throw malformed();
    const part = Buffer.from(piece.data, "base64");
    if (part.length !== Math.min(SLICE, length - offset) || part.toString("base64") !== piece.data) throw malformed();
    part.copy(bytes, offset);
  }
  const row = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  delete first.piece;
  return { ...first, rows: [row] } as LensRow;
}

// Existing readers advance by the requested limit. A wire page may be shorter.
async function read(call: PluginCall, request: LensRow) {
  const limit = Math.max(1, Math.min(2000, Number(request.limit ?? 500)));
  const rows: LensRow[] = [];
  let start: LensRow | undefined;
  for (;;) {
    const page = await readPage(call, { ...request, limit: limit - rows.length, offset: Number(request.offset ?? 0) + rows.length });
    start ??= page;
    if (page.seq !== start.seq || page.revision !== start.revision || page.bootEpoch !== start.bootEpoch) throw moved();
    if (!Array.isArray(page.rows) || (page.truncated && !page.rows.length)) throw malformed();
    for (const row of page.rows) {
      const value = object(row);
      if (!(request.columns as string[] | undefined)?.includes("_writer")) delete value._writer;
      rows.push(value);
    }
    if (!page.truncated || rows.length >= limit) return { ...page, rows };
  }
}

async function retrySnapshot<T>(work: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (error) {
      if (!(error instanceof LensStoreError) || error.kind !== "stale_position") throw error;
      if (attempt >= 2) throw new LensStoreError("conflict", "Another window is making changes. Try again.");
    }
  }
}

export interface PluginStoreSchema {
  readonly subject: string;
  readonly mutationId: string;
  readonly tables: readonly unknown[];
  readonly checkDiscussionRules?: boolean;
}

const DEFAULT_SCHEMA: PluginStoreSchema = {
  subject: "discussions.schema",
  mutationId: "discussions.schema.v1",
  tables,
  checkDiscussionRules: true,
};

export async function pluginStore(call: PluginCall, signal = new AbortController().signal,
  subscribe?: Subscribe, schema: PluginStoreSchema = DEFAULT_SCHEMA): Promise<LensStoreTransport> {
  let installed: LensRow;
  try {
    installed = object(await call("tables", { subject: schema.subject, expectedRevision: 0,
      mutationId: schema.mutationId, tables: schema.tables }));
  } catch (error) {
    if (error instanceof LensStoreError && ["plugin_required", "forbidden", "unauthorized"].includes(error.kind)) {
      throw new LensStoreError("plugin_required", "This feature needs the Lens plugin for Nexus. Install or enable it and check access.");
    }
    if (error instanceof LensStoreError && error.kind === "stale_revision") {
      // Additive schema evolution on an existing v1+ DB: discover current revision and upgrade.
      let currentRevision = 1;
      try {
        const changesPage = object(await call("changes", { subject: schema.subject, afterSeq: 0, limit: 1 }));
        const discovered = changesPage.currentRevision ?? changesPage.revision;
        if (typeof discovered === "number" && discovered >= 1) {
          currentRevision = discovered;
        }
      } catch {
        // Fall back to revision 1 if changes lookup is unavailable.
      }
      installed = object(await call("tables", {
        subject: schema.subject,
        expectedRevision: currentRevision,
        mutationId: schema.mutationId,
        tables: schema.tables,
      }));
    } else {
      throw error;
    }
  }
  if (typeof installed.revision !== "number" || installed.revision < 1 || installed.mutationId !== schema.mutationId) {
    throw malformed();
  }
  const { store: raw, told } = readOnce(transport((method, args) => method === "read" ? read(call, args)
    : method === "batch" ? sendBatch(call, args) : call(method, args)));
  const useDiscussionRules = schema.checkDiscussionRules !== false;
  const guarded: LensStoreTransport = {
    ...raw,
    read: request => retrySnapshot(() => raw.read(request)),
    async batch(request) {
      // Take a private copy before the first await. Validation and submission see identical fields.
      const intent: typeof request = JSON.parse(JSON.stringify(request));
      // The plugin's own table: nothing in the discussions refers to it.
      if (intent.operations.every(({ table }) => table === INBOX)) return raw.batch(intent);
      if (!useDiscussionRules) {
        return retrySnapshot(() => raw.batch(intent));
      }
      return retrySnapshot(async () => {
        let expectedSeq: number | undefined;
        try { expectedSeq = await checkRules(raw, intent); }
        catch (error) {
          if (!(error instanceof LensStoreError) || !["stale_revision", "constraint_violation", "file_identity_conflict"].includes(error.kind)) throw error;
          // A previous attempt may have committed. Only the worker can verify the exact intent.
          const prior = await raw.receipt(intent.mutationId);
          if (!prior.found) throw error;
          expectedSeq = prior.receipt.seq;
        }
        const guarded = { ...intent, expectedSeq };
        return raw.batch(guarded);
      });
    },
  };
  return pluginEvents(guarded, signal, subscribe && (listener => subscribe(position => { told(position); listener(position); })));
}

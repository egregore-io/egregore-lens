// Shared request and response shapes for the local plugin and legacy clients.
// The host binds the authenticated caller. Schema installation stays with the owner.
export type LensRow = Record<string, unknown>;
export type LensFilter = {
  col: string;
  op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "is_null" | "is_not_null" | "like";
  value?: unknown;
};
export type LensReadRequest = {
  subject: string;
  table: string;
  columns?: readonly string[];
  filter?: readonly LensFilter[];
  orderBy?: readonly { col: string; dir?: "asc" | "desc" }[];
  limit?: number;
  offset?: number;
};
export type LensReadResult = {
  rows: LensRow[];
  truncated: boolean;
  revision: number;
  seq: number;
  elapsedMs: number;
  bootEpoch: string;
};
/** The messages of agents to the person at this computer, which the Lens plugin keeps by itself until Lens has dealt with them. */
export const INBOX = "incoming_messages";
type InsertRows = { row: LensRow; rows?: never } | { rows: readonly LensRow[]; row?: never };
export type LensWriteOp = {
  table: string;
  expectChanges?: { min?: number; max?: number };
} & (
  | ({ op: "insert" } & InsertRows)
  | ({ op: "upsert"; conflictColumns: readonly string[] } & InsertRows)
  | { op: "update"; set: LensRow; filter: readonly LensFilter[] }
  | { op: "delete"; filter: readonly LensFilter[] }
);
export type LensBatchRequest = {
  subject: string;
  mutationId: string;
  expectedRevision: number;
  visibility?: "shared" | "caller";
  operation?: string;
  operations: readonly LensWriteOp[];
};
type Commit = {
  subject: string;
  mutationId: string;
  seq: number;
  revision: number;
  committedAtMs: number;
};
export type LensBatchResult = Commit & {
  operationChanges: number[];
  queueWaitMs: number;
  elapsedMs: number;
  bootEpoch: string;
};
export type LensMutationReceipt = Commit & {
  intentDigest: string;
  result: { operationChanges: number[] };
};
export type LensReceiptResult = { bootEpoch: string } & (
  | { found: false; receipt: null }
  | { found: true; receipt: LensMutationReceipt }
);
export type LensChangesRequest = {
  subject?: string;
  afterSeq: number;
  waitMs?: number;
  limit?: number;
  expectedBootEpoch?: string;
};
export type LensChangeEvent = Commit & { operation: string };
export type LensChangesPage = {
  gap: boolean;
  reason: string | null;
  events: LensChangeEvent[];
  nextSeq: number;
  latestSeq: number;
  currentRevision: number;
  bootEpoch: string;
};
export interface LensStoreTransport {
  read(request: LensReadRequest): Promise<LensReadResult>;
  batch(request: LensBatchRequest): Promise<LensBatchResult>;
  receipt(mutationId: string): Promise<LensReceiptResult>;
  /** `signal`: nobody waits for the changes any more. */
  changes(request: LensChangesRequest, signal?: AbortSignal): Promise<LensChangesPage>;
}

export class LensStoreError extends Error {
  constructor(readonly kind: string, message: string, readonly data: LensRow = {}) {
    super(message);
    this.name = "LensStoreError";
  }
}

/** So often a write is prepared anew that somebody else's was faster than. It was refused whole, so nothing happens twice. */
export const WRITE_TRIES = 25;
/** Many writers at one moment go apart after a few tries, instead of meeting again and again. */
export const giveWay = (attempt: number) => attempt < 3 ? Promise.resolve()
  : new Promise<void>(resolve => { setTimeout(resolve, Math.random() * Math.min(200, 10 * attempt)); });

function object(value: unknown): value is LensRow {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function commit(value: unknown): value is Commit & LensRow {
  return object(value) && typeof value.subject === "string" && typeof value.mutationId === "string"
    && count(value.seq) && count(value.revision) && count(value.committedAtMs);
}

export function validReceipt(value: unknown): value is LensMutationReceipt {
  return object(value) && commit(value) && typeof value.intentDigest === "string" && object(value.result)
    && Array.isArray(value.result.operationChanges) && value.result.operationChanges.every(count);
}

function requireParam(valid: boolean): void {
  if (!valid) throw new LensStoreError("invalid_params", "Invalid Threads storage request");
}

function requireId(value: string, maxBytes: number): void {
  requireParam(typeof value === "string" && value.length > 0 && value.trim() === value
    && new TextEncoder().encode(value).length <= maxBytes);
}

function mutation(id: string): void {
  requireId(id, 256);
  // URL parsers collapse these segments even when escaped.
  requireParam(id !== "." && id !== "..");
}

function malformed(): never {
  throw new LensStoreError("invalid_response", "Unexpected Threads storage response");
}

type Method = "read" | "batch" | "receipt" | "changes";
type Send = (method: Method, params: LensRow) => Promise<unknown>;

export function transport(send: Send): LensStoreTransport {
  async function call(method: Method, params: LensRow) {
    const value = await send(method, params);
    if (!object(value) || typeof value.bootEpoch !== "string") malformed();
    return value;
  }
  return {
    async read(request) {
      requireId(request.subject, 1024);
      const r = await call("read", request);
      if (!Array.isArray(r.rows) || !r.rows.every(object) || typeof r.truncated !== "boolean"
        || !count(r.seq) || !count(r.revision) || !count(r.elapsedMs)) malformed();
      return r as LensReadResult;
    },
    async batch(request) {
      requireId(request.subject, 1024);
      mutation(request.mutationId);
      requireParam(count(request.expectedRevision) && request.operations.length > 0 && request.operations.length <= 64);
      let remaining = 2000;
      for (const op of request.operations) {
        if (op.op !== "insert" && op.op !== "upsert") continue;
        requireParam((op.row === undefined) !== (op.rows === undefined));
        const rows = op.rows ?? [op.row];
        remaining -= rows.length;
        requireParam(remaining >= 0 && rows.length > 0 && rows.every(row => object(row) && Object.keys(row).length > 0));
      }
      const r = await call("batch", request).catch(error => {
        // Some Gateway versions retain only the generic conflict code. Accept
        // only the store's exact rejection for this subject and this revision.
        if (error instanceof LensStoreError && error.kind === "conflict") {
          const prefix = `stale revision for subject '${request.subject}': expected ${request.expectedRevision}, actual `;
          const actual = error.message.slice(prefix.length);
          if (error.message.startsWith(prefix) && /^\d+$/.test(actual) && Number.isSafeInteger(Number(actual))
              && Number(actual) !== request.expectedRevision) {
            throw new LensStoreError("stale_revision", error.message, error.data);
          }
        }
        throw error;
      });
      if (!commit(r) || r.subject !== request.subject || r.mutationId !== request.mutationId
        || !count(r.queueWaitMs) || !count(r.elapsedMs) || !Array.isArray(r.operationChanges)
        || r.operationChanges.length !== request.operations.length || !r.operationChanges.every(count)) malformed();
      return r as LensBatchResult;
    },
    async receipt(mutationId) {
      mutation(mutationId);
      const r = await call("receipt", { mutationId });
      if (r.found === true ? !validReceipt(r.receipt) || r.receipt.mutationId !== mutationId
        : r.found !== false || r.receipt !== null) malformed();
      return r as LensReceiptResult;
    },
    async changes(request) {
      if (request.subject !== undefined) requireId(request.subject, 1024);
      requireParam(count(request.afterSeq) &&
        (request.waitMs === undefined || (count(request.waitMs) && request.waitMs <= 25_000)) &&
        (request.limit === undefined || (count(request.limit) && request.limit > 0 && request.limit <= 500)));
      const r = await call("changes", request);
      if (typeof r.gap !== "boolean" || !(r.reason === null || typeof r.reason === "string")
        || !count(r.nextSeq) || !count(r.latestSeq) || !count(r.currentRevision)
        || !Array.isArray(r.events) || !r.events.every(event =>
          object(event) && commit(event) && (request.subject === undefined || event.subject === request.subject) && typeof event.operation === "string"
        )) malformed();
      return r as LensChangesPage;
    },
  };
}

type Invoke = (method: `lens.store.${Method}`, params: LensRow) => Promise<unknown>;
const ipcKinds: Record<number, string> = {
  [-32602]: "invalid_params", [-32001]: "unauthorized", [-32015]: "forbidden", [-32002]: "duplicate_name",
  [-32003]: "not_found", [-32012]: "conflict", [-32010]: "rate_limited",
};

/** The host resolves the JSON-RPC result or rejects with its structured error. */
export function ipcLensStore(invoke: Invoke): LensStoreTransport {
  return transport(async (method, params) => {
    try {
      return await invoke(`lens.store.${method}`, params);
    } catch (error) {
      if (!object(error) || typeof error.code !== "number" || typeof error.message !== "string") throw error;
      const data = object(error.data) ? error.data : {};
      const kind = typeof data.kind === "string" ? data.kind : ipcKinds[error.code] ?? "internal_error";
      throw new LensStoreError(kind, error.message, data);
    }
  });
}

type Request = (request:
  | { method: "GET"; path: string }
  | { method: "POST"; path: string; body: LensRow }
) => Promise<{ status: number; body: unknown }>;

/** The paired client supplies a decoded response from its bound Gateway. */
export function pairedLensStore(request: Request): LensStoreTransport {
  const base = "/api/v1/lens/store";
  return transport(async (method, params) => {
    const route = () => {
      if (method === "receipt") return `${base}/receipts/${encodeURIComponent(String(params.mutationId))}`;
      const query = new URLSearchParams();
      for (const key of ["subject", "afterSeq", "waitMs", "limit", "expectedBootEpoch"]) {
        if (params[key] !== undefined) query.set(key, String(params[key]));
      }
      return `${base}/changes?${query}`;
    };
    const { status, body } = await request(method === "read" || method === "batch"
      ? { method: "POST", path: `${base}/${method}`, body: params }
      : { method: "GET", path: route() });
    if (status === 200) return body;
    if (!object(body) || !object(body.error)) malformed();
    const { code, message, ...data } = body.error;
    if (typeof code !== "string" || typeof message !== "string") malformed();
    throw new LensStoreError(typeof data.kind === "string" ? data.kind : code, message, data);
  });
}

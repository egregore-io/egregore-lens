// A stand-in for the thread storage in Nexus. It runs Nexus's own
// table definitions (storage/sqlite/threads.sql) in memory and keeps the guards that Nexus has: revisions, receipts,
// the change log with its gaps, the boot epoch and the refusals in their wire form.
// Requests pass through the real transport, which also checks the answers.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CommentEntry } from "@/runtime/types/comments";
import { childAddress } from "@/threads/entryAddress";
import { ipcLensStore, type LensBatchRequest, type LensChangesRequest, type LensFilter, type LensReadRequest,
  type LensRow, type LensWriteOp } from "@/threads/storage/transport";

type Value = string | number | null;
type Method = "read" | "batch" | "receipt" | "changes";
type Receipt = { caller: string; subject: string; digest: string; revision: number; seq: number; changes: number[]; at: number };

const SCHEMA = readFileSync(path.resolve(__dirname, "../../../../storage/sqlite/threads.sql"), "utf8");
const CODES: Record<string, number> = { invalid_params: -32602, forbidden: -32015, internal_error: -32603, rate_limited: -32010 };
const COMPARE = { eq: "=", ne: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=", like: "LIKE" } as const;

export function refusal(kind: string, message: string, data: LensRow = {}) {
  return Object.assign(new Error(message), { code: CODES[kind] ?? -32012, data: { ...data, kind } });
}

function name(value: string, what: string) {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(value) || value.startsWith("sqlite_")) throw refusal("invalid_params", "Invalid " + what);
  return `"${value}"`;
}

function plain(value: unknown): Value {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === null || value === undefined) return null;
  return typeof value === "string" || typeof value === "number" ? value : JSON.stringify(value);
}

function where(filters: readonly LensFilter[] = [], values: Value[]) {
  if (filters.length > 32) throw refusal("invalid_params", "Too many filters");
  const parts = filters.map(({ col, op, value }) => {
    const column = name(col, "filter column");
    if (op === "is_null") return column + " IS NULL";
    if (op === "is_not_null") return column + " IS NOT NULL";
    if (op === "in") {
      if (!Array.isArray(value) || !value.length || value.length > 256) throw refusal("invalid_params", "Invalid in filter");
      values.push(...value.map(plain));
      return `${column} IN (${value.map(() => "?").join(", ")})`;
    }
    if (value === undefined) throw refusal("invalid_params", "Missing filter value");
    values.push(plain(value));
    return `${column} ${COMPARE[op]} ?`;
  });
  return parts.length ? " WHERE " + parts.join(" AND ") : "";
}

/**
 * `schema`: other table definitions than the shipped ones, in full. `counterClash`: how the loser of a race
 * for the next thread number is refused. An older Nexus says "forbidden", which nobody retries.
 */
export function guardedStore(schema = SCHEMA, counterClash: "forbidden" | "ref_counter_conflict" = "ref_counter_conflict") {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  /** A whole number that is too large comes rounded, as it does out of an answer in JSON. */
  function all(sql: string, ...values: Value[]): Record<string, Value>[] {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all(...values).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) =>
      [key, typeof value === "bigint" ? Number(value) : value as Value])));
  }
  const revisions = new Map<string, number>();
  const receipts = new Map<string, Receipt>();
  let log: { seq: number; subject: string; revision: number; operation: string; mutationId: string; committedAtMs: number }[] = [];
  let seq = 0;
  let boot = 1;
  const epoch = () => "boot-" + boot;
  const waiting = new Set<() => void>();
  const wake = () => [...waiting].forEach(run => run());
  const calls: { caller: string; method: Method; params: LensRow }[] = [];
  const plans: { method: Method; before?: () => unknown; after?: () => unknown; refused?: (error: unknown) => void }[] = [];

  function read({ subject, table, columns, filter, orderBy, limit = 500, offset = 0 }: LensReadRequest) {
    const values: Value[] = [];
    const cap = Math.min(2000, Math.max(1, limit));
    const picked = columns?.length ? columns.map(col => name(col, "column")).join(", ") : "*";
    const order = (orderBy ?? []).map(({ col, dir }) =>
      (col === "insertion_order" ? "rowid" : name(col, "order column")) + (dir === "desc" ? " DESC" : " ASC"));
    const sql = `SELECT ${picked} FROM ${name(table, "table")}` + where(filter, values)
      + (order.length ? " ORDER BY " + order.join(", ") : "") + " LIMIT ? OFFSET ?";
    const rows = all(sql, ...values, cap + 1, offset);
    return { rows: rows.slice(0, cap), truncated: rows.length > cap, revision: revisions.get(subject) ?? 0, seq, elapsedMs: 0 };
  }

  function write(op: LensWriteOp, row?: LensRow): number {
    const table = name(op.table, "table");
    const values: Value[] = [];
    let sql: string;
    if (op.op === "insert" || op.op === "upsert") {
      const keys = Object.keys(row!).sort();
      values.push(...keys.map(key => plain(row![key])));
      sql = `INSERT INTO ${table} (${keys.map(key => name(key, "column")).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`;
      if (op.op === "upsert") {
        const set = keys.filter(key => !op.conflictColumns.includes(key)).map(key => `"${key}" = excluded."${key}"`);
        sql += ` ON CONFLICT (${op.conflictColumns.map(col => name(col, "conflict column")).join(", ")}) `
          + (set.length ? "DO UPDATE SET " + set.join(", ") : "DO NOTHING");
      }
    } else if (op.op === "update") {
      const keys = Object.keys(op.set).sort();
      values.push(...keys.map(key => plain(op.set[key])));
      sql = `UPDATE ${table} SET ${keys.map(key => name(key, "column") + " = ?").join(", ")}` + where(op.filter, values);
    } else {
      sql = `DELETE FROM ${table}` + where(op.filter, values);
    }
    try {
      return Number(db.prepare(sql).run(...values).changes);
    } catch (error) {
      throw refusal("constraint_violation", (error as Error).message);
    }
  }

  function batch(caller: string, request: LensBatchRequest) {
    const { subject, mutationId, expectedRevision, operations, operation = "batch" } = request;
    // The limits of the Lens plugin for one whole write. 512 KiB is only the size of the pieces it travels in.
    if (operations.length > 64) {
      throw refusal("invalid_params", `batch exceeds 64 operations (got ${operations.length})`);
    }
    let totalRows = 0;
    for (const op of operations) {
      if (op.op === "insert" || op.op === "upsert") {
        totalRows += op.rows ? op.rows.length : op.row ? 1 : 0;
      } else {
        totalRows += 1;
      }
    }
    if (totalRows > 2000) {
      throw refusal("invalid_params", `batch exceeds 2000 rows (got ${totalRows})`);
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(request), "utf8");
    if (serializedBytes > 16 * 1024 * 1024) {
      throw refusal("invalid_params", `batch exceeds 16 MiB (got ${serializedBytes} bytes)`);
    }
    const digest = createHash("sha256").update(JSON.stringify([subject, expectedRevision, operation, operations])).digest("hex");
    const known = receipts.get(mutationId);
    if (known) {
      if (known.caller !== caller) throw refusal("forbidden", "mutationId belongs to a different caller");
      if (known.subject !== subject || known.digest !== digest) throw refusal("mutation_id_conflict", "mutationId was already committed");
      throw refusal("duplicate_mutation_id", "mutationId was already committed", { receipt: receiptView(mutationId, known) });
    }
    const actual = revisions.get(subject) ?? 0;
    if (expectedRevision !== actual) {
      throw refusal("stale_revision", `stale revision for subject '${subject}': expected ${expectedRevision}, actual ${actual}`,
        { expected: expectedRevision, actual });
    }
    const changes: number[] = [];
    db.exec("BEGIN IMMEDIATE");
    try {
      operations.forEach((op, index) => {
        const rows = op.op === "insert" || op.op === "upsert" ? op.rows ?? [op.row!] : [undefined];
        const count = rows.reduce((total, row) => total + write(op, row), 0);
        const { min = 0, max = Infinity } = op.expectChanges ?? {};
        if (count < min) throw refusal(op.table === "ref_counters" ? counterClash : "forbidden", `operation ${index} affected ${count} row(s), below required minimum ${min}`);
        if (count > max) throw refusal("precondition_failed", `operation ${index} affected ${count} row(s), above allowed maximum ${max}`);
        changes.push(count);
      });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const revision = actual + 1;
    const at = Date.now();
    revisions.set(subject, revision);
    log.push({ seq: ++seq, subject, revision, operation, mutationId, committedAtMs: at });
    receipts.set(mutationId, { caller, subject, digest, revision, seq, changes, at });
    wake();
    return { subject, mutationId, revision, seq, operationChanges: changes, queueWaitMs: 0, elapsedMs: 0, committedAtMs: at };
  }

  function receiptView(mutationId: string, { subject, digest, revision, seq: at, changes, at: committedAtMs }: Receipt) {
    return { mutationId, subject, intentDigest: digest, revision, seq: at, result: { operationChanges: changes }, committedAtMs };
  }

  function changesNow({ subject, afterSeq, limit = 100, expectedBootEpoch }: LensChangesRequest) {
    const currentRevision = subject === undefined ? 0 : revisions.get(subject) ?? 0;
    const gap = (reason: string) => ({ gap: true, reason, events: [], nextSeq: seq, latestSeq: seq, currentRevision });
    if (expectedBootEpoch && expectedBootEpoch !== epoch()) return gap("boot_epoch_mismatch");
    if (afterSeq > seq) return gap("cursor_ahead");
    if (log.length && afterSeq < log[0].seq - 1) return gap("cursor_behind");
    const events = log.filter(event => event.seq > afterSeq && (subject === undefined || event.subject === subject)).slice(0, limit);
    return { gap: false, reason: null, events, nextSeq: events.at(-1)?.seq ?? Math.max(afterSeq, seq), latestSeq: seq, currentRevision };
  }

  async function changes(request: LensChangesRequest) {
    const { waitMs = 0 } = request;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const page = changesNow(request);
      const left = deadline - Date.now();
      if (page.gap || page.events.length || left <= 0) return page;
      await new Promise<void>(resolve => {
        const done = () => { waiting.delete(done); clearTimeout(timer); resolve(); };
        const timer = setTimeout(done, left);
        waiting.add(done);
      });
    }
  }

  async function answer(caller: string, method: Method, params: LensRow) {
    switch (method) {
      case "read": return read(params as LensReadRequest);
      case "batch": return batch(caller, params as unknown as LensBatchRequest);
      case "changes": return changes(params as LensChangesRequest);
      case "receipt": {
        const found = receipts.get(String(params.mutationId));
        if (found && found.caller !== caller) throw refusal("forbidden", "mutation receipt belongs to a different caller");
        return { found: !!found, receipt: found ? receiptView(String(params.mutationId), found) : null };
      }
    }
  }

  return {
    calls,
    /** One client under its own verified identity. All clients share the rows. */
    client(caller: string) {
      return ipcLensStore(async (method, params) => {
        const verb = method.slice("lens.store.".length) as Method;
        const wire = JSON.parse(JSON.stringify(params)) as LensRow;
        calls.push({ caller, method: verb, params: wire });
        const index = plans.findIndex(plan => plan.method === verb);
        const plan = index < 0 ? undefined : plans.splice(index, 1)[0];
        await plan?.before?.();
        const result = await Promise.resolve().then(() => answer(caller, verb, wire)).catch(error => { plan?.refused?.(error); throw error; });
        await plan?.after?.();
        const answered = JSON.stringify({ ...result, bootEpoch: epoch() });
        // One frame holds at most this much. The real connection breaks on more.
        if (Buffer.byteLength(answered) > 16 * 1024 * 1024) throw new Error("The answer does not fit in one frame");
        return JSON.parse(answered);
      });
    },
    /** Run something just before, or just after, the next request of this kind. A throw is what the client gets. */
    next(method: Method, plan: { before?: () => unknown; after?: () => unknown; refused?: (error: unknown) => void }) {
      plans.push({ method, ...plan });
    },
    rows: (table: string) => all(`SELECT * FROM ${name(table, "table")}`),
    /** A comment that another program wrote: an agent's answer, or a row as storage holds it. */
    storeEntry(threadId: string, entry: Partial<CommentEntry> & Pick<CommentEntry, "body">): CommentEntry {
      const thread = db.prepare("SELECT * FROM comment_threads WHERE id = ?").get(threadId);
      if (!thread) throw new Error("comment thread not found: " + threadId);
      const { subject_kind: kind, subject_key: key } = thread;
      const subject = kind === "file" || kind === "element" ? kind + ":" + key : JSON.stringify(["lens.action-board", kind, 1, key]);
      const last = db.prepare("SELECT id, number FROM comment_entries WHERE thread_id = ? ORDER BY number DESC LIMIT 1").get(threadId);
      const number = Number(last?.number ?? 0) + 1;
      const id = crypto.randomUUID().replace(/-/g, "");
      // At the top level, one after the last there.
      const top = db.prepare("SELECT address FROM comment_entries WHERE thread_id = ?").all(threadId)
        .filter(row => String(row.address).split(":").length === 2).length;
      const address = childAddress("TH-" + thread.ref_number, top + 1);
      const author = entry.author ?? { type: "user", id: "user", label: "User" };
      const script = entry.source === "local_script";
      const door = entry.source === "local_reply_door";
      const relay = script ? { provider_id: "lens.thread-script", message_id: id } : entry.relay ?? null;
      const now = Date.now();
      batch("agent", { subject, mutationId: crypto.randomUUID(), expectedRevision: revisions.get(subject) ?? 0, operation: "comments.agent_reply",
        operations: [{ op: "insert", table: "comment_entries", row: {
          id, address, thread_id: threadId, number, kind: entry.kind ?? "note", author_type: author.type, author_id: author.id, author_label: author.label,
          source: script ? "relay" : entry.source ?? "local_user", relay_provider_id: relay?.provider_id ?? null, relay_message_id: relay?.message_id ?? null,
          body: entry.body, created_at: now / 1000, metadata_json: entry.metadata ? JSON.stringify(entry.metadata) : null,
          reply_to_entry_id: entry.reply_to_entry_id ?? (door ? String(last?.id) : null), reply_capability_id: entry.reply_capability_id ?? null,
        } }] });
      const ref = "TH-" + thread.ref_number;
      return { recipients: [], relay: null, source: "local_user", kind: "note", ...entry, id, thread_id: threadId, number, ref: ref + "#" + number, author, created_at: now } as unknown as CommentEntry;
    },
    /** The daemon starts again: same rows, another boot. */
    restart() { boot++; wake(); },
    /** The change log keeps only its newest rows. */
    forget() { log = log.slice(-1); wake(); },
  };
}

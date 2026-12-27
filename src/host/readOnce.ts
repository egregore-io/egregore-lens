// Every table of the discussions is read once per connection. From then on Lens keeps it up to date with its own writes, which
// come back confirmed, and reads out of memory. What somebody else wrote is noticed by the position in the storage: then
// everything is read anew. Large contents are not kept in memory.
import { tables as declared } from "@/threads/storage/discussionTables";
import { INBOX, LensStoreError, type LensBatchRequest, type LensChangesPage, type LensFilter, type LensReadRequest, type LensReadResult, type LensRow,
  type LensStoreTransport, type LensWriteOp } from "@/threads/storage/transport";

const LARGE = new Set(["file_comment_baselines", "file_change_log", "review_text_edits", "review_suggestions"]);
/** Somebody else may have written since: looked at when something is read, not more often than this. */
const LOOK_MS = 1000;
type Definition = { name: string; columns: readonly { name: string; type: string; default?: unknown }[] };
const DEFINITIONS = new Map((declared as readonly Definition[]).filter(({ name }) => !LARGE.has(name)).map(table => [table.name, table]));

type Kept = { at: number; row: LensRow };
type Table = { rows: Kept[]; next: number; found: Map<string, Map<unknown, Kept[]>> };
/** Something that SQLite may see differently. Then the storage itself is asked. */
class Unsure extends Error {}

function plain(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return typeof value === "string" || typeof value === "number" ? value : JSON.stringify(value);
}

function order(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || b === null) return a === null ? -1 : 1;
  if (typeof a !== typeof b) throw new Unsure();
  if (typeof a === "string" && /[\ud800-\udfff]/.test(a + b)) return Buffer.compare(Buffer.from(a), Buffer.from(b as string));
  return a! < b! ? -1 : 1;
}

function fits(row: LensRow, { col, op, value }: LensFilter): boolean {
  const actual = row[col] as string | number | null;
  if (op === "is_null") return actual === null;
  if (op === "is_not_null") return actual !== null;
  if (actual === null) return false;
  if (op === "in") {
    return (value as unknown[]).some(one => fits(row, { col, op: "eq", value: one }));
  }
  const wanted = plain(value);
  if (wanted === null) return false;
  if (op === "like") {
    // SQLite's own comparison knows upper and lower case only within ASCII.
    if (typeof actual !== "string" || typeof wanted !== "string" || /[^\x00-\x7f]/.test(actual + wanted)) throw new Unsure();
    return new RegExp("^" + wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("%", "[^]*").replaceAll("_", "[^]") + "$", "i").test(actual);
  }
  const by = order(actual, wanted);
  return op === "eq" ? by === 0 : op === "ne" ? by !== 0 : op === "gt" ? by > 0 : op === "gte" ? by >= 0 : op === "lt" ? by < 0 : by <= 0;
}

function select({ rows, found }: Table, filter: readonly LensFilter[]): Kept[] {
  const by = filter.find(({ op, value }) => op === "eq" || (op === "in" && Array.isArray(value)));
  let some = rows;
  if (by) {
    let known = found.get(by.col);
    if (!known) {
      found.set(by.col, known = new Map());
      for (const kept of rows) {
        const value = kept.row[by.col];
        const same = known.get(value);
        if (same) same.push(kept); else known.set(value, [kept]);
      }
    }
    // Values of another type than the column's would be converted.
    const values = [...new Set((by.op === "in" ? by.value as unknown[] : [by.value]).map(plain))];
    if (rows.length && values.some(value => value !== null && rows.some(({ row }) => row[by.col] !== null)
      && typeof value !== typeof rows.find(({ row }) => row[by.col] !== null)!.row[by.col])) throw new Unsure();
    some = values.flatMap(value => value === null ? [] : known.get(value) ?? []);
    if (values.length > 1) some.sort((a, b) => a.at - b.at);
  }
  return some.filter(({ row }) => filter.every(one => fits(row, one)));
}

function answer(table: Table, { columns, filter = [], orderBy = [], limit = 500, offset = 0 }: LensReadRequest) {
  const some = select(table, filter);
  if (orderBy.length) {
    some.sort((a, b) => {
      for (const { col, dir } of orderBy) {
        const by = col === "insertion_order" ? a.at - b.at : order(a.row[col], b.row[col]);
        if (by) return dir === "desc" ? -by : by;
      }
      return a.at - b.at;
    });
  }
  const most = Math.max(1, Math.min(2000, limit));
  const rows = some.slice(offset, offset + most).map(({ row }) =>
    columns?.length ? Object.fromEntries(columns.map(name => [name, row[name]])) : { ...row });
  return { rows, truncated: some.length > offset + most };
}

function complete({ columns }: Definition, given: LensRow): LensRow {
  const row: LensRow = {};
  for (const { name, type, default: usual } of columns) {
    const value = plain(given[name] === undefined ? usual : given[name]);
    if (value !== null && (type === "TEXT") !== (typeof value === "string")) throw new Unsure();
    row[name] = value;
  }
  return row;
}

function change(definition: Definition, table: Table, op: LensWriteOp) {
  if (op.op === "delete") {
    const gone = new Set(select(table, op.filter));
    table.rows = table.rows.filter(kept => !gone.has(kept));
  } else if (op.op === "update") {
    for (const kept of select(table, op.filter)) kept.row = complete(definition, { ...kept.row, ...op.set });
  } else {
    for (const given of op.rows ?? [op.row!]) {
      const old = op.op === "upsert"
        ? select(table, op.conflictColumns.map(col => ({ col, op: "eq" as const, value: given[col] })))[0] : undefined;
      if (old) old.row = complete(definition, { ...old.row, ...given });
      else table.rows.push({ at: table.next++, row: complete(definition, given) });
      table.found.clear();
    }
  }
  table.found.clear();
}

/** `told`: Nexus says that the storage is at this position, or that nobody knows any more. */
export function readOnce(raw: LensStoreTransport): { store: LensStoreTransport; told(position: number | null): void } {
  let at: { seq: number; boot: string } | null = null;
  let looked = 0;
  let looking: Promise<void> | undefined;
  const kept = new Map<string, Table>();
  const revisions = new Map<string, number>();
  let last: Promise<unknown> = Promise.resolve();
  /** One after the other: a table that is read while something is written would be of neither moment. */
  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const mine = last.then(run, run);
    last = mine.catch(() => {});
    return mine;
  }
  function forget() {
    at = null;
    kept.clear();
    revisions.clear();
  }
  /** The state that an answer of the storage is of. Another one than the known: somebody else wrote, or it started anew. */
  function seen({ seq, bootEpoch }: { seq: number; bootEpoch: string }) {
    looked = Date.now();
    if (at?.seq === seq && at.boot === bootEpoch) return;
    forget();
    at = { seq, boot: bootEpoch };
  }

  /** Only messages for the inbox came in between: what is kept here is still right. */
  function moved(page: LensChangesPage) {
    if (!at) return;
    const { events, gap, bootEpoch, latestSeq } = page;
    if (latestSeq === at.seq && bootEpoch === at.boot) return;
    if (gap || bootEpoch !== at.boot || latestSeq - at.seq !== events.filter(({ seq }) => seq > at!.seq).length
      || events.some(({ seq, subject }) => seq > at!.seq && subject !== INBOX)) return forget();
    at = { seq: latestSeq, boot: bootEpoch };
    revisions.delete(INBOX);
  }

  async function load(name: string, subject: string) {
    if (!kept.has(name)) {
      const rows: LensRow[] = [];
      for (;;) {
        const page = await raw.read({ subject, table: name, limit: 2000, offset: rows.length });
        const before = at;
        seen(page);
        if (rows.length && at !== before) { rows.length = 0; continue; }
        revisions.set(subject, page.revision);
        rows.push(...page.rows);
        if (!page.truncated) break;
      }
      kept.set(name, { rows: rows.map((row, index) => ({ at: index, row })), next: rows.length, found: new Map() });
    } else if (!revisions.has(subject)) {
      const page = await raw.read({ subject, table: "ref_counters", limit: 1 });
      seen(page);
      revisions.set(subject, page.revision);
    }
  }

  async function look() {
    if (!at || Date.now() - looked < LOOK_MS) return;
    return looking ??= inTurn(async () => {
      if (!at) return;
      moved(await raw.changes({ afterSeq: at.seq }));
      looked = Date.now();
    }).finally(() => { looking = undefined; });
  }

  const store: LensStoreTransport = {
    receipt: raw.receipt,
    async changes(request, signal) {
      const page = await raw.changes(request, signal);
      if (request.subject === undefined && at && request.afterSeq <= at.seq) moved(page);
      else if (at && (page.bootEpoch !== at.boot || page.latestSeq > at.seq)) looked = 0;
      return page;
    },
    async read(request) {
      const definition = DEFINITIONS.get(request.table);
      const named = [...request.columns ?? [], ...(request.filter ?? []).map(({ col }) => col), ...(request.orderBy ?? []).map(({ col }) => col)];
      if (!definition || named.some(name => name !== "insertion_order" && !definition.columns.some(column => column.name === name))) {
        const page = await raw.read(request);
        if (at && (page.bootEpoch !== at.boot || page.seq > at.seq)) looked = 0;
        return page;
      }
      await look();
      while (!at || !kept.has(request.table) || !revisions.has(request.subject)) await inTurn(() => load(request.table, request.subject));
      try {
        return { ...answer(kept.get(request.table)!, request), revision: revisions.get(request.subject)!, seq: at.seq,
          bootEpoch: at.boot, elapsedMs: 0 } satisfies LensReadResult;
      } catch (error) {
        if (error instanceof Unsure) return raw.read(request);
        throw error;
      }
    },
    batch: (request: LensBatchRequest) => inTurn(async () => {
      let result;
      try {
        result = await raw.batch(request);
      } catch (error) {
        const kind = error instanceof LensStoreError ? error.kind : null;
        const { subject, expectedRevision, expectedSeq } = request as LensBatchRequest & { expectedSeq?: number };
        if (kind === "stale_revision" ? revisions.get(subject) === expectedRevision
          : kind === "stale_position" ? at?.seq === expectedSeq
            // Only Lens itself was faster, or it was refused for what it is. Whether anybody else wrote is looked at next time.
            : !["constraint_violation", "precondition_failed", "invalid_params", "conflict", "mutation_id_conflict", "duplicate_mutation_id"].includes(kind ?? "")) forget();
        else looked = 0;
        throw error;
      }
      if (!at || result.bootEpoch !== at.boot || result.seq !== at.seq + 1) {
        forget();
        return result;
      }
      at = { seq: result.seq, boot: at.boot };
      looked = Date.now();
      revisions.set(request.subject, result.revision);
      for (const op of request.operations) {
        const definition = DEFINITIONS.get(op.table);
        const table = kept.get(op.table);
        if (!definition || !table) continue;
        // Read again when it is needed, rather than kept wrongly.
        try { change(definition, table, op); } catch { kept.delete(op.table); }
      }
      return result;
    }),
  };
  return { store, told(position) { if (at && (position === null || position > at.seq)) looked = 0; } };
}

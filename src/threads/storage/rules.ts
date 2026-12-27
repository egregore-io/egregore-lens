// Evaluate each operation against the snapshot plus preceding steps in this batch.
// A subject revision covers its own rows. File locations and foreign references
// can also be changed by another subject, so those checks need the store position.
import { references, tables } from "./discussionTables";
import { threadRules } from "./threadRules";
import { reviewRules } from "./reviewRules";
import { LensStoreError, type LensRow, type LensFilter, type LensBatchRequest, type LensStoreTransport } from "./transport";

export type RuleChange = {
  table: string; before: LensRow | null; after: LensRow | null;
  rows(table: string): readonly LensRow[];
};

function refuse(message: string): never { throw new LensStoreError("constraint_violation", message); }
const eq = (col: string, value: unknown): LensFilter => ({ col, op: "eq", value });
const definition = (table: string) => tables.find(t => t.name === table) ?? refuse("Undeclared discussion table");
const key = (table: string, row: LensRow) => JSON.stringify(definition(table).unique[0].map(k => row[k]));

function complete(table: string, input: LensRow): LensRow {
  const columns = definition(table).columns;
  const result: LensRow = {};
  for (const col of columns) {
    const value = input[col.name] === undefined ? ("default" in col ? col.default : null) : input[col.name];
    if (col.name === "mtime_ns" && typeof value === "number" && Number.isSafeInteger(value)) {
      result[col.name] = String(value);
      continue;
    }
    if (value == null ? "notNull" in col && col.notNull :
        col.type === "TEXT" ? typeof value !== "string" :
        col.type === "INTEGER" ? !Number.isSafeInteger(value) : !Number.isFinite(value)) {
      refuse("Invalid " + table + "." + col.name);
    }
    result[col.name] = value;
  }
  return result;
}

// Only filters on earlier writes need a local comparison. Keep them typed so
// SQLite affinity cannot make a later step select a different set of rows.
function matches(row: LensRow, filter: LensFilter[]) {
  return filter.every(({ col, op, value }) => {
    const actual = row[col];
    if (op === "is_null") return actual === null;
    if (op === "is_not_null") return actual !== null;
    if (actual == null) return false;
    if (op === "in" && Array.isArray(value) && value.every(v => typeof v === typeof actual)) return value.includes(actual);
    if (typeof value !== typeof actual) refuse("Ambiguous filter on a pending row");
    if (op === "eq") return actual === value;
    if (op === "ne") return actual !== value;
    if (typeof actual === "number" && typeof value === "number") {
      if (op === "gt") return actual > value;
      if (op === "gte") return actual >= value;
      if (op === "lt") return actual < value;
      if (op === "lte") return actual <= value;
    }
    return refuse("Unsupported filter on a pending row");
  });
}

export async function checkRules(store: LensStoreTransport, request: LensBatchRequest) {
  const { subject, expectedRevision } = request;
  let seq: number | undefined;
  let cross = false;
  let mixed = false;
  function requirePosition() {
    cross = true;
    if (mixed) throw new LensStoreError("stale_position", "Snapshot changed");
  }
  const pending = new Map<string, Map<string, LensRow | null>>();
  const reads = new Map<string, LensRow[]>();
  async function select(table: string, filter: LensFilter[]) {
    const id = JSON.stringify([table, filter]);
    let saved = reads.get(id);
    if (!saved) {
      saved = [];
      for (;;) {
        const page = await store.read({ subject, table, filter, offset: saved.length, limit: 2000 });
        if (page.revision !== expectedRevision) throw new LensStoreError("stale_revision", "Discussion changed");
        if (seq !== undefined && page.seq !== seq) {
          mixed = true;
          if (cross) requirePosition();
        }
        seq = page.seq;
        saved.push(...page.rows);
        if (!page.truncated) break;
        if (!page.rows.length) refuse("Empty continuation");
      }
      reads.set(id, saved);
    }
    const edited = pending.get(table);
    if (!edited) return saved;
    const result = saved.filter(row => !edited.has(key(table, row)));
    for (const row of edited.values()) if (row && matches(row, filter)) result.push(row);
    return result;
  }

  async function step(table: string, before: LensRow | null, after: LensRow | null) {
    const deps = new Map<string, LensRow[]>();
    const load = async (name: string, ...filter: LensFilter[]) => {
      deps.set(name, await select(name, filter));
    };
    if (after && table === "file_identities") {
      const moved = !before || before.location !== after.location || before.project_id !== after.project_id;
      if (moved) requirePosition();
      const files = before ? [] : [...await select(table, [eq("file_id", after.file_id)])];
      if (moved && after.location != null) files.push(...await select(table, [eq("location", after.location)]));
      deps.set(table, files);
    }
    if (!before && after && table === "comment_thread_recipients") await load(table, eq("thread_id", after.thread_id));
    if (after && table === "review_versions") {
      const file = eq("file_id", after.file_id);
      await load(table, file);
      if (before) for (const name of ["review_text_edits", "review_marks", "review_sends", "review_suggestions"]) await load(name, file);
    }
    if (!before && after && table === "review_sends") {
      await load("review_versions", eq("file_id", after.file_id));
      await load("comment_threads", eq("id", after.thread_id));
      await load("review_marks", eq("thread_id", after.thread_id));
      await load("comment_entries", eq("thread_id", after.thread_id), eq("number", after.entry_number));
      const entry = deps.get("comment_entries")![0];
      if (entry) await load("comment_entry_recipients", eq("entry_id", entry.id));
    }
    const change: RuleChange = { table, before, after, rows: name => deps.get(name) ?? refuse("Missing dependency " + name) };
    threadRules(change);
    reviewRules(change);
    for (const ref of references) {
      if (after && ref.table === table && ref.fields.every(col => after[col] != null) &&
          (!before || ref.fields.some(col => before[col] !== after[col]))) {
        if (ref.parent === "file_identities") requirePosition();
        const filter = ref.keys.map((col, i) => eq(col, after[ref.fields[i]]));
        if (!(await select(ref.parent, filter)).length) refuse("Missing " + ref.parent);
      }
      if (before && ref.parent === table && (!after || ref.keys.some(col => before[col] !== after[col]))) {
        requirePosition();
        const filter = ref.fields.map((col, i) => eq(col, before[ref.keys[i]]));
        if ((await select(ref.table, filter)).length) refuse("Still referenced by " + ref.table);
      }
    }
    let edited = pending.get(table);
    if (!edited) pending.set(table, edited = new Map());
    if (before) edited.set(key(table, before), null);
    if (after) edited.set(key(table, after), after);
  }

  for (const op of request.operations) {
    const { table } = op;
    definition(table);
    if (op.op === "update" || op.op === "delete") {
      if (!op.filter.length) refuse("A write needs a nonempty filter");
      const targets = await select(table, [...op.filter]);
      if (table === "ref_counters" && targets.length < (op.expectChanges?.min ?? 0)) {
        throw new LensStoreError("ref_counter_conflict", "The next number was taken");
      }
      for (const row of targets) {
        await step(table, row, op.op === "delete" ? null : complete(table, { ...row, ...op.set }));
      }
    } else {
      for (const input of op.rows ?? [op.row!]) {
        const insert = complete(table, input);
        if (op.op === "upsert") {
          const [old] = await select(table, op.conflictColumns.map(col => eq(col, insert[col])));
          if (old) {
            if (["file_identities", "review_versions", "review_sends"].includes(table)) refuse("Cannot replace " + table);
            await step(table, old, complete(table, { ...old, ...input }));
            continue;
          }
        }
        await step(table, null, insert);
      }
    }
  }
  return cross ? seq : undefined;
}

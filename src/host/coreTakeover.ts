import { createHash } from "node:crypto";
import type { LensRow, LensStoreTransport, LensWriteOp } from "@/threads/storage/transport";

export const CORE_TAKEOVER_TABLE = "core_takeover_marks";
export const CORE_TAKEOVER_SUBJECT = "core.takeover";
export const CORE_TAKEOVER_SCHEMA_MUTATION_ID = "core.takeover.schema.v1";

/**
 * Single shared table in `lens.db` recording completion and legacy-source fingerprints
 * for every core takeover kind (`projects`, `settings`, `look`, `plugins`, `needs_you`).
 * Replaces all per-kind marker files on disk.
 */
export const coreTakeoverTables = [
  {
    name: CORE_TAKEOVER_TABLE,
    columns: [
      { name: "kind", type: "TEXT", notNull: true },
      { name: "fingerprint", type: "TEXT", notNull: true },
      { name: "imported_count", type: "INTEGER", notNull: true },
      { name: "unreadable_json", type: "TEXT", notNull: true, default: "[]" },
      { name: "completed_at", type: "INTEGER", notNull: true },
      { name: "revision", type: "INTEGER", notNull: true, default: 1 },
    ],
    unique: [["kind"]],
  },
] as const;

export interface UnreadableLegacyItem {
  readonly id: string;
  readonly reason: string;
}

export interface CoreTakeoverMark {
  readonly kind: string;
  readonly fingerprint: string;
  readonly importedCount: number;
  readonly unreadable: readonly UnreadableLegacyItem[];
  readonly completedAt: number;
  readonly revision: number;
}

export interface LegacyReadResult<TLegacy> {
  readonly found: boolean;
  readonly fingerprint: string;
  readonly data: TLegacy;
  readonly unreadable: readonly UnreadableLegacyItem[];
}

export interface LegacyTakeoverKind<TLegacy> {
  readonly kind: string;
  readonly subject: string;
  readLegacy(dataHome: string): Promise<LegacyReadResult<TLegacy>> | LegacyReadResult<TLegacy>;
  toOps(
    data: TLegacy,
    ctx: {
      readonly transport: LensStoreTransport;
      readonly nowMs: number;
      readonly isResync: boolean;
    },
  ): Promise<{ ops: LensWriteOp[]; importedCount: number }> | { ops: LensWriteOp[]; importedCount: number };
}

export interface CoreTakeoverReport {
  readonly kind: string;
  readonly status: "empty" | "unchanged" | "imported" | "resynced";
  readonly fingerprint: string;
  readonly importedCount: number;
  readonly unreadable: readonly UnreadableLegacyItem[];
  /** Plain-words message for the person when one or more legacy items could not be read. */
  readonly notice: string | null;
}

/** Deterministic SHA-256 fingerprint over an ordered list of string/buffer parts. */
export function fingerprintParts(parts: readonly (string | Buffer)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(typeof part === "string" ? Buffer.from(part, "utf8") : part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function parseUnreadable(raw: unknown): UnreadableLegacyItem[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        id: String(item.id ?? "unknown"),
        reason: String(item.reason ?? "unreadable"),
      }));
  } catch {
    return [];
  }
}

export async function readTakeoverMark(
  transport: LensStoreTransport,
  subject: string,
  kind: string,
): Promise<{ mark: CoreTakeoverMark | null; revision: number }> {
  const res = await transport.read({
    subject,
    table: CORE_TAKEOVER_TABLE,
    filter: [{ col: "kind", op: "eq", value: kind }],
    limit: 1,
  });
  const row = res.rows[0] as LensRow | undefined;
  if (!row) return { mark: null, revision: res.revision };
  return {
    revision: res.revision,
    mark: {
      kind: String(row.kind ?? kind),
      fingerprint: String(row.fingerprint ?? ""),
      importedCount: Number(row.imported_count ?? 0),
      unreadable: parseUnreadable(row.unreadable_json),
      completedAt: Number(row.completed_at ?? 0),
      revision: Number(row.revision ?? 1),
    },
  };
}

export function formatUnreadableNotice(
  kind: string,
  unreadable: readonly UnreadableLegacyItem[],
): string | null {
  if (unreadable.length === 0) return null;
  const ids = unreadable.map((item) => item.id).join(", ");
  const noun = unreadable.length === 1 ? "item" : "items";
  return `Some old ${kind} ${noun} could not be read and were left in the old folder (${ids}). Everything else was brought over.`;
}

/**
 * One shared, atomic takeover for all core kinds (`projects`, `settings`, `look`, `plugins`, `needs_you`).
 *
 * - All items of a kind AND the `core_takeover_marks` row are written in ONE bridge `batch()`.
 * - If interrupted or rejected before commit, nothing is persisted and the next start runs cleanly.
 * - If the legacy store fingerprint is unchanged, this is a zero-write no-op.
 * - If the person rolled back to the previous Lens, edited data there, and came forward again,
 *   the fingerprint differs and changed legacy items are re-synced cleanly in one atomic batch.
 */
/**
 * Real `nexus-lens` enforces at most 64 ops, 2,000 rows, and 512 KiB per wire batch.
 * Group per-table upserts into `rows: [...]` and chunk any oversized takeover
 * across sequential batches so the `core_takeover_marks` row is ALWAYS written
 * in the final batch (if broken off earlier, no mark exists and the next start
 * replays idempotently).
 */
export const MAX_TAKEOVER_OPS_PER_BATCH = 60;
export const MAX_TAKEOVER_ROWS_PER_BATCH = 1999;
export const MAX_TAKEOVER_BYTES_PER_BATCH = 420 * 1024;

function extractOpRows(op: LensWriteOp): readonly Record<string, unknown>[] {
  const anyOp = op as unknown as {
    row?: Record<string, unknown>;
    rows?: readonly Record<string, unknown>[];
  };
  if (Array.isArray(anyOp.rows)) return anyOp.rows;
  if (anyOp.row && typeof anyOp.row === "object") return [anyOp.row];
  return [];
}

function compactAndChunkOps(ops: readonly LensWriteOp[]): LensWriteOp[][] {
  // 1. Merge upserts targeting the same (table, conflictColumns) into grouped `rows: [...]`.
  const merged: LensWriteOp[] = [];
  const upsertIndex = new Map<string, number>();

  for (const op of ops) {
    if (op.op === "upsert") {
      const conflict = Array.isArray(op.conflictColumns) ? [...op.conflictColumns] : [];
      const key = `${op.table}\u0000${conflict.join(",")}`;
      const incomingRows = extractOpRows(op);
      if (incomingRows.length === 0) continue;
      const existingIdx = upsertIndex.get(key);
      if (existingIdx !== undefined) {
        const prev = merged[existingIdx] as unknown as { rows: Record<string, unknown>[] };
        prev.rows.push(...incomingRows);
      } else {
        upsertIndex.set(key, merged.length);
        merged.push({
          table: op.table,
          op: "upsert",
          conflictColumns: conflict,
          rows: [...incomingRows],
        } as unknown as LensWriteOp);
      }
    } else {
      merged.push(op);
    }
  }

  // 2. Pack ops into batches respecting MAX_TAKEOVER_OPS_PER_BATCH, MAX_TAKEOVER_ROWS_PER_BATCH,
  //    and MAX_TAKEOVER_BYTES_PER_BATCH (leaving room for markOp on the final batch).
  const batches: LensWriteOp[][] = [];
  let current: LensWriteOp[] = [];
  let currentRows = 0;
  let currentBytes = 0;

  const flush = () => {
    if (current.length > 0) {
      batches.push(current);
      current = [];
      currentRows = 0;
      currentBytes = 0;
    }
  };

  for (const op of merged) {
    if (op.op === "upsert") {
      const rows = extractOpRows(op);
      let offset = 0;
      while (offset < rows.length) {
        if (
          current.length >= MAX_TAKEOVER_OPS_PER_BATCH ||
          currentRows >= MAX_TAKEOVER_ROWS_PER_BATCH ||
          currentBytes >= MAX_TAKEOVER_BYTES_PER_BATCH
        ) {
          flush();
        }
        const slice: Record<string, unknown>[] = [];
        let sliceBytes = 128;
        while (
          offset < rows.length &&
          currentRows + slice.length < MAX_TAKEOVER_ROWS_PER_BATCH
        ) {
          const rowBytes = Buffer.byteLength(JSON.stringify(rows[offset]), "utf8") + 2;
          if (
            slice.length > 0 &&
            currentBytes + sliceBytes + rowBytes > MAX_TAKEOVER_BYTES_PER_BATCH
          ) {
            break;
          }
          if (
            slice.length === 0 &&
            current.length > 0 &&
            currentBytes + sliceBytes + rowBytes > MAX_TAKEOVER_BYTES_PER_BATCH
          ) {
            break;
          }
          slice.push(rows[offset]);
          sliceBytes += rowBytes;
          offset += 1;
        }
        if (slice.length === 0) {
          flush();
          continue;
        }
        current.push({
          table: op.table,
          op: "upsert",
          conflictColumns: op.conflictColumns,
          rows: slice,
        } as unknown as LensWriteOp);
        currentRows += slice.length;
        currentBytes += sliceBytes;
      }
    } else {
      const opBytes = Buffer.byteLength(JSON.stringify(op), "utf8") + 16;
      if (
        current.length >= MAX_TAKEOVER_OPS_PER_BATCH ||
        currentRows + 1 > MAX_TAKEOVER_ROWS_PER_BATCH ||
        (current.length > 0 && currentBytes + opBytes > MAX_TAKEOVER_BYTES_PER_BATCH)
      ) {
        flush();
      }
      current.push(op);
      currentRows += 1;
      currentBytes += opBytes;
    }
  }
  flush();
  return batches;
}

export async function runCoreTakeover<TLegacy>(
  transport: LensStoreTransport,
  dataHome: string,
  spec: LegacyTakeoverKind<TLegacy>,
  options: { now?: () => number } = {},
): Promise<CoreTakeoverReport> {
  const nowMs = (options.now ?? Date.now)();
  const { mark: existingMark, revision: initialRevision } = await readTakeoverMark(
    transport,
    spec.subject,
    spec.kind,
  );
  const legacy = await spec.readLegacy(dataHome);

  if (!legacy.found) {
    return {
      kind: spec.kind,
      status: "empty",
      fingerprint: "",
      importedCount: 0,
      unreadable: [],
      notice: null,
    };
  }

  if (existingMark && existingMark.fingerprint === legacy.fingerprint) {
    return {
      kind: spec.kind,
      status: "unchanged",
      fingerprint: legacy.fingerprint,
      importedCount: 0,
      unreadable: existingMark.unreadable,
      notice: null,
    };
  }

  const isResync = existingMark !== null;
  const { ops: itemOps, importedCount } = await spec.toOps(legacy.data, {
    transport,
    nowMs,
    isResync,
  });

  const nextRevision = (existingMark?.revision ?? 0) + 1;
  const markOp: LensWriteOp = {
    table: CORE_TAKEOVER_TABLE,
    op: "upsert",
    conflictColumns: ["kind"],
    row: {
      kind: spec.kind,
      fingerprint: legacy.fingerprint,
      imported_count: importedCount,
      unreadable_json: JSON.stringify(legacy.unreadable),
      completed_at: nowMs,
      revision: nextRevision,
    },
  };

  const baseMutationId = `takeover.${spec.kind}.${legacy.fingerprint.slice(0, 16)}.r${nextRevision}.s${initialRevision}`;
  const chunks = compactAndChunkOps(itemOps);

  if (chunks.length <= 1) {
    const singleOps = chunks.length === 1 ? [...chunks[0], markOp] : [markOp];
    await transport.batch({
      subject: spec.subject,
      mutationId: baseMutationId,
      expectedRevision: initialRevision,
      operation: `takeover.${spec.kind}`,
      operations: singleOps,
    });
  } else {
    let rev = initialRevision;
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const ops = isLast ? [...chunks[i], markOp] : chunks[i];
      const res = await transport.batch({
        subject: spec.subject,
        mutationId: isLast ? baseMutationId : `${baseMutationId}.p${i}`,
        expectedRevision: rev,
        operation: `takeover.${spec.kind}`,
        operations: ops,
      });
      if (res && typeof (res as { revision?: unknown }).revision === "number") {
        rev = (res as { revision: number }).revision;
      } else {
        rev += 1;
      }
    }
  }

  return {
    kind: spec.kind,
    status: isResync ? "resynced" : "imported",
    fingerprint: legacy.fingerprint,
    importedCount,
    unreadable: legacy.unreadable,
    notice: formatUnreadableNotice(spec.kind, legacy.unreadable),
  };
}

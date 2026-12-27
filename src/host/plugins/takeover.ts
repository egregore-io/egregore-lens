import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { LensRow, LensStoreTransport, LensWriteOp } from "../../threads/storage/transport";
import {
  fingerprintParts,
  runCoreTakeover,
  type CoreTakeoverReport,
  type LegacyReadResult,
  type LegacyTakeoverKind,
  type UnreadableLegacyItem,
} from "../coreTakeover";
import { PLUGIN_REGISTRY_SUBJECT } from "./pluginTables";

function loadDatabaseSync(): (new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType) | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("node:sqlite") as {
      DatabaseSync?: new (location: string, options?: { readOnly?: boolean }) => DatabaseSyncType;
    };
    return typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

export interface LegacyPluginGrant {
  readonly id: string;
  readonly granteePluginId: string;
  readonly ownerPluginId: string;
  readonly exportName: string;
  readonly scope: "read" | "write";
}

export interface LegacyPluginRegistryData {
  readonly grants: readonly LegacyPluginGrant[];
  readonly disabledPluginIds: readonly string[];
}

export function legacyRegistryDbPath(dataHome: string): string {
  return path.join(dataHome, "kernel", "lens.kernel.registry.db");
}

/**
 * Read-only inspection of the legacy Python plugin registry database
 * (`<dataHome>/kernel/lens.kernel.registry.db`). Never modifies or removes the
 * file so the previous registry stays intact as a rollback path.
 */
export function readLegacyPluginRegistryDetailed(
  dataHome: string,
): LegacyReadResult<LegacyPluginRegistryData> {
  const dbPath = legacyRegistryDbPath(dataHome);
  if (!fs.existsSync(dbPath)) {
    return {
      found: false,
      fingerprint: "",
      data: { grants: [], disabledPluginIds: [] },
      unreadable: [],
    };
  }

  const DatabaseSyncCtor = loadDatabaseSync();
  if (!DatabaseSyncCtor) {
    return {
      found: true,
      fingerprint: fingerprintParts(["plugins", "sqlite-unavailable"]),
      data: { grants: [], disabledPluginIds: [] },
      unreadable: [{ id: "lens.kernel.registry.db", reason: "SQLite reader unavailable" }],
    };
  }

  let db: DatabaseSyncType | null = null;
  const grants: LegacyPluginGrant[] = [];
  const disabledSet = new Set<string>();
  const unreadable: UnreadableLegacyItem[] = [];

  try {
    db = new DatabaseSyncCtor(dbPath, { readOnly: true });
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name),
    );

    const storeOwners = new Map<string, { owner: string; slug: string }>();
    if (tables.has("stores")) {
      const cols = new Set(
        (db.prepare("PRAGMA table_info(stores)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      const hasState = cols.has("state");
      const sql = hasState
        ? "SELECT store_id, owner_plugin, slug, state FROM stores ORDER BY store_id ASC"
        : "SELECT store_id, owner_plugin, slug FROM stores ORDER BY store_id ASC";
      const rows = db.prepare(sql).all() as Array<{
        store_id?: unknown;
        owner_plugin?: unknown;
        slug?: unknown;
        state?: unknown;
      }>;
      for (const row of rows) {
        const storeId = typeof row.store_id === "string" ? row.store_id.trim() : "";
        const owner = typeof row.owner_plugin === "string" ? row.owner_plugin.trim() : "";
        const slug = typeof row.slug === "string" && row.slug.trim() ? row.slug.trim() : storeId;
        if (!storeId || !owner) {
          unreadable.push({
            id: storeId || owner || "store:unknown",
            reason: "missing store_id or owner_plugin",
          });
          continue;
        }
        storeOwners.set(storeId, { owner, slug });
        if (hasState && String(row.state ?? "").toLowerCase() === "disabled") {
          disabledSet.add(owner);
        }
      }
    }

    if (tables.has("grants")) {
      const rows = db
        .prepare(
          "SELECT caller_plugin, store_id, mode, allowed FROM grants WHERE allowed = 1 ORDER BY caller_plugin ASC, store_id ASC",
        )
        .all() as Array<{
        caller_plugin?: unknown;
        store_id?: unknown;
        mode?: unknown;
        allowed?: unknown;
      }>;
      for (const row of rows) {
        const caller = typeof row.caller_plugin === "string" ? row.caller_plugin.trim() : "";
        const storeId = typeof row.store_id === "string" ? row.store_id.trim() : "";
        const store = storeOwners.get(storeId);
        if (!caller || !store) {
          unreadable.push({
            id: `${caller || "unknown"}->${storeId || "unknown"}`,
            reason: !caller ? "missing caller_plugin" : `unknown store_id ${storeId}`,
          });
          continue;
        }
        const scope = row.mode === "write" ? "write" : "read";
        grants.push({
          id: `legacy_grant:${caller}:${store.owner}:${store.slug}`,
          granteePluginId: caller,
          ownerPluginId: store.owner,
          exportName: store.slug,
          scope,
        });
      }
    }
  } catch (error) {
    unreadable.push({
      id: "lens.kernel.registry.db",
      reason: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on read-only handle
    }
  }

  const disabledPluginIds = [...disabledSet].sort();
  const fpParts: string[] = ["plugins:v1"];
  for (const d of disabledPluginIds) fpParts.push(`disabled:${d}`);
  for (const g of grants) {
    fpParts.push(`grant:${g.granteePluginId}|${g.ownerPluginId}|${g.exportName}|${g.scope}`);
  }
  for (const u of unreadable) {
    fpParts.push(`unreadable:${u.id}|${u.reason}`);
  }

  return {
    found: true,
    fingerprint: fingerprintParts(fpParts),
    data: { grants, disabledPluginIds },
    unreadable,
  };
}

export function readLegacyPluginRegistry(dataHome: string): LegacyPluginRegistryData | null {
  const res = readLegacyPluginRegistryDetailed(dataHome);
  return res.found ? res.data : null;
}

export const legacyPluginsTakeoverKind: LegacyTakeoverKind<LegacyPluginRegistryData> = {
  kind: "plugins",
  subject: PLUGIN_REGISTRY_SUBJECT,
  readLegacy(dataHome) {
    return readLegacyPluginRegistryDetailed(dataHome);
  },
  async toOps(data, { transport, nowMs, isResync }) {
    const ops: LensWriteOp[] = [];
    let importedCount = 0;

    // Read current catalog rows so we apply disabled states accurately (keeping
    // switched-off plugins off, and preserving loose legacy IDs on grants).
    const regPage = await transport.read({
      subject: PLUGIN_REGISTRY_SUBJECT,
      table: "plugin_registry",
      limit: 5000,
    });
    const knownRows = new Map<string, LensRow>();
    for (const row of regPage.rows) {
      if (typeof row.plugin_id === "string") {
        knownRows.set(row.plugin_id, row);
      }
    }

    // 1. Grants — keep every legacy grant with its exact IDs (loose rule: do not
    //    drop IDs with capitals or non-standard characters), grouped into compact
    //    multi-row upsert ops to stay well within the bridge's 64-op / 512 KiB caps.
    const grantRows: LensRow[] = data.grants.map((grant) => ({
      id: grant.id,
      grantee_plugin_id: grant.granteePluginId,
      owner_plugin_id: grant.ownerPluginId,
      export_name: grant.exportName,
      scope: grant.scope,
      granted_at: nowMs,
      revoked_at: null,
    }));
    const GRANT_CHUNK_ROWS = 200;
    for (let i = 0; i < grantRows.length; i += GRANT_CHUNK_ROWS) {
      ops.push({
        table: "plugin_grants",
        op: "upsert",
        conflictColumns: ["grantee_plugin_id", "owner_plugin_id", "export_name"],
        rows: grantRows.slice(i, i + GRANT_CHUNK_ROWS),
      });
    }
    importedCount += grantRows.length;

    // 2. Disabled plugin states — what was switched off in the old registry stays off.
    const disabledSet = new Set(data.disabledPluginIds);
    for (const pluginId of disabledSet) {
      const existing = knownRows.get(pluginId);
      if (existing && Number(existing.is_core) === 1) continue;
      if (existing) {
        ops.push({
          table: "plugin_registry",
          op: "update",
          set: { enabled: 0, updated_at: nowMs },
          filter: [{ col: "plugin_id", op: "eq", value: pluginId }],
        });
        importedCount += 1;
      }
    }

    // On resync after rollback-and-forward, if a non-core plugin was re-enabled
    // in the old store, let the old store win.
    if (isResync) {
      for (const [pluginId, row] of knownRows.entries()) {
        if (Number(row.is_core) === 1) continue;
        if (Number(row.enabled) === 0 && !disabledSet.has(pluginId)) {
          ops.push({
            table: "plugin_registry",
            op: "update",
            set: { enabled: 1, updated_at: nowMs },
            filter: [{ col: "plugin_id", op: "eq", value: pluginId }],
          });
        }
      }
    }

    return { ops, importedCount };
  },
};

/**
 * Atomic, fingerprint-tracked takeover of the legacy plugin registry into `lens.db`.
 * Writes all grants, disabled states, and the `core_takeover_marks` row in ONE bridge
 * batch, leaving `<dataHome>/kernel/lens.kernel.registry.db` untouched byte for byte.
 */
export async function takeoverLegacyPluginsAtomic(
  transport: LensStoreTransport,
  dataHome: string,
  options?: { now?: () => number },
): Promise<CoreTakeoverReport> {
  return runCoreTakeover(transport, dataHome, legacyPluginsTakeoverKind, options);
}

/** Backwards-compatible alias taking the bridge transport directly. */
export async function applyLegacyPluginTakeover(
  transport: LensStoreTransport,
  dataHome: string,
): Promise<CoreTakeoverReport> {
  return takeoverLegacyPluginsAtomic(transport, dataHome);
}

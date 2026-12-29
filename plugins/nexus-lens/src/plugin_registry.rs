//! Plugin table registry in `lens.db` and crash-safe manifest schema sync.
//!
//! Each plugin owns its own SQLite file under
//! `<NEXUS_HOME>/lens-bridge/plugins/<plugin>/<store>.sqlite3`. Only `nexus-lens`
//! opens those files. `lens.db` tracks what exists in `plugin_tables`:
//! `(plugin, store, tbl, version, file, enabled, state, updated_at_ms)`.
//!
//! Because `lens.db` and each plugin store are separate WAL files, `ATTACH`
//! alone cannot guarantee crash-atomic commits across both. `sync_manifest` uses
//! a durable two-phase state in `lens.db`:
//! 1. Compare declared tables against any existing file on disk; fail loudly
//!    before mutating either database if incompatible.
//! 2. Persist registry rows with `state = 'applying'` in `lens.db`.
//! 3. Create/update the plugin store file and additive tables/indexes/triggers
//!    inside one transaction in the plugin DB.
//! 4. Flip registry rows to `state = 'ready'` in `lens.db`.
//!
//! A crash between steps 2 and 3, or between 3 and 4, leaves `state = 'applying'`.
//! Startup verification reports that drift loudly without repairing silently,
//! writes to non-`ready` tables are refused, and re-running `sync_manifest`
//! finishes the sync idempotently.

use crate::schema;
use crate::{Error, Result};
use rusqlite::{Connection, OpenFlags, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const REGISTRY_TABLE: &str = "plugin_tables";

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultPoint {
    AfterMarkingApplying,
    AfterCreatingTables,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn validate_slug<'a>(name: &'a str, field: &str) -> Result<&'a str> {
    if name.is_empty()
        || name.len() > 128
        || name.starts_with('.')
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(Error::invalid(format!("invalid {field}")));
    }
    Ok(name)
}

fn validate_collection_name(name: &str) -> Result<&str> {
    if name.is_empty()
        || name.len() > 64
        || !name.starts_with(|c: char| c.is_ascii_lowercase())
        || !name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(Error::invalid("invalid collection name"));
    }
    Ok(name)
}

fn validate_field_name(name: &str) -> Result<&str> {
    if name.is_empty()
        || name.len() > 64
        || !name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err(Error::invalid("invalid index field name"));
    }
    Ok(name)
}

fn check_no_symlink(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => Err(Error::invalid("symlink path refused")),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Error::Unavailable("cannot inspect plugin database path".into())),
    }
}

fn check_no_symlink_chain(path: &Path) -> Result<()> {
    let mut cur = PathBuf::new();
    for comp in path.components() {
        cur.push(comp);
        if matches!(comp, std::path::Component::Normal(_)) {
            check_no_symlink(&cur)?;
        }
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        check_no_symlink(&PathBuf::from(format!("{}{suffix}", path.display())))?;
    }
    Ok(())
}

fn chmod_private_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if path.exists() {
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

pub fn store_file_path(home: &Path, plugin: &str, store: &str) -> Result<PathBuf> {
    let p = validate_slug(plugin, "plugin")?;
    let s = validate_slug(store, "store")?;
    Ok(home
        .join("lens-bridge")
        .join("plugins")
        .join(p)
        .join(format!("{s}.sqlite3")))
}

pub fn initialize_table(tx: &Connection) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS plugin_tables (
            plugin        TEXT NOT NULL,
            store         TEXT NOT NULL,
            tbl           TEXT NOT NULL,
            version       TEXT NOT NULL,
            file          TEXT NOT NULL,
            enabled       INTEGER NOT NULL DEFAULT 1,
            state         TEXT NOT NULL DEFAULT 'ready',
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (plugin, store, tbl)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_plugin_tables_store
            ON plugin_tables(plugin, store);",
    )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtraColumn {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    not_null: bool,
    default: Option<Value>,
}

impl ExtraColumn {
    fn literal(&self) -> Result<Option<String>> {
        let value = match (&*self.kind, &self.default) {
            ("TEXT" | "INTEGER" | "REAL" | "BLOB", None) => return Ok(None),
            ("TEXT", Some(Value::String(s))) if !s.contains('\0') => {
                format!("'{}'", s.replace('\'', "''"))
            }
            ("INTEGER", Some(Value::Number(n))) if n.is_i64() => n.to_string(),
            ("REAL", Some(Value::Number(n))) => n.to_string(),
            _ => return Err(Error::invalid("unsupported column type or default")),
        };
        Ok(Some(value))
    }
}

#[derive(Debug, Deserialize)]
struct CollectionSpec {
    name: String,
    base: String,
    #[serde(default)]
    indexes: Vec<Vec<String>>,
    #[serde(default)]
    columns: Vec<ExtraColumn>,
}

#[derive(Debug, Deserialize)]
struct StoreSpec {
    slug: String,
    #[serde(default)]
    collections: Vec<CollectionSpec>,
}

#[derive(Debug, Deserialize)]
struct DataSection {
    #[serde(default)]
    stores: Vec<StoreSpec>,
}

#[derive(Debug, Deserialize)]
struct ManifestInput {
    id: String,
    version: String,
    #[serde(default)]
    data: Option<DataSection>,
}

fn table_name_for(base: &str, collection: &str) -> Result<String> {
    let col = validate_collection_name(collection)?;
    let prefix = match base {
        "LensKV" => "kv_",
        "LensRecord" | "LensLink" | "LensEvent" => "col_",
        _ => return Err(Error::invalid(format!("unsupported collection base '{base}'"))),
    };
    Ok(format!("{prefix}{col}"))
}

fn base_columns(base: &str) -> &'static [(&'static str, &'static str, bool)] {
    match base {
        "LensRecord" => &[
            ("id", "TEXT", false),
            ("revision", "INTEGER", true),
            ("created_at", "REAL", true),
            ("updated_at", "REAL", true),
            ("data_json", "TEXT", true),
        ],
        "LensLink" => &[
            ("id", "TEXT", false),
            ("from_id", "TEXT", true),
            ("to_type", "TEXT", true),
            ("to_ref", "TEXT", true),
            ("to_version", "TEXT", false),
            ("kind", "TEXT", true),
            ("state", "TEXT", true),
            ("revision", "INTEGER", true),
            ("created_at", "REAL", true),
            ("updated_at", "REAL", true),
            ("data_json", "TEXT", true),
        ],
        "LensEvent" => &[
            ("id", "TEXT", false),
            ("subject_kind", "TEXT", true),
            ("subject_id", "TEXT", true),
            ("kind", "TEXT", true),
            ("at", "REAL", true),
            ("by_actor", "TEXT", true),
            ("body", "TEXT", true),
            ("payload_json", "TEXT", true),
            ("idempotency_key", "TEXT", false),
        ],
        "LensKV" => &[
            ("key", "TEXT", false),
            ("value_json", "TEXT", true),
            ("updated_at", "REAL", true),
        ],
        _ => &[],
    }
}

fn index_expr(base: &str, field: &str) -> Result<String> {
    let f = validate_field_name(field)?;
    let is_sys = match base {
        "LensRecord" => matches!(f, "id" | "revision" | "created_at" | "updated_at"),
        "LensLink" => matches!(
            f,
            "id" | "from_id" | "to_type" | "to_ref" | "to_version" | "kind" | "state" | "revision" | "created_at" | "updated_at"
        ),
        "LensEvent" => matches!(
            f,
            "id" | "subject_kind" | "subject_id" | "kind" | "at" | "by_actor" | "body" | "idempotency_key"
        ),
        _ => false,
    };
    if is_sys {
        Ok(f.to_string())
    } else {
        let json_col = if base == "LensEvent" {
            "payload_json"
        } else {
            "data_json"
        };
        Ok(format!("json_extract({json_col}, '$.{f}')"))
    }
}

fn index_name(collection: &str, fields: &[String]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{collection}:{}:0", fields.join(",")).as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    format!("idx_{collection}_{}", &digest[..12])
}

type TableColumnMap = HashMap<String, (String, bool, Option<String>)>;

fn table_columns(db: &Connection, table: &str) -> Result<TableColumnMap> {
    let mut stmt =
        db.prepare(r#"SELECT name, type, "notnull", dflt_value FROM pragma_table_info(?1)"#)?;
    let rows = stmt
        .query_map([table], |row| {
            Ok((
                row.get::<_, String>(0)?,
                (
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ),
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    Ok(rows)
}

fn check_store_compatible(db: &Connection, store: &StoreSpec) -> Result<()> {
    for col in &store.collections {
        let tbl = table_name_for(&col.base, &col.name)?;
        let existing = table_columns(db, &tbl)?;
        if existing.is_empty() {
            continue;
        }
        // Check base columns match declared types.
        for &(cname, ctype, _) in base_columns(&col.base) {
            match existing.get(cname) {
                Some((old_type, _, _)) if old_type.eq_ignore_ascii_case(ctype) => {}
                _ => {
                    return Err(Error::conflict(format!(
                        "existing table '{tbl}' is incompatible with base '{}'",
                        col.base
                    )));
                }
            }
        }
        // Check any additive extra columns don't conflict with existing types/defaults.
        for extra in &col.columns {
            let _ = schema::column(&extra.name)?;
            let literal = extra.literal()?;
            if let Some(old) = existing.get(&extra.name)
                && old != &(extra.kind.clone(), extra.not_null, literal)
            {
                return Err(Error::conflict(format!(
                    "incompatible column '{}' on table '{tbl}'",
                    extra.name
                )));
            }
        }
    }
    Ok(())
}

fn apply_store_ddl(db: &Connection, store: &StoreSpec) -> Result<u64> {
    let tx = db.unchecked_transaction()?;
    let mut changes = 0u64;
    for col in &store.collections {
        let tbl = table_name_for(&col.base, &col.name)?;
        let existing = table_columns(&tx, &tbl)?;
        if existing.is_empty() {
            match col.base.as_str() {
                "LensRecord" => {
                    tx.execute_batch(&format!(
                        r#"CREATE TABLE IF NOT EXISTS "{tbl}" (
                            id TEXT PRIMARY KEY,
                            revision INTEGER NOT NULL DEFAULT 1,
                            created_at REAL NOT NULL,
                            updated_at REAL NOT NULL,
                            data_json TEXT NOT NULL
                        );"#
                    ))?;
                }
                "LensLink" => {
                    tx.execute_batch(&format!(
                        r#"CREATE TABLE IF NOT EXISTS "{tbl}" (
                            id TEXT PRIMARY KEY,
                            from_id TEXT NOT NULL,
                            to_type TEXT NOT NULL,
                            to_ref TEXT NOT NULL,
                            to_version TEXT,
                            kind TEXT NOT NULL,
                            state TEXT NOT NULL,
                            revision INTEGER NOT NULL DEFAULT 1,
                            created_at REAL NOT NULL,
                            updated_at REAL NOT NULL,
                            data_json TEXT NOT NULL
                        );
                        CREATE INDEX IF NOT EXISTS "idx_{name}_from" ON "{tbl}"(from_id, kind, state);
                        CREATE INDEX IF NOT EXISTS "idx_{name}_to" ON "{tbl}"(to_type, to_ref, kind, state);"#,
                        name = col.name
                    ))?;
                }
                "LensEvent" => {
                    tx.execute_batch(&format!(
                        r#"CREATE TABLE IF NOT EXISTS "{tbl}" (
                            id TEXT PRIMARY KEY,
                            subject_kind TEXT NOT NULL,
                            subject_id TEXT NOT NULL,
                            kind TEXT NOT NULL,
                            at REAL NOT NULL,
                            by_actor TEXT NOT NULL,
                            body TEXT NOT NULL,
                            payload_json TEXT NOT NULL,
                            idempotency_key TEXT
                        );
                        CREATE INDEX IF NOT EXISTS "idx_{name}_subject" ON "{tbl}"(subject_kind, subject_id, at);
                        CREATE UNIQUE INDEX IF NOT EXISTS "uniq_{name}_idem"
                            ON "{tbl}"(subject_kind, subject_id, idempotency_key)
                            WHERE idempotency_key IS NOT NULL;
                        CREATE TRIGGER IF NOT EXISTS "trg_{name}_no_update"
                            BEFORE UPDATE ON "{tbl}"
                            BEGIN SELECT RAISE(ABORT, 'LensEvent rows are immutable'); END;
                        CREATE TRIGGER IF NOT EXISTS "trg_{name}_no_delete"
                            BEFORE DELETE ON "{tbl}"
                            BEGIN SELECT RAISE(ABORT, 'LensEvent rows are immutable'); END;"#,
                        name = col.name
                    ))?;
                }
                "LensKV" => {
                    tx.execute_batch(&format!(
                        r#"CREATE TABLE IF NOT EXISTS "{tbl}" (
                            key TEXT PRIMARY KEY,
                            value_json TEXT NOT NULL,
                            updated_at REAL NOT NULL
                        );"#
                    ))?;
                }
                other => return Err(Error::invalid(format!("unsupported collection base '{other}'"))),
            }
            changes += 1;
        }
        // Additive extra columns (validated via schema::column + typed literal).
        let mut seen_extra = HashSet::new();
        for extra in &col.columns {
            let quoted_col = schema::column(&extra.name)?;
            if !seen_extra.insert(&extra.name) {
                return Err(Error::invalid("duplicate extra column"));
            }
            let literal = extra.literal()?;
            if let Some(old) = existing.get(&extra.name) {
                if old != &(extra.kind.clone(), extra.not_null, literal) {
                    return Err(Error::conflict(format!(
                        "incompatible column '{}' on table '{tbl}'",
                        extra.name
                    )));
                }
                continue;
            }
            let mut def = format!("{quoted_col} {}", extra.kind);
            if extra.not_null {
                def.push_str(" NOT NULL");
            }
            if let Some(val) = literal {
                def.push_str(" DEFAULT ");
                def.push_str(&val);
            }
            tx.execute(&format!(r#"ALTER TABLE "{tbl}" ADD COLUMN {def}"#), [])?;
            changes += 1;
        }
        if col.base != "LensKV" {
            for idx_fields in &col.indexes {
                if idx_fields.is_empty() {
                    continue;
                }
                let mut exprs = Vec::with_capacity(idx_fields.len());
                for f in idx_fields {
                    exprs.push(index_expr(&col.base, f)?);
                }
                let idx = index_name(&col.name, idx_fields);
                tx.execute_batch(&format!(
                    r#"CREATE INDEX IF NOT EXISTS "{idx}" ON "{tbl}"({});"#,
                    exprs.join(", ")
                ))?;
            }
        }
    }
    tx.commit()?;
    Ok(changes)
}

fn open_store_rw(path: &Path) -> Result<Connection> {
    if let Some(parent) = path.parent() {
        check_no_symlink_chain(parent)?;
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(parent)
            .map_err(|_| Error::Unavailable("cannot create plugin database directory".into()))?;
    }
    check_no_symlink_chain(path)?;
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    chmod_private_file(path);
    conn.busy_timeout(Duration::from_secs(5))?;
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "FULL");
    let _ = conn.pragma_update(None, "trusted_schema", "OFF");
    Ok(conn)
}

/// Sync a plugin manifest's `data.stores[].collections[]` into its own SQLite
/// files and record all tables in `lens.db:plugin_tables` via two-phase state.
pub fn sync_manifest(lens_db: &Connection, home: &Path, params: &Value) -> Result<Value> {
    sync_manifest_with_fault(
        lens_db,
        home,
        params,
        #[cfg(test)]
        None,
    )
}

pub fn sync_manifest_with_fault(
    lens_db: &Connection,
    home: &Path,
    params: &Value,
    #[cfg(test)] fault: Option<FaultPoint>,
) -> Result<Value> {
    let manifest_val = params.get("manifest").unwrap_or(params);
    let manifest: ManifestInput = serde_json::from_value(manifest_val.clone())
        .map_err(|_| Error::invalid("invalid plugin manifest"))?;
    let plugin = validate_slug(&manifest.id, "plugin")?;
    let version = manifest.version.trim();
    if version.is_empty() || version.len() > 64 {
        return Err(Error::invalid("invalid plugin version"));
    }
    let stores = manifest.data.map(|d| d.stores).unwrap_or_default();
    if stores.is_empty() {
        return Ok(json!({"plugin": plugin, "version": version, "stores": [], "tables": []}));
    }

    // Validate all store/table names and compare against existing files BEFORE any write.
    let mut planned: Vec<(&StoreSpec, PathBuf, Vec<String>, i64)> = Vec::new();
    let mut seen_stores = HashSet::new();
    for store in &stores {
        let slug = validate_slug(&store.slug, "store")?;
        if !seen_stores.insert(slug) {
            return Err(Error::invalid("duplicate store slug in manifest"));
        }
        let mut tbls = Vec::with_capacity(store.collections.len());
        let mut seen_tbls = HashSet::new();
        for col in &store.collections {
            let tbl = table_name_for(&col.base, &col.name)?;
            if !seen_tbls.insert(tbl.clone()) {
                return Err(Error::invalid("duplicate collection table in store"));
            }
            for extra in &col.columns {
                let _ = schema::column(&extra.name)?;
                let _ = extra.literal()?;
            }
            tbls.push(tbl);
        }

        // Inspect existing registry state for this (plugin, store) before touching disk.
        let mut existing_stmt = lens_db.prepare(
            "SELECT tbl, enabled, state FROM plugin_tables WHERE plugin = ?1 AND store = ?2",
        )?;
        let existing_rows: Vec<(String, i64, String)> = existing_stmt
            .query_map(params![plugin, slug], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut ready_tables: Vec<String> = Vec::new();
        let mut initial_enabled: i64 = 1;
        for (tbl, enabled, state) in &existing_rows {
            if state == "removing" {
                return Err(Error::Refused(
                    "store_removing",
                    format!("store '{plugin}/{slug}' has an incomplete removal; retry remove"),
                ));
            }
            if *enabled == 0 {
                initial_enabled = 0;
            }
            if matches!(state.as_str(), "ready" | "upgrading") {
                ready_tables.push(tbl.clone());
            }
        }

        let path = store_file_path(home, plugin, slug)?;
        check_no_symlink_chain(&path)?;
        if !ready_tables.is_empty() && !path.exists() {
            return Err(Error::Refused(
                "missing_ready_store",
                format!("store file missing for ready plugin store '{plugin}/{slug}'"),
            ));
        }
        if path.exists() {
            let conn = Connection::open_with_flags(
                &path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            conn.busy_timeout(Duration::from_secs(5))?;
            if !ready_tables.is_empty() {
                let actual_tables: HashSet<String> = {
                    let mut s = conn.prepare(
                        "SELECT name FROM sqlite_master WHERE type = 'table'
                         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_lens_%'",
                    )?;
                    s.query_map([], |r| r.get::<_, String>(0))?
                        .collect::<rusqlite::Result<HashSet<_>>>()?
                };
                for rt in &ready_tables {
                    if !actual_tables.contains(rt) {
                        return Err(Error::Refused(
                            "missing_ready_table",
                            format!("ready table '{rt}' missing from '{plugin}/{slug}'"),
                        ));
                    }
                }
            }
            check_store_compatible(&conn, store)?;
        }
        planned.push((store, path, tbls, initial_enabled));
    }

    let ts = now_ms();
    // Phase 1: record intent in lens.db with state = 'applying' (atomic), preserving disabled state.
    {
        let tx = lens_db.unchecked_transaction()?;
        for (store, path, tbls, initial_enabled) in &planned {
            let file_str = path.to_string_lossy().to_string();
            for tbl in tbls {
                tx.execute(
                    "INSERT INTO plugin_tables(plugin, store, tbl, version, file, enabled, state, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'applying', ?7)
                     ON CONFLICT(plugin, store, tbl) DO UPDATE SET
                        version = excluded.version,
                        file = excluded.file,
                        state = CASE
                            WHEN plugin_tables.state IN ('ready', 'upgrading') THEN 'upgrading'
                            ELSE 'applying'
                        END,
                        updated_at_ms = excluded.updated_at_ms",
                    params![plugin, store.slug, tbl, version, file_str, initial_enabled, ts],
                )?;
            }
        }
        tx.commit()?;
    }

    #[cfg(test)]
    if fault == Some(FaultPoint::AfterMarkingApplying) {
        return Err(Error::Unavailable("injected fault after phase 1".into()));
    }

    // Phase 2: apply additive DDL inside each plugin store DB transaction.
    let mut ddl_changes = 0u64;
    for (store, path, _, _) in &planned {
        let conn = open_store_rw(path)?;
        ddl_changes += apply_store_ddl(&conn, store)?;
    }

    #[cfg(test)]
    if fault == Some(FaultPoint::AfterCreatingTables) {
        return Err(Error::Unavailable("injected fault after phase 2".into()));
    }

    // Phase 3: flip synced rows to state = 'ready' in lens.db (atomic).
    let done_ts = now_ms();
    let mut registered_tables = Vec::new();
    {
        let tx = lens_db.unchecked_transaction()?;
        for (store, _, tbls, _) in &planned {
            for tbl in tbls {
                tx.execute(
                    "UPDATE plugin_tables SET state = 'ready', updated_at_ms = ?1
                     WHERE plugin = ?2 AND store = ?3 AND tbl = ?4",
                    params![done_ts, plugin, store.slug, tbl],
                )?;
                registered_tables.push(json!({"store": store.slug, "table": tbl}));
            }
        }
        tx.commit()?;
    }

    Ok(json!({
        "plugin": plugin,
        "version": version,
        "changes": ddl_changes,
        "tables": registered_tables,
    }))
}

pub fn list_tables(lens_db: &Connection, params: &Value) -> Result<Value> {
    let filter_plugin = params["plugin"].as_str().filter(|s| !s.is_empty());
    let filter_store = params["store"].as_str().filter(|s| !s.is_empty());
    if let Some(p) = filter_plugin {
        validate_slug(p, "plugin")?;
    }
    if let Some(s) = filter_store {
        validate_slug(s, "store")?;
    }
    let mut stmt = lens_db.prepare(
        "SELECT plugin, store, tbl, version, file, enabled, state, updated_at_ms
         FROM plugin_tables
         WHERE (?1 IS NULL OR plugin = ?1) AND (?2 IS NULL OR store = ?2)
         ORDER BY plugin, store, tbl",
    )?;
    let rows = stmt
        .query_map(params![filter_plugin, filter_store], |row| {
            Ok(json!({
                "plugin": row.get::<_, String>(0)?,
                "store": row.get::<_, String>(1)?,
                "table": row.get::<_, String>(2)?,
                "version": row.get::<_, String>(3)?,
                "file": row.get::<_, String>(4)?,
                "enabled": row.get::<_, i64>(5)? != 0,
                "state": row.get::<_, String>(6)?,
                "updatedAtMs": row.get::<_, i64>(7)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"tables": rows}))
}

pub fn set_enabled(lens_db: &Connection, params: &Value) -> Result<Value> {
    let plugin = validate_slug(params["plugin"].as_str().unwrap_or(""), "plugin")?;
    let store = validate_slug(params["store"].as_str().unwrap_or(""), "store")?;
    let enabled = params["enabled"]
        .as_bool()
        .ok_or_else(|| Error::invalid("enabled boolean required"))?;
    let updated = lens_db.execute(
        "UPDATE plugin_tables SET enabled = ?1, updated_at_ms = ?2
         WHERE plugin = ?3 AND store = ?4",
        params![i64::from(enabled), now_ms(), plugin, store],
    )?;
    Ok(json!({"plugin": plugin, "store": store, "enabled": enabled, "updated": updated}))
}

pub fn remove(lens_db: &Connection, home: &Path, params: &Value) -> Result<Value> {
    let plugin = validate_slug(params["plugin"].as_str().unwrap_or(""), "plugin")?;
    let store = validate_slug(params["store"].as_str().unwrap_or(""), "store")?;
    let confirmed = params["confirmed"].as_bool().unwrap_or(false);
    if !confirmed {
        return Err(Error::Refused(
            "confirmation_required",
            "removing plugin data requires explicit confirmation".into(),
        ));
    }
    let path = store_file_path(home, plugin, store)?;
    check_no_symlink_chain(&path)?;

    // Mark rows `removing` BEFORE unlinking files so writes are refused immediately
    // and a failed unlink stays recoverable by retrying `remove` with `confirmed: true`.
    lens_db.execute(
        "UPDATE plugin_tables SET state = 'removing', updated_at_ms = ?1
         WHERE plugin = ?2 AND store = ?3",
        params![now_ms(), plugin, store],
    )?;

    let mut unlink_errors: Vec<String> = Vec::new();
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let p = PathBuf::from(format!("{}{suffix}", path.display()));
        match fs::remove_file(&p) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => unlink_errors.push(format!("{}: {err}", p.display())),
        }
    }
    if !unlink_errors.is_empty() {
        return Err(Error::Unavailable(format!(
            "failed to remove plugin store files (registry kept in removing state): {}",
            unlink_errors.join("; ")
        )));
    }

    let deleted = lens_db.execute(
        "DELETE FROM plugin_tables WHERE plugin = ?1 AND store = ?2",
        params![plugin, store],
    )?;
    Ok(json!({"plugin": plugin, "store": store, "removed": true, "deletedRows": deleted}))
}

/// Return lowercase names of tables registered, enabled, and `ready` for `(plugin, store)`.
pub fn writable_tables(lens_db: &Connection, plugin: &str, store: &str) -> Result<HashSet<String>> {
    let mut stmt = lens_db.prepare(
        "SELECT tbl FROM plugin_tables
         WHERE plugin = ?1 AND store = ?2 AND enabled = 1 AND state = 'ready'",
    )?;
    let rows = stmt
        .query_map(params![plugin, store], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().map(|s| s.to_ascii_lowercase()).collect())
}

/// Compare `plugin_tables` against files on disk in both directions without repairing anything.
pub fn verify(lens_db: &Connection, home: &Path) -> Result<Value> {
    let mut stmt = lens_db.prepare(
        "SELECT plugin, store, tbl, file, state FROM plugin_tables ORDER BY plugin, store, tbl",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut drift: Vec<Value> = Vec::new();
    let mut by_store: HashMap<(String, String, String), HashSet<String>> = HashMap::new();
    let mut registered_stores: HashSet<(String, String)> = HashSet::new();
    for (plugin, store, tbl, file, state) in rows {
        if state != "ready" {
            let kind = if state == "removing" {
                "incomplete_remove"
            } else {
                "incomplete_sync"
            };
            drift.push(json!({
                "kind": kind,
                "plugin": plugin,
                "store": store,
                "table": tbl,
                "state": state,
            }));
        }
        registered_stores.insert((plugin.clone(), store.clone()));
        by_store
            .entry((plugin, store, file))
            .or_default()
            .insert(tbl);
    }

    // Check disk -> registry for orphan `.sqlite3` files with zero registry rows.
    let plugins_root = home.join("lens-bridge").join("plugins");
    if plugins_root.exists() {
        match fs::read_dir(&plugins_root) {
            Ok(plugin_entries) => {
                for pe in plugin_entries.flatten() {
                    let p_name = pe.file_name().to_string_lossy().into_owned();
                    let p_path = pe.path();
                    if check_no_symlink_chain(&p_path).is_err() {
                        drift.push(json!({
                            "kind": "symlink_path",
                            "plugin": p_name,
                            "file": p_path.to_string_lossy(),
                        }));
                        continue;
                    }
                    if !p_path.is_dir() {
                        continue;
                    }
                    if let Ok(store_entries) = fs::read_dir(&p_path) {
                        for se in store_entries.flatten() {
                            let s_file = se.file_name().to_string_lossy().into_owned();
                            let Some(s_name) = s_file.strip_suffix(".sqlite3") else {
                                continue;
                            };
                            let s_path = se.path();
                            if check_no_symlink_chain(&s_path).is_err() {
                                drift.push(json!({
                                    "kind": "symlink_path",
                                    "plugin": p_name,
                                    "store": s_name,
                                    "file": s_path.to_string_lossy(),
                                }));
                                continue;
                            }
                            if !registered_stores.contains(&(p_name.clone(), s_name.to_string())) {
                                drift.push(json!({
                                    "kind": "orphan_file",
                                    "plugin": p_name,
                                    "store": s_name,
                                    "file": s_path.to_string_lossy(),
                                }));
                            }
                        }
                    }
                }
            }
            Err(err) => {
                drift.push(json!({
                    "kind": "unreadable_dir",
                    "file": plugins_root.to_string_lossy(),
                    "message": err.to_string(),
                }));
            }
        }
    }

    for ((plugin, store, file), expected) in by_store {
        let path = PathBuf::from(&file);
        if check_no_symlink_chain(&path).is_err() {
            drift.push(json!({
                "kind": "symlink_path",
                "plugin": plugin,
                "store": store,
                "file": file,
            }));
            continue;
        }
        if !path.exists() {
            drift.push(json!({
                "kind": "missing_file",
                "plugin": plugin,
                "store": store,
                "file": file,
            }));
            continue;
        }
        let Ok(conn) = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        ) else {
            drift.push(json!({
                "kind": "unreadable_file",
                "plugin": plugin,
                "store": store,
                "file": file,
            }));
            continue;
        };
        let actual: HashSet<String> = match conn.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table'
             AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_lens_%'",
        ) {
            Ok(mut s) => s
                .query_map([], |r| r.get::<_, String>(0))
                .map(|it| it.filter_map(|r| r.ok()).collect())
                .unwrap_or_default(),
            Err(_) => {
                drift.push(json!({
                    "kind": "unreadable_file",
                    "plugin": plugin,
                    "store": store,
                    "file": file,
                }));
                continue;
            }
        };
        for tbl in expected.difference(&actual) {
            drift.push(json!({
                "kind": "missing_table",
                "plugin": plugin,
                "store": store,
                "table": tbl,
            }));
        }
        for tbl in actual.difference(&expected) {
            drift.push(json!({
                "kind": "unlisted_table",
                "plugin": plugin,
                "store": store,
                "table": tbl,
            }));
        }
    }

    Ok(json!({
        "ok": drift.is_empty(),
        "drift": drift,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::Store;
    use crate::socket_server::EventHub;
    use crate::sql_passthrough::SqlRouter;
    use std::sync::{Arc, Mutex};
    use tempfile::TempDir;

    const ACTIVITY_MANIFEST: &str =
        include_str!("../../lens.activity/lens-plugin.json");

    fn open_test_store(home: &Path) -> Arc<Mutex<Store>> {
        Arc::new(Mutex::new(Store::open(home).expect("open lens.db")))
    }

    #[test]
    fn syncs_real_activity_manifest_and_verifies_cleanly() {
        let dir = TempDir::new().unwrap();
        let store = open_test_store(dir.path());
        let manifest: Value = serde_json::from_str(ACTIVITY_MANIFEST).unwrap();

        let res = {
            let db = store.lock().unwrap();
            sync_manifest(db.conn(), dir.path(), &json!({"manifest": manifest})).unwrap()
        };
        assert_eq!(res["plugin"], "lens.activity");
        assert_eq!(res["tables"].as_array().unwrap().len(), 10);

        let entries_file = store_file_path(dir.path(), "lens.activity", "entries").unwrap();
        let changes_file = store_file_path(dir.path(), "lens.activity", "changes").unwrap();
        assert!(entries_file.exists());
        assert!(changes_file.exists());

        let listed = {
            let db = store.lock().unwrap();
            list_tables(db.conn(), &json!({})).unwrap()
        };
        assert_eq!(listed["tables"].as_array().unwrap().len(), 10);
        assert!(listed["tables"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["state"] == "ready" && r["enabled"] == true));

        let checked = {
            let db = store.lock().unwrap();
            verify(db.conn(), dir.path()).unwrap()
        };
        assert_eq!(checked["ok"], true);
        assert!(checked["drift"].as_array().unwrap().is_empty());
    }

    #[test]
    fn incomplete_sync_faults_report_drift_and_recover_on_resync() {
        let dir = TempDir::new().unwrap();
        let store = open_test_store(dir.path());
        let hub = EventHub::new();
        let router = SqlRouter::with_registry(dir.path(), hub, Arc::clone(&store));
        let manifest: Value = serde_json::from_str(ACTIVITY_MANIFEST).unwrap();

        // Fault after Phase 1 (before plugin DB DDL).
        let err1 = {
            let db = store.lock().unwrap();
            sync_manifest_with_fault(
                db.conn(),
                dir.path(),
                &json!({"manifest": manifest}),
                Some(FaultPoint::AfterMarkingApplying),
            )
        };
        assert!(err1.is_err());
        let drift1 = {
            let db = store.lock().unwrap();
            verify(db.conn(), dir.path()).unwrap()
        };
        assert_eq!(drift1["ok"], false);
        assert!(drift1["drift"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["kind"] == "incomplete_sync"));
        assert!(drift1["drift"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["kind"] == "missing_file"));

        // Writes refused while incomplete.
        let hid = router
            .dispatch(1, "open", &json!({"plugin": "lens.activity", "store": "entries"}))
            .unwrap()["handleId"]
            .as_u64()
            .unwrap();
        let blocked = router.dispatch(
            1,
            "exec",
            &json!({"handleId": hid, "sql": "CREATE TABLE col_entries (id TEXT PRIMARY KEY)"}),
        );
        assert!(blocked.is_err());
        let _ = router.dispatch(1, "close", &json!({"handleId": hid}));

        // Fault after Phase 2 (plugin DB DDL committed, lens.db still 'applying').
        let err2 = {
            let db = store.lock().unwrap();
            sync_manifest_with_fault(
                db.conn(),
                dir.path(),
                &json!({"manifest": manifest}),
                Some(FaultPoint::AfterCreatingTables),
            )
        };
        assert!(err2.is_err());
        let drift2 = {
            let db = store.lock().unwrap();
            verify(db.conn(), dir.path()).unwrap()
        };
        assert_eq!(drift2["ok"], false);
        assert!(drift2["drift"]
            .as_array()
            .unwrap()
            .iter()
            .all(|d| d["kind"] == "incomplete_sync"));

        // Retry completes cleanly to ready.
        {
            let db = store.lock().unwrap();
            sync_manifest(db.conn(), dir.path(), &json!({"manifest": manifest})).unwrap();
            let final_check = verify(db.conn(), dir.path()).unwrap();
            assert_eq!(final_check["ok"], true);
        }
    }

    #[test]
    fn refuses_unregistered_writes_ddl_and_unconfirmed_remove_and_preserves_on_disable() {
        let dir = TempDir::new().unwrap();
        let store = open_test_store(dir.path());
        let hub = EventHub::new();
        let router = SqlRouter::with_registry(dir.path(), hub, Arc::clone(&store));
        let manifest: Value = serde_json::from_str(ACTIVITY_MANIFEST).unwrap();

        {
            let db = store.lock().unwrap();
            sync_manifest(db.conn(), dir.path(), &json!({"manifest": manifest})).unwrap();
        }

        // Create an unlisted table directly via raw rusqlite to verify drift & write refusal.
        let entries_path = store_file_path(dir.path(), "lens.activity", "entries").unwrap();
        {
            let raw = Connection::open(&entries_path).unwrap();
            raw.execute("CREATE TABLE sneaky (id TEXT PRIMARY KEY)", [])
                .unwrap();
        }
        let drift = {
            let db = store.lock().unwrap();
            verify(db.conn(), dir.path()).unwrap()
        };
        assert_eq!(drift["ok"], false);
        assert!(drift["drift"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["kind"] == "unlisted_table" && d["table"] == "sneaky"));

        let hid = router
            .dispatch(2, "open", &json!({"plugin": "lens.activity", "store": "entries"}))
            .unwrap()["handleId"]
            .as_u64()
            .unwrap();
        // Registered table write succeeds.
        router
            .dispatch(
                2,
                "exec",
                &json!({
                    "handleId": hid,
                    "sql": "INSERT INTO col_entries (id, revision, created_at, updated_at, data_json) VALUES ('e1', 1, 1.0, 1.0, '{}')",
                }),
            )
            .unwrap();
        // Unregistered table write is refused.
        assert!(router
            .dispatch(
                2,
                "exec",
                &json!({"handleId": hid, "sql": "INSERT INTO sneaky (id) VALUES ('x')"}),
            )
            .is_err());
        // DDL is refused outside manifest.sync.
        assert!(router
            .dispatch(
                2,
                "exec",
                &json!({"handleId": hid, "sql": "DROP TABLE col_entries"}),
            )
            .is_err());

        // Disable preserves registry rows + DB file and refuses writes.
        {
            let db = store.lock().unwrap();
            set_enabled(
                db.conn(),
                &json!({"plugin": "lens.activity", "store": "entries", "enabled": false}),
            )
            .unwrap();
        }
        assert!(entries_path.exists());
        assert!(router
            .dispatch(
                2,
                "exec",
                &json!({
                    "handleId": hid,
                    "sql": "INSERT INTO col_entries (id, revision, created_at, updated_at, data_json) VALUES ('e2', 1, 1.0, 1.0, '{}')",
                }),
            )
            .is_err());
        let _ = router.dispatch(2, "close", &json!({"handleId": hid}));

        // Removal requires explicit confirmed: true.
        {
            let db = store.lock().unwrap();
            assert!(remove(
                db.conn(),
                dir.path(),
                &json!({"plugin": "lens.activity", "store": "entries"}),
            )
            .is_err());
            assert!(entries_path.exists());
            remove(
                db.conn(),
                dir.path(),
                &json!({"plugin": "lens.activity", "store": "entries", "confirmed": true}),
            )
            .unwrap();
            assert!(!entries_path.exists());
        }
    }

    #[test]
    fn additive_upgrade_adds_column_and_rejects_incompatible_type_without_mutation() {
        let dir = TempDir::new().unwrap();
        let store = open_test_store(dir.path());
        let v_one = json!({
            "id": "demo.plugin",
            "version": "0.1.0",
            "data": {"stores": [{"slug": "items", "collections": [
                {"name": "rows", "base": "LensRecord"}
            ]}]}
        });
        let v_two = json!({
            "id": "demo.plugin",
            "version": "0.2.0",
            "data": {"stores": [{"slug": "items", "collections": [
                {"name": "rows", "base": "LensRecord", "columns": [
                    {"name": "tag", "type": "TEXT"}
                ]},
                {"name": "events", "base": "LensEvent"}
            ]}]}
        });
        let bad = json!({
            "id": "demo.plugin",
            "version": "0.3.0",
            "data": {"stores": [{"slug": "items", "collections": [
                {"name": "rows", "base": "LensRecord", "columns": [
                    {"name": "tag", "type": "INTEGER"}
                ]}
            ]}]}
        });
        {
            let db = store.lock().unwrap();
            sync_manifest(db.conn(), dir.path(), &json!({"manifest": v_one})).unwrap();
            sync_manifest(db.conn(), dir.path(), &json!({"manifest": v_two})).unwrap();
            assert!(sync_manifest(db.conn(), dir.path(), &json!({"manifest": bad})).is_err());
            let listed = list_tables(db.conn(), &json!({"plugin": "demo.plugin"})).unwrap();
            assert_eq!(listed["tables"].as_array().unwrap().len(), 2);
            assert!(listed["tables"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["version"] == "0.2.0" && r["state"] == "ready"));
        }
    }

    #[test]
    fn disabled_store_keeps_new_collection_disabled_and_non_writable() {
        let dir = TempDir::new().unwrap();
        let store = open_test_store(dir.path());
        let v_one = json!({
            "id": "demo.disabled",
            "version": "0.1.0",
            "data": {"stores": [{"slug": "items", "collections": [
                {"name": "first", "base": "LensRecord"}
            ]}]}
        });
        let v_two = json!({
            "id": "demo.disabled",
            "version": "0.2.0",
            "data": {"stores": [{"slug": "items", "collections": [
                {"name": "first", "base": "LensRecord"},
                {"name": "second", "base": "LensRecord"}
            ]}]}
        });
        let db = store.lock().unwrap();
        sync_manifest(db.conn(), dir.path(), &json!({"manifest": v_one})).unwrap();
        set_enabled(
            db.conn(),
            &json!({"plugin": "demo.disabled", "store": "items", "enabled": false}),
        )
        .unwrap();
        sync_manifest(db.conn(), dir.path(), &json!({"manifest": v_two})).unwrap();
        let listed = list_tables(db.conn(), &json!({"plugin": "demo.disabled"})).unwrap();
        let rows = listed["tables"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r["enabled"] == false && r["state"] == "ready"));
        assert!(writable_tables(db.conn(), "demo.disabled", "items").unwrap().is_empty());
    }

    #[test]
    fn ready_store_or_table_loss_refuses_recreation_before_writes() {
        let dir = TempDir::new().unwrap();
        let store = open_test_store(dir.path());
        let manifest = json!({
            "id": "demo.loss",
            "version": "0.1.0",
            "data": {"stores": [{"slug": "items", "collections": [
                {"name": "alpha", "base": "LensRecord"},
                {"name": "beta", "base": "LensRecord"}
            ]}]}
        });
        let db = store.lock().unwrap();
        sync_manifest(db.conn(), dir.path(), &json!({"manifest": manifest})).unwrap();
        let path = store_file_path(dir.path(), "demo.loss", "items").unwrap();

        // Drop one ready table on disk: sync must refuse rather than recreating it empty.
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute("DROP TABLE col_beta", []).unwrap();
        }
        let err_tbl = sync_manifest(db.conn(), dir.path(), &json!({"manifest": manifest}))
            .unwrap_err();
        assert!(
            matches!(err_tbl, Error::Refused("missing_ready_table", _)),
            "expected missing_ready_table, got {err_tbl:?}"
        );

        // Remove the entire ready store file on disk: sync must refuse and NOT recreate the file.
        fs::remove_file(&path).unwrap();
        let err_file = sync_manifest(db.conn(), dir.path(), &json!({"manifest": manifest}))
            .unwrap_err();
        assert!(
            matches!(err_file, Error::Refused("missing_ready_store", _)),
            "expected missing_ready_store, got {err_file:?}"
        );
        assert!(!path.exists(), "must not recreate missing ready store file");

        // Interrupted upgrade must preserve ready provenance (`upgrading`) and still refuse
        // recreating a table or store file that disappeared while the upgrade was in flight.
        let up_dir = TempDir::new().unwrap();
        let up_store = open_test_store(up_dir.path());
        let up_db = up_store.lock().unwrap();
        sync_manifest(up_db.conn(), up_dir.path(), &json!({"manifest": manifest})).unwrap();
        let up_path = store_file_path(up_dir.path(), "demo.loss", "items").unwrap();
        let faulted = sync_manifest_with_fault(
            up_db.conn(),
            up_dir.path(),
            &json!({"manifest": manifest}),
            Some(FaultPoint::AfterMarkingApplying),
        );
        assert!(faulted.is_err());
        let listed = list_tables(up_db.conn(), &json!({"plugin": "demo.loss"})).unwrap();
        assert!(
            listed["tables"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["state"] == "upgrading"),
            "previously ready rows must preserve provenance as upgrading, got {listed}"
        );
        assert!(writable_tables(up_db.conn(), "demo.loss", "items").unwrap().is_empty());
        {
            let conn = Connection::open(&up_path).unwrap();
            conn.execute("DROP TABLE col_beta", []).unwrap();
        }
        let err_up_tbl = sync_manifest(up_db.conn(), up_dir.path(), &json!({"manifest": manifest}))
            .unwrap_err();
        assert!(
            matches!(err_up_tbl, Error::Refused("missing_ready_table", _)),
            "expected missing_ready_table after interrupted upgrade, got {err_up_tbl:?}"
        );
        fs::remove_file(&up_path).unwrap();
        let err_up_file = sync_manifest(up_db.conn(), up_dir.path(), &json!({"manifest": manifest}))
            .unwrap_err();
        assert!(
            matches!(err_up_file, Error::Refused("missing_ready_store", _)),
            "expected missing_ready_store after interrupted upgrade, got {err_up_file:?}"
        );
        assert!(!up_path.exists(), "must not recreate missing store after interrupted upgrade");
    }

    #[test]
    fn verify_detects_orphan_files_and_remove_preserves_state_on_unlink_error() {
        let dir = TempDir::new().unwrap();
        let store = open_test_store(dir.path());
        let orphan_path = store_file_path(dir.path(), "ghost.plugin", "orphan").unwrap();
        fs::create_dir_all(orphan_path.parent().unwrap()).unwrap();
        let _ = Connection::open(&orphan_path).unwrap();

        let db = store.lock().unwrap();
        let report = verify(db.conn(), dir.path()).unwrap();
        assert_eq!(report["ok"], false);
        assert!(
            report["drift"].as_array().unwrap().iter().any(|d| {
                d["kind"] == "orphan_file" && d["plugin"] == "ghost.plugin" && d["store"] == "orphan"
            }),
            "expected orphan_file drift, got {report}"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let manifest = json!({
                "id": "demo.rm",
                "version": "0.1.0",
                "data": {"stores": [{"slug": "items", "collections": [
                    {"name": "rows", "base": "LensRecord"}
                ]}]}
            });
            sync_manifest(db.conn(), dir.path(), &json!({"manifest": manifest})).unwrap();
            let path = store_file_path(dir.path(), "demo.rm", "items").unwrap();
            let parent = path.parent().unwrap();
            let orig_mode = fs::metadata(parent).unwrap().permissions().mode();
            // Make parent directory read-only so unlinking fails deterministically.
            fs::set_permissions(parent, fs::Permissions::from_mode(0o500)).unwrap();
            let rm_res = remove(
                db.conn(),
                dir.path(),
                &json!({"plugin": "demo.rm", "store": "items", "confirmed": true}),
            );
            assert!(rm_res.is_err(), "remove must surface unlink error");
            let listed = list_tables(db.conn(), &json!({"plugin": "demo.rm"})).unwrap();
            let rows = listed["tables"].as_array().unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0]["state"], "removing");
            assert!(writable_tables(db.conn(), "demo.rm", "items").unwrap().is_empty());
            let v_rm = verify(db.conn(), dir.path()).unwrap();
            assert!(
                v_rm["drift"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|d| d["kind"] == "incomplete_remove" && d["plugin"] == "demo.rm"),
                "expected incomplete_remove drift, got {v_rm}"
            );
            // Restore permissions and retry remove -> completes cleanly.
            fs::set_permissions(parent, fs::Permissions::from_mode(orig_mode)).unwrap();
            let ok = remove(
                db.conn(),
                dir.path(),
                &json!({"plugin": "demo.rm", "store": "items", "confirmed": true}),
            )
            .unwrap();
            assert_eq!(ok["removed"], true);
            assert!(!path.exists());
            let listed_after = list_tables(db.conn(), &json!({"plugin": "demo.rm"})).unwrap();
            assert!(listed_after["tables"].as_array().unwrap().is_empty());
        }
    }
}

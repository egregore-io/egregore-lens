//! Zero-copy SQL pass-through for Lens Python plugins over `lens-bridge.sock`.
//!
//! Python keeps no data and opens no database files. Each plugin store lives in
//! its own SQLite file under `<NEXUS_HOME>/lens-bridge/plugins/<plugin>/<store>.sqlite3`.
//! Only `nexus-lens` opens it, enforcing:
//! - C-level SQLite authorizer blocking `ATTACH`, `DETACH`, `load_extension`,
//!   and file-changing `PRAGMA`s (only read-only introspection PRAGMAs allowed).
//! - At most one active write transaction per plugin DB with a hard 10s cap
//!   and immediate rollback on client disconnect.
//! - Push `plugin.db.changed` events over `EventHub` on committed writes.
//! - Safe `sql.adopt` (copies damage backup + moves file under bridge) and
//!   `sql.release` (closes handles, checkpoints WAL, and moves the present live
//!   file back so nothing written since adoption is lost).

use crate::database::Store;
use crate::plugin_registry;
use crate::socket_server::EventHub;
use crate::{Error, Result};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::{Connection, OpenFlags, params_from_iter, types::Value as Sql};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

pub const TXN_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_ROWS_PER_QUERY: usize = 50_000;

const ALLOWED_READONLY_PRAGMAS: &[&str] = &[
    "table_info",
    "table_xinfo",
    "index_list",
    "index_info",
    "schema_version",
    "data_version",
    "database_list",
    "integrity_check",
    "quick_check",
    "compile_options",
    "user_version",
    "foreign_key_list",
];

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

fn map_sql_err(err: rusqlite::Error) -> Error {
    use rusqlite::ErrorCode;
    let rendered = err.to_string();
    if rendered.to_ascii_lowercase().contains("not authorized") {
        return Error::Refused("sql_refused", "statement refused by bridge policy".into());
    }
    if let rusqlite::Error::SqliteFailure(code, _) = &err {
        return match code.code {
            ErrorCode::AuthorizationForStatementDenied => {
                Error::Refused("sql_refused", "statement refused by bridge policy".into())
            }
            ErrorCode::ConstraintViolation => Error::Refused("constraint_violation", rendered),
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => {
                Error::Refused("storage_busy", "plugin database is busy".into())
            }
            ErrorCode::ReadOnly => {
                Error::Refused("read_only", "cannot write on a read-only handle".into())
            }
            _ => Error::Refused("sql_error", rendered),
        };
    }
    Error::Refused("sql_error", rendered)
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
        let side = PathBuf::from(format!("{}{suffix}", path.display()));
        check_no_symlink(&side)?;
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

fn allowed_external_roots(home: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    roots.push(home.to_path_buf());
    for var in ["LENS_DATA_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] {
        if let Ok(val) = std::env::var(var)
            && !val.trim().is_empty()
        {
            roots.push(PathBuf::from(val));
        }
    }
    if let Ok(user_home) = std::env::var("HOME")
        && !user_home.trim().is_empty()
    {
        let uh = PathBuf::from(user_home);
        roots.push(uh.join(".local").join("share").join("lens"));
        roots.push(uh.join(".local").join("state").join("lens"));
    }
    roots
        .into_iter()
        .filter_map(|r| fs::canonicalize(&r).ok().or(Some(r)))
        .collect()
}

fn validate_contained_external_path(home: &Path, path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err(Error::invalid("path must be absolute"));
    }
    check_no_symlink_chain(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| Error::invalid("path must have a parent directory"))?;
    let canon_parent = fs::canonicalize(parent)
        .map_err(|_| Error::invalid("parent directory does not exist"))?;
    let allowed = allowed_external_roots(home);
    if !allowed.iter().any(|root| canon_parent.starts_with(root)) {
        return Err(Error::Refused(
            "path_outside_allowed_roots",
            "path must be inside the Lens or Nexus data directory".into(),
        ));
    }
    Ok(())
}

fn move_file_strict(src: &Path, dst: &Path) -> Result<()> {
    if fs::rename(src, dst).is_ok() {
        chmod_private_file(dst);
        return Ok(());
    }
    let stage = dst.with_extension(format!("move.{}", std::process::id()));
    fs::copy(src, &stage)
        .map_err(|_| Error::Unavailable("cannot copy plugin database during move".into()))?;
    chmod_private_file(&stage);
    if let Ok(f) = fs::File::open(&stage) {
        let _ = f.sync_all();
    }
    fs::rename(&stage, dst).map_err(|_| {
        let _ = fs::remove_file(&stage);
        Error::Unavailable("cannot commit moved plugin database".into())
    })?;
    fs::remove_file(src).map_err(|_| {
        Error::Unavailable("cannot remove old plugin database after move".into())
    })?;
    chmod_private_file(dst);
    Ok(())
}

fn bind_value(value: &Value) -> Result<Sql> {
    Ok(match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Sql::Integer(i)
            } else if let Some(f) = n.as_f64() {
                Sql::Real(f)
            } else {
                return Err(Error::invalid("number outside SQLite range"));
            }
        }
        Value::String(s) => Sql::Text(s.clone()),
        Value::Object(m) if m.len() == 1 && m.contains_key("$blobBase64") => {
            let encoded = m["$blobBase64"]
                .as_str()
                .ok_or_else(|| Error::invalid("expected base64 string"))?;
            Sql::Blob(
                URL_SAFE_NO_PAD
                    .decode(encoded)
                    .map_err(|_| Error::invalid("invalid base64"))?,
            )
        }
        _ => Sql::Text(value.to_string()),
    })
}

fn sql_to_json(v: Sql) -> Value {
    match v {
        Sql::Null => Value::Null,
        Sql::Integer(i) => Value::from(i),
        Sql::Real(f) => Value::from(f),
        Sql::Text(s) => Value::String(s),
        Sql::Blob(b) => json!({"$blobBase64": URL_SAFE_NO_PAD.encode(b)}),
    }
}

fn install_authorizer(
    conn: &mut Connection,
    allow_txn_control: Arc<AtomicBool>,
    writable_tables: Option<Arc<RwLock<HashSet<String>>>>,
) -> Result<()> {
    conn.authorizer(Some(move |ctx: AuthContext<'_>| match ctx.action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } => Authorization::Deny,
        AuthAction::Transaction { .. } | AuthAction::Savepoint { .. } => {
            if allow_txn_control.load(Ordering::Relaxed) {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }
        AuthAction::Function { function_name }
            if function_name.eq_ignore_ascii_case("load_extension") =>
        {
            Authorization::Deny
        }
        AuthAction::Pragma {
            pragma_name,
            pragma_value,
        } => {
            let name = pragma_name.to_ascii_lowercase();
            // Only allow read-only introspection PRAGMAs. Never allow file-changing PRAGMAs
            // or setting a PRAGMA value (e.g. PRAGMA user_version = 1).
            if !ALLOWED_READONLY_PRAGMAS.contains(&name.as_str()) {
                return Authorization::Deny;
            }
            if matches!(name.as_str(), "user_version" | "schema_version" | "data_version")
                && pragma_value.is_some()
            {
                return Authorization::Deny;
            }
            Authorization::Allow
        }
        AuthAction::Insert { table_name }
        | AuthAction::Update { table_name, .. }
        | AuthAction::Delete { table_name } => {
            if let Some(ref allowlist) = writable_tables {
                let guard = allowlist.read().unwrap_or_else(|e| e.into_inner());
                if !guard.contains(&table_name.to_ascii_lowercase()) {
                    return Authorization::Deny;
                }
            }
            Authorization::Allow
        }
        AuthAction::CreateTable { .. }
        | AuthAction::DropTable { .. }
        | AuthAction::AlterTable { .. }
        | AuthAction::CreateIndex { .. }
        | AuthAction::DropIndex { .. }
        | AuthAction::CreateTrigger { .. }
        | AuthAction::DropTrigger { .. }
        | AuthAction::CreateView { .. }
        | AuthAction::DropView { .. }
        | AuthAction::CreateVtable { .. }
        | AuthAction::DropVtable { .. }
            if writable_tables.is_some() =>
        {
            Authorization::Deny
        }
        _ => Authorization::Allow,
    }))?;
    Ok(())
}

fn open_plugin_sqlite(
    path: &Path,
    read_only: bool,
    allow_txn_control: Arc<AtomicBool>,
    writable_tables: Option<Arc<RwLock<HashSet<String>>>>,
) -> Result<Connection> {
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
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
    };
    let mut conn = Connection::open_with_flags(path, flags)?;
    chmod_private_file(path);
    conn.busy_timeout(Duration::from_secs(5))?;
    if !read_only {
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "FULL");
    } else {
        let _ = conn.pragma_update(None, "query_only", "ON");
    }
    let _ = conn.pragma_update(None, "trusted_schema", "OFF");
    install_authorizer(&mut conn, allow_txn_control, writable_tables)?;
    Ok(conn)
}

fn schema_version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA schema_version", [], |r| r.get(0))
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct StoreKey {
    plugin: String,
    store: String,
}

struct OpenHandle {
    conn_id: u64,
    key: StoreKey,
    read_only: bool,
    db: Connection,
    allow_txn_control: Arc<AtomicBool>,
    writable_tables: Option<Arc<RwLock<HashSet<String>>>>,
    in_txn: bool,
    txn_started: Option<Instant>,
    txn_start_changes: u64,
    txn_start_schema: i64,
}

impl OpenHandle {
    fn run_txn_control(&self, sql: &str) -> rusqlite::Result<()> {
        self.allow_txn_control.store(true, Ordering::SeqCst);
        let res = self.db.execute_batch(sql);
        self.allow_txn_control.store(false, Ordering::SeqCst);
        res
    }
}

pub struct SqlRouter {
    home: PathBuf,
    plugins_root: PathBuf,
    hub: Arc<EventHub>,
    registry_store: Option<Arc<Mutex<Store>>>,
    next_handle: AtomicU64,
    state: Mutex<RouterState>,
}

#[derive(Default)]
struct RouterState {
    handles: HashMap<u64, OpenHandle>,
    revisions: HashMap<StoreKey, u64>,
    active_writer: HashMap<StoreKey, u64>,
}

impl SqlRouter {
    pub fn new(home: &Path, hub: Arc<EventHub>) -> Arc<Self> {
        Arc::new(Self {
            home: home.to_path_buf(),
            plugins_root: home.join("lens-bridge").join("plugins"),
            hub,
            registry_store: None,
            next_handle: AtomicU64::new(1),
            state: Mutex::new(RouterState::default()),
        })
    }

    pub fn with_registry(
        home: &Path,
        hub: Arc<EventHub>,
        registry_store: Arc<Mutex<Store>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            home: home.to_path_buf(),
            plugins_root: home.join("lens-bridge").join("plugins"),
            hub,
            registry_store: Some(registry_store),
            next_handle: AtomicU64::new(1),
            state: Mutex::new(RouterState::default()),
        })
    }

    pub fn db_path(&self, plugin: &str, store: &str) -> Result<PathBuf> {
        let p = validate_slug(plugin, "plugin")?;
        let s = validate_slug(store, "store")?;
        Ok(self.plugins_root.join(p).join(format!("{s}.sqlite3")))
    }

    pub fn on_connection_closed(&self, conn_id: u64) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let owned: Vec<u64> = st
            .handles
            .iter()
            .filter(|(_, h)| h.conn_id == conn_id)
            .map(|(id, _)| *id)
            .collect();
        for hid in owned {
            if let Some(h) = st.handles.remove(&hid) {
                if h.in_txn {
                    let _ = h.run_txn_control("ROLLBACK");
                }
                if st.active_writer.get(&h.key) == Some(&hid) {
                    st.active_writer.remove(&h.key);
                }
            }
        }
    }

    pub fn close_store(&self, plugin: &str, store: &str) {
        let key = StoreKey {
            plugin: plugin.to_string(),
            store: store.to_string(),
        };
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let target_ids: Vec<u64> = st
            .handles
            .iter()
            .filter(|(_, h)| h.key == key)
            .map(|(id, _)| *id)
            .collect();
        for hid in target_ids {
            if let Some(h) = st.handles.remove(&hid)
                && h.in_txn
            {
                let _ = h.run_txn_control("ROLLBACK");
            }
        }
        st.active_writer.remove(&key);
        st.revisions.remove(&key);
    }

    pub fn dispatch(&self, conn_id: u64, method: &str, params: &Value) -> Result<Value> {
        match method {
            "adopt" => self.adopt(params),
            "release" => self.release(params),
            "open" => self.open(conn_id, params),
            "begin" => self.begin(conn_id, params),
            "exec" => self.exec(conn_id, params),
            "commit" => self.commit(conn_id, params),
            "rollback" => self.rollback(conn_id, params),
            "close" => self.close(conn_id, params),
            _ => Err(Error::invalid(format!("unknown sql method '{method}'"))),
        }
    }

    /// Move a plugin's existing `.sqlite3` file under the bridge cleanly (single
    /// live copy: checkpoint WAL first, then move strictly with zero second copy).
    fn adopt(&self, p: &Value) -> Result<Value> {
        let plugin = validate_slug(p["plugin"].as_str().unwrap_or(""), "plugin")?;
        let store = validate_slug(p["store"].as_str().unwrap_or(""), "store")?;
        let legacy_raw = p["legacyPath"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| Error::invalid("legacyPath required"))?;
        let legacy_path = PathBuf::from(legacy_raw);
        validate_contained_external_path(&self.home, &legacy_path)?;

        let _st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let target = self.db_path(plugin, store)?;
        check_no_symlink_chain(&target)?;
        if target.exists() {
            return Ok(json!({"adopted": false, "alreadyUnderBridge": true, "path": target.to_string_lossy()}));
        }
        if !legacy_path.exists() {
            return Ok(json!({"adopted": false, "missingLegacy": true, "path": target.to_string_lossy()}));
        }

        if let Some(parent) = target.parent() {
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
                .map_err(|_| Error::Unavailable("cannot create plugin directory".into()))?;
        }

        // Checkpoint WAL in place first so all committed writes are in the single file.
        {
            let conn = Connection::open_with_flags(
                &legacy_path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            conn.busy_timeout(Duration::from_secs(5))?;
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        }
        for suffix in ["-wal", "-shm"] {
            let side = PathBuf::from(format!("{}{suffix}", legacy_path.display()));
            if side.exists() {
                let _ = fs::remove_file(&side);
            }
        }

        move_file_strict(&legacy_path, &target)?;

        Ok(json!({
            "adopted": true,
            "path": target.to_string_lossy(),
        }))
    }

    /// Way back when switching OFF: close all bridge handles for this store, checkpoint WAL,
    /// and move the PRESENT live database file back to `targetPath` (refusing to overwrite
    /// an existing file at `targetPath`).
    fn release(&self, p: &Value) -> Result<Value> {
        let plugin = validate_slug(p["plugin"].as_str().unwrap_or(""), "plugin")?;
        let store = validate_slug(p["store"].as_str().unwrap_or(""), "store")?;
        let target_raw = p["targetPath"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| Error::invalid("targetPath required"))?;
        let target_path = PathBuf::from(target_raw);
        validate_contained_external_path(&self.home, &target_path)?;

        let key = StoreKey {
            plugin: plugin.to_string(),
            store: store.to_string(),
        };
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if target_path.exists() {
            return Err(Error::Refused(
                "target_exists",
                "targetPath already exists; refusing to overwrite".into(),
            ));
        }

        let bridge_path = self.db_path(plugin, store)?;
        check_no_symlink_chain(&bridge_path)?;
        if !bridge_path.exists() {
            return Ok(json!({"released": false, "missingUnderBridge": true}));
        }

        // Close all open handles for this store while holding state lock so no concurrent open races.
        let ids: Vec<u64> = st
            .handles
            .iter()
            .filter(|(_, h)| h.key == key)
            .map(|(id, _)| *id)
            .collect();
        for hid in ids {
            if let Some(h) = st.handles.remove(&hid)
                && h.in_txn
            {
                let _ = h.run_txn_control("ROLLBACK");
            }
        }
        st.active_writer.remove(&key);

        // Checkpoint WAL so the single .sqlite3 file holds all committed writes.
        {
            let conn = Connection::open_with_flags(
                &bridge_path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?;
            conn.busy_timeout(Duration::from_secs(5))?;
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        }
        for suffix in ["-wal", "-shm"] {
            let side = PathBuf::from(format!("{}{suffix}", bridge_path.display()));
            if side.exists() {
                let _ = fs::remove_file(&side);
            }
        }

        move_file_strict(&bridge_path, &target_path)?;

        Ok(json!({
            "released": true,
            "targetPath": target_path.to_string_lossy(),
        }))
    }

    fn open(&self, conn_id: u64, p: &Value) -> Result<Value> {
        let plugin = validate_slug(p["plugin"].as_str().unwrap_or(""), "plugin")?;
        let store = validate_slug(p["store"].as_str().unwrap_or(""), "store")?;
        let read_only = matches!(p["mode"].as_str(), Some("ro"));
        let path = self.db_path(plugin, store)?;
        let allow_txn_control = Arc::new(AtomicBool::new(false));
        let writable_tables = if let Some(ref reg) = self.registry_store {
            let db = reg.lock().unwrap_or_else(|e| e.into_inner());
            let allowed = plugin_registry::writable_tables(db.conn(), plugin, store)?;
            Some(Arc::new(RwLock::new(allowed)))
        } else {
            None
        };
        let db = open_plugin_sqlite(
            &path,
            read_only,
            Arc::clone(&allow_txn_control),
            writable_tables.clone(),
        )?;

        let key = StoreKey {
            plugin: plugin.to_string(),
            store: store.to_string(),
        };
        let hid = self.next_handle.fetch_add(1, Ordering::Relaxed);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let rev = *st.revisions.get(&key).unwrap_or(&0);
        st.handles.insert(
            hid,
            OpenHandle {
                conn_id,
                key,
                read_only,
                db,
                allow_txn_control,
                writable_tables,
                in_txn: false,
                txn_started: None,
                txn_start_changes: 0,
                txn_start_schema: 0,
            },
        );
        Ok(json!({"handleId": hid, "revision": rev}))
    }

    fn expire_stale_writer_locked(st: &mut RouterState, key: &StoreKey) {
        let Some(&writer_hid) = st.active_writer.get(key) else {
            return;
        };
        let expired = st
            .handles
            .get(&writer_hid)
            .and_then(|h| h.txn_started)
            .is_some_and(|t| t.elapsed() > TXN_TIMEOUT);
        if expired {
            if let Some(h) = st.handles.get_mut(&writer_hid) {
                let _ = h.run_txn_control("ROLLBACK");
                h.in_txn = false;
                h.txn_started = None;
            }
            st.active_writer.remove(key);
        }
    }

    fn begin(&self, conn_id: u64, p: &Value) -> Result<Value> {
        let hid = p["handleId"]
            .as_u64()
            .ok_or_else(|| Error::invalid("handleId required"))?;
        let immediate = p["immediate"].as_bool().unwrap_or(true);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (key, read_only) = {
            let h = st
                .handles
                .get(&hid)
                .filter(|h| h.conn_id == conn_id)
                .ok_or_else(|| Error::invalid("unknown handleId"))?;
            if h.in_txn {
                return Err(Error::invalid("transaction already open on handle"));
            }
            (h.key.clone(), h.read_only)
        };

        if !read_only && immediate {
            Self::expire_stale_writer_locked(&mut st, &key);
            if let Some(&other) = st.active_writer.get(&key)
                && other != hid
            {
                return Err(Error::Refused(
                    "storage_busy",
                    "another write transaction is active on this plugin store".into(),
                ));
            }
        }

        let h = st.handles.get_mut(&hid).unwrap();
        let sql = if read_only || !immediate {
            "BEGIN DEFERRED"
        } else {
            "BEGIN IMMEDIATE"
        };
        h.run_txn_control(sql).map_err(map_sql_err)?;
        h.in_txn = true;
        h.txn_started = Some(Instant::now());
        h.txn_start_changes = h.db.total_changes();
        h.txn_start_schema = schema_version(&h.db);
        if !read_only && immediate {
            st.active_writer.insert(key, hid);
        }
        Ok(json!({"begun": true}))
    }

    fn exec(&self, conn_id: u64, p: &Value) -> Result<Value> {
        let hid = p["handleId"]
            .as_u64()
            .ok_or_else(|| Error::invalid("handleId required"))?;
        let sql = p["sql"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| Error::invalid("sql required"))?;

        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let h = st
            .handles
            .get_mut(&hid)
            .filter(|h| h.conn_id == conn_id)
            .ok_or_else(|| Error::invalid("unknown handleId"))?;

        if let (Some(reg), Some(allowlist)) = (&self.registry_store, &h.writable_tables) {
            let db = reg.lock().unwrap_or_else(|e| e.into_inner());
            let allowed = plugin_registry::writable_tables(db.conn(), &h.key.plugin, &h.key.store)?;
            *allowlist.write().unwrap_or_else(|e| e.into_inner()) = allowed;
        }

        if h.in_txn
            && h.txn_started
                .is_some_and(|started| started.elapsed() > TXN_TIMEOUT)
        {
            let _ = h.run_txn_control("ROLLBACK");
            h.in_txn = false;
            h.txn_started = None;
            let key = h.key.clone();
            if st.active_writer.get(&key) == Some(&hid) {
                st.active_writer.remove(&key);
            }
            return Err(Error::Refused(
                "txn_timeout",
                "transaction exceeded 10s limit and was rolled back".into(),
            ));
        }

        let before_changes = h.db.total_changes();
        let before_schema = schema_version(&h.db);

        let mut columns: Vec<String> = Vec::new();
        let mut rows_out: Vec<Vec<Value>> = Vec::new();
        let mut rowcount: u64 = 0;

        if let Some(many) = p.get("many").and_then(Value::as_array) {
            let mut stmt = h.db.prepare(sql).map_err(map_sql_err)?;
            for item in many {
                let arr = item
                    .as_array()
                    .ok_or_else(|| Error::invalid("many entries must be arrays"))?;
                let bound: Vec<Sql> = arr.iter().map(bind_value).collect::<Result<_>>()?;
                rowcount += stmt.execute(params_from_iter(bound)).map_err(map_sql_err)? as u64;
            }
        } else {
            let bound: Vec<Sql> = match p.get("params") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(arr)) => arr.iter().map(bind_value).collect::<Result<_>>()?,
                _ => return Err(Error::invalid("params must be an array")),
            };
            let mut stmt = h.db.prepare(sql).map_err(map_sql_err)?;
            let col_count = stmt.column_count();
            if col_count > 0 {
                columns = stmt.column_names().map(String::from).collect();
                let mut rows = stmt.query(params_from_iter(bound)).map_err(map_sql_err)?;
                while let Some(row) = rows.next().map_err(map_sql_err)? {
                    if rows_out.len() >= MAX_ROWS_PER_QUERY {
                        return Err(Error::Refused(
                            "too_many_rows",
                            "query exceeded row cap; paginate with LIMIT/OFFSET".into(),
                        ));
                    }
                    let mut vals = Vec::with_capacity(col_count);
                    for i in 0..col_count {
                        vals.push(sql_to_json(row.get::<_, Sql>(i).map_err(map_sql_err)?));
                    }
                    rows_out.push(vals);
                }
            } else {
                rowcount = stmt.execute(params_from_iter(bound)).map_err(map_sql_err)? as u64;
            }
        }

        let lastrowid = h.db.last_insert_rowid();
        let mutated =
            h.db.total_changes() != before_changes || schema_version(&h.db) != before_schema;
        let in_txn = h.in_txn;
        let read_only = h.read_only;
        let key = h.key.clone();

        if in_txn && !read_only && mutated {
            st.active_writer.entry(key.clone()).or_insert(hid);
        }

        let rev = if !in_txn && mutated {
            let entry = st.revisions.entry(key.clone()).or_insert(0);
            *entry += 1;
            let next = *entry;
            drop(st);
            self.hub.publish_event(
                "plugin.db.changed",
                json!({"plugin": key.plugin, "store": key.store, "revision": next}),
            );
            next
        } else {
            *st.revisions.get(&key).unwrap_or(&0)
        };

        Ok(json!({
            "columns": columns,
            "rows": rows_out,
            "rowcount": rowcount,
            "lastrowid": lastrowid,
            "revision": rev,
        }))
    }

    fn commit(&self, conn_id: u64, p: &Value) -> Result<Value> {
        let hid = p["handleId"]
            .as_u64()
            .ok_or_else(|| Error::invalid("handleId required"))?;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let h = st
            .handles
            .get_mut(&hid)
            .filter(|h| h.conn_id == conn_id)
            .ok_or_else(|| Error::invalid("unknown handleId"))?;

        if !h.in_txn {
            let key = h.key.clone();
            let rev = *st.revisions.get(&key).unwrap_or(&0);
            return Ok(json!({"committed": false, "revision": rev}));
        }
        if h.txn_started
            .is_some_and(|started| started.elapsed() > TXN_TIMEOUT)
        {
            let _ = h.run_txn_control("ROLLBACK");
            h.in_txn = false;
            h.txn_started = None;
            let key = h.key.clone();
            if st.active_writer.get(&key) == Some(&hid) {
                st.active_writer.remove(&key);
            }
            return Err(Error::Refused(
                "txn_timeout",
                "transaction exceeded 10s limit and was rolled back".into(),
            ));
        }

        h.run_txn_control("COMMIT").map_err(map_sql_err)?;
        let mutated =
            h.db.total_changes() != h.txn_start_changes || schema_version(&h.db) != h.txn_start_schema;
        h.in_txn = false;
        h.txn_started = None;
        let key = h.key.clone();
        if st.active_writer.get(&key) == Some(&hid) {
            st.active_writer.remove(&key);
        }

        let rev = if mutated {
            let entry = st.revisions.entry(key.clone()).or_insert(0);
            *entry += 1;
            let next = *entry;
            drop(st);
            self.hub.publish_event(
                "plugin.db.changed",
                json!({"plugin": key.plugin, "store": key.store, "revision": next}),
            );
            next
        } else {
            *st.revisions.get(&key).unwrap_or(&0)
        };

        Ok(json!({"committed": true, "revision": rev}))
    }

    fn rollback(&self, conn_id: u64, p: &Value) -> Result<Value> {
        let hid = p["handleId"]
            .as_u64()
            .ok_or_else(|| Error::invalid("handleId required"))?;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let h = st
            .handles
            .get_mut(&hid)
            .filter(|h| h.conn_id == conn_id)
            .ok_or_else(|| Error::invalid("unknown handleId"))?;
        if h.in_txn {
            let _ = h.run_txn_control("ROLLBACK");
            h.in_txn = false;
            h.txn_started = None;
            let key = h.key.clone();
            if st.active_writer.get(&key) == Some(&hid) {
                st.active_writer.remove(&key);
            }
        }
        Ok(json!({"rolledBack": true}))
    }

    fn close(&self, conn_id: u64, p: &Value) -> Result<Value> {
        let hid = p["handleId"]
            .as_u64()
            .ok_or_else(|| Error::invalid("handleId required"))?;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(h) = st.handles.get(&hid)
            && h.conn_id != conn_id
        {
            return Err(Error::invalid("unknown handleId"));
        }
        if let Some(h) = st.handles.remove(&hid) {
            if h.in_txn {
                let _ = h.run_txn_control("ROLLBACK");
            }
            if st.active_writer.get(&h.key) == Some(&hid) {
                st.active_writer.remove(&h.key);
            }
        }
        Ok(json!({"closed": true}))
    }
}

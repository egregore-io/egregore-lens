//! One commit row is both the durable receipt and the ordered change notice.
use crate::{
    Error, Result, messages,
    pieces::{Continuation, Upload, Uploads},
    plugin_registry, query, schema,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub struct Store {
    db: Connection,
    boot: String,
    uploads: Uploads,
}

// Only operator calls from the daemon enter this store. Arguments never select a principal.
const WRITER: &str = "operator";

fn check_path(path: &Path) -> Result<()> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(Error::Unavailable("cannot inspect storage path".into())),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if reparse_point(meta.file_attributes()) {
            return Err(Error::invalid("invalid storage path"));
        }
    }
    if meta.is_symlink() {
        return Err(Error::invalid("invalid storage path"));
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn reparse_point(attributes: u32) -> bool {
    attributes & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT includes junctions
}

#[test]
fn windows_junctions_are_not_plain_directories() {
    assert!(reparse_point(0x410));
    assert!(reparse_point(0x420));
    assert!(!reparse_point(0x10));
}

fn initialize(db: &mut Connection) -> rusqlite::Result<()> {
    // Two first opens may both see rollback mode. SQLite can skip its
    // busy handler during that lock upgrade. Retry just WAL setup.
    db.busy_timeout(Duration::from_millis(100))?;
    let start = Instant::now();
    loop {
        match db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0)) {
            Ok(mode) if mode == "wal" => break,
            Err(e)
                if !matches!(
                    e.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
                ) =>
            {
                return Err(e);
            }
            _ if start.elapsed() >= Duration::from_secs(5) => {
                return Err(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                    None,
                ));
            }
            _ => std::thread::sleep(Duration::from_millis(20)),
        }
    }
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch("PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;")?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let old:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='_commits' AND instr(upper(sql),'AUTOINCREMENT')=0)",[],|r|r.get(0))?;
    if old {
        tx.execute_batch("ALTER TABLE _commits RENAME TO _commits_legacy;")?;
    }
    tx.execute_batch("CREATE TABLE IF NOT EXISTS _commits (
               seq INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, revision INTEGER NOT NULL,
               mutation TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, operation TEXT NOT NULL,
               writer TEXT NOT NULL, visibility TEXT NOT NULL, committed INTEGER NOT NULL,
               counts TEXT NOT NULL, UNIQUE(subject,revision)
            ) STRICT;")?;
    if old {
        tx.execute_batch(
            "INSERT INTO _commits SELECT * FROM _commits_legacy; DROP TABLE _commits_legacy;",
        )?;
    }
    tx.execute_batch("CREATE INDEX IF NOT EXISTS _by_subject ON _commits(subject,seq);")?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_files (
            session_id TEXT NOT NULL,
            path TEXT NOT NULL,
            name TEXT NOT NULL,
            action TEXT NOT NULL,
            turn_id TEXT NOT NULL DEFAULT '',
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (session_id, path, action)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_session_files_session
            ON session_files(session_id, updated_at_ms DESC);",
    )?;
    messages::initialize_table(&tx)?;
    plugin_registry::initialize_table(&tx)?;
    tx.commit()?;
    db.busy_timeout(Duration::from_millis(1500))
}

impl Store {
    pub fn open(home: &Path) -> Result<Self> {
        let directory = home.join("lens-bridge");
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        check_path(&directory)?;
        builder
            .recursive(true)
            .create(&directory)
            .map_err(|_| Error::Unavailable("cannot create state directory".into()))?;
        check_path(&directory)?;
        for name in ["lens.db", "lens.db-wal", "lens.db-shm", "lens.db-journal"] {
            check_path(&directory.join(name))?;
        }
        let mut db = Connection::open_with_flags(
            directory.join("lens.db"),
            OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        initialize(&mut db)?;
        let boot = db.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
        Ok(Self {
            db,
            boot,
            uploads: Uploads::default(),
        })
    }

    pub fn conn(&self) -> &Connection {
        &self.db
    }

    pub fn request(&mut self, method: &str, p: &Value) -> Result<Value> {
        let assembled;
        let p = if method == "batch" && p.get("piece").is_some() {
            match self.uploads.push(p)? {
                Upload::Received(received) => return Ok(json!({"received":received})),
                Upload::Complete(batch) => {
                    assembled = batch;
                    &assembled
                }
            }
        } else {
            p
        };
        let start = Instant::now();
        let writing = matches!(method, "tables" | "batch");
        let tx = self.db.transaction_with_behavior(if writing {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        })?;
        let waited = start.elapsed().as_millis();
        let mut result = match method {
            "read" => {
                let subject = id(p, "subject", 1024)?;
                // Bind both the position and the row to this one SQLite snapshot.
                let seq = position(&tx)?;
                let offset = if let Some(piece) = p.get("piece") {
                    let continuation = Continuation::deserialize(piece)
                        .map_err(|_| Error::invalid("invalid row continuation"))?;
                    if continuation.seq != seq as u64 {
                        return Err(stale_position());
                    }
                    Some(continuation.offset)
                } else {
                    None
                };
                let mut out = query::read(&tx, p, offset)?;
                out["revision"] = json!(revision(&tx, Some(subject))?);
                out["seq"] = json!(seq);
                out
            }
            "receipt" => {
                let row = receipt(&tx, id(p, "mutationId", 256)?)?;
                json!({"found":row.is_some(),"receipt":row})
            }
            "changes" => changes(&tx, p, &self.boot)?,
            "tables" | "batch" => write(&tx, method, p)?,
            _ => return Err(Error::invalid("unknown method")),
        };
        if writing {
            result["queueWaitMs"] = json!(waited);
            result["savedPosition"] = json!(position(&tx)?);
        }
        tx.commit()?;
        if writing || method == "read" {
            result["elapsedMs"] = json!(start.elapsed().as_millis());
        }
        result["bootEpoch"] = json!(self.boot);
        Ok(result)
    }

    pub fn keep_messages(&mut self, p: &Value) -> Result<Value> {
        self.keep_messages_at(p, messages::now_ms())
    }

    pub fn keep_messages_at(&mut self, p: &Value, now_ms: i64) -> Result<Value> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (kept, saved_pos) = messages::keep_in_tx(&tx, p, WRITER, now_ms)?;
        tx.commit()?;
        let mut out = json!({"kept": kept, "bootEpoch": self.boot});
        if let Some(pos) = saved_pos {
            out["savedPosition"] = json!(pos);
        }
        Ok(out)
    }

    pub fn keep_settled(&mut self, p: &Value) -> Result<Value> {
        self.keep_settled_at(p, messages::now_ms())
    }

    pub fn keep_settled_at(&mut self, p: &Value, now_ms: i64) -> Result<Value> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (kept, saved_pos) = messages::keep_settled_in_tx(&tx, p, WRITER, now_ms)?;
        tx.commit()?;
        let mut out = json!({"kept": kept, "bootEpoch": self.boot});
        if let Some(pos) = saved_pos {
            out["savedPosition"] = json!(pos);
        }
        Ok(out)
    }

    pub fn record_session_file(
        &mut self,
        session_id: &str,
        path: &str,
        action: &str,
        turn_id: &str,
        at_ms: i64,
    ) -> Result<()> {
        if session_id.trim().is_empty() || path.trim().is_empty() {
            return Ok(());
        }
        let clean_action = match action {
            "created" | "edited" | "read" => action,
            _ => "edited",
        };
        let name = Path::new(path)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(path);
        self.db.execute(
            "INSERT INTO session_files (session_id, path, name, action, turn_id, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(session_id, path, action) DO UPDATE SET
               name = excluded.name,
               turn_id = excluded.turn_id,
               updated_at_ms = excluded.updated_at_ms",
            rusqlite::params![session_id, path, name, clean_action, turn_id, at_ms],
        )?;
        Ok(())
    }

    pub fn list_session_files(&self, session_id: &str, limit: usize) -> Result<Vec<Value>> {
        if session_id.trim().is_empty() {
            return Ok(Vec::new());
        }
        let cap = i64::try_from(limit.clamp(1, 500)).unwrap_or(200);
        let mut stmt = self.db.prepare(
            "SELECT path, name, action, turn_id, updated_at_ms
             FROM session_files
             WHERE session_id = ?1
             ORDER BY updated_at_ms DESC, path ASC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(rusqlite::params![session_id, cap], |r| {
            let path: String = r.get(0)?;
            let name: String = r.get(1)?;
            let action: String = r.get(2)?;
            let turn_id: String = r.get(3)?;
            let updated_at_ms: i64 = r.get(4)?;
            Ok(json!({
                "id": format!("{action}:{path}"),
                "name": name,
                "path": path,
                "action": action,
                "turnId": turn_id,
                "createdAt": updated_at_ms,
            }))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

fn id<'a>(p: &'a Value, key: &str, max: usize) -> Result<&'a str> {
    p[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= max && *s == s.trim() && !s.contains('\0'))
        .ok_or_else(|| Error::invalid(format!("invalid {key}")))
}

fn stale_position() -> Error {
    Error::Refused(
        "stale_position",
        "storage changed since the snapshot".into(),
    )
}

fn position(db: &Connection) -> Result<i64> {
    Ok(db.query_row(
        "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='_commits'),0)",
        [],
        |r| r.get(0),
    )?)
}
fn revision(db: &Connection, subject: Option<&str>) -> Result<i64> {
    Ok(match subject {
        Some(s) => db.query_row(
            "SELECT coalesce(max(revision),0) FROM _commits WHERE subject=?",
            [s],
            |r| r.get(0),
        )?,
        None => db.query_row("SELECT coalesce(max(revision),0) FROM _commits", [], |r| {
            r.get(0)
        })?,
    })
}

fn receipt(db: &Connection, mutation: &str) -> Result<Option<Value>> {
    let row = db.query_row(
        "SELECT subject,seq,revision,committed,digest,counts FROM _commits WHERE mutation=? AND writer=?",
        params![mutation, WRITER],
        |r| {
            let receipt = json!({
                "subject":r.get::<_,String>(0)?, "mutationId":mutation,
                "seq":r.get::<_,i64>(1)?, "revision":r.get::<_,i64>(2)?,
                "committedAtMs":r.get::<_,i64>(3)?, "intentDigest":r.get::<_,String>(4)?
            });
            Ok((receipt,r.get::<_,String>(5)?))
        },
    ).optional()?;
    let Some((mut out, counts)) = row else {
        return Ok(None);
    };
    let counts: Vec<u64> =
        serde_json::from_str(&counts).map_err(|_| Error::Unavailable("invalid receipt".into()))?;
    out["result"] = json!({"operationChanges":counts});
    Ok(Some(out))
}

fn write(db: &Connection, method: &str, p: &Value) -> Result<Value> {
    let subject = id(p, "subject", 1024)?;
    let mutation = id(p, "mutationId", 256)?;
    if matches!(mutation, "." | "..") {
        return Err(Error::invalid("invalid mutationId"));
    }
    let expected = p["expectedRevision"]
        .as_i64()
        .filter(|r| *r >= 0)
        .ok_or_else(|| Error::invalid("expectedRevision required"))?;
    let operation = if p.get("operation").is_some() {
        id(p, "operation", 256)?
    } else {
        method
    };
    let visibility = match p.get("visibility") {
        None => "shared",
        Some(Value::String(s)) if matches!(s.as_str(), "caller" | "shared") => s,
        _ => return Err(Error::invalid("invalid visibility")),
    };
    // Retrying an already committed write can use a refreshed snapshot.
    // Keep the digest identical to earlier receipts without this guard.
    let mut intent = json!([method, p]);
    if method == "batch"
        && let Some(args) = intent[1].as_object_mut()
    {
        args.remove("expectedSeq");
    }
    let digest = format!("{:x}", Sha256::digest(intent.to_string()));
    drop(intent);
    if let Some(mut old) = receipt(db, mutation)? {
        if old["intentDigest"] != digest {
            return Err(Error::Refused(
                "mutation_id_conflict",
                "mutationId already used for another request".into(),
            ));
        }
        old["operationChanges"] = old["result"]["operationChanges"].take();
        old.as_object_mut().unwrap().remove("result");
        old.as_object_mut().unwrap().remove("intentDigest");
        return Ok(old);
    }
    if method == "batch"
        && let Some(seq) = p.get("expectedSeq")
    {
        let expected_seq = seq
            .as_u64()
            .ok_or_else(|| Error::invalid("invalid expectedSeq"))?;
        if expected_seq != position(db)? as u64 {
            return Err(stale_position());
        }
    }
    let actual = revision(db, Some(subject))?;
    if actual != expected {
        return Err(Error::Refused(
            "stale_revision",
            format!("stale revision for subject '{subject}': expected {expected}, actual {actual}"),
        ));
    }
    let counts = if method == "tables" {
        schema::apply(db, p)?
    } else {
        let ops = p["operations"]
            .as_array()
            .filter(|o| (1..=64).contains(&o.len()))
            .ok_or_else(|| Error::invalid("expected 1 to 64 operations"))?;
        if ops
            .iter()
            .map(|o| {
                o["rows"]
                    .as_array()
                    .map_or(usize::from(o.get("row").is_some()), Vec::len)
            })
            .sum::<usize>()
            > 2000
        {
            return Err(Error::invalid("too many rows"));
        }
        ops.iter()
            .map(|op| query::write(db, op, WRITER))
            .collect::<Result<Vec<_>>>()?
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    let revision = actual + 1;
    db.execute(
        "INSERT INTO _commits(subject,revision,mutation,digest,operation,writer,visibility,committed,counts)
         VALUES (?,?,?,?,?,?,?,?,?)",
        params![subject, revision, mutation, digest, operation, WRITER, visibility, now, json!(counts).to_string()],
    )?;
    Ok(json!({
        "seq":db.last_insert_rowid(), "mutationId":mutation, "revision":revision,
        "subject":subject, "committedAtMs":now, "operationChanges":counts
    }))
}

fn changes(db: &Connection, p: &Value, boot: &str) -> Result<Value> {
    let subject = p
        .get("subject")
        .map(|_| id(p, "subject", 1024))
        .transpose()?;
    let after = p["afterSeq"]
        .as_i64()
        .filter(|n| *n >= 0)
        .ok_or_else(|| Error::invalid("invalid afterSeq"))?;
    let limit = match p.get("limit") {
        None => 500,
        Some(n) => n
            .as_i64()
            .filter(|n| (1..=500).contains(n))
            .ok_or_else(|| Error::invalid("invalid limit"))?,
    };
    if let Some(wait) = p.get("waitMs")
        && wait.as_u64().is_none_or(|n| n > 25_000)
    {
        return Err(Error::invalid("invalid waitMs"));
    }
    let latest = position(db)?;
    let mut reason = if after > latest {
        Some("cursor_ahead")
    } else if p.get("expectedBootEpoch").is_some() && id(p, "expectedBootEpoch", 256)? != boot {
        Some("boot_epoch_mismatch")
    } else {
        None
    };
    let mut events = Vec::new();
    let mut remaining = crate::PAGE_BYTES;
    let mut next = latest;
    // A new worker invalidates cached snapshots, but the durable cursor still
    // identifies every retained commit. Include catch-up rows even on restart.
    if after < latest {
        let mut stmt = db.prepare(
            "SELECT seq,subject,revision,mutation,committed,operation FROM _commits
            WHERE seq>? AND (?2 IS NULL OR subject=?2) AND (visibility='shared' OR writer=?3)
            ORDER BY seq LIMIT ?4",
        )?;
        let mut rows = stmt.query(params![after, subject, WRITER, limit + 1])?;
        while let Some(row) = rows.next()? {
            let event = json!({
                "seq":row.get::<_,i64>(0)?, "subject":row.get::<_,String>(1)?,
                "revision":row.get::<_,i64>(2)?, "mutationId":row.get::<_,String>(3)?,
                "committedAtMs":row.get::<_,i64>(4)?, "operation":row.get::<_,String>(5)?
            });
            let bytes = event.to_string().len() + 1;
            if events.len() == limit as usize || bytes > remaining {
                if events.is_empty() {
                    // A legacy event may exceed the wire limit. Force a fresh
                    // snapshot and leave the next event available to readers.
                    reason = Some("event_too_large");
                    next = row.get(0)?;
                    break;
                }
                next = events
                    .last()
                    .and_then(|v: &Value| v["seq"].as_i64())
                    .unwrap_or(after);
                break;
            }
            remaining -= bytes;
            events.push(event);
        }
    }
    Ok(
        json!({"events":events,"gap":reason.is_some(),"reason":reason,"nextSeq":next,"latestSeq":latest,
        "currentRevision":revision(db,subject)?}),
    )
}

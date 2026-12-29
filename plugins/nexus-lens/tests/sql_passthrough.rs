#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};
use tempfile::tempdir;

struct TestAuthority;

impl NexusAuthority for TestAuthority {
    fn verify_hello(&self, auth: &Value, _peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        if auth["kind"] == "operator" && auth["token"] == "nx_op_test" {
            return Ok(ConnectionIdentity::operator(
                "operator".into(),
                "boot-1".into(),
                "tok".into(),
            ));
        }
        if auth["kind"] == "operator" {
            return Err(Error::Refused("unauthorized", "bad secret".into()));
        }
        Ok(ConnectionIdentity::agent("alpha".into(), "boot-1".into()))
    }

    fn check_boot_id(&self, _identity: &ConnectionIdentity) -> Result<()> {
        Ok(())
    }

    fn forward_call(&self, _identity: &ConnectionIdentity, _call: Value) -> Result<Value> {
        Ok(json!({}))
    }
}

fn send(s: &mut UnixStream, v: &Value) {
    s.write_all(&encode_frame(v).unwrap()).unwrap();
}

fn call(s: &mut UnixStream, id: u64, method: &str, params: Value) -> (Value, Vec<Value>) {
    send(s, &json!({"id": id, "method": method, "params": params}));
    let mut events = Vec::new();
    loop {
        let frame = read_frame(s).unwrap().expect("unexpected EOF");
        if frame.get("event").is_some() {
            events.push(frame);
            continue;
        }
        assert_eq!(frame["id"], id, "{frame}");
        return (frame, events);
    }
}

fn connect(sock: &std::path::Path, kind: &str) -> UnixStream {
    let mut s = UnixStream::connect(sock).unwrap();
    let auth = if kind == "operator" {
        json!({"kind": "operator", "token": "nx_op_test"})
    } else {
        json!({"kind": "agent", "name": "alpha"})
    };
    send(&mut s, &json!({"type": "hello", "version": 1, "auth": auth}));
    let ack = read_frame(&mut s).unwrap().unwrap();
    assert!(ack.get("error").is_none(), "{ack}");
    s
}

#[test]
fn adopt_write_fts5_push_event_and_release_keeps_all_new_writes() {
    let home = tempdir().unwrap();
    let legacy_dir = home.path().join("legacy");
    std::fs::create_dir_all(&legacy_dir).unwrap();
    let legacy_db = legacy_dir.join("approval-rules.sqlite3");

    // Seed a legacy plugin SQLite file (in WAL mode!) with 1 row.
    {
        let db = Connection::open(&legacy_db).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE rules (id TEXT PRIMARY KEY, label TEXT NOT NULL);
             INSERT INTO rules VALUES ('r1', 'before');",
        )
        .unwrap();
    }

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let svc = BridgeService::new_with_sql(home.path(), store, Arc::new(TestAuthority), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut c1 = connect(&server.socket_path, "operator");
    let mut c2 = connect(&server.socket_path, "operator");

    // 0. Adopt refuses arbitrary paths outside the Lens/Nexus data roots.
    let outside = tempdir().unwrap();
    let outside_db = outside.path().join("outside.sqlite3");
    let (bad_adopt, _) = call(
        &mut c1,
        99,
        "sql.adopt",
        json!({
            "plugin": "lens.nexus",
            "store": "approval-rules",
            "legacyPath": outside_db.to_string_lossy(),
        }),
    );
    assert_eq!(bad_adopt["error"]["kind"], "path_outside_allowed_roots", "{bad_adopt}");

    // 1. Adopt legacy DB under bridge -> single live copy (NO second .pre-bridge.bak copy!).
    let (adopted, _) = call(
        &mut c1,
        1,
        "sql.adopt",
        json!({
            "plugin": "lens.nexus",
            "store": "approval-rules",
            "legacyPath": legacy_db.to_string_lossy(),
        }),
    );
    assert_eq!(adopted["result"]["adopted"], true, "{adopted}");
    let backup = std::path::PathBuf::from(format!("{}.pre-bridge.bak", legacy_db.display()));
    assert!(!backup.exists(), "must keep a single live copy, no second backup copy");
    assert!(!legacy_db.exists(), "live file moved under bridge");

    // 2. Open handle, begin txn, insert new row + create FTS5 table, commit.
    let (opened, _) = call(
        &mut c1,
        2,
        "sql.open",
        json!({"plugin": "lens.nexus", "store": "approval-rules", "mode": "rw"}),
    );
    let hid = opened["result"]["handleId"].as_u64().unwrap();

    let (begun, _) = call(&mut c1, 3, "sql.begin", json!({"handleId": hid}));
    assert_eq!(begun["result"]["begun"], true);

    let (ins, _) = call(
        &mut c1,
        4,
        "sql.exec",
        json!({"handleId": hid, "sql": "INSERT INTO rules(id, label) VALUES (?, ?)", "params": ["r2", "after"]}),
    );
    assert_eq!(ins["result"]["rowcount"], 1, "{ins}");

    let (fts, _) = call(
        &mut c1,
        5,
        "sql.exec",
        json!({"handleId": hid, "sql": "CREATE VIRTUAL TABLE notes_fts USING fts5(body)"}),
    );
    assert!(fts.get("error").is_none(), "{fts}");

    let (committed, _) = call(&mut c1, 6, "sql.commit", json!({"handleId": hid}));
    assert_eq!(committed["result"]["committed"], true);
    assert_eq!(committed["result"]["revision"], 1);

    // 3. Second operator connection receives plugin.db.changed push event!
    let (ping_resp, c2_events) = call(&mut c2, 10, "ping", json!({}));
    assert_eq!(ping_resp["result"]["ok"], true);
    assert!(
        c2_events.iter().any(|ev| ev["event"] == "plugin.db.changed"
            && ev["data"]["plugin"] == "lens.nexus"
            && ev["data"]["store"] == "approval-rules"
            && ev["data"]["revision"] == 1),
        "expected plugin.db.changed event, got {c2_events:?}"
    );

    // 4a. sql.release refuses to overwrite an existing file at targetPath!
    let blocker = legacy_dir.join("existing.sqlite3");
    std::fs::write(&blocker, b"do-not-overwrite").unwrap();
    let (refused_rel, _) = call(
        &mut c1,
        70,
        "sql.release",
        json!({
            "plugin": "lens.nexus",
            "store": "approval-rules",
            "targetPath": blocker.to_string_lossy(),
        }),
    );
    assert_eq!(refused_rel["error"]["kind"], "target_exists", "{refused_rel}");
    assert_eq!(std::fs::read(&blocker).unwrap(), b"do-not-overwrite");

    // 4b. Way back: sql.release closes handles and moves the PRESENT live file back!
    let (released, _) = call(
        &mut c1,
        7,
        "sql.release",
        json!({
            "plugin": "lens.nexus",
            "store": "approval-rules",
            "targetPath": legacy_db.to_string_lossy(),
        }),
    );
    assert_eq!(released["result"]["released"], true, "{released}");
    assert!(legacy_db.exists());

    // Present file moved back MUST contain BOTH 'before' and 'after' (zero writes lost!).
    let db_back = Connection::open(&legacy_db).unwrap();
    let mut stmt = db_back
        .prepare("SELECT id, label FROM rules ORDER BY id")
        .unwrap();
    let rows: Vec<(String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<std::result::Result<_, _>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            ("r1".to_string(), "before".to_string()),
            ("r2".to_string(), "after".to_string())
        ]
    );

    drop(c1);
    drop(c2);
    server.shutdown();
}

#[test]
fn refuses_attach_load_extension_and_file_changing_pragmas_and_rolls_back_on_disconnect() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let svc = BridgeService::new_with_sql(home.path(), store, Arc::new(TestAuthority), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Agent is refused on sql.open.
    let mut agent = connect(&server.socket_path, "agent");
    let (a_err, _) = call(
        &mut agent,
        1,
        "sql.open",
        json!({"plugin": "lens.test", "store": "items"}),
    );
    assert_eq!(a_err["error"]["kind"], "forbidden");
    drop(agent);

    let mut c1 = connect(&server.socket_path, "operator");
    let (opened, _) = call(
        &mut c1,
        1,
        "sql.open",
        json!({"plugin": "lens.test", "store": "items", "mode": "rw"}),
    );
    let hid = opened["result"]["handleId"].as_u64().unwrap();

    let (mk, _) = call(
        &mut c1,
        2,
        "sql.exec",
        json!({"handleId": hid, "sql": "CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT)"}),
    );
    assert!(mk.get("error").is_none(), "{mk}");

    // Refused dangerous statements: ATTACH, load_extension, file-changing PRAGMAs,
    // and raw transaction control bypassing sql.begin/commit/rollback.
    for (idx, bad_sql) in [
        "ATTACH DATABASE ':memory:' AS extra",
        "SELECT load_extension('evil')",
        "PRAGMA journal_mode = DELETE",
        "PRAGMA writable_schema = ON",
        "PRAGMA user_version = 99",
        "BEGIN",
        "BEGIN IMMEDIATE;",
        "-- leading comment\nBEGIN",
        "COMMIT;",
        "ROLLBACK;",
        "SAVEPOINT sp1",
    ]
    .into_iter()
    .enumerate()
    {
        let (res, _) = call(&mut c1, 10 + idx as u64, "sql.exec", json!({"handleId": hid, "sql": bad_sql}));
        assert_eq!(
            res["error"]["kind"], "sql_refused",
            "expected sql_refused for `{bad_sql}`, got {res}"
        );
    }

    // Read-only introspection PRAGMAs succeed.
    let (info, _) = call(&mut c1, 30, "sql.exec", json!({"handleId": hid, "sql": "PRAGMA table_info(items)"}));
    assert!(info.get("error").is_none(), "{info}");
    assert_eq!(info["result"]["rows"].as_array().unwrap().len(), 2);

    // Begin txn, insert uncommitted row, then disconnect c1 abruptly!
    let (beg, _) = call(&mut c1, 31, "sql.begin", json!({"handleId": hid}));
    assert_eq!(beg["result"]["begun"], true);
    let _ = call(
        &mut c1,
        32,
        "sql.exec",
        json!({"handleId": hid, "sql": "INSERT INTO items VALUES ('x', 'uncommitted')"}),
    );
    drop(c1);
    std::thread::sleep(std::time::Duration::from_millis(50));

    // c2 opens the same DB, can begin a write txn immediately (lock released), and sees 0 rows!
    let mut c2 = connect(&server.socket_path, "operator");
    let (o2, _) = call(
        &mut c2,
        1,
        "sql.open",
        json!({"plugin": "lens.test", "store": "items", "mode": "rw"}),
    );
    let hid2 = o2["result"]["handleId"].as_u64().unwrap();
    let (b2, _) = call(&mut c2, 2, "sql.begin", json!({"handleId": hid2}));
    assert_eq!(b2["result"]["begun"], true, "{b2}");
    let (q2, _) = call(&mut c2, 3, "sql.exec", json!({"handleId": hid2, "sql": "SELECT * FROM items"}));
    assert_eq!(q2["result"]["rows"], json!([]));
    let _ = call(&mut c2, 4, "sql.commit", json!({"handleId": hid2}));

    drop(c2);
    server.shutdown();
}

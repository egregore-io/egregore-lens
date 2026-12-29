use nexus_lens::{Error, database::Store, worker};
use serde_json::{Value, json};
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};
use tempfile::tempdir;

fn registry() -> Value {
    serde_json::from_str(include_str!("../examples/registry.json")).unwrap()
}
fn registration(id: &str, rev: i64) -> Value {
    json!({"subject":"kernel.registry","mutationId":id,"expectedRevision":rev,"operation":"install",
 "operations":[{"table":"stores","op":"insert","row":{
    "store_id":id,"owner_plugin":"one","slug":"items","path":"items","durability":"durable",
    "datatypes_json":"[]","indexes_json":"[]","registered_at":1,"updated_at":1,"manifest_hash":"abc"
 },"expectChanges":{"min":1,"max":1}}]})
}
fn request(method: &str, p: Value) -> Value {
    json!({"jsonrpc":"2.0","id":1,"method":"lens.functions","params":{"action":"call","isOperator":true,"callerAgentId":null,"tool":format!("lens__{method}"),"arguments":p}})
}
fn run(home: &Path, cmd: &str, input: Vec<Value>) -> Vec<Value> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_nexus-lens"))
        .env("NEXUS_HOME", home)
        .arg(cmd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    for call in input {
        writeln!(stdin, "{call}").unwrap()
    }
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    if cmd != "--plugin-worker" {
        return vec![];
    }
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|s| {
            let v: Value = serde_json::from_str(s).unwrap();
            assert_eq!(v["id"], 1);
            assert!(v.get("error").is_none(), "{v}");
            v["result"].clone()
        })
        .collect()
}

#[test]
fn worker_recovers_a_commit_without_its_answer() {
    let home = tempdir().unwrap();
    let path = home.path();
    run(path, "on-enable", vec![]);
    assert!(path.join("lens-bridge/lens.db").is_file());
    assert!(!path.join("lens").exists() && !path.join("nexus.db").exists());
    let a = request("batch", registration("a", 0));
    let ddl = request("tables", registry());
    let start = run(path, "--plugin-worker", vec![ddl.clone()]);
    assert_eq!(start[0]["savedPosition"], 1, "{start:?}");
    drop(run(path, "--plugin-worker", vec![a.clone()]));
    run(path, "on-upgrade", vec![]);
    let out = run(
        path,
        "--plugin-worker",
        vec![
            request("changes", json!({"afterSeq":1,"waitMs":25000})),
            request("receipt", json!({"mutationId":"a"})),
            a,
            ddl,
            request(
                "read",
                json!({"subject":"kernel.registry","table":"stores"}),
            ),
            request("receipt", json!({"mutationId":"absent"})),
        ],
    );
    assert_eq!(out[0]["events"].as_array().unwrap().len(), 1);
    assert_eq!(out[0]["events"][0]["mutationId"], "a");
    assert_eq!(out[1]["receipt"]["seq"], 2);
    assert_eq!(out[1]["receipt"]["result"]["operationChanges"], json!([1]));
    assert_eq!(out[2]["savedPosition"], 2);
    assert_eq!(out[3]["seq"], 1);
    assert_eq!(out[3]["savedPosition"], 2);
    assert_eq!(out[4]["seq"], 2);
    assert_eq!(out[4]["revision"], 1);
    assert_eq!(out[4]["rows"].as_array().unwrap().len(), 1);
    assert_eq!(out[4]["rows"][0]["_writer"], "operator");
    assert_eq!(out[4]["rows"][0]["state"], "active");
    assert_eq!(out[5]["found"], false);
    assert_ne!(out[0]["bootEpoch"], start[0]["bootEpoch"]);
}

#[test]
fn only_operator_may_call_any_of_the_five() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    let list = worker::answer(
        &mut s,
        &json!({"params":{"isOperator":true,"action":"list"}}),
    );
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 5);
    for t in tools {
        for (op, agent) in [
            (json!(true), json!("other")),
            (json!(false), json!("a")),
            (Value::Null, Value::Null),
        ] {
            let p = json!({"params":{"action":"call","tool":t["name"],"callerAgentId":agent,"isOperator":op,"arguments":{"isOperator":true}}});
            assert_eq!(worker::answer(&mut s, &p)["result"]["kind"], "forbidden");
        }
    }
    assert_eq!(
        s.request("changes", &json!({"afterSeq":0})).unwrap()["latestSeq"],
        0
    );
}

#[test]
fn invalid_schema_and_failed_guards_leave_no_trace() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    let mut bad = registry();
    bad["tables"][4]["columns"][0]["type"] = json!("undefined");
    assert!(s.request("tables", &bad).is_err());
    assert!(
        s.request("read", &json!({"subject":"a","table":"stores"}))
            .is_err()
    );
    s.request("tables", &registry()).unwrap();
    let mut batch = registration("a", 0);
    batch["operations"]
        .as_array_mut()
        .unwrap()
        .push(json!({"op":"delete","table":"stores","filter":[{"col":"store_id","op":"eq","value":"a"}],"expectChanges":{"min":2}}));
    assert!(s.request("batch", &batch).is_err());
    assert_eq!(
        s.request("receipt", &json!({"mutationId":"a"})).unwrap()["found"],
        false
    );
    assert_eq!(s.request("batch", &registration("a", 0)).unwrap()["seq"], 2);
    assert!(matches!(
        s.request("batch", &registration("b", 0)),
        Err(Error::Refused("stale_revision", _))
    ));
    assert!(matches!(
        s.request("batch", &batch),
        Err(Error::Refused("mutation_id_conflict", _))
    ));
    assert_eq!(s.request("batch", &registration("b", 1)).unwrap()["seq"], 3);
    let first = s
        .request(
            "changes",
            &json!({"afterSeq":0,"subject":"kernel.registry","limit":1}),
        )
        .unwrap();
    assert_eq!(first["nextSeq"], 2);
    assert_eq!(first["latestSeq"], 3);
    let last = s
        .request("changes", &json!({"afterSeq":first["nextSeq"]}))
        .unwrap();
    assert_eq!(last["events"][0]["mutationId"], "b");
    assert_eq!(last["nextSeq"], 3);
    assert_eq!(
        s.request("changes", &json!({"afterSeq":4})).unwrap()["reason"],
        "cursor_ahead"
    );
}

#[test]
fn competing_writers_share_one_revision_guard() {
    let home = tempdir().unwrap();
    let mut first = Store::open(home.path()).unwrap();
    first.request("tables", &registry()).unwrap();
    let mut second = Store::open(home.path()).unwrap();
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let handles = [("a", &mut first), ("b", &mut second)].map(|(id, s)| {
            let ready = &barrier;
            scope.spawn(move || {
                ready.wait();
                s.request("batch", &registration(id, 0))
            })
        });
        let results = handles.map(|h| h.join().unwrap());
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|r| matches!(r, Err(Error::Refused("stale_revision", _))))
                .count(),
            1
        );
    });
    assert_eq!(
        first.request("changes", &json!({"afterSeq":1})).unwrap()["latestSeq"],
        2
    );
}

#[test]
fn pages_fit_the_daemon_and_resume_without_skipping() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    let initial = s.request("tables", &registry()).unwrap();
    let mut batch = registration("a", 0);
    let mut a = batch["operations"][0]["row"].clone();
    a["indexes_json"] = json!("x".repeat(540_000));
    let mut b = a.clone();
    b["store_id"] = json!("b");
    batch["operations"] = json!([{"op":"insert","table":"stores","rows":[a,b]}]);
    s.request("batch", &batch).unwrap();
    drop(s);
    let mut s = Store::open(home.path()).unwrap();
    let changes = s
        .request(
            "changes",
            &json!({"afterSeq":1,"expectedBootEpoch":initial["bootEpoch"]}),
        )
        .unwrap();
    assert_eq!(changes["reason"], "boot_epoch_mismatch");
    assert_eq!(changes["events"][0]["seq"], 2);
    for offset in 0..2 {
        let out = worker::answer(
            &mut s,
            &request(
                "read",
                json!({"subject":"kernel.registry","table":"stores","orderBy":[{"col":"store_id"}],"offset":offset}),
            ),
        );
        assert!(out.to_string().len() < 1_048_576);
        assert_eq!(out["result"]["rows"][0]["store_id"], ["a", "b"][offset]);
        assert_eq!(out["result"]["truncated"], offset == 0);
    }
}

#[test]
fn a_schema_upgrade_and_a_multi_table_change_are_visible_together_per_commit() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    s.request("tables", &registry()).unwrap();
    s.request("batch", &registration("one", 0)).unwrap();
    let upgrade = json!({"subject":"kernel.registry.schema","mutationId":"v2","expectedRevision":1,
   "tables":[{"name":"stores","columns":[{"name":"label","type":"TEXT","notNull":true,"default":"untitled"}]}]});
    assert_eq!(s.request("tables", &upgrade).unwrap()["savedPosition"], 3);
    let select = json!({"subject":"kernel.registry","table":"stores","columns":["label"]});
    assert_eq!(
        s.request("read", &select).unwrap()["rows"][0]["label"],
        "untitled"
    );
    let grant =
        json!({"caller_plugin":"two","store_id":"one","mode":"read","allowed":1,"updated_at":1});
    let save = json!({"subject":"kernel.registry","mutationId":"grant","expectedRevision":1,"operations":[
      {"op":"upsert","table":"grants","conflictColumns":["caller_plugin","store_id","mode"],"row":grant},
      {"op":"update","table":"stores","set":{"label":"changed"},"filter":[{"col":"store_id","op":"eq","value":"one"}],"expectChanges":{"min":1,"max":1}}
    ]});
    let out = s.request("batch", &save).unwrap();
    assert_eq!(out["operationChanges"], json!([1, 1]));
    assert_eq!(out["seq"], 4);
    assert_eq!(
        s.request("read", &select).unwrap()["rows"],
        json!([{"label":"changed"}])
    );
    let changes = s.request("changes", &json!({"afterSeq":3})).unwrap();
    assert_eq!(changes["events"].as_array().unwrap().len(), 1);
    assert_eq!(changes["currentRevision"], 2);
}

const SLICE: usize = 512 * 1024;
fn pieces(batch: &Value, id: &str) -> Vec<Value> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let bytes = serde_json::to_vec(batch).unwrap();
    bytes
        .chunks(SLICE)
        .enumerate()
        .map(|(i, chunk)| {
            json!({"piece":{
              "id":id,"offset":i*SLICE,"length":bytes.len(),"data":STANDARD.encode(chunk)
            }})
        })
        .collect()
}
fn large_batch() -> Value {
    let mut batch = registration("a", 0);
    batch["expectedSeq"] = json!(1);
    batch["operations"][0]["row"]["indexes_json"] = json!("🌱".repeat(300_000));
    batch
}
#[test]
fn receipt_wins_over_position_but_a_new_write_must_match_the_whole_snapshot() {
    let home = tempdir().unwrap();
    let mut store = Store::open(home.path()).unwrap();
    store.request("tables", &registry()).unwrap();
    let mut a = registration("a", 0);
    a["expectedSeq"] = json!(1);
    assert_eq!(store.request("batch", &a).unwrap()["seq"], 2);
    let mut b = registration("b", 0);
    b["subject"] = json!("other");
    b["expectedSeq"] = json!(1);
    assert!(matches!(
        store.request("batch", &b),
        Err(Error::Refused("stale_position", _))
    ));
    b["expectedSeq"] = json!(2);
    assert_eq!(store.request("batch", &b).unwrap()["seq"], 3);
    for expected in [1, 2, 3] {
        a["expectedSeq"] = json!(expected);
        assert_eq!(store.request("batch", &a).unwrap()["seq"], 2);
    }
    a.as_object_mut().unwrap().remove("expectedSeq");
    assert_eq!(store.request("batch", &a).unwrap()["savedPosition"], 3);
}

#[test]
fn worker_crash_drops_partial_upload_and_restart_cannot_complete_it() {
    use std::io::{BufRead, BufReader};
    let home = tempdir().unwrap();
    let path = home.path();
    run(path, "--plugin-worker", vec![request("tables", registry())]);
    let upload = pieces(&large_batch(), "one");
    let mut child = Command::new(env!("CARGO_BIN_EXE_nexus-lens"))
        .env("NEXUS_HOME", path)
        .arg("--plugin-worker")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(
        child.stdin.as_mut().unwrap(),
        "{}",
        request("batch", upload[0].clone())
    )
    .unwrap();
    let mut response = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut response)
        .unwrap();
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&response).unwrap()["result"],
        json!({"received":SLICE})
    );
    let result = run(
        path,
        "--plugin-worker",
        vec![
            request("batch", upload[1].clone()),
            request("receipt", json!({"mutationId":"a"})),
            request("changes", json!({"afterSeq":1})),
        ],
    );
    assert_eq!(result[0]["kind"], "invalid_params");
    assert_eq!(result[1]["found"], false);
    assert_eq!(result[2]["latestSeq"], 1);
}

#[test]
fn oversized_rows_use_byte_offsets_and_recheck_position_even_after_a_shrink() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let home = tempdir().unwrap();
    let mut store = Store::open(home.path()).unwrap();
    store.request("tables", &registry()).unwrap();
    let batch = large_batch();
    for (index, chunk) in pieces(&batch, "one").iter().enumerate() {
        let out = store.request("batch", chunk).unwrap();
        if index < 2 {
            assert_eq!(out, json!({"received":(index+1)*SLICE}));
        } else {
            assert_eq!(out["savedPosition"], 2)
        }
    }
    let mut read =
        json!({"subject":"kernel.registry","table":"stores","orderBy":[{"col":"store_id"}]});
    assert_eq!(store.request("read", &read).unwrap()["truncated"], false);
    store.request("batch", &registration("b", 1)).unwrap();
    let mut assembled = Vec::new();
    loop {
        let out = store.request("read", &read).unwrap();
        assert_eq!(out["seq"], 3);
        assert_eq!(out["truncated"], true);
        assert_eq!(out["rows"], json!([]));
        assert!(out.to_string().len() < 1024 * 1024);
        assert_eq!(out["piece"]["offset"], assembled.len());
        let bytes = STANDARD
            .decode(out["piece"]["data"].as_str().unwrap())
            .unwrap();
        assert!(!bytes.is_empty() && bytes.len() <= SLICE);
        assembled.extend(bytes);
        if out["piece"]["length"] == assembled.len() {
            break;
        }
        read["piece"] = json!({"seq":3,"offset":assembled.len()});
    }
    let row: Value = serde_json::from_slice(&assembled).unwrap();
    assert_eq!(
        row["indexes_json"],
        batch["operations"][0]["row"]["indexes_json"]
    );
    store
        .request(
            "batch",
            &json!({"mutationId":"shrink","subject":"other","expectedRevision":0,
        "operations":[{"op":"update","table":"stores","filter":[{"col":"store_id","op":"eq","value":"a"}],"set":{"indexes_json":"[]"}}]}),
        )
        .unwrap();
    assert!(matches!(
        store.request("read", &read),
        Err(Error::Refused("stale_position", _))
    ));
}

#[test]
fn interleaved_uploads_are_independent_and_only_final_piece_can_commit() {
    let home = tempdir().unwrap();
    let mut store = Store::open(home.path()).unwrap();
    store.request("tables", &registry()).unwrap();
    let a = pieces(&large_batch(), "first");
    let mut other = large_batch();
    other["subject"] = json!("unrelated");
    other["mutationId"] = json!("b");
    other["operations"][0]["row"]["store_id"] = json!("b");
    let b = pieces(&other, "second");
    for part in [&a[0], &b[0], &a[1], &b[1]] {
        assert!(
            store
                .request("batch", part)
                .unwrap()
                .get("received")
                .is_some()
        );
    }
    assert_eq!(store.request("batch", &a[2]).unwrap()["seq"], 2);
    assert!(matches!(
        store.request("batch", &b[2]),
        Err(Error::Refused("stale_position", _))
    ));
    assert_eq!(
        store
            .request("receipt", &json!({"mutationId":"b"}))
            .unwrap()["found"],
        false
    );
}

#[test]
fn empty_write_filters_leave_rows_and_position_intact() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    s.request("tables", &registry()).unwrap();
    s.request("batch", &registration("a", 0)).unwrap();
    for op in [
        json!({"table":"stores","op":"delete","filter":[]}),
        json!({"table":"stores","op":"update","filter":[],"set":{"state":"gone"}}),
    ] {
        let mut batch = registration("b", 1);
        batch["operations"][0] = op;
        assert!(matches!(
            s.request("batch", &batch),
            Err(Error::Refused("invalid_params", _))
        ));
    }
    let page = s
        .request(
            "read",
            &json!({"subject":"kernel.registry","table":"stores"}),
        )
        .unwrap();
    assert_eq!(page["seq"], 2);
    assert_eq!(page["rows"][0]["state"], "active");
}

fn connection(home: &Path) -> rusqlite::Connection {
    rusqlite::Connection::open(home.join("lens-bridge/lens.db")).unwrap()
}

#[test]
fn oversized_notice_reports_a_gap_and_advances() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    s.request("tables", &registry()).unwrap();
    s.request("batch", &registration("a", 0)).unwrap();
    s.request("batch", &registration("b", 1)).unwrap();
    // Current IDs are bounded. Simulate a larger historic record.
    connection(home.path())
        .execute(
            "UPDATE _commits SET operation=? WHERE seq=2",
            ["a".repeat(1 << 20)],
        )
        .unwrap();
    let page = |s: &mut Store, after| s.request("changes", &json!({"afterSeq":after})).unwrap();
    assert_eq!(page(&mut s, 0)["nextSeq"], 1);
    let gap = page(&mut s, 1);
    assert_eq!(gap["gap"], true);
    assert_eq!(gap["reason"], "event_too_large");
    assert_eq!(gap["nextSeq"], 2);
    assert_eq!(page(&mut s, 2)["events"][0]["seq"], 3);
}

#[test]
fn positions_survive_pruning_and_upgrade() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    s.request("tables", &registry()).unwrap();
    drop(s);
    let db = connection(home.path());
    let sql: String = db
        .query_row(
            "SELECT sql FROM sqlite_schema WHERE name='_commits'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    db.execute_batch(&format!("ALTER TABLE _commits RENAME TO old; {}; INSERT INTO _commits SELECT * FROM old; DROP TABLE old;",sql.replace(" AUTOINCREMENT",""))).unwrap();
    drop(db);
    let mut s = Store::open(home.path()).unwrap();
    assert_eq!(
        s.request("receipt", &json!({"mutationId":registry()["mutationId"]}))
            .unwrap()["receipt"]["seq"],
        1
    );
    assert_eq!(s.request("batch", &registration("a", 0)).unwrap()["seq"], 2);
    connection(home.path())
        .execute("DELETE FROM _commits WHERE seq=2", [])
        .unwrap();
    assert_eq!(s.request("batch", &registration("b", 0)).unwrap()["seq"], 3);
}

#[test]
fn rejects_tables_without_the_writer_marker() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    connection(home.path())
        .execute_batch(
            "CREATE TABLE stray(id INTEGER); CREATE TABLE wrong(id INTEGER,_writer TEXT);",
        )
        .unwrap();
    for table in ["stray", "wrong"] {
        assert!(
            s.request("read", &json!({"subject":"s","table":table}))
                .is_err()
        );
    }
}

#[test]
fn offsets_break_ties_by_insertion_even_with_a_covering_index() {
    let home = tempdir().unwrap();
    let mut s = Store::open(home.path()).unwrap();
    s.request("tables", &registry()).unwrap();
    for (i, id) in ["b", "a", "c"].iter().enumerate() {
        s.request("batch", &registration(id, i as i64)).unwrap();
    }
    connection(home.path())
        .execute_batch("CREATE INDEX by_time ON stores(updated_at,store_id)")
        .unwrap();
    for order in [json!([]), json!([{"col":"updated_at"}])] {
        for (i, id) in ["b", "a", "c"].iter().enumerate() {
            let page=s.request("read",&json!({"subject":"s","table":"stores","columns":["store_id"],"orderBy":order,"limit":1,"offset":i})).unwrap();
            assert_eq!(page["rows"][0]["store_id"], *id);
        }
    }
}

#[test]
fn storage_errors_are_distinct_and_do_not_echo_sqlite_details() {
    use rusqlite::ffi::{SQLITE_BUSY, SQLITE_FULL, SQLITE_IOERR, SQLITE_LOCKED, SQLITE_READONLY};
    for (code, kind) in [
        (SQLITE_FULL, "disk_full"),
        (SQLITE_BUSY, "storage_busy"),
        (SQLITE_LOCKED, "storage_busy"),
        (SQLITE_READONLY, "read_only"),
        (SQLITE_IOERR, "storage_io"),
    ] {
        let e = Error::from(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(code),
            Some("private".into()),
        ));
        assert!(!e.to_string().contains("private"));
        assert!(matches!(e,Error::Refused(k,_) if k==kind));
    }
}

#[cfg(unix)]
#[test]
fn rejects_linked_state_and_sidecars() {
    for name in [
        "lens-bridge",
        "lens-bridge/lens.db",
        "lens-bridge/lens.db-wal",
        "lens-bridge/lens.db-shm",
        "lens-bridge/lens.db-journal",
    ] {
        let home = tempdir().unwrap();
        let path = home.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(home.path().join("absent"), path).unwrap();
        assert!(
            matches!(
                Store::open(home.path()),
                Err(Error::Refused("invalid_params", _))
            ),
            "{name}"
        );
    }
}

#[test]
fn simultaneous_first_open() {
    let home = tempdir().unwrap();
    let gate = std::sync::Barrier::new(8);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                gate.wait();
                Store::open(home.path()).unwrap();
            });
        }
    });
}

#[test]
fn startup_allows_a_writer_longer_than_the_normal_request_timeout() {
    let home = tempdir().unwrap();
    drop(Store::open(home.path()).unwrap());
    let db = connection(home.path());
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    std::thread::scope(|scope| {
        let opening = scope.spawn(|| Store::open(home.path()));
        std::thread::sleep(std::time::Duration::from_millis(1800));
        db.execute_batch("COMMIT").unwrap();
        opening.join().unwrap().unwrap();
    });
}

#[cfg(windows)]
#[test]
fn rejects_state_directory_junction() {
    let home = tempdir().unwrap();
    let target = tempdir().unwrap();
    assert!(
        Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(home.path().join("lens-bridge"))
            .arg(target.path())
            .status()
            .unwrap()
            .success()
    );
    assert!(matches!(
        Store::open(home.path()),
        Err(Error::Refused("invalid_params", _))
    ));
    assert!(!target.path().join("lens.db").exists());
}

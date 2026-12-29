#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::live_stream::LiveBridge;
use nexus_lens::live_wal::{AppendOutcome, LiveWal};
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{BridgeService, EventHub, SocketServer, encode_frame, read_frame};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};
use std::time::Duration;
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
        Err(Error::Refused("unauthorized", "bad secret".into()))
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

fn connect_op(sock: &std::path::Path) -> UnixStream {
    let mut s = UnixStream::connect(sock).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    send(
        &mut s,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_test"}}),
    );
    let ack = read_frame(&mut s).unwrap().unwrap();
    assert_eq!(ack["identity"], "operator", "{ack}");
    s
}

#[test]
fn startup_read_error_preserves_original_file_opens_new_file_and_reports_error() {
    let home = tempdir().unwrap();
    let wal_dir = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&wal_dir).unwrap();

    let key = LiveWal::turn_key("s_unreadable", None, "turn_unreadable_1");
    let orig_path = wal_dir.join(format!("{key}.wal"));
    let orig_line = format!(
        "{}\n",
        serde_json::to_string(&json!({
            "event": "live.piece",
            "bootId": "boot_old",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_unreadable",
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "turn_unreadable_1",
                "pieceSeq": 1,
                "payload": { "text": "must never be truncated" }
            }
        }))
        .unwrap()
    );
    std::fs::write(&orig_path, &orig_line).unwrap();
    // Write-only permissions (0o200): writable by owner, unreadable on File::open.
    std::fs::set_permissions(&orig_path, std::fs::Permissions::from_mode(0o200)).unwrap();

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    // While the startup-unreadable file is still unreadable, subscribe must report read_error explicitly.
    let mut client = connect_op(&server.socket_path);
    send(
        &mut client,
        &json!({"id": 1, "method": "live.subscribe", "params": {}}),
    );
    let resp = read_frame(&mut client).unwrap().unwrap();
    let wal_errors = resp["result"]["walErrors"]
        .as_array()
        .expect("live.subscribe must report walErrors array when a startup read error occurred");
    assert!(
        wal_errors
            .iter()
            .any(|e| e["walKey"] == key && e["reason"] == "read_error"),
        "expected read_error diagnostic for {key}, got: {wal_errors:?}"
    );

    // Appending a new frame for the same turn while unreadable must open a new segment file
    // without mutating or truncating the original file.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_new",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_unreadable",
        "occurredAt": 1001,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_unreadable_1",
            "pieceSeq": 2,
            "payload": { "text": "fresh piece in new segment" }
        }
    }));

    // Restore read permission to verify the original file was NOT truncated or mutated,
    // and verify retry via live.wal.read recovers both pieces and clears walErrors.
    std::fs::set_permissions(&orig_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    let still_orig = std::fs::read_to_string(&orig_path).unwrap();
    assert_eq!(
        still_orig, orig_line,
        "startup read error and new appends must never shorten or mutate the original WAL file"
    );

    let mut read_client = connect_op(&server.socket_path);
    send(
        &mut read_client,
        &json!({"id": 2, "method": "live.wal.read", "params": {"sessionId": "s_unreadable"}}),
    );
    let recovered_resp = read_frame(&mut read_client).unwrap().unwrap();
    let recovered_errors = recovered_resp["result"]["walErrors"]
        .as_array()
        .expect("walErrors array");
    assert!(
        recovered_errors.is_empty(),
        "walErrors must clear once preserved file becomes readable, got: {recovered_errors:?}"
    );
    let recovered_turns = recovered_resp["result"]["turns"]
        .as_array()
        .expect("turns array");
    assert_eq!(recovered_turns.len(), 1);
    let texts: Vec<&str> = recovered_turns[0]["frames"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["data"]["payload"]["text"].as_str())
        .collect();
    assert_eq!(
        texts,
        vec!["must never be truncated", "fresh piece in new segment"]
    );
    let replay_after = live.wal.read_all_open(&HashMap::new());
    let turn = replay_after
        .iter()
        .find(|t| t.wal_key == key)
        .expect("new segment must be readable in open WAL replay");
    assert!(
        turn.frames
            .iter()
            .any(|f| f["data"]["payload"]["text"] == "fresh piece in new segment"),
        "expected newly appended piece in replay, got: {:?}",
        turn.frames
    );

    drop(client);
    server.shutdown();
}

#[test]
fn malformed_complete_line_loses_only_itself_and_recovers_later_good_lines() {
    let home = tempdir().unwrap();
    let wal_dir = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&wal_dir).unwrap();

    let key = LiveWal::turn_key("s_badline", None, "turn_badline_1");
    let path = wal_dir.join(format!("{key}.wal"));
    let good_1 = serde_json::to_string(&json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_badline",
        "occurredAt": 1000,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_badline_1",
            "pieceSeq": 1,
            "payload": { "text": "piece one" }
        }
    }))
    .unwrap();
    let good_2 = serde_json::to_string(&json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 3,
        "agentId": "a_1",
        "sessionId": "s_badline",
        "occurredAt": 1002,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_badline_1",
            "pieceSeq": 3,
            "payload": { "text": "piece three" }
        }
    }))
    .unwrap();
    let raw_content = format!("{good_1}\n{{not valid json at all\n{good_2}\n");
    std::fs::write(&path, &raw_content).unwrap();

    let wal = LiveWal::open(home.path());
    // Original file must not be shortened on startup.
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        raw_content,
        "malformed line must never trigger in-place truncation of the WAL file"
    );

    let turns = wal.read_all_open(&HashMap::new());
    assert_eq!(turns.len(), 1);
    let texts: Vec<&str> = turns[0]
        .frames
        .iter()
        .filter_map(|f| f["data"]["payload"]["text"].as_str())
        .collect();
    assert_eq!(
        texts,
        vec!["piece one", "piece three"],
        "a single bad line must lose only itself and still replay later good lines"
    );
}

#[test]
fn consumed_wals_open_zero_fds_and_many_unconfirmed_wals_stay_bounded() {
    let home = tempdir().unwrap();
    let wal = LiveWal::open(home.path());

    let mut consumed_offsets = HashMap::new();
    for i in 0..80 {
        let sid = format!("s_bulk_{i}");
        let tid = format!("turn_bulk_{i}");
        let (key, off) = wal
            .append(
                &sid,
                Some(&format!("helper_{i}")),
                &tid,
                &json!({
                    "event": "live.piece",
                    "bootId": "boot_1",
                    "liveSeq": (i + 1) as u64,
                    "agentId": "a_1",
                    "sessionId": sid,
                    "helperId": format!("helper_{i}"),
                    "occurredAt": 1000 + i as i64,
                    "data": {
                        "pieceKind": "text",
                        "turnId": tid,
                        "pieceSeq": 1,
                        "payload": { "text": format!("child {i}") }
                    }
                }),
            )
            .unwrap();
        consumed_offsets.insert(key, off);
    }

    {
        let pinned = wal.pin_open_files(&consumed_offsets);
        assert_eq!(
            LiveWal::pinned_fd_count(&pinned),
            0,
            "fully consumed WALs must open zero file descriptors during pin_open_files"
        );
        let turns = LiveWal::read_pinned_files(pinned);
        assert_eq!(turns.len(), 80);
    }

    // Even with 80 unconsumed WALs, simultaneous open FDs during pin_open_files must stay bounded
    // and every single turn must still be returned.
    {
        let pinned = wal.pin_open_files(&HashMap::new());
        let open_fds = LiveWal::pinned_fd_count(&pinned);
        assert!(
            open_fds <= 32,
            "simultaneous open FDs during pin_open_files must stay bounded <= 32 (opened {open_fds})"
        );
        let turns = LiveWal::read_pinned_files(pinned);
        assert_eq!(turns.len(), 80, "all 80 unconfirmed turns must be returned");
    }
}

#[test]
fn contradictory_complete_receipt_with_recorded_less_than_expected_never_unlinks_wal() {
    let home = tempdir().unwrap();
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));

    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_contra",
        "occurredAt": 1000,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_contra_1",
            "pieceSeq": 1,
            "payload": { "text": "part 1" }
        }
    }));

    // Contradictory receipt: complete=true, missingPieces=[], but expectedPieces=3 > recordedPieces=2.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_contra",
        "turnId": "turn_contra_1",
        "complete": true,
        "expectedPieces": 3,
        "recordedPieces": 2,
        "missingPieces": [],
        "occurredAt": 1005
    }));

    assert!(
        !live.wal.is_recorded("s_contra", None, "turn_contra_1"),
        "contradictory receipt (expected=3, recorded=2) must NOT tombstone the turn"
    );
    assert_eq!(
        live.wal.read_all_open(&HashMap::new()).len(),
        1,
        "contradictory receipt must leave WAL intact on disk"
    );
}

#[test]
fn dedups_wal_frames_by_turn_id_and_piece_seq_across_different_envelopes() {
    let home = tempdir().unwrap();
    let wal = LiveWal::open(home.path());

    let first = wal
        .append_turn_frame(
            "s_dedup",
            None,
            Some("a_1"),
            "turn_dedup_1",
            Some("boot_a"),
            &json!({
                "event": "live.piece",
                "bootId": "boot_a",
                "liveSeq": 10,
                "agentId": "a_1",
                "sessionId": "s_dedup",
                "data": {
                    "pieceKind": "text",
                    "turnId": "turn_dedup_1",
                    "pieceSeq": 1,
                    "payload": { "text": "hello" }
                }
            }),
        )
        .unwrap();
    assert!(matches!(first, AppendOutcome::Appended { .. }));

    // Same (turnId, pieceSeq) arriving under a different bootId and liveSeq must deduplicate.
    let second = wal
        .append_turn_frame(
            "s_dedup",
            None,
            Some("a_1"),
            "turn_dedup_1",
            Some("boot_b"),
            &json!({
                "event": "live.piece",
                "bootId": "boot_b",
                "liveSeq": 99,
                "agentId": "a_1",
                "sessionId": "s_dedup",
                "data": {
                    "pieceKind": "text",
                    "turnId": "turn_dedup_1",
                    "pieceSeq": 1,
                    "payload": { "text": "hello" }
                }
            }),
        )
        .unwrap();
    assert_eq!(
        second,
        AppendOutcome::Duplicate,
        "same (turnId, pieceSeq) across different envelopes must deduplicate"
    );

    let turns = wal.read_all_open(&HashMap::new());
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0].frames.len(), 1);
}

#[test]
fn untagged_text_preview_clear_passes_through_without_wal() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut client = connect_op(&server.socket_path);
    send(
        &mut client,
        &json!({"id": 1, "method": "live.subscribe", "params": {}}),
    );
    let _sub = read_frame(&mut client).unwrap().unwrap();

    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 5,
        "agentId": "a_1",
        "sessionId": "s_preview",
        "occurredAt": 1005,
        "data": {
            "pieceKind": "text_preview_clear",
            "payload": {}
        }
    }));

    let ev = read_frame(&mut client)
        .unwrap()
        .expect("untagged text_preview_clear must pass through to live subscribers");
    assert_eq!(ev["event"], "live.piece");
    assert_eq!(ev["data"]["data"]["pieceKind"], "text_preview_clear");
    assert!(
        live.wal.read_all_open(&HashMap::new()).is_empty(),
        "text_preview_clear must not create a WAL file"
    );

    drop(client);
    server.shutdown();
}

#[test]
fn live_wal_read_returns_only_requested_session_turns_from_byte_zero() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));

    for (sid, tid, text) in [
        ("s_alpha", "turn_a1", "alpha one"),
        ("s_alpha", "turn_a2", "alpha two"),
        ("s_beta", "turn_b1", "beta only"),
    ] {
        live.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": sid,
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": tid,
                "pieceSeq": 1,
                "payload": { "text": text }
            }
        }));
    }

    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    assert!(
        svc.capabilities().contains(&"live_wal_read"),
        "capabilities must advertise live_wal_read"
    );
    let server = SocketServer::start(home.path(), svc).unwrap();
    let mut client = connect_op(&server.socket_path);

    send(
        &mut client,
        &json!({"id": 7, "method": "live.wal.read", "params": {"sessionId": "s_alpha"}}),
    );
    let resp = read_frame(&mut client).unwrap().unwrap();
    assert!(
        resp["error"].is_null(),
        "live.wal.read must succeed, got: {resp}"
    );
    let turns = resp["result"]["turns"]
        .as_array()
        .expect("result.turns array");
    assert_eq!(turns.len(), 2, "must return only s_alpha's 2 open turns");
    let keys: Vec<&str> = turns
        .iter()
        .map(|t| t["walKey"].as_str().unwrap())
        .collect();
    let mut sorted_keys = keys.clone();
    sorted_keys.sort();
    assert_eq!(keys, sorted_keys, "turns must be sorted by walKey");
    let mut texts: Vec<&str> = turns
        .iter()
        .flat_map(|t| t["frames"].as_array().unwrap().iter())
        .filter_map(|f| f["data"]["payload"]["text"].as_str())
        .collect();
    texts.sort();
    assert_eq!(texts, vec!["alpha one", "alpha two"]);
    for t in turns {
        assert!(t["walKey"].as_str().is_some_and(|s| !s.is_empty()));
        assert!(t["nextOffset"].as_u64().unwrap_or(0) > 0);
    }

    drop(client);
    server.shutdown();
}

#[test]
fn unreadable_startup_wal_is_retried_and_recovered_on_subscribe_and_wal_read() {
    let home = tempdir().unwrap();
    let wal_dir = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&wal_dir).unwrap();

    let key = LiveWal::turn_key("s_retry", None, "turn_retry_1");
    let orig_path = wal_dir.join(format!("{key}.wal"));
    let orig_line = format!(
        "{}\n",
        serde_json::to_string(&json!({
            "event": "live.piece",
            "bootId": "boot_old",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_retry",
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "turn_retry_1",
                "pieceSeq": 1,
                "payload": { "text": "recovered prefix piece" }
            }
        }))
        .unwrap()
    );
    std::fs::write(&orig_path, &orig_line).unwrap();
    std::fs::set_permissions(&orig_path, std::fs::Permissions::from_mode(0o200)).unwrap();

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();
    let mut client = connect_op(&server.socket_path);

    // 1. While still unreadable, live.wal.read MUST report walErrors (reason=read_error).
    send(
        &mut client,
        &json!({"id": 10, "method": "live.wal.read", "params": {"sessionId": "s_retry"}}),
    );
    let read_while_unreadable = read_frame(&mut client).unwrap().unwrap();
    let errs1 = read_while_unreadable["result"]["walErrors"]
        .as_array()
        .expect("walErrors array");
    assert!(
        errs1
            .iter()
            .any(|e| e["walKey"] == key && e["reason"] == "read_error"),
        "live.wal.read must surface unreadable startup file while unreadable, got: {errs1:?}"
    );

    // 2. Append piece 2 while segment 0 is still unreadable -> writes into segment 1.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_new",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_retry",
        "occurredAt": 1001,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_retry_1",
            "pieceSeq": 2,
            "payload": { "text": "fresh suffix piece" }
        }
    }));

    // Capture the offset reported before segment 0 becomes readable.
    send(
        &mut client,
        &json!({"id": 11, "method": "live.subscribe", "params": {}}),
    );
    let sub_before = read_frame(&mut client).unwrap().unwrap();
    let pre_recovery_offset = sub_before["result"]["replay"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["walKey"] == key)
        .and_then(|t| t["nextOffset"].as_u64())
        .expect("segment 1 nextOffset");
    assert!(
        sub_before["result"]["walErrors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["walKey"] == key && e["reason"] == "read_error"),
        "subscribe must keep reporting read_error while file is still unreadable"
    );

    // 3. Make original segment 0 readable again -> live.wal.read retries, recovers BOTH pieces
    //    in order, and clears walErrors!
    std::fs::set_permissions(&orig_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    send(
        &mut client,
        &json!({"id": 12, "method": "live.wal.read", "params": {"sessionId": "s_retry"}}),
    );
    let read_recovered = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(
        read_recovered["result"]["walErrors"].as_array().unwrap().len(),
        0,
        "walErrors must clear once unreadable file recovers: {read_recovered}"
    );
    let turns = read_recovered["result"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    let texts: Vec<&str> = turns[0]["frames"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["data"]["payload"]["text"].as_str())
        .collect();
    assert_eq!(
        texts,
        vec!["recovered prefix piece", "fresh suffix piece"],
        "retried segment 0 must recover ahead of segment 1"
    );

    // 4. Re-subscribing with the old pre-recovery fromOffset must still deliver the recovered
    //    turn cleanly (no stale offset slicing into the middle of segment 0) with walErrors=[].
    send(
        &mut client,
        &json!({
            "id": 13,
            "method": "live.subscribe",
            "params": { "fromOffsets": { &key: pre_recovery_offset } }
        }),
    );
    let sub_after = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(
        sub_after["result"]["walErrors"].as_array().unwrap().len(),
        0,
        "subscribe walErrors must be empty after recovery"
    );
    let replay_texts: Vec<&str> = sub_after["result"]["replay"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["walKey"] == key)
        .unwrap()["frames"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|f| f["data"]["payload"]["text"].as_str())
        .collect();
    assert!(
        replay_texts.contains(&"recovered prefix piece"),
        "subscribe after prefix segment recovery must include recovered prefix piece, got: {replay_texts:?}"
    );

    drop(client);
    server.shutdown();
}

#[test]
fn unreadable_wal_directory_at_startup_reports_dir_read_error_and_recovers_on_retry() {
    let home = tempdir().unwrap();
    let wal_dir = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&wal_dir).unwrap();

    let key = LiveWal::turn_key("s_dir_err", None, "turn_dir_1");
    let orig_path = wal_dir.join(format!("{key}.wal"));
    let line = format!(
        "{}\n",
        serde_json::to_string(&json!({
            "event": "live.piece",
            "bootId": "boot_dir",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_dir_err",
            "occurredAt": 5000,
            "data": {
                "pieceKind": "text",
                "turnId": "turn_dir_1",
                "pieceSeq": 1,
                "payload": { "text": "hidden behind unreadable dir" }
            }
        }))
        .unwrap()
    );
    std::fs::write(&orig_path, &line).unwrap();
    struct RestoreDirMode(std::path::PathBuf);
    impl Drop for RestoreDirMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
        }
    }
    let _restore_dir_mode = RestoreDirMode(wal_dir.clone());
    // Make the WAL directory itself unreadable at startup (0o000).
    std::fs::set_permissions(&wal_dir, std::fs::Permissions::from_mode(0o000)).unwrap();

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();
    let mut client = connect_op(&server.socket_path);

    // While directory is unreadable, live.wal.read must report dir_read_error explicitly.
    send(
        &mut client,
        &json!({"id": 21, "method": "live.wal.read", "params": {"sessionId": "s_dir_err"}}),
    );
    let resp_err = read_frame(&mut client).unwrap().unwrap();
    let wal_errors = resp_err["result"]["walErrors"]
        .as_array()
        .expect("walErrors array");
    assert!(
        wal_errors.iter().any(|e| e["reason"] == "dir_read_error"),
        "unreadable WAL directory must surface dir_read_error, got: {wal_errors:?}"
    );

    // Restore directory permissions -> retry recovers the WAL turn and clears walErrors.
    std::fs::set_permissions(&wal_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    send(
        &mut client,
        &json!({"id": 22, "method": "live.wal.read", "params": {"sessionId": "s_dir_err"}}),
    );
    let resp_ok = read_frame(&mut client).unwrap().unwrap();
    assert!(
        resp_ok["result"]["walErrors"].as_array().unwrap().is_empty(),
        "walErrors must clear once WAL directory becomes readable: {resp_ok}"
    );
    let turns = resp_ok["result"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(
        turns[0]["frames"][0]["data"]["payload"]["text"].as_str(),
        Some("hidden behind unreadable dir")
    );

    drop(client);
    server.shutdown();
}

#[test]
fn deferred_fd_replay_past_cap_survives_confirmed_unlink_after_cutoff() {
    let home = tempdir().unwrap();
    let wal = LiveWal::open(home.path());

    // Open 40 unconfirmed turns (> 32 MAX_PINNED_FDS) so turns #33..#40 use deferred opens.
    let mut turn_ids = Vec::new();
    for i in 0..40_usize {
        let tid = format!("turn_def_{i:02}");
        wal.append(
            "s_deferred",
            Some(&format!("helper_{i:02}")),
            &tid,
            &json!({
                "event": "live.piece",
                "bootId": "boot_def",
                "liveSeq": i + 1,
                "agentId": "a_1",
                "sessionId": "s_deferred",
                "helperId": format!("helper_{i:02}"),
                "occurredAt": 6000 + i as i64,
                "data": {
                    "pieceKind": "text",
                    "turnId": tid,
                    "pieceSeq": 1,
                    "payload": { "text": format!("payload-{i:02}") }
                }
            }),
        )
        .expect("append deferred wal");
        turn_ids.push((format!("helper_{i:02}"), tid));
    }

    // Pin all 40 open WALs at subscribe cutoff (at most 32 open FDs; remaining 8 are deferred).
    let pinned = wal.pin_open_files(&std::collections::HashMap::new());
    assert_eq!(pinned.len(), 40);
    assert!(LiveWal::pinned_fd_count(&pinned) <= 32);

    // Simulate confirmed turn_recorded unlinking ALL 40 turns right after cutoff, BEFORE
    // read_pinned_files_with_errors runs on deferred files #33..#40!
    for (hid, tid) in &turn_ids {
        wal.complete_and_unlink("s_deferred", Some(hid.as_str()), tid)
            .expect("complete_and_unlink");
    }

    // All 40 turns (including deferred #33..#40) must still replay cleanly with zero errors.
    let (replayed, errors) = LiveWal::read_pinned_files_with_errors(pinned);
    assert!(
        errors.is_empty(),
        "deferred replay must not error on post-cutoff unlink: {errors:?}"
    );
    assert_eq!(
        replayed.len(),
        40,
        "all 40 turns including deferred #33..#40 must replay after post-cutoff unlink"
    );
    let non_empty = replayed.iter().filter(|t| t.frames.len() == 1).count();
    assert_eq!(
        non_empty, 40,
        "no deferred turn may lose its frame after post-cutoff confirmed unlink"
    );

    // Once replay finishes and drops the pinned handles/guard, deferred unlinks must complete.
    let remaining_wal_files = std::fs::read_dir(wal.dir())
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".wal"))
        .count();
    assert_eq!(
        remaining_wal_files, 0,
        "deferred unlinks must remove all completed .wal files once replay completes"
    );
}

#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::live_stream::{LiveBridge, TurnSavedProof, TurnSavedVerifier};
use nexus_lens::live_wal::WalTurnIdentity;
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};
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
fn rejects_new_anonymous_turn_pieces_while_preserving_legacy_wal_on_disk() {
    let home = tempdir().unwrap();
    let wal_dir = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&wal_dir).unwrap();

    // Plant a pre-upgrade legacy anonymous WAL file on disk before opening LiveBridge.
    let legacy_key = "legacyanon00000000000001";
    let legacy_line = json!({
        "event": "live.piece",
        "bootId": "boot_legacy",
        "liveSeq": 1,
        "agentId": "a_legacy",
        "sessionId": "s_legacy",
        "occurredAt": 500,
        "data": {
            "pieceKind": "text",
            "turnId": null,
            "payload": { "text": "pre-upgrade unsaved text" }
        }
    });
    std::fs::write(
        wal_dir.join(format!("{legacy_key}.wal")),
        format!("{}\n", serde_json::to_string(&legacy_line).unwrap()),
    )
    .unwrap();

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Subscribe: legacy WAL on disk must remain readable in replay.
    let mut client = connect_op(&server.socket_path);
    send(
        &mut client,
        &json!({"id": 1, "method": "live.subscribe", "params": {}}),
    );
    let resp = read_frame(&mut client).unwrap().unwrap();
    let replay = resp["result"]["replay"].as_array().unwrap();
    assert_eq!(replay.len(), 1, "legacy WAL on disk must stay readable");
    assert_eq!(replay[0]["walKey"], legacy_key);
    assert_eq!(
        replay[0]["frames"][0]["data"]["payload"]["text"],
        "pre-upgrade unsaved text"
    );

    // New turn piece missing turnId must NOT create a new WAL file.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_new",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_1",
        "step": 10,
        "occurredAt": 1000,
        "data": {
            "pieceKind": "text",
            "turnId": null,
            "payload": { "text": "anonymous piece" }
        }
    }));
    let open = live.wal.read_all_open(&HashMap::new());
    assert_eq!(
        open.len(),
        1,
        "new anonymous turn piece must never create a new WAL file"
    );
    assert_eq!(open[0].wal_key, legacy_key);

    // Non-turn events (text_preview + non-error delivery_status) have no turnId/pieceSeq,
    // bypass WAL, and pass through to live subscribers once.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_new",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_1",
        "occurredAt": 1001,
        "data": {
            "pieceKind": "text_preview",
            "payload": { "text": "typing..." }
        }
    }));
    let preview_event = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(preview_event["event"], "live.piece");
    assert_eq!(preview_event["data"]["data"]["pieceKind"], "text_preview");
    assert_eq!(live.wal.read_all_open(&HashMap::new()).len(), 1);

    drop(client);
    server.shutdown();
}

#[test]
fn incomplete_dropped_or_anonymous_turn_recorded_never_deletes_wal() {
    let home = tempdir().unwrap();
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));

    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "step": 1,
        "occurredAt": 1000,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_keep_1",
            "pieceSeq": 1,
            "payload": { "text": "keep me safe" }
        }
    }));
    let open0 = live.wal.read_all_open(&HashMap::new());
    assert_eq!(open0.len(), 1);
    let wal_key = open0[0].wal_key.clone();

    // 1. Receipt with complete: false MUST NOT delete the WAL.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "turnId": "turn_keep_1",
        "complete": false,
        "expectedPieces": 3,
        "recordedPieces": 2,
        "missingPieces": [2],
        "dropped": false,
        "occurredAt": 1100
    }));
    assert!(
        live.wal.dir().join(format!("{wal_key}.wal")).exists(),
        "complete:false receipt must never delete WAL"
    );

    // 2. Receipt with dropped: true MUST NOT delete the WAL.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 3,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "turnId": "turn_keep_1",
        "complete": true,
        "dropped": true,
        "occurredAt": 1150
    }));
    assert!(
        live.wal.dir().join(format!("{wal_key}.wal")).exists(),
        "dropped:true receipt must never delete WAL"
    );

    // 3. Anonymous receipt (no turnId) on same session/boot MUST NOT delete by slot.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 4,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "complete": true,
        "dropped": false,
        "occurredAt": 1200
    }));
    assert!(
        live.wal.dir().join(format!("{wal_key}.wal")).exists(),
        "receipt without turnId must never delete WAL by slot"
    );

    // 4. Receipt with non-empty missingPieces MUST NOT delete the WAL even if complete:true.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 5,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "turnId": "turn_keep_1",
        "complete": true,
        "dropped": false,
        "missingPieces": [2],
        "occurredAt": 1225
    }));
    assert!(
        live.wal.dir().join(format!("{wal_key}.wal")).exists(),
        "receipt with non-empty missingPieces must never delete WAL"
    );

    // 5. Receipt for a different turnId in the same slot MUST NOT delete this WAL.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 6,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "turnId": "turn_other_2",
        "complete": true,
        "dropped": false,
        "occurredAt": 1250
    }));
    assert!(
        live.wal.dir().join(format!("{wal_key}.wal")).exists(),
        "receipt for different turnId must never delete this WAL"
    );

    // 6. Exact matching turnId + complete: true + dropped: false + missingPieces: [] deletes the WAL.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 7,
        "agentId": "a_1",
        "sessionId": "s_keep",
        "turnId": "turn_keep_1",
        "complete": true,
        "expectedPieces": 2,
        "recordedPieces": 2,
        "missingPieces": [],
        "dropped": false,
        "occurredAt": 1300
    }));
    assert!(
        !live.wal.dir().join(format!("{wal_key}.wal")).exists(),
        "exact turnId + complete:true receipt must delete WAL"
    );
}

#[test]
fn completion_tombstone_survives_bridge_restart_and_blocks_late_frame() {
    let home = tempdir().unwrap();

    let hub1 = EventHub::new();
    let bridge1 = LiveBridge::new(home.path(), hub1);
    bridge1.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_tomb",
        "occurredAt": 1000,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_tomb_1",
            "pieceSeq": 1,
            "payload": { "text": "done" }
        }
    }));
    let wal_key = bridge1.wal.read_all_open(&HashMap::new())[0].wal_key.clone();
    bridge1.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot_1",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_tomb",
        "turnId": "turn_tomb_1",
        "complete": true,
        "dropped": false,
        "occurredAt": 1100
    }));
    assert!(!bridge1.wal.dir().join(format!("{wal_key}.wal")).exists());
    drop(bridge1);

    // Restart bridge on the same home and feed a late frame for the already-completed turn.
    let hub2 = EventHub::new();
    let bridge2 = LiveBridge::new(home.path(), hub2);
    bridge2.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_1",
        "liveSeq": 3,
        "agentId": "a_1",
        "sessionId": "s_tomb",
        "occurredAt": 1200,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_tomb_1",
            "pieceSeq": 2,
            "payload": { "text": "late frame after restart" }
        }
    }));
    assert!(
        !bridge2.wal.dir().join(format!("{wal_key}.wal")).exists(),
        "persisted completion tombstone must block late frames from recreating WAL after restart"
    );
    assert!(bridge2.wal.read_all_open(&HashMap::new()).is_empty());
}

#[test]
fn slow_turn_saved_verifier_never_stalls_live_stream_ingest() {
    struct SlowVerifier;
    impl TurnSavedVerifier for SlowVerifier {
        fn check_turn_saved(&self, _identity: &WalTurnIdentity) -> Option<TurnSavedProof> {
            std::thread::sleep(Duration::from_millis(400));
            None
        }
    }

    let home = tempdir().unwrap();
    let hub1 = EventHub::new();
    let bridge1 = LiveBridge::new(home.path(), hub1);
    for i in 1..=3u64 {
        bridge1.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": i,
            "agentId": "a_slow",
            "sessionId": format!("s_slow_{i}"),
            "occurredAt": 1000 + i as i64,
            "data": {
                "pieceKind": "text",
                "turnId": format!("turn_slow_{i}"),
                "pieceSeq": 1,
                "payload": { "text": "stale turn" }
            }
        }));
    }
    drop(bridge1);

    let hub2 = EventHub::new();
    let bridge2 = LiveBridge::new(home.path(), hub2);
    bridge2.set_turn_saved_verifier(Arc::new(SlowVerifier));

    let started = Instant::now();
    bridge2.ingest_core_frame(json!({
        "event": "live.snapshot",
        "bootId": "boot_2",
        "liveSeq": 1,
        "occurredAt": 5000,
        "data": {
            "agents": [],
            "openTurns": [],
            "recordedTurns": [],
            "queues": []
        }
    }));
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(200),
        "live.snapshot ingest must offload session.turn_saved checks off the reader thread (took {elapsed:?})"
    );
}

#[test]
fn wal_write_failure_surfaces_live_wal_error_to_subscriber() {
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

    // Make WAL dir read-only so creating a new WAL file fails.
    let wal_dir = live.wal.dir().to_path_buf();
    std::fs::set_permissions(&wal_dir, std::fs::Permissions::from_mode(0o500)).unwrap();

    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_err",
        "liveSeq": 1,
        "agentId": "a_err",
        "sessionId": "s_err",
        "occurredAt": 1000,
        "data": {
            "pieceKind": "text",
            "turnId": "turn_err_1",
            "pieceSeq": 1,
            "payload": { "text": "cannot persist" }
        }
    }));

    // Restore permissions immediately so tempdir cleanup always succeeds.
    let _ = std::fs::set_permissions(&wal_dir, std::fs::Permissions::from_mode(0o700));

    let mut events = Vec::new();
    client.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
    while let Ok(Some(ev)) = read_frame(&mut client) {
        events.push(ev);
        if events.len() >= 2 {
            break;
        }
    }

    assert!(
        events.iter().any(|e| e["event"] == "live.wal_error"
            && e["data"]["data"]["turnId"] == "turn_err_1"
            && matches!(
                e["data"]["data"]["reason"].as_str(),
                Some("disk_full" | "io_error")
            )),
        "WAL write failure must emit explicit live.wal_error to subscribers; got: {events:?}"
    );
    assert!(
        events.iter().any(|e| e["event"] == "live.piece"
            && e["data"]["data"]["turnId"] == "turn_err_1"),
        "live piece must still stream when WAL fails"
    );

    drop(client);
    server.shutdown();
}

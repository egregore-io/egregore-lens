#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::live_stream::LiveBridge;
use nexus_lens::live_wal::{AppendOutcome, LiveWal};
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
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
fn dedups_frames_by_turn_id_and_piece_seq_across_different_envelopes() {
    let home = tempdir().unwrap();
    let wal = LiveWal::open(home.path());
    let f1 = json!({"sessionId": "s_1", "bootId": "boot_1", "liveSeq": 1, "data": {"turnId": "t_1", "pieceSeq": 1, "payload": {"text": "one"}}});
    let f1_dup = json!({"sessionId": "s_1", "bootId": "boot_2", "liveSeq": 9, "data": {"turnId": "t_1", "pieceSeq": 1, "payload": {"text": "one-dup"}}});
    assert!(matches!(
        wal.append_turn_frame("s_1", None, None, "t_1", Some("boot_1"), &f1),
        Ok(AppendOutcome::Appended { .. })
    ));
    assert_eq!(
        wal.append_turn_frame("s_1", None, None, "t_1", Some("boot_2"), &f1_dup),
        Ok(AppendOutcome::Duplicate)
    );
    let open = wal.read_all_open(&HashMap::new());
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].frames.len(), 1);
    assert_eq!(open[0].frames[0]["data"]["payload"]["text"], "one");
}

#[test]
fn live_wal_read_returns_only_requested_session_turns_from_memory() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    assert!(svc.capabilities().contains(&"live_wal_read"));
    let server = SocketServer::start(home.path(), svc).unwrap();

    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "b1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_alpha",
        "data": {"pieceKind": "text", "turnId": "t_alpha", "pieceSeq": 1, "payload": {"text": "alpha"}}
    }));
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "b1",
        "liveSeq": 2,
        "agentId": "a_2",
        "sessionId": "s_beta",
        "data": {"pieceKind": "text", "turnId": "t_beta", "pieceSeq": 1, "payload": {"text": "beta"}}
    }));

    let mut client = connect_op(&server.socket_path);
    send(
        &mut client,
        &json!({"id": 7, "method": "live.wal.read", "params": {"sessionId": "s_alpha"}}),
    );
    let resp = read_frame(&mut client).unwrap().unwrap();
    let turns = resp["result"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["turnId"], "t_alpha");
    assert_eq!(resp["result"]["walErrors"], json!([]));
    assert!(!home.path().join("lens-bridge").join("live-wal").exists());

    drop(client);
    server.shutdown();
}

#[test]
fn contradictory_complete_receipt_keeps_open_buffer_in_memory() {
    let home = tempdir().unwrap();
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "b1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_c",
        "data": {"pieceKind": "text", "turnId": "t_c", "pieceSeq": 1, "payload": {"text": "keep"}}
    }));
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "b1",
        "liveSeq": 2,
        "sessionId": "s_c",
        "turnId": "t_c",
        "complete": true,
        "expectedPieces": 3,
        "recordedPieces": 2,
        "dropped": false
    }));
    assert_eq!(live.wal.read_all_open(&HashMap::new()).len(), 1);
}

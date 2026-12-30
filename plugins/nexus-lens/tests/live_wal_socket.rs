#![cfg(unix)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use nexus_lens::database::Store;
use nexus_lens::live_stream::LiveBridge;
use nexus_lens::live_wal::MAX_TURN_BYTES;
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{BridgeService, EventHub, SocketServer, encode_frame, read_frame};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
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
fn subscribe_sends_running_turn_whole_and_wal_read_returns_empty() {
    let home = tempdir().unwrap();
    let legacy = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&legacy).unwrap();
    std::fs::write(legacy.join("old.wal"), "leftover\n").unwrap();

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    assert!(!legacy.exists(), "legacy live-wal dir must be deleted on open");
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_1",
        "occurredAt": 1000,
        "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "part-1 "}}
    }));
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_1",
        "occurredAt": 1001,
        "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "part-2"}}
    }));

    let mut client = connect_op(&server.socket_path);
    send(
        &mut client,
        &json!({"id": 1, "method": "live.subscribe", "params": {"fromOffsets": {"stale": 999}}}),
    );
    let resp = read_frame(&mut client).unwrap().unwrap();
    let replay = resp["result"]["replay"].as_array().unwrap();
    assert_eq!(replay.len(), 1);
    assert_eq!(replay[0]["frames"].as_array().unwrap().len(), 1);
    assert_eq!(replay[0]["frames"][0]["data"]["payload"]["text"], "part-1 part-2");
    assert_eq!(resp["result"]["walErrors"].as_array().unwrap().len(), 0);

    // live.wal.read answers empty cleanly so older Lens versions stop asking.
    let mut reader = connect_op(&server.socket_path);
    send(
        &mut reader,
        &json!({"id": 2, "method": "live.wal.read", "params": {"sessionId": "s_1"}}),
    );
    let wal_resp = read_frame(&mut reader).unwrap().unwrap();
    assert_eq!(wal_resp["result"]["turns"].as_array().unwrap().len(), 0);
    assert_eq!(wal_resp["result"]["walErrors"].as_array().unwrap().len(), 0);

    // Complete receipt clears the running turn immediately.
    live.ingest_core_frame(json!({
        "event": "live.turn_recorded",
        "bootId": "boot-1",
        "liveSeq": 3,
        "agentId": "a_1",
        "sessionId": "s_1",
        "occurredAt": 1002,
        "data": {"turnId": "t_1", "complete": true, "dropped": false}
    }));

    let mut client2 = connect_op(&server.socket_path);
    send(
        &mut client2,
        &json!({"id": 3, "method": "live.subscribe", "params": {}}),
    );
    let resp2 = read_frame(&mut client2).unwrap().unwrap();
    assert_eq!(resp2["result"]["replay"].as_array().unwrap().len(), 0);
    assert!(!legacy.exists(), "no live-wal files may ever be created");
}

#[test]
fn oversized_turn_over_socket_marks_truncated_flag() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    let chunk = "x".repeat(512 * 1024);
    for seq in 1..=3_u64 {
        live.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot-1",
            "liveSeq": seq,
            "agentId": "a_big",
            "sessionId": "s_big",
            "occurredAt": 2000 + seq as i64,
            "data": {"pieceKind": "text", "turnId": "t_big", "payload": {"text": chunk}}
        }));
    }

    let mut client = connect_op(&server.socket_path);
    send(
        &mut client,
        &json!({"id": 1, "method": "live.subscribe", "params": {}}),
    );
    let mut raw = Vec::new();
    let resp = loop {
        let frame = read_frame(&mut client).unwrap().unwrap();
        if let Some(piece) = frame.get("piece").and_then(Value::as_object) {
            let chunk = STANDARD
                .decode(piece["data"].as_str().unwrap())
                .unwrap();
            raw.extend_from_slice(&chunk);
            if !piece["more"].as_bool().unwrap_or(false) {
                break serde_json::from_slice::<Value>(&raw).unwrap();
            }
        } else {
            break frame;
        }
    };
    let replay = resp["result"]["replay"].as_array().unwrap();
    assert_eq!(replay.len(), 1);
    assert_eq!(replay[0]["truncated"], true);
    let text = replay[0]["frames"][0]["data"]["payload"]["text"].as_str().unwrap();
    assert!(text.len() <= MAX_TURN_BYTES);
}

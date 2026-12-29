#![cfg(unix)]

use base64::{Engine, engine::general_purpose::STANDARD};
use nexus_lens::database::Store;
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, CLIENT_QUEUE_CAP, EventHub, MAX_PIECE_BYTES, SocketServer, encode_frame,
    read_frame,
};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;

struct FakeAuthority {
    boot_id: Mutex<String>,
    verify_calls: AtomicUsize,
    forward_calls: AtomicUsize,
}

impl FakeAuthority {
    fn new(boot_id: &str) -> Arc<Self> {
        Arc::new(Self {
            boot_id: Mutex::new(boot_id.to_string()),
            verify_calls: AtomicUsize::new(0),
            forward_calls: AtomicUsize::new(0),
        })
    }

    fn set_boot_id(&self, next: &str) {
        *self.boot_id.lock().unwrap() = next.to_string();
    }
}

impl NexusAuthority for FakeAuthority {
    fn verify_hello(&self, auth: &Value, _peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        self.verify_calls.fetch_add(1, Ordering::SeqCst);
        let boot = self.boot_id.lock().unwrap().clone();
        if auth["kind"] == "operator" {
            if auth["token"] == "nx_op_valid_secret" {
                return Ok(ConnectionIdentity::operator(
                    "operator".into(),
                    boot,
                    "transport-tok".into(),
                ));
            }
            return Err(Error::Refused("unauthorized", "bad operator secret".into()));
        }
        Ok(ConnectionIdentity::agent("alpha".into(), boot))
    }

    fn check_boot_id(&self, identity: &ConnectionIdentity) -> Result<()> {
        let cur = self.boot_id.lock().unwrap().clone();
        if cur != identity.daemon_boot_id {
            return Err(Error::Refused("nexus_restarted", "Nexus restarted".into()));
        }
        Ok(())
    }

    fn forward_call(&self, identity: &ConnectionIdentity, call: Value) -> Result<Value> {
        if !identity.is_operator() {
            return Err(Error::Refused("forbidden", "operator only".into()));
        }
        self.check_boot_id(identity)?;
        let n = self.forward_calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(json!({"forwarded": n, "method": call["method"]}))
    }
}

fn send_frame(stream: &mut UnixStream, v: &Value) {
    let bytes = encode_frame(v).unwrap();
    stream.write_all(&bytes).unwrap();
}

/// Reads frames until a full response for `expected_id` arrives, assembling any
/// 256 KiB pieces and collecting any interleaved live events.
fn read_response_with_events(stream: &mut UnixStream, expected_id: u64) -> (Value, Vec<Value>) {
    let mut events = Vec::new();
    let mut piece_buf: Vec<u8> = Vec::new();
    loop {
        let frame = read_frame(stream).unwrap().expect("unexpected EOF");
        if frame.get("event").is_some() {
            events.push(frame);
            continue;
        }
        assert_eq!(frame["id"], expected_id, "unexpected frame: {frame}");
        if let Some(piece) = frame.get("piece") {
            let chunk = STANDARD
                .decode(piece["data"].as_str().unwrap())
                .unwrap();
            piece_buf.extend_from_slice(&chunk);
            if piece["more"] == false {
                let full: Value = serde_json::from_slice(&piece_buf).unwrap();
                return (full, events);
            }
            continue;
        }
        return (frame, events);
    }
}

#[test]
fn hello_handshake_verifies_proof_once_and_enforces_identity_and_boot_id() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = FakeAuthority::new("boot-1");
    let hub = EventHub::new();
    let svc = BridgeService::new(store, auth.clone(), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Socket permissions must be owner-only (0600).
    let mode = std::fs::metadata(&server.socket_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);

    // 0. Presenting a shared daemon-ipc transport token (non-nx_op_) MUST be refused.
    let mut bad = UnixStream::connect(&server.socket_path).unwrap();
    send_frame(
        &mut bad,
        &json!({
            "type": "hello",
            "version": 1,
            "capabilities": [],
            "auth": {"kind": "operator", "token": "shared-transport-token"}
        }),
    );
    let bad_ack = read_frame(&mut bad).unwrap().unwrap();
    assert_eq!(bad_ack["error"]["kind"], "unauthorized");

    // 1. Operator connects with real nx_op_ secret: proof verified ONCE, reused for multiple calls.
    let mut op = UnixStream::connect(&server.socket_path).unwrap();
    send_frame(
        &mut op,
        &json!({
            "type": "hello",
            "version": 1,
            "capabilities": ["piece_256k"],
            "auth": {"kind": "operator", "token": "nx_op_valid_secret"}
        }),
    );
    let ack = read_frame(&mut op).unwrap().unwrap();
    assert_eq!(ack["type"], "hello");
    assert_eq!(ack["identity"], "operator");
    assert_eq!(ack["maxPieceBytes"], MAX_PIECE_BYTES);
    assert_eq!(auth.verify_calls.load(Ordering::SeqCst), 2);

    for i in 1..=3 {
        send_frame(
            &mut op,
            &json!({"id": i, "method": "storage.changes", "params": {"afterSeq": 0}}),
        );
        let (resp, _) = read_response_with_events(&mut op, i);
        assert!(resp.get("error").is_none(), "{resp}");
    }
    // Proof was checked ONCE at hello, never per call.
    assert_eq!(auth.verify_calls.load(Ordering::SeqCst), 2);

    // 2. Agent connects: treated strictly as agent and refused on operator calls.
    let mut agent = UnixStream::connect(&server.socket_path).unwrap();
    send_frame(
        &mut agent,
        &json!({
            "type": "hello",
            "version": 1,
            "capabilities": [],
            "auth": {"kind": "agent", "name": "alpha"}
        }),
    );
    let a_ack = read_frame(&mut agent).unwrap().unwrap();
    assert_eq!(a_ack["identity"], "agent");
    send_frame(
        &mut agent,
        &json!({"id": 10, "method": "storage.changes", "params": {"afterSeq": 0}}),
    );
    let (a_resp, _) = read_response_with_events(&mut agent, 10);
    assert_eq!(a_resp["error"]["kind"], "forbidden");

    // 3. Nexus restarts (boot ID changes): operator connection is invalidated.
    auth.set_boot_id("boot-2");
    send_frame(
        &mut op,
        &json!({"id": 99, "method": "storage.changes", "params": {"afterSeq": 0}}),
    );
    let (restarted, _) = read_response_with_events(&mut op, 99);
    assert_eq!(restarted["error"]["kind"], "nexus_restarted");

    server.shutdown();
}

#[test]
fn large_response_splits_into_pieces_and_idempotent_command_runs_once_across_reconnect() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = FakeAuthority::new("boot-1");
    let hub = EventHub::new();
    // Use 1024-byte piece cap in test to force multi-piece splitting deterministically.
    let svc = BridgeService::with_max_piece_bytes(store, auth.clone(), hub.clone(), 1024);
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut op = UnixStream::connect(&server.socket_path).unwrap();
    send_frame(
        &mut op,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_valid_secret"}}),
    );
    let _ = read_frame(&mut op).unwrap().unwrap();

    // Declare table and insert a 5 KiB row.
    send_frame(
        &mut op,
        &json!({
            "id": 1,
            "method": "storage.tables",
            "params": {
                "subject": "notes",
                "expectedRevision": 0,
                "mutationId": "m-tbl",
                "tables": [{
                    "name": "notes",
                    "columns": [
                        {"name": "id", "type": "TEXT", "notNull": true},
                        {"name": "body", "type": "TEXT", "notNull": true}
                    ],
                    "unique": [["id"]]
                }]
            }
        }),
    );
    let (r1, _) = read_response_with_events(&mut op, 1);
    assert!(r1.get("error").is_none(), "{r1}");

    let big_body = "x".repeat(5000);
    send_frame(
        &mut op,
        &json!({
            "id": 2,
            "method": "storage.batch",
            "params": {
                "subject": "notes",
                "expectedRevision": 1,
                "mutationId": "m-ins",
                "operation": "insert",
                "operations": [{"table": "notes", "op": "insert", "row": {"id": "n1", "body": big_body}}]
            }
        }),
    );
    let (r2, _) = read_response_with_events(&mut op, 2);
    assert!(r2.get("error").is_none(), "{r2}");

    // Read back the 5 KiB row -> arrives split into multiple <= 1024-byte pieces.
    send_frame(
        &mut op,
        &json!({"id": 3, "method": "storage.read", "params": {"subject": "notes", "table": "notes"}}),
    );
    let mut piece_count = 0usize;
    let mut raw_buf = Vec::new();
    loop {
        let frame = read_frame(&mut op).unwrap().unwrap();
        if frame.get("event").is_some() {
            continue;
        }
        assert_eq!(frame["id"], 3);
        let piece = frame.get("piece").expect("expected piece frame");
        assert_eq!(piece["index"], piece_count);
        piece_count += 1;
        raw_buf.extend_from_slice(&STANDARD.decode(piece["data"].as_str().unwrap()).unwrap());
        if piece["more"] == false {
            break;
        }
    }
    assert!(piece_count >= 5, "expected >= 5 pieces, got {piece_count}");
    let assembled: Value = serde_json::from_slice(&raw_buf).unwrap();
    assert_eq!(assembled["result"]["rows"][0]["body"], big_body);

    // Idempotent core command: run once, disconnect, reconnect, replay -> still runs ONCE.
    send_frame(
        &mut op,
        &json!({
            "id": 4,
            "method": "core.command",
            "idempotencyKey": "idem-abc-1",
            "params": {"method": "message.post.send", "params": {"body": "hi"}}
        }),
    );
    let (c1, _) = read_response_with_events(&mut op, 4);
    assert_eq!(c1["result"]["forwarded"], 1);
    assert_eq!(auth.forward_calls.load(Ordering::SeqCst), 1);
    drop(op);

    // Reconnect and replay the same idempotencyKey under a new request id.
    let mut op2 = UnixStream::connect(&server.socket_path).unwrap();
    send_frame(
        &mut op2,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_valid_secret"}}),
    );
    let _ = read_frame(&mut op2).unwrap().unwrap();
    send_frame(
        &mut op2,
        &json!({
            "id": 77,
            "method": "core.command",
            "idempotencyKey": "idem-abc-1",
            "params": {"method": "message.post.send", "params": {"body": "hi"}}
        }),
    );
    let (c2, _) = read_response_with_events(&mut op2, 77);
    assert_eq!(c2["id"], 77);
    assert_eq!(c2["result"]["forwarded"], 1);
    assert_eq!(auth.forward_calls.load(Ordering::SeqCst), 1);

    // Reusing the same idempotencyKey with different params MUST return idempotency_conflict.
    send_frame(
        &mut op2,
        &json!({
            "id": 78,
            "method": "core.command",
            "idempotencyKey": "idem-abc-1",
            "params": {"method": "message.post.send", "params": {"body": "different"}}
        }),
    );
    let (conflict, _) = read_response_with_events(&mut op2, 78);
    assert_eq!(conflict["error"]["kind"], "idempotency_conflict");

    server.shutdown();
}

#[test]
fn slow_listener_is_dropped_without_blocking_publisher() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = FakeAuthority::new("boot-1");
    let hub = EventHub::new();
    let svc = BridgeService::new(store, auth, hub.clone());
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Connect a slow client that never reads after hello.
    let mut slow = UnixStream::connect(&server.socket_path).unwrap();
    send_frame(
        &mut slow,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_valid_secret"}}),
    );
    let _ = read_frame(&mut slow).unwrap().unwrap();

    // Flood more than CLIENT_QUEUE_CAP events; publishing must never block.
    let started = Instant::now();
    for i in 0..(CLIENT_QUEUE_CAP + 64) {
        hub.publish_event("live.piece", json!({"seq": i, "text": "x".repeat(4096)}));
    }
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "publisher blocked on slow listener: {:?}",
        started.elapsed()
    );

    drop(slow);
    server.shutdown();
}

#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::live_stream::LiveBridge;
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority, RealNexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result, worker};
use serde_json::{Value, json};
use std::io::{Cursor, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::tempdir;

struct StubAuthority;

impl NexusAuthority for StubAuthority {
    fn verify_hello(&self, auth: &Value, _peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        if auth["kind"] == "operator" && auth["token"] == "nx_op_ok" {
            return Ok(ConnectionIdentity::operator(
                "operator".into(),
                "boot-1".into(),
                "tok".into(),
            ));
        }
        Err(Error::Refused("unauthorized", "bad token".into()))
    }
    fn check_boot_id(&self, _identity: &ConnectionIdentity) -> Result<()> {
        Ok(())
    }
    fn forward_call(&self, _identity: &ConnectionIdentity, call: Value) -> Result<Value> {
        Ok(json!({"forwarded": call}))
    }
}

fn send(s: &mut UnixStream, v: &Value) {
    s.write_all(&encode_frame(v).unwrap()).unwrap();
}

#[test]
fn session_facts_tracks_working_since_and_files_across_earlier_turns_and_reopen() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new_with_store(home.path(), Arc::clone(&hub), Arc::clone(&store));
    let svc = BridgeService::new_with_live(
        Arc::clone(&store),
        Arc::new(StubAuthority),
        hub,
        Arc::clone(&live),
    );
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Turn 1: starts at 1_700_000_001_000, creates a.rs and edits b.rs.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "sessionId": "s_chat",
        "occurredAt": 1700000001000i64,
        "data": {
            "pieceKind": "tool_call",
            "turnId": "t_1",
            "payload": {"tool": "write_file", "args": {"path": "/repo/src/a.rs"}}
        }
    }));
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "sessionId": "s_chat",
        "occurredAt": 1700000002000i64,
        "data": {
            "pieceKind": "tool_call",
            "turnId": "t_1",
            "payload": {"tool": "edit_file", "args": {"file_path": "/repo/src/b.rs"}}
        }
    }));

    let mut c = UnixStream::connect(&server.socket_path).unwrap();
    send(
        &mut c,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_ok"}}),
    );
    let ack = read_frame(&mut c).unwrap().unwrap();
    assert_eq!(ack["identity"], "operator");

    // While turn 1 is active: workingSince == 1700000001000.
    send(&mut c, &json!({"id": 1, "method": "session.facts", "params": {"sessionId": "s_chat"}}));
    let active_turn_reply = read_frame(&mut c).unwrap().unwrap();
    assert_eq!(active_turn_reply["result"]["workingSince"], 1700000001000i64);
    assert_eq!(active_turn_reply["result"]["filesScope"], "session");
    assert_eq!(active_turn_reply["result"]["files"].as_array().unwrap().len(), 2);

    // Turn 1 ends -> workingSince becomes null, files from Turn 1 stay!
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "sessionId": "s_chat",
        "occurredAt": 1700000003000i64,
        "data": {"pieceKind": "turn_recorded", "turnId": "t_1", "complete": true, "dropped": false, "payload": {"recorded": true, "complete": true}}
    }));
    send(&mut c, &json!({"id": 2, "method": "session.facts", "params": {"sessionId": "s_chat"}}));
    let after_turn_reply = read_frame(&mut c).unwrap().unwrap();
    assert!(after_turn_reply["result"]["workingSince"].is_null());
    assert_eq!(after_turn_reply["result"]["files"].as_array().unwrap().len(), 2);

    // Turn 2 starts via live.agent_status and reads c.rs -> all 3 files across turns present.
    live.ingest_core_frame(json!({
        "event": "live.agent_status",
        "bootId": "boot-1",
        "sessionId": "s_chat",
        "occurredAt": 1700000005000i64,
        "data": {"turnActive": true}
    }));
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "sessionId": "s_chat",
        "occurredAt": 1700000006000i64,
        "data": {
            "pieceKind": "tool_call",
            "turnId": "t_2",
            "payload": {"tool": "read_file", "args": {"path": "/repo/src/c.rs"}}
        }
    }));
    send(&mut c, &json!({"id": 3, "method": "session.facts", "params": {"sessionId": "s_chat"}}));
    let second_turn_reply = read_frame(&mut c).unwrap().unwrap();
    assert_eq!(second_turn_reply["result"]["workingSince"], 1700000005000i64);
    let files = second_turn_reply["result"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 3);
    assert_eq!(files[0]["name"], "c.rs");
    assert_eq!(files[0]["action"], "read");
    assert_eq!(files[0]["turnId"], "t_2");

    drop(c);
    server.shutdown();

    // Files survive store reopen (persisted in lens.db).
    let reopened = Store::open(home.path()).unwrap();
    let persisted = reopened.list_session_files("s_chat", 50).unwrap();
    assert_eq!(persisted.len(), 3);
}

#[test]
fn signed_operator_proof_hello_live_command_and_session_compact_passthrough() {
    let home = tempfile::Builder::new()
        .prefix("nbproof-")
        .tempdir_in("/tmp")
        .unwrap();
    let daemon_sock = home.path().join("daemon-ipc.sock");
    std::fs::write(
        home.path().join("daemon-ipc-endpoint.json"),
        serde_json::to_vec(&json!({
            "path": daemon_sock.to_string_lossy(),
            "token": "ipc-shared-tok",
            "daemonBootId": "boot-proof-1",
        }))
        .unwrap(),
    )
    .unwrap();

    let listener = UnixListener::bind(&daemon_sock).unwrap();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_srv = Arc::clone(&stop);
    let seen_calls: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_srv = Arc::clone(&seen_calls);

    let daemon_thread = std::thread::spawn(move || {
        while !stop_srv.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut s, _)) => {
                    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
                    if let Ok(Some(req)) = read_frame(&mut s) {
                        let call = req["call"].clone();
                        seen_srv.lock().unwrap().push(call.clone());
                        let method = call["method"].as_str().unwrap_or("");
                        let resp = match method {
                            "local.operator.proof.verify" => {
                                let sig = call["params"]["operatorProof"]["sig"].as_str().unwrap_or("");
                                if matches!(sig, "valid-ed25519-sig" | "other-peer") {
                                    json!({
                                        "result": {
                                            "ok": true,
                                            "valid": true,
                                            "daemonBootId": "boot-proof-1",
                                            "action": "bridge.connect",
                                            "pid": if sig == "other-peer" { 0 } else { std::process::id() }
                                        }
                                    })
                                } else {
                                    json!({
                                        "error": {
                                            "code": -32003,
                                            "message": "bad signature",
                                            "data": {"code": "invalid_signature"}
                                        }
                                    })
                                }
                            }
                            "live.command" => {
                                json!({"result": {"accepted": true, "callId": call["params"]["callId"]}})
                            }
                            "live.command.status" => {
                                json!({"result": {"status": "done", "callId": call["params"]["callId"]}})
                            }
                            _ => json!({"error": {"code": -32601, "message": "unknown"}}),
                        };
                        let _ = s.write_all(&encode_frame(&resp).unwrap());
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new_with_store(home.path(), Arc::clone(&hub), Arc::clone(&store));
    let authority: Arc<dyn NexusAuthority> = Arc::new(RealNexusAuthority::new(home.path()));
    let svc = BridgeService::new_with_live(store, authority, hub, live);
    let server = SocketServer::start(home.path(), svc).unwrap();

    // 1. Invalid operatorProof is refused cleanly.
    let mut bad = UnixStream::connect(&server.socket_path).unwrap();
    send(
        &mut bad,
        &json!({
            "type": "hello",
            "version": 1,
            "auth": {
                "kind": "operator",
                "operatorProof": {"sig": "forged"}
            }
        }),
    );
    let bad_ack = read_frame(&mut bad).unwrap().unwrap();
    assert_eq!(bad_ack["error"]["kind"], "unauthorized", "{bad_ack}");
    assert!(
        bad_ack["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("invalid_signature")
    );
    drop(bad);

    for auth in [
        json!({"kind":"operator","token":"nx_op_old"}),
        json!({"kind":"operator","operatorProof":{"sig":"other-peer"}}),
    ] {
        let mut denied = UnixStream::connect(&server.socket_path).unwrap();
        send(&mut denied, &json!({"type":"hello","version":1,"auth":auth}));
        assert_eq!(read_frame(&mut denied).unwrap().unwrap()["error"]["kind"], "unauthorized");
    }

    // 2. Valid signed operatorProof opens the connection with zero shared token!
    let mut ok = UnixStream::connect(&server.socket_path).unwrap();
    send(
        &mut ok,
        &json!({
            "type": "hello",
            "version": 1,
            "auth": {
                "kind": "operator",
                "target": {"action": "bridge.connect", "nonce": "n1"},
                "operatorProof": {"sig": "valid-ed25519-sig"}
            }
        }),
    );
    let ok_ack = read_frame(&mut ok).unwrap().unwrap();
    assert_eq!(ok_ack["identity"], "operator", "{ok_ack}");
    assert_eq!(ok_ack["daemonBootId"], "boot-proof-1");

    for proof in [Value::Null, json!({"sig":"other-peer"})] {
        send(&mut ok, &json!({"id":9,"method":"live.subscribe","params":{},"operatorProof":proof}));
        assert_eq!(read_frame(&mut ok).unwrap().unwrap()["error"]["kind"], "unauthorized");
    }

    // 3. live.command + live.command.status pass through unchanged.
    send(
        &mut ok,
        &json!({
            "operatorProof":{"sig":"valid-ed25519-sig"}, "id": 10,
            "method": "live.command",
            "params": {
                "callId": "call-1",
                "method": "chat.send",
                "params": {"sessionId": "s_1", "text": "hi", "clientMessageId": "cm-1"},
                "operatorProof": {"sig": "cmd-sig-1"}
            }
        }),
    );
    let cmd_r = read_frame(&mut ok).unwrap().unwrap();
    assert_eq!(cmd_r["result"]["accepted"], true);
    assert_eq!(cmd_r["result"]["callId"], "call-1");

    send(
        &mut ok,
        &json!({
            "operatorProof":{"sig":"valid-ed25519-sig"}, "id": 11,
            "method": "live.command.status",
            "params": {"callId": "call-1", "operatorProof": {"sig": "cmd-sig-1"}}
        }),
    );
    let st_r = read_frame(&mut ok).unwrap().unwrap();
    assert_eq!(st_r["result"]["status"], "done");

    // 4. session.compact ("Make room") with operatorProof forwards ONLY present fields (no null injection).
    send(
        &mut ok,
        &json!({
            "operatorProof":{"sig":"valid-ed25519-sig"}, "id": 12,
            "method": "session.compact",
            "params": {
                "callId": "call-compact-1",
                "sessionId": "s_1",
                "instructions": "keep decisions",
                "operatorProof": {"sig": "compact-sig-1"}
            }
        }),
    );
    let cmp_r = read_frame(&mut ok).unwrap().unwrap();
    assert_eq!(cmp_r["result"]["accepted"], true);
    assert_eq!(cmp_r["result"]["callId"], "call-compact-1");

    // 5. Default BridgeService::new_with_live keeps SQL pass-through OFF (omitted from capabilities & refused).
    let caps = ok_ack["capabilities"].as_array().unwrap();
    assert!(
        !caps.iter().any(|c| c == "sql_passthrough"),
        "sql_passthrough must not be advertised when disabled: {caps:?}"
    );
    send(
        &mut ok,
        &json!({"operatorProof":{"sig":"valid-ed25519-sig"}, "id": 13, "method": "sql.open", "params": {"plugin": "lens.test", "store": "x"}}),
    );
    let sql_refused = read_frame(&mut ok).unwrap().unwrap();
    assert_eq!(sql_refused["error"]["kind"], "disabled", "{sql_refused}");

    drop(ok);
    server.shutdown();
    stop.store(true, Ordering::Relaxed);
    let _ = daemon_thread.join();

    // Verify exact forwarded payload for session.compact (no injected agentId: null!).
    let calls = seen_calls.lock().unwrap();
    assert!(calls.iter().any(|c| {
        c["method"] == "live.command"
            && c["params"]["method"] == "chat.compact"
            && c["params"]["params"] == json!({"sessionId": "s_1", "instructions": "keep decisions"})
            && c["params"]["operatorProof"]["sig"] == "compact-sig-1"
    }));
}

#[test]
fn non_proof_session_compact_uses_harness_compact_command_and_worker_handles_lens_live() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new_with_store(home.path(), Arc::clone(&hub), Arc::clone(&store));
    let svc = BridgeService::new_with_live(
        Arc::clone(&store),
        Arc::new(StubAuthority),
        hub,
        live,
    );
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut c = UnixStream::connect(&server.socket_path).unwrap();
    send(
        &mut c,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_ok"}}),
    );
    let _ = read_frame(&mut c).unwrap().unwrap();

    send(
        &mut c,
        &json!({
            "id": 21,
            "method": "session.compact",
            "params": {"callId": "cmp-99", "sessionId": "s_old"}
        }),
    );
    let r = read_frame(&mut c).unwrap().unwrap();
    let fwd = &r["result"]["forwarded"];
    assert_eq!(fwd["mode"], "command", "{r}");
    assert_eq!(fwd["commandId"], "cmp-99", "{r}");
    assert_eq!(fwd["kind"], "harness.compact", "{r}");
    assert_eq!(fwd["params"]["sessionId"], "s_old", "{r}");

    // Declared `lens.live` hook RPC is handled cleanly instead of falling through.
    let mut s = store.lock().unwrap();
    let live_resp = worker::answer(
        &mut s,
        &json!({"jsonrpc": "2.0", "id": 1, "method": "lens.live", "params": {}}),
    );
    assert_eq!(live_resp["result"]["ok"], true, "{live_resp}");

    drop(c);
    server.shutdown();
}

#[test]
fn settled_hook_publishes_data_saved_with_incoming_messages_subject() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let svc = BridgeService::new(Arc::clone(&store), Arc::new(StubAuthority), Arc::clone(&hub));
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut client = UnixStream::connect(&server.socket_path).unwrap();
    client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    send(
        &mut client,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_ok"}}),
    );
    let _ = read_frame(&mut client).unwrap().unwrap();

    let req_line = json!({
        "jsonrpc": "2.0",
        "id": 9,
        "method": "lens.settled",
        "params": {
            "settled": [{
                "messageId": "m_timeout_1",
                "recipient": {"id": "a_worker"},
                "outcome": "failed",
                "reason": "native response source readiness timed out",
                "code": "readiness_timeout",
                "settledAt": 1700000010000i64
            }]
        }
    })
    .to_string()
        + "\n";
    let mut out = Vec::new();
    worker::run_shared(
        Arc::clone(&store),
        Some(Arc::clone(&hub)),
        Cursor::new(req_line.into_bytes()),
        &mut out,
    )
    .unwrap();

    let ev = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(ev["event"], "data.saved");
    assert_eq!(ev["data"]["subject"], "incoming_messages");
    assert!(ev["data"]["savedPosition"].as_i64().unwrap() >= 1);

    drop(client);
    server.shutdown();
}

#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::live_stream::{CoreLiveRunner, CoreLiveStatus, LiveBridge};
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::io::Write;
use std::os::unix::net::{UnixListener, UnixStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;

struct StubAuthority;

impl NexusAuthority for StubAuthority {
    fn verify_hello(&self, auth: &Value, _peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        if auth["kind"] == "operator" && auth["token"] == "nx_op_msg" {
            return Ok(ConnectionIdentity::operator(
                "operator".into(),
                "boot-msg".into(),
                "tok".into(),
            ));
        }
        Err(Error::Refused("unauthorized", "bad secret".into()))
    }
    fn check_boot_id(&self, _identity: &ConnectionIdentity) -> Result<()> {
        Ok(())
    }
    fn forward_call(&self, _identity: &ConnectionIdentity, call: Value) -> Result<Value> {
        Ok(json!({ "forwarded": call }))
    }
}

fn send(s: &mut UnixStream, v: &Value) {
    s.write_all(&encode_frame(v).unwrap()).unwrap();
}

#[test]
fn hello_advertises_messaging_and_bridge_forwards_messaging_events_without_wal() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(StubAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Before Core confirms support (or against a 0.3.5 base-only Core), hello omits messaging & history.
    {
        live.set_subscribed_events(&["live.piece", "live.agent_status", "live.queue"]);
        let mut base_client = UnixStream::connect(&server.socket_path).unwrap();
        base_client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        send(
            &mut base_client,
            &json!({ "type": "hello", "version": 1, "auth": { "kind": "operator", "token": "nx_op_msg" } }),
        );
        let base_ack = read_frame(&mut base_client).unwrap().unwrap();
        let base_caps = base_ack["capabilities"].as_array().unwrap();
        assert!(
            !base_caps.iter().any(|c| c.as_str() == Some("messaging")),
            "base-only Core must not advertise messaging: {base_caps:?}"
        );
        assert!(
            !base_caps.iter().any(|c| c.as_str() == Some("history")),
            "base-only Core must not advertise history: {base_caps:?}"
        );
    }

    // Once Core accepts messaging + agent_health events, handshake advertises `messaging` & `history`.
    live.set_subscribed_events(&[
        "live.piece",
        "live.agent_health",
        "live.message",
        "live.thread",
        "live.unread",
    ]);
    let mut client = UnixStream::connect(&server.socket_path).unwrap();
    client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    send(
        &mut client,
        &json!({ "type": "hello", "version": 1, "auth": { "kind": "operator", "token": "nx_op_msg" } }),
    );
    let ack = read_frame(&mut client).unwrap().unwrap();
    let caps = ack["capabilities"].as_array().unwrap();
    assert!(
        caps.iter().any(|c| c.as_str() == Some("messaging")),
        "hello capabilities missing messaging: {caps:?}"
    );

    // Seed snapshot with additive channelHeads + unreadSeen.
    live.ingest_core_frame(json!({
        "event": "live.snapshot",
        "bootId": "boot-msg",
        "liveSeq": 5,
        "filterEpoch": 1,
        "data": {
            "agents": [],
            "openTurns": [],
            "queues": [],
            "channelHeads": [{ "scope": "thread", "target": "general", "messageId": "m_head", "createdAt": 1000 }],
            "unreadSeen": [{ "scope": "thread", "target": "general", "lastMessageId": "m_prev", "seenAt": 900 }]
        }
    }));

    send(&mut client, &json!({ "id": 1, "method": "live.subscribe", "params": {} }));
    let sub = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(sub["id"], 1);
    assert_eq!(sub["result"]["snapshot"]["data"]["channelHeads"][0]["messageId"], "m_head");
    assert_eq!(sub["result"]["snapshot"]["data"]["unreadSeen"][0]["lastMessageId"], "m_prev");

    // Ingest live.message, live.thread, and live.unread -> forwarded verbatim, zero live.wal files.
    live.ingest_core_frame(json!({
        "event": "live.thread",
        "bootId": "boot-msg",
        "liveSeq": 6,
        "data": { "action": "created", "threadId": "th_ops", "name": "ops" }
    }));
    live.ingest_core_frame(json!({
        "event": "live.message",
        "bootId": "boot-msg",
        "liveSeq": 7,
        "messageId": "m_ops_a",
        "data": { "scope": "thread", "threadId": "th_ops", "thread": "ops", "body": "hello" }
    }));
    live.ingest_core_frame(json!({
        "event": "live.unread",
        "bootId": "boot-msg",
        "liveSeq": 8,
        "messageId": "m_ops_a",
        "data": { "action": "message", "scope": "thread", "target": "ops", "messageId": "m_ops_a" }
    }));

    let ev_thread = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(ev_thread["event"], "live.thread");
    assert_eq!(ev_thread["data"]["data"]["name"], "ops");

    let ev_msg = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(ev_msg["event"], "live.message");
    assert_eq!(ev_msg["data"]["messageId"], "m_ops_a");

    let ev_unread = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(ev_unread["event"], "live.unread");
    assert_eq!(ev_unread["data"]["data"]["action"], "message");

    // None of these bus events should create open-turn files in live.wal.
    let wal_dir = home.path().join("lens-bridge").join("live-wal");
    if wal_dir.exists() {
        let wal_files: Vec<_> = std::fs::read_dir(&wal_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("wal"))
            .collect();
        assert!(wal_files.is_empty(), "non-turn events must not create WAL files: {wal_files:?}");
    }
}

#[test]
fn core_live_runner_subscribes_messaging_events_and_falls_back_on_older_core() {
    let home = tempdir().unwrap();
    let sock_path = home.path().join("daemon-ipc.sock");
    let listener = UnixListener::bind(&sock_path).unwrap();
    listener.set_nonblocking(false).unwrap();

    std::fs::write(
        home.path().join("daemon-ipc-endpoint.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "transport": "unix",
            "path": sock_path.to_string_lossy(),
            "token": "tok_test",
            "daemonBootId": "boot-compat"
        }))
        .unwrap(),
    )
    .unwrap();

    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_srv = Arc::clone(&attempts);
    let srv_thread = std::thread::spawn(move || {
        // Attempt 1: simulate older Core refusing new messaging event kind with -32602.
        let (mut s1, _) = listener.accept().unwrap();
        let req1 = read_frame(&mut s1).unwrap().unwrap();
        let evs1 = req1["call"]["params"]["events"].as_array().unwrap();
        assert!(evs1.iter().any(|e| e.as_str() == Some("live.unread")));
        attempts_srv.fetch_add(1, Ordering::SeqCst);
        send(
            &mut s1,
            &json!({
                "requestId": req1["requestId"],
                "error": {
                    "code": -32602,
                    "message": "unsupported event kind for live.subscribe: live.message"
                }
            }),
        );
        drop(s1);

        // Attempt 2: bridge transparently retries with the 5 base events and stays Connected!
        let (mut s2, _) = listener.accept().unwrap();
        let req2 = read_frame(&mut s2).unwrap().unwrap();
        let evs2 = req2["call"]["params"]["events"].as_array().unwrap();
        assert_eq!(evs2.len(), 5, "expected fallback to 5 base events: {evs2:?}");
        attempts_srv.fetch_add(1, Ordering::SeqCst);
        send(
            &mut s2,
            &json!({
                "requestId": req2["requestId"],
                "result": { "events": evs2, "bootId": "boot-compat", "filterEpoch": 1 }
            }),
        );
        std::thread::sleep(Duration::from_millis(250));
    });

    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let runner = CoreLiveRunner::start(home.path(), Arc::clone(&live));

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if live.status() == CoreLiveStatus::Connected {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(live.status(), CoreLiveStatus::Connected);
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    drop(runner);
    srv_thread.join().unwrap();
}

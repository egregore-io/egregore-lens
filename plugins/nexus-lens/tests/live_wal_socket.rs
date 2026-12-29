#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::live_stream::{CoreLiveRunner, LiveBridge};
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority, RealNexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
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
    send(
        &mut s,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_test"}}),
    );
    let ack = read_frame(&mut s).unwrap().unwrap();
    assert_eq!(ack["identity"], "operator", "{ack}");
    s
}

#[test]
fn live_wal_appends_replays_from_offset_and_cuts_off_on_turn_recorded() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    // 1. Pieces arrive BEFORE any Lens client connects -> appended to live.wal on disk.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_1",
        "step": 1000000001,
        "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "part-1 "}}
    }));
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_1",
        "step": 1000000001,
        "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "part-2 "}}
    }));

    // 2. Client 1 connects late and subscribes -> gets both replayed frames from live.wal.
    let mut c1 = connect_op(&server.socket_path);
    send(&mut c1, &json!({"id": 1, "method": "live.subscribe", "params": {}}));
    let resp1 = read_frame(&mut c1).unwrap().unwrap();
    assert_eq!(resp1["id"], 1);
    let replay = resp1["result"]["replay"].as_array().unwrap();
    assert_eq!(replay.len(), 1);
    let wal_key = replay[0]["walKey"].as_str().unwrap().to_string();
    let next_off = replay[0]["nextOffset"].as_u64().unwrap();
    let frames = replay[0]["frames"].as_array().unwrap();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0]["data"]["payload"]["text"], "part-1 ");
    assert_eq!(frames[1]["data"]["payload"]["text"], "part-2 ");
    assert!(frames[0]["walOffset"].as_u64().unwrap() > 0);
    assert!(frames[1]["walOffset"].as_u64().unwrap() > frames[0]["walOffset"].as_u64().unwrap());
    assert_eq!(frames[1]["walOffset"].as_u64().unwrap(), next_off);

    // 3. Client 1 disconnects (simulated kill), a 3rd piece arrives while client is away.
    drop(c1);
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 3,
        "agentId": "a_1",
        "sessionId": "s_1",
        "step": 1000000001,
        "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "part-3"}}
    }));

    // 4. Client 2 reconnects from saved `next_off` -> gets ONLY part-3 from live.wal, then live part-4!
    let mut c2 = connect_op(&server.socket_path);
    send(
        &mut c2,
        &json!({"id": 2, "method": "live.subscribe", "params": {"fromOffsets": {&wal_key: next_off}}}),
    );
    let resp2 = read_frame(&mut c2).unwrap().unwrap();
    let replay2 = resp2["result"]["replay"].as_array().unwrap();
    assert_eq!(replay2.len(), 1);
    assert_eq!(replay2[0]["frames"].as_array().unwrap().len(), 1);
    assert_eq!(replay2[0]["frames"][0]["data"]["payload"]["text"], "part-3");

    // 5. Live piece part-4 arrives -> delivered immediately over socket with walOffset.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 4,
        "agentId": "a_1",
        "sessionId": "s_1",
        "step": 1000000001,
        "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": " part-4"}}
    }));
    let live_ev = read_frame(&mut c2).unwrap().unwrap();
    assert_eq!(live_ev["event"], "live.piece");
    assert_eq!(live_ev["data"]["data"]["payload"]["text"], " part-4");
    assert!(live_ev["data"]["walOffset"].as_u64().unwrap() > next_off);

    // 6. turn_recorded arrives -> cuts off (deletes) the WAL file and drops late duplicates.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 5,
        "agentId": "a_1",
        "sessionId": "s_1",
        "step": 1000000001,
        "data": {"pieceKind": "turn_recorded", "turnId": "t_1", "complete": true, "dropped": false, "payload": {"recorded": true, "complete": true}}
    }));
    let rec_ev = read_frame(&mut c2).unwrap().unwrap();
    assert_eq!(rec_ev["data"]["data"]["pieceKind"], "turn_recorded");
    assert!(!live.wal.dir().join(format!("{wal_key}.wal")).exists());

    // Late duplicate for the recorded turn is dropped and does not recreate the WAL file.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 6,
        "agentId": "a_1",
        "sessionId": "s_1",
        "step": 1000000001,
        "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "late-dup"}}
    }));
    assert!(!live.wal.dir().join(format!("{wal_key}.wal")).exists());

    drop(c2);
    server.shutdown();
}

#[test]
fn turn_id_isolation_separates_main_and_helper_wals() {
    let home = tempdir().unwrap();
    let _store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));

    // Main turn has explicit turnId.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 1,
        "agentId": "a_1",
        "sessionId": "s_main",
        "step": 1000000010,
        "data": {"pieceKind": "text", "turnId": "t_shared_id", "pieceSeq": 1, "payload": {"text": "main-1"}}
    }));
    // Helper stream shares the same sessionId, step, and even turnId, but has its own helperId.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 2,
        "agentId": "a_1",
        "sessionId": "s_main",
        "helperId": "h_sub1",
        "step": 1000000010,
        "data": {"pieceKind": "text", "turnId": "t_shared_id", "pieceSeq": 1, "payload": {"text": "helper-1"}}
    }));

    let open = live.wal.read_all_open(&HashMap::new());
    assert_eq!(open.len(), 2, "main and helper must have separate WAL files");

    // Cutting off the helper turn leaves the main turn's WAL intact.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot-1",
        "liveSeq": 3,
        "agentId": "a_1",
        "sessionId": "s_main",
        "helperId": "h_sub1",
        "step": 1000000010,
        "data": {"pieceKind": "turn_recorded", "turnId": "t_shared_id", "complete": true, "dropped": false, "payload": {"recorded": true, "complete": true}}
    }));

    let remaining = live.wal.read_all_open(&HashMap::new());
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].frames[0]["data"]["payload"]["text"], "main-1");
}

#[test]
fn concurrent_subscribe_handoff_has_strict_order_zero_gaps_zero_duplicates() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    let live_prod = Arc::clone(&live);
    let producer = std::thread::spawn(move || {
        for i in 1..=150u64 {
            live_prod.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot-1",
                "liveSeq": i,
                "agentId": "a_1",
                "sessionId": "s_race",
                "step": 1000000001,
                "data": {"pieceKind": "text", "turnId": "t_race", "payload": {"text": format!("p-{i:03}")}}
            }));
            if i == 40 {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    });

    // Connect and subscribe while producer is actively streaming.
    std::thread::sleep(Duration::from_millis(2));
    let mut c = connect_op(&server.socket_path);
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    send(&mut c, &json!({"id": 7, "method": "live.subscribe", "params": {}}));

    // First frame MUST be the live.subscribe response, never a live event!
    let resp = read_frame(&mut c).unwrap().unwrap();
    assert_eq!(
        resp["id"], 7,
        "live.subscribe response must arrive before any live.* event, got: {resp}"
    );
    let mut got: Vec<String> = Vec::new();
    for turn in resp["result"]["replay"].as_array().unwrap() {
        for f in turn["frames"].as_array().unwrap() {
            got.push(f["data"]["payload"]["text"].as_str().unwrap().to_string());
        }
    }

    while got.len() < 150 {
        let ev = read_frame(&mut c).unwrap().unwrap();
        assert_eq!(ev["event"], "live.piece", "unexpected frame: {ev}");
        got.push(
            ev["data"]["data"]["payload"]["text"]
                .as_str()
                .unwrap()
                .to_string(),
        );
    }

    producer.join().unwrap();
    let expected: Vec<String> = (1..=150).map(|i| format!("p-{i:03}")).collect();
    assert_eq!(got, expected, "replay + live handoff must be exact 1..=150 with zero gaps/dups");

    drop(c);
    server.shutdown();
}

fn write_mock_daemon_endpoint(home: &Path, sock_path: &Path, boot_id: &str) {
    let ep = json!({
        "path": sock_path.to_string_lossy(),
        "token": "ipc-shared-tok",
        "daemonBootId": boot_id,
    });
    std::fs::write(
        home.join("daemon-ipc-endpoint.json"),
        serde_json::to_vec(&ep).unwrap(),
    )
    .unwrap();
}

#[test]
fn older_nexus_unsupported_live_subscribe_fails_plainly_and_pauses_retries() {
    let home = tempdir().unwrap();
    let daemon_sock = home.path().join("daemon-ipc.sock");
    write_mock_daemon_endpoint(home.path(), &daemon_sock, "boot-old");

    let listener = UnixListener::bind(&daemon_sock).unwrap();
    listener.set_nonblocking(true).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let stop_srv = Arc::clone(&stop);
    let reject_live = Arc::new(AtomicBool::new(true));
    let reject_srv = Arc::clone(&reject_live);
    let subscribe_attempts = Arc::new(AtomicUsize::new(0));
    let attempts_srv = Arc::clone(&subscribe_attempts);

    let daemon_thread = std::thread::spawn(move || {
        let mut live_clients: Vec<UnixStream> = Vec::new();
        while !stop_srv.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut s, _)) => {
                    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
                    if let Ok(Some(req)) = read_frame(&mut s) {
                        let method = req["call"]["method"].as_str().unwrap_or("");
                        if method == "local.operator.token" {
                            let _ = s.write_all(
                                &encode_frame(&json!({"result": {"token": "nx_op_old"}})).unwrap(),
                            );
                        } else if method == "live.subscribe" {
                            attempts_srv.fetch_add(1, Ordering::SeqCst);
                            if reject_srv.load(Ordering::SeqCst) {
                                let _ = s.write_all(
                                    &encode_frame(&json!({
                                        "error": {"code": -32601, "message": "Method not found: live.subscribe"}
                                    }))
                                    .unwrap(),
                                );
                            } else {
                                let _ = s.write_all(
                                    &encode_frame(&json!({"result": {"bootId": "boot-new"}}))
                                        .unwrap(),
                                );
                                let _ = s.write_all(
                                    &encode_frame(&json!({
                                        "event": "live.snapshot",
                                        "bootId": "boot-new",
                                        "data": {"agents": [], "openTurns": []}
                                    }))
                                    .unwrap(),
                                );
                                live_clients.push(s);
                            }
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(15));
                }
                Err(_) => break,
            }
        }
    });

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let _runner = CoreLiveRunner::start(home.path(), Arc::clone(&live));
    let authority: Arc<dyn NexusAuthority> = Arc::new(RealNexusAuthority::new(home.path()));
    let svc = BridgeService::new_with_live(store, authority, hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Wait for CoreLiveRunner to hit -32601 and transition to Unsupported.
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if subscribe_attempts.load(Ordering::SeqCst) >= 1
            && matches!(live.status(), nexus_lens::live_stream::CoreLiveStatus::Unsupported { .. })
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    // Confirm retries are paused for the same daemonBootId.
    std::thread::sleep(Duration::from_millis(650));
    assert_eq!(
        subscribe_attempts.load(Ordering::SeqCst),
        1,
        "CoreLiveRunner must not tight-loop retry live.subscribe on an older Nexus"
    );

    // Connect over lens-bridge.sock -> hello reports unsupported, live.subscribe fails plainly.
    let mut c = UnixStream::connect(&server.socket_path).unwrap();
    send(
        &mut c,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_old"}}),
    );
    let ack = read_frame(&mut c).unwrap().unwrap();
    assert_eq!(ack["liveStatus"], "unsupported", "{ack}");
    assert!(
        ack["liveReason"].as_str().unwrap_or("").contains("live.subscribe"),
        "expected plain-words liveReason, got {ack}"
    );
    send(&mut c, &json!({"id": 1, "method": "live.subscribe", "params": {}}));
    let sub_resp = read_frame(&mut c).unwrap().unwrap();
    assert_eq!(sub_resp["error"]["kind"], "unsupported_nexus", "{sub_resp}");
    drop(c);

    // Simulate Nexus upgrade (new daemonBootId) -> CoreLiveRunner wakes up and connects!
    reject_live.store(false, Ordering::SeqCst);
    write_mock_daemon_endpoint(home.path(), &daemon_sock, "boot-new");
    let deadline2 = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline2 {
        if matches!(live.status(), nexus_lens::live_stream::CoreLiveStatus::Connected) {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        live.status(),
        nexus_lens::live_stream::CoreLiveStatus::Connected,
        "CoreLiveRunner should reconnect once daemonBootId changes"
    );

    stop.store(true, Ordering::Relaxed);
    server.shutdown();
    let _ = daemon_thread.join();
}

fn wait_for_path(path: &Path, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if path.exists() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out waiting for {}", path.display());
}

fn spawn_bridge_worker(home: &Path) -> Child {
    let bin = env!("CARGO_BIN_EXE_nexus-lens");
    Command::new(bin)
        .arg("--plugin-worker")
        .env("NEXUS_HOME", home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn nexus-lens --plugin-worker")
}

fn connect_real_bridge(
    sock_path: &Path,
    op_token: &str,
    from_offsets: &HashMap<String, u64>,
) -> (UnixStream, Value) {
    let mut s = UnixStream::connect(sock_path).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    send(
        &mut s,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": op_token}}),
    );
    let ack = read_frame(&mut s).unwrap().unwrap();
    assert_eq!(ack["identity"], "operator", "{ack}");
    send(
        &mut s,
        &json!({"id": 1, "method": "live.subscribe", "params": {"fromOffsets": from_offsets}}),
    );
    let resp = read_frame(&mut s).unwrap().unwrap();
    assert_eq!(resp["id"], 1, "expected subscribe response first, got {resp}");
    assert_eq!(resp["result"]["subscribed"], true, "{resp}");
    (s, resp["result"].clone())
}

fn send_piece_to_stream(stream: &mut UnixStream, boot_id: &str, turn_id: &str, idx: usize) {
    let frame = json!({
        "event": "live.piece",
        "bootId": boot_id,
        "liveSeq": idx,
        "agentId": "a_standin",
        "sessionId": "s_standin",
        "step": 1000000001,
        "data": {
            "pieceKind": "text",
            "turnId": turn_id,
            "payload": {"text": format!("piece-{idx:03}")}
        }
    });
    stream.write_all(&encode_frame(&frame).unwrap()).unwrap();
}

#[test]
fn two_hundred_piece_mid_turn_stream_survives_client_bridge_and_core_kills() {
    // Use /tmp directly so Unix socket path stays well below Linux SUN_LEN (108 bytes).
    let home = tempfile::Builder::new()
        .prefix("lw200-")
        .tempdir_in("/tmp")
        .unwrap();
    let daemon_sock = home.path().join("daemon-ipc.sock");
    let bridge_sock = home.path().join("lens-bridge").join("lens-bridge.sock");
    let op_token = "nx_op_midturn_secret";

    write_mock_daemon_endpoint(home.path(), &daemon_sock, "boot-1");
    let listener = UnixListener::bind(&daemon_sock).unwrap();
    listener.set_nonblocking(true).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let stop_srv = Arc::clone(&stop);
    let active_live_stream: Arc<Mutex<Option<UnixStream>>> = Arc::new(Mutex::new(None));
    let active_srv = Arc::clone(&active_live_stream);
    let current_boot = Arc::new(Mutex::new("boot-1".to_string()));
    let boot_srv = Arc::clone(&current_boot);
    let open_turns: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let open_turns_srv = Arc::clone(&open_turns);

    let daemon_thread = std::thread::spawn(move || {
        while !stop_srv.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut s, _)) => {
                    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
                    if let Ok(Some(req)) = read_frame(&mut s) {
                        let method = req["call"]["method"].as_str().unwrap_or("");
                        let bid = boot_srv.lock().unwrap().clone();
                        if method == "local.operator.token" {
                            let _ = s.write_all(
                                &encode_frame(&json!({"result": {"token": op_token}})).unwrap(),
                            );
                        } else if method == "live.subscribe" {
                            let turns_now = open_turns_srv.lock().unwrap().clone();
                            let _ = s.write_all(
                                &encode_frame(&json!({"result": {"bootId": bid}})).unwrap(),
                            );
                            let _ = s.write_all(
                                &encode_frame(&json!({
                                    "event": "live.snapshot",
                                    "bootId": bid,
                                    "data": {"agents": [], "openTurns": turns_now}
                                }))
                                .unwrap(),
                            );
                            *active_srv.lock().unwrap() = Some(s);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });

    let wait_live_connected = |slot: &Arc<Mutex<Option<UnixStream>>>| {
        let dl = Instant::now() + Duration::from_secs(8);
        while Instant::now() < dl {
            if slot.lock().unwrap().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("bridge CoreLiveRunner did not connect to mock daemon-ipc.sock");
    };

    let mut worker = spawn_bridge_worker(home.path());
    wait_for_path(&bridge_sock, Duration::from_secs(8));
    wait_live_connected(&active_live_stream);

    let expected: Vec<String> = (1..=200).map(|i| format!("piece-{i:03}")).collect();

    // --- Kill A: Client killed at piece 100 mid-turn ---
    {
        let (mut client, _) = connect_real_bridge(&bridge_sock, op_token, &HashMap::new());
        let mut assembled: Vec<String> = Vec::new();
        let mut offsets: HashMap<String, u64> = HashMap::new();

        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            for i in 1..=100 {
                send_piece_to_stream(s, "boot-1", "turn-a", i);
            }
        }
        while assembled.len() < 100 {
            let f = read_frame(&mut client).unwrap().unwrap();
            if f["event"] == "live.piece" {
                let d = &f["data"];
                assembled.push(d["data"]["payload"]["text"].as_str().unwrap().to_string());
                offsets.insert(
                    d["walKey"].as_str().unwrap().to_string(),
                    d["walOffset"].as_u64().unwrap(),
                );
            }
        }
        // Kill client at piece 100 while pieces 101..=130 keep streaming!
        drop(client);
        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            for i in 101..=130 {
                send_piece_to_stream(s, "boot-1", "turn-a", i);
            }
        }
        std::thread::sleep(Duration::from_millis(100));

        // Client reconnects with saved offsets -> gets 101..=130 from live.wal, then 131..=200 live.
        let (mut client2, sub2) = connect_real_bridge(&bridge_sock, op_token, &offsets);
        for turn in sub2["replay"].as_array().unwrap() {
            for rf in turn["frames"].as_array().unwrap() {
                assembled.push(rf["data"]["payload"]["text"].as_str().unwrap().to_string());
            }
        }
        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            for i in 131..=200 {
                send_piece_to_stream(s, "boot-1", "turn-a", i);
            }
        }
        while assembled.len() < 200 {
            let f = read_frame(&mut client2).unwrap().unwrap();
            if f["event"] == "live.piece" {
                assembled.push(f["data"]["data"]["payload"]["text"].as_str().unwrap().to_string());
            }
        }
        assert_eq!(assembled, expected, "Kill A (client kill at 100) must assemble 1..=200 exactly");
        // Cut off turn-a.
        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            s.write_all(
                &encode_frame(&json!({
                    "event": "live.piece",
                    "bootId": "boot-1",
                    "liveSeq": 201,
                    "agentId": "a_standin",
                    "sessionId": "s_standin",
                    "step": 1000000001,
                    "data": {"pieceKind": "turn_recorded", "turnId": "turn-a", "complete": true, "dropped": false, "payload": {"recorded": true, "complete": true}}
                }))
                .unwrap(),
            )
            .unwrap();
        }
        drop(client2);
    }

    // --- Kill B: Bridge worker SIGKILL at piece 100 mid-turn ---
    {
        let (mut client, _) = connect_real_bridge(&bridge_sock, op_token, &HashMap::new());
        let mut assembled: Vec<String> = Vec::new();
        let mut offsets: HashMap<String, u64> = HashMap::new();

        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            for i in 1..=100 {
                send_piece_to_stream(s, "boot-1", "turn-b", i);
            }
        }
        while assembled.len() < 100 {
            let f = read_frame(&mut client).unwrap().unwrap();
            if f["event"] == "live.piece"
                && f["data"]["data"]["turnId"] == "turn-b"
            {
                let d = &f["data"];
                assembled.push(d["data"]["payload"]["text"].as_str().unwrap().to_string());
                offsets.insert(
                    d["walKey"].as_str().unwrap().to_string(),
                    d["walOffset"].as_u64().unwrap(),
                );
            }
        }
        drop(client);

        // Hard SIGKILL bridge worker at piece 100 while Nexus still reports turn-b open!
        *open_turns.lock().unwrap() = vec![json!({
            "agentId": "a_standin",
            "sessionId": "s_standin",
            "turnId": "turn-b",
            "startedAt": 1000,
            "frames": []
        })];
        *active_live_stream.lock().unwrap() = None;
        worker.kill().unwrap();
        let _ = worker.wait();

        // Respawn bridge worker on the same NEXUS_HOME -> live.wal preserves open turn-b pieces 1..=100!
        worker = spawn_bridge_worker(home.path());
        wait_live_connected(&active_live_stream);
        std::thread::sleep(Duration::from_millis(100));

        // Client reconnects with saved offsets -> receives 101..=200 live!
        let (mut client2, sub2) = connect_real_bridge(&bridge_sock, op_token, &offsets);
        for turn in sub2["replay"].as_array().unwrap() {
            for rf in turn["frames"].as_array().unwrap() {
                if rf["data"]["turnId"] == "turn-b" {
                    assembled.push(rf["data"]["payload"]["text"].as_str().unwrap().to_string());
                }
            }
        }
        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            for i in 101..=200 {
                send_piece_to_stream(s, "boot-1", "turn-b", i);
            }
        }
        while assembled.len() < 200 {
            let f = read_frame(&mut client2).unwrap().unwrap();
            if f["event"] == "live.piece" && f["data"]["data"]["turnId"] == "turn-b" {
                assembled.push(f["data"]["data"]["payload"]["text"].as_str().unwrap().to_string());
            }
        }
        assert_eq!(assembled, expected, "Kill B (bridge SIGKILL at 100) must assemble 1..=200 exactly");

        // Also verify a fresh client replaying from offset 0 gets the full beginning (1..=200) from live.wal!
        let (_fresh, fresh_sub) = connect_real_bridge(&bridge_sock, op_token, &HashMap::new());
        let mut full_from_wal: Vec<String> = Vec::new();
        for turn in fresh_sub["replay"].as_array().unwrap() {
            for rf in turn["frames"].as_array().unwrap() {
                if rf["data"]["turnId"] == "turn-b" {
                    full_from_wal.push(rf["data"]["payload"]["text"].as_str().unwrap().to_string());
                }
            }
        }
        assert_eq!(full_from_wal, expected, "live.wal must preserve pieces 1..=100 across bridge SIGKILL");

        // Cut off turn-b.
        open_turns.lock().unwrap().clear();
        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            s.write_all(
                &encode_frame(&json!({
                    "event": "live.piece",
                    "bootId": "boot-1",
                    "liveSeq": 201,
                    "agentId": "a_standin",
                    "sessionId": "s_standin",
                    "step": 1000000001,
                    "data": {"pieceKind": "turn_recorded", "turnId": "turn-b", "complete": true, "dropped": false, "payload": {"recorded": true, "complete": true}}
                }))
                .unwrap(),
            )
            .unwrap();
        }
        drop(client2);
    }

    // --- Kill C: Core stream restart with new daemonBootId at piece 100 mid-turn ---
    {
        let (mut client, _) = connect_real_bridge(&bridge_sock, op_token, &HashMap::new());
        let mut assembled: Vec<String> = Vec::new();
        let mut offsets: HashMap<String, u64> = HashMap::new();

        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            for i in 1..=100 {
                send_piece_to_stream(s, "boot-1", "turn-c", i);
            }
        }
        while assembled.len() < 100 {
            let f = read_frame(&mut client).unwrap().unwrap();
            if f["event"] == "live.piece" && f["data"]["data"]["turnId"] == "turn-c" {
                let d = &f["data"];
                assembled.push(d["data"]["payload"]["text"].as_str().unwrap().to_string());
                offsets.insert(
                    d["walKey"].as_str().unwrap().to_string(),
                    d["walOffset"].as_u64().unwrap(),
                );
            }
        }
        drop(client);

        // Simulate Nexus core restart: drop old core stream, bump daemonBootId to boot-2
        // with openTurns: [] — old boot-1 turn-c WAL must be pruned immediately.
        open_turns.lock().unwrap().clear();
        *current_boot.lock().unwrap() = "boot-2".to_string();
        write_mock_daemon_endpoint(home.path(), &daemon_sock, "boot-2");
        *active_live_stream.lock().unwrap() = None;

        // CoreLiveRunner auto-reconnects to restarted core and receives boot-2 snapshot!
        wait_live_connected(&active_live_stream);
        std::thread::sleep(Duration::from_millis(100));

        let (mut client2, sub2) = connect_real_bridge(&bridge_sock, op_token, &offsets);
        let stale_replayed = sub2["replay"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["turnId"] == "turn-c");
        assert!(
            !stale_replayed,
            "old boot-1 WAL absent from boot-2 openTurns must be pruned on reconnect"
        );
        let mut post_restart: Vec<String> = Vec::new();
        {
            let mut guard = active_live_stream.lock().unwrap();
            let s = guard.as_mut().unwrap();
            for i in 101..=200 {
                send_piece_to_stream(s, "boot-2", "turn-c", i);
            }
        }
        while post_restart.len() < 100 {
            let f = read_frame(&mut client2).unwrap().unwrap();
            if f["event"] == "live.piece" && f["data"]["data"]["turnId"] == "turn-c" {
                post_restart.push(f["data"]["data"]["payload"]["text"].as_str().unwrap().to_string());
            }
        }
        assert_eq!(
            post_restart,
            expected[100..].to_vec(),
            "Kill C (core restart to boot-2) must stream post-restart pieces cleanly"
        );
        drop(client2);
    }

    let _ = worker.kill();
    let _ = worker.wait();
    stop.store(true, Ordering::Relaxed);
    let _ = daemon_thread.join();
}

#[test]
fn subscribe_response_over_16_mib_splits_into_256k_pieces_and_reassembles() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use nexus_lens::socket_server::{MAX_FRAME_BYTES, MAX_PIECE_BYTES, split_response_frames};

    let home = tempdir().unwrap();
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));

    // 40 open WAL turns x ~450 KiB each (~18 MiB total), exceeding MAX_FRAME_BYTES (16 MiB)
    // even without any snapshot payload.
    let chunk_text = "X".repeat(450 * 1024);
    for i in 0..40usize {
        live.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_big",
            "liveSeq": (i + 1) as u64,
            "agentId": format!("a_big_{i}"),
            "sessionId": format!("s_big_{i}"),
            "step": 1,
            "streamEventId": (i + 1) as i64,
            "occurredAt": 1000 + i as i64,
            "data": {
                "pieceKind": "text",
                "turnId": format!("t_big_{i}"),
                "payload": { "text": chunk_text }
            }
        }));
    }

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let service = BridgeService::new_with_live(
        store,
        Arc::new(TestAuthority),
        Arc::clone(&hub),
        Arc::clone(&live),
    );
    let server = SocketServer::start(home.path(), service).unwrap();

    // First verify split_response_frames directly handles >16 MiB responses without rejecting them.
    let turns: Vec<Value> = live
        .wal
        .read_all_open(&HashMap::new())
        .into_iter()
        .map(|t| json!({ "walKey": t.wal_key, "frames": t.frames, "nextOffset": t.next_offset }))
        .collect();
    let full_resp = json!({
        "id": "sub-big-direct",
        "result": {
            "subscribed": true,
            "cutoffSeq": 40,
            "snapshot": Value::Null,
            "replay": turns,
        }
    });
    let raw_len = serde_json::to_vec(&full_resp).unwrap().len();
    assert!(
        raw_len > MAX_FRAME_BYTES,
        "test setup must exceed 16 MiB (got {raw_len} bytes)"
    );
    let pieces = split_response_frames(&full_resp, MAX_PIECE_BYTES)
        .expect("split_response_frames must split >16 MiB responses into 256 KiB pieces");
    assert!(pieces.len() > 64, "expected many 256 KiB pieces");
    for frame in &pieces {
        assert!(
            frame.len() <= MAX_PIECE_BYTES + 4,
            "each piece frame must stay <= MAX_PIECE_BYTES + 4 (got {})",
            frame.len()
        );
    }

    // Now verify over the real Unix socket that `live.subscribe` streams all pieces cleanly and
    // reassembles all 40 turns without error or disconnect, followed by live events in order.
    let mut client = connect_op(&server.socket_path);
    client
        .set_read_timeout(Some(Duration::from_secs(15)))
        .unwrap();

    send(
        &mut client,
        &json!({
            "id": "sub-big-sock",
            "method": "live.subscribe",
            "params": {}
        }),
    );

    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut piece_count = 0usize;
    loop {
        let msg = read_frame(&mut client)
            .expect("client must not be disconnected while receiving >16 MiB chunked subscribe")
            .expect("expected piece frame");
        assert_eq!(
            msg["id"], "sub-big-sock",
            "expected piece for live.subscribe, got: {msg}"
        );
        assert!(
            msg.get("error").is_none(),
            "live.subscribe over 16 MiB must not return an error: {msg}"
        );
        let piece = msg.get("piece").expect("expected chunked piece object");
        let idx = piece["index"].as_u64().unwrap() as usize;
        let total = piece["total"].as_u64().unwrap() as usize;
        if chunks.is_empty() {
            chunks.resize_with(total, Vec::new);
        }
        chunks[idx] = STANDARD
            .decode(piece["data"].as_str().unwrap())
            .expect("valid base64 chunk");
        piece_count += 1;
        if !piece["more"].as_bool().unwrap_or(false) {
            break;
        }
    }
    assert!(piece_count > 64);
    let joined: Vec<u8> = chunks.into_iter().flatten().collect();
    assert!(joined.len() > MAX_FRAME_BYTES);
    let reassembled: Value = serde_json::from_slice(&joined).expect("valid JSON reassembly");
    assert_eq!(reassembled["result"]["subscribed"], true);
    assert_eq!(
        reassembled["result"]["replay"].as_array().map(Vec::len),
        Some(40),
        "all 40 x 450 KiB WAL turns must arrive intact"
    );

    // Live frame emitted after subscribe must still arrive cleanly once ArmLive fires.
    live.ingest_core_frame(json!({
        "event": "live.piece",
        "bootId": "boot_big",
        "liveSeq": 41,
        "agentId": "a_after",
        "sessionId": "s_after",
        "step": 1,
        "streamEventId": 41,
        "occurredAt": 5000,
        "data": {
            "pieceKind": "text",
            "turnId": "t_after",
            "payload": { "text": "after-big-subscribe" }
        }
    }));
    let live_ev = read_frame(&mut client).unwrap().unwrap();
    assert_eq!(live_ev["event"], "live.piece");
    assert_eq!(
        live_ev["data"]["data"]["payload"]["text"],
        "after-big-subscribe"
    );
}

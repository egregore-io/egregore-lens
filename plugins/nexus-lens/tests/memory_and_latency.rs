#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::live_stream::LiveBridge;
use nexus_lens::live_wal::LiveWal;
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;

struct TestAuthority;

impl NexusAuthority for TestAuthority {
    fn verify_hello(&self, auth: &Value, _peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        if auth["kind"] == "operator" && auth["token"] == "nx_op_test" {
            return Ok(ConnectionIdentity::operator(
                "operator".into(),
                "boot-bench".into(),
                "tok".into(),
            ));
        }
        Err(Error::Refused("unauthorized", "bad secret".into()))
    }
    fn check_boot_id(&self, _identity: &ConnectionIdentity) -> Result<()> {
        Ok(())
    }
    fn forward_call(&self, _identity: &ConnectionIdentity, _call: Value) -> Result<Value> {
        Ok(json!({"ok": true}))
    }
}

fn read_vm_rss_kib() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                return rest.split_whitespace().next()?.parse::<u64>().ok();
            }
        }
    }
    None
}

fn send(s: &mut UnixStream, v: &Value) {
    s.write_all(&encode_frame(v).unwrap()).unwrap();
}

fn connect_op(sock: &std::path::Path) -> UnixStream {
    let mut s = UnixStream::connect(sock).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    send(
        &mut s,
        &json!({"type": "hello", "version": 1, "auth": {"kind": "operator", "token": "nx_op_test"}}),
    );
    let ack = read_frame(&mut s).unwrap().unwrap();
    assert_eq!(ack["identity"], "operator", "{ack}");
    s
}

#[test]
fn stale_large_wals_pruned_memory_stays_under_50mib_and_call_latency_measured() {
    let home = tempdir().unwrap();
    let wal_dir = home.path().join("lens-bridge").join("live-wal");
    std::fs::create_dir_all(&wal_dir).unwrap();

    // Seed one ~15 MiB stale previous-boot WAL plus 20 smaller stale WALs.
    let big_key = LiveWal::turn_key("s_stale_big", None, "t_stale_big");
    {
        let mut f = std::fs::File::create(wal_dir.join(format!("{big_key}.wal"))).unwrap();
        let chunk = "x".repeat(4096);
        for seq in 1..=3600u64 {
            let line = json!({
                "event": "live.piece",
                "bootId": "boot_old",
                "liveSeq": seq,
                "agentId": "a_old",
                "sessionId": "s_stale_big",
                "data": {"pieceKind": "text", "turnId": "t_stale_big", "pieceSeq": seq, "payload": {"text": chunk}}
            });
            writeln!(f, "{line}").unwrap();
        }
    }
    for i in 0..20u64 {
        let k = LiveWal::turn_key(&format!("s_old_{i}"), None, &format!("t_old_{i}"));
        let line = json!({
            "event": "live.piece",
            "bootId": "boot_old",
            "liveSeq": 1,
            "agentId": format!("a_old_{i}"),
            "sessionId": format!("s_old_{i}"),
            "data": {"pieceKind": "text", "turnId": format!("t_old_{i}"), "pieceSeq": 1, "payload": {"text": "stale"}}
        });
        std::fs::write(wal_dir.join(format!("{k}.wal")), format!("{line}\n")).unwrap();
    }

    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let hub = EventHub::new();
    let live = LiveBridge::new(home.path(), Arc::clone(&hub));
    let svc = BridgeService::new_with_live(store, Arc::new(TestAuthority), hub, Arc::clone(&live));
    let server = SocketServer::start(home.path(), svc).unwrap();

    // Streaming startup scan of ~15 MiB + 20 files stays well under 50 MiB RSS.
    if let Some(rss_kib) = read_vm_rss_kib() {
        eprintln!("bridge-bench: rss_after_startup_kib={rss_kib}");
        assert!(
            rss_kib < 50 * 1024,
            "expected startup RSS < 50 MiB, got {rss_kib} KiB"
        );
    }

    // Authoritative snapshot lists 20 live agents with open turns; all 21 stale files must vanish.
    let mut open_turns = Vec::new();
    for i in 0..20u64 {
        open_turns.push(json!({
            "agentId": format!("a_{i}"),
            "sessionId": format!("s_{i}"),
            "turnId": format!("t_{i}"),
            "startedAt": 1000,
            "frames": []
        }));
    }
    live.ingest_core_frame(json!({
        "event": "live.snapshot",
        "bootId": "boot_new",
        "liveSeq": 1,
        "occurredAt": 2000,
        "data": {"agents": [], "openTurns": open_turns, "recordedTurns": [], "queues": []}
    }));
    assert!(
        !wal_dir.join(format!("{big_key}.wal")).exists(),
        "stale 15 MiB WAL must be deleted immediately on live.snapshot"
    );
    let remaining_wals = std::fs::read_dir(&wal_dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".wal"))
        .count();
    assert_eq!(remaining_wals, 0, "expected 0 stale .wal files remaining");

    // Stream 100 pieces across each of 20 active agents (2,000 live pieces).
    for seq in 1..=100u64 {
        for i in 0..20u64 {
            live.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_new",
                "liveSeq": seq * 100 + i,
                "agentId": format!("a_{i}"),
                "sessionId": format!("s_{i}"),
                "occurredAt": 2000 + seq as i64,
                "data": {
                    "pieceKind": "text",
                    "turnId": format!("t_{i}"),
                    "pieceSeq": seq,
                    "payload": {"text": "active streaming chunk"}
                }
            }));
        }
    }

    if let Some(rss_kib) = read_vm_rss_kib() {
        eprintln!("bridge-bench: rss_with_20_active_agents_kib={rss_kib}");
        assert!(
            rss_kib < 50 * 1024,
            "expected steady RSS with 20 agents < 50 MiB, got {rss_kib} KiB"
        );
    }

    // Complete all 20 turns -> all 20 WAL files removed at once.
    for i in 0..20u64 {
        live.ingest_core_frame(json!({
            "event": "live.turn_recorded",
            "bootId": "boot_new",
            "liveSeq": 50_000 + i,
            "agentId": format!("a_{i}"),
            "sessionId": format!("s_{i}"),
            "turnId": format!("t_{i}"),
            "complete": true,
            "dropped": false,
            "occurredAt": 9000
        }));
    }
    let after_done = std::fs::read_dir(&wal_dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".wal"))
        .count();
    assert_eq!(after_done, 0, "all finished turn WALs must be gone");

    // Measure single-call latency (alone) over lens-bridge.sock.
    let mut solo = connect_op(&server.socket_path);
    let t0 = Instant::now();
    send(&mut solo, &json!({"id": 1, "method": "ping", "params": {}}));
    let resp = read_frame(&mut solo).unwrap().unwrap();
    assert_eq!(resp["result"]["ok"], true);
    let solo_us = t0.elapsed().as_micros();
    eprintln!("bridge-bench: single_call_us={solo_us}");
    drop(solo);

    // Measure 50 concurrent calls over lens-bridge.sock.
    let sock_path = server.socket_path.clone();
    let t_batch = Instant::now();
    let mut handles = Vec::new();
    for idx in 0..50u64 {
        let p = sock_path.clone();
        handles.push(std::thread::spawn(move || {
            let mut c = connect_op(&p);
            let ts = Instant::now();
            send(&mut c, &json!({"id": idx + 1, "method": "ping", "params": {}}));
            let r = read_frame(&mut c).unwrap().unwrap();
            assert_eq!(r["result"]["ok"], true);
            ts.elapsed().as_micros()
        }));
    }
    let mut lats: Vec<u128> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    let batch_ms = t_batch.elapsed().as_millis();
    lats.sort_unstable();
    eprintln!(
        "bridge-bench: concurrent_50_wall_ms={} p50_us={} p95_us={} max_us={}",
        batch_ms,
        lats[25],
        lats[47],
        lats[49]
    );

    server.shutdown();
}

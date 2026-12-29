#![cfg(unix)]

use nexus_lens::database::Store;
use nexus_lens::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use nexus_lens::socket_server::{
    BridgeService, EventHub, SocketServer, encode_frame, read_frame,
};
use nexus_lens::{Error, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;

struct ControlledAuthority {
    hold_slow: (Mutex<bool>, Condvar),
    slow_entered: (Mutex<bool>, Condvar),
    hold_cmd_a1: (Mutex<bool>, Condvar),
    cmd_a1_entered: (Mutex<bool>, Condvar),
    cmd_a1_finished: AtomicBool,
    cmd_a2_saw_a1_finished: AtomicBool,
    in_flight: AtomicUsize,
    peak_in_flight: AtomicUsize,
    hold_bulk: (Mutex<bool>, Condvar),
    bulk_entered: AtomicUsize,
}

impl ControlledAuthority {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            hold_slow: (Mutex::new(true), Condvar::new()),
            slow_entered: (Mutex::new(false), Condvar::new()),
            hold_cmd_a1: (Mutex::new(true), Condvar::new()),
            cmd_a1_entered: (Mutex::new(false), Condvar::new()),
            cmd_a1_finished: AtomicBool::new(false),
            cmd_a2_saw_a1_finished: AtomicBool::new(false),
            in_flight: AtomicUsize::new(0),
            peak_in_flight: AtomicUsize::new(0),
            hold_bulk: (Mutex::new(true), Condvar::new()),
            bulk_entered: AtomicUsize::new(0),
        })
    }

    fn wait_until_slow_entered(&self, timeout: Duration) -> bool {
        let (lock, cv) = &self.slow_entered;
        let guard = lock.lock().unwrap();
        let (guard, _) = cv
            .wait_timeout_while(guard, timeout, |entered| !*entered)
            .unwrap();
        *guard
    }

    fn release_slow(&self) {
        let (lock, cv) = &self.hold_slow;
        *lock.lock().unwrap() = false;
        cv.notify_all();
    }

    fn wait_until_cmd_a1_entered(&self, timeout: Duration) -> bool {
        let (lock, cv) = &self.cmd_a1_entered;
        let guard = lock.lock().unwrap();
        let (guard, _) = cv
            .wait_timeout_while(guard, timeout, |entered| !*entered)
            .unwrap();
        *guard
    }

    fn release_cmd_a1(&self) {
        let (lock, cv) = &self.hold_cmd_a1;
        *lock.lock().unwrap() = false;
        cv.notify_all();
    }

    fn release_bulk(&self) {
        let (lock, cv) = &self.hold_bulk;
        *lock.lock().unwrap() = false;
        cv.notify_all();
    }

    fn record_peak(&self, current: usize) {
        let mut prev = self.peak_in_flight.load(Ordering::SeqCst);
        while current > prev {
            match self.peak_in_flight.compare_exchange_weak(
                prev,
                current,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(actual) => prev = actual,
            }
        }
    }
}

impl NexusAuthority for ControlledAuthority {
    fn verify_hello(&self, auth: &Value, _peer_pid: Option<u32>) -> Result<ConnectionIdentity> {
        if auth["kind"] == "operator" && auth["token"] == "nx_op_valid_secret" {
            return Ok(ConnectionIdentity::operator(
                "operator".into(),
                "boot-concurrent".into(),
                "transport-tok".into(),
            ));
        }
        Err(Error::Refused("unauthorized", "bad operator secret".into()))
    }

    fn check_boot_id(&self, _identity: &ConnectionIdentity) -> Result<()> {
        Ok(())
    }

    fn forward_call(&self, identity: &ConnectionIdentity, call: Value) -> Result<Value> {
        if !identity.is_operator() {
            return Err(Error::Refused("forbidden", "operator only".into()));
        }
        let now_in_flight = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.record_peak(now_in_flight);

        let method = call["method"].as_str().unwrap_or("");
        let result = match method {
            "agent.acp.state" => {
                {
                    let (lock, cv) = &self.slow_entered;
                    *lock.lock().unwrap() = true;
                    cv.notify_all();
                }
                let (lock, cv) = &self.hold_slow;
                let guard = lock.lock().unwrap();
                let _ = cv
                    .wait_timeout_while(guard, Duration::from_secs(10), |held| *held)
                    .unwrap();
                Ok(json!({"method": "agent.acp.state", "slow": true}))
            }
            "bulk.slow" => {
                self.bulk_entered.fetch_add(1, Ordering::SeqCst);
                let (lock, cv) = &self.hold_bulk;
                let guard = lock.lock().unwrap();
                let _ = cv
                    .wait_timeout_while(guard, Duration::from_secs(5), |held| *held)
                    .unwrap();
                Ok(json!({"method": "bulk.slow", "tag": call["params"]["tag"]}))
            }
            "live.command" => {
                let call_id = call["params"]["callId"].as_str().unwrap_or("");
                if call_id == "cmd-a1" {
                    {
                        let (lock, cv) = &self.cmd_a1_entered;
                        *lock.lock().unwrap() = true;
                        cv.notify_all();
                    }
                    let (lock, cv) = &self.hold_cmd_a1;
                    let guard = lock.lock().unwrap();
                    let _ = cv
                        .wait_timeout_while(guard, Duration::from_secs(5), |held| *held)
                        .unwrap();
                    self.cmd_a1_finished.store(true, Ordering::SeqCst);
                } else if call_id == "cmd-a2" {
                    self.cmd_a2_saw_a1_finished
                        .store(self.cmd_a1_finished.load(Ordering::SeqCst), Ordering::SeqCst);
                }
                Ok(json!({"ok": true, "callId": call_id, "status": "done"}))
            }
            other => Ok(json!({"method": other, "tag": call["params"]["tag"]})),
        };

        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        result
    }
}

fn send_frame(stream: &mut UnixStream, v: &Value) {
    let bytes = encode_frame(v).unwrap();
    stream.write_all(&bytes).unwrap();
}

fn connect_operator(sock: &std::path::Path) -> UnixStream {
    let mut stream = UnixStream::connect(sock).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(12)))
        .unwrap();
    send_frame(
        &mut stream,
        &json!({
            "type": "hello",
            "version": 1,
            "capabilities": [],
            "auth": {"kind": "operator", "token": "nx_op_valid_secret"}
        }),
    );
    let ack = read_frame(&mut stream).unwrap().unwrap();
    assert_eq!(ack["type"], "hello");
    assert!(ack.get("error").is_none(), "unexpected hello error: {ack}");
    stream
}

#[test]
fn one_slow_query_held_ten_seconds_does_not_block_nine_fast_queries() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = ControlledAuthority::new();
    let hub = EventHub::new();
    let svc = BridgeService::new(store, auth.clone(), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut op = connect_operator(&server.socket_path);

    // 1. Send one slow query that holds for up to 10 seconds until released.
    send_frame(
        &mut op,
        &json!({
            "id": 1,
            "method": "core.query",
            "params": {"method": "agent.acp.state", "params": {"agentId": "agt_slow"}}
        }),
    );
    assert!(
        auth.wait_until_slow_entered(Duration::from_secs(2)),
        "slow query must enter forward_call"
    );

    // 2. While query #1 is held, send 9 unrelated queries on the SAME socket connection.
    let fast_methods = [
        "session.history",
        "agents.roster",
        "agent.doctor",
        "whoami",
        "harness.models",
        "local.sessionQueue.read",
        "channels.list",
        "accounts.list",
        "daemon.status",
    ];
    let started_fast = Instant::now();
    for (idx, method) in fast_methods.iter().enumerate() {
        let id = (idx + 2) as u64;
        send_frame(
            &mut op,
            &json!({
                "id": id,
                "method": "core.query",
                "params": {"method": method, "params": {"tag": id}}
            }),
        );
    }

    // 3. All 9 fast queries MUST answer in under 200ms while the slow query is still held.
    let mut fast_replies: HashMap<u64, Value> = HashMap::new();
    op.set_read_timeout(Some(Duration::from_millis(500)))
        .unwrap();
    while fast_replies.len() < fast_methods.len() {
        let frame = read_frame(&mut op)
            .expect("fast query timed out behind slow query")
            .expect("unexpected EOF");
        let id = frame["id"].as_u64().expect("numeric reply id");
        assert_ne!(id, 1, "slow query must still be held while fast queries reply");
        fast_replies.insert(id, frame);
    }
    let fast_elapsed = started_fast.elapsed();
    assert!(
        fast_elapsed < Duration::from_millis(200),
        "9 fast queries took {:?}, expected < 200ms while 10s query was held",
        fast_elapsed
    );
    for (idx, method) in fast_methods.iter().enumerate() {
        let id = (idx + 2) as u64;
        let reply = fast_replies.get(&id).expect("missing reply by id");
        assert_eq!(reply["result"]["method"], *method);
        assert_eq!(reply["result"]["tag"], id);
    }

    // 4. Release the slow query and confirm id=1 still arrives intact.
    auth.release_slow();
    op.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let slow_reply = read_frame(&mut op).unwrap().unwrap();
    assert_eq!(slow_reply["id"], 1);
    assert_eq!(slow_reply["result"]["slow"], true);
}

#[test]
fn signed_commands_preserve_per_agent_order_without_waiting_on_unrelated_work() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = ControlledAuthority::new();
    let hub = EventHub::new();
    let svc = BridgeService::new(store, auth.clone(), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut op = connect_operator(&server.socket_path);

    // Hold a slow query in flight.
    send_frame(
        &mut op,
        &json!({
            "id": 100,
            "method": "core.query",
            "params": {"method": "agent.acp.state", "params": {"agentId": "agt_slow"}}
        }),
    );
    assert!(auth.wait_until_slow_entered(Duration::from_secs(2)));

    // Send two signed live.commands to the SAME agent A, plus one to agent B, plus a fast query.
    send_frame(
        &mut op,
        &json!({
            "id": 101,
            "method": "live.command",
            "params": {
                "callId": "cmd-a1",
                "method": "chat.prompt",
                "params": {"agentId": "agt_a", "text": "first"},
                "operatorProof": {"sig": "stub"}
            }
        }),
    );
    assert!(auth.wait_until_cmd_a1_entered(Duration::from_secs(2)));

    send_frame(
        &mut op,
        &json!({
            "id": 102,
            "method": "live.command",
            "params": {
                "callId": "cmd-a2",
                "method": "chat.prompt",
                "params": {"agentId": "agt_a", "text": "second"},
                "operatorProof": {"sig": "stub"}
            }
        }),
    );
    send_frame(
        &mut op,
        &json!({
            "id": 103,
            "method": "live.command",
            "params": {
                "callId": "cmd-b1",
                "method": "chat.prompt",
                "params": {"agentId": "agt_b", "text": "other-agent"},
                "operatorProof": {"sig": "stub"}
            }
        }),
    );
    send_frame(
        &mut op,
        &json!({
            "id": 104,
            "method": "core.query",
            "params": {"method": "whoami", "params": {"tag": 104}}
        }),
    );

    // Unrelated agent B command (103) and fast query (104) MUST finish while both slow query (100)
    // and agent A's first command (101) are still held!
    let mut early: HashMap<u64, Value> = HashMap::new();
    op.set_read_timeout(Some(Duration::from_millis(500)))
        .unwrap();
    while early.len() < 2 {
        let frame = read_frame(&mut op)
            .expect("unrelated command/query blocked behind slow query or other agent")
            .expect("unexpected EOF");
        let id = frame["id"].as_u64().unwrap();
        assert!(
            id == 103 || id == 104,
            "only unrelated ids 103/104 should finish early, got {id}"
        );
        early.insert(id, frame);
    }

    // Now release cmd-a1; cmd-a2 must run strictly AFTER cmd-a1 finished.
    auth.release_cmd_a1();
    let mut order = Vec::new();
    op.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    while order.len() < 2 {
        let frame = read_frame(&mut op).unwrap().unwrap();
        let id = frame["id"].as_u64().unwrap();
        assert!(id == 101 || id == 102, "unexpected id {id}");
        order.push(id);
    }
    assert_eq!(order, vec![101, 102]);
    assert!(
        auth.cmd_a2_saw_a1_finished.load(Ordering::SeqCst),
        "second signed command to same agent started before first finished"
    );

    auth.release_slow();
    let slow_reply = read_frame(&mut op).unwrap().unwrap();
    assert_eq!(slow_reply["id"], 100);
}

#[test]
fn concurrent_queries_respect_bounded_parallelism_cap() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = ControlledAuthority::new();
    let hub = EventHub::new();
    let svc = BridgeService::new(store, auth.clone(), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut op = connect_operator(&server.socket_path);
    let total = 24u64;
    for id in 1..=total {
        send_frame(
            &mut op,
            &json!({
                "id": id,
                "method": "core.query",
                "params": {"method": "bulk.slow", "params": {"tag": id}}
            }),
        );
    }

    let wait_start = Instant::now();
    while auth.bulk_entered.load(Ordering::SeqCst) < 16 && wait_start.elapsed() < Duration::from_secs(2) {
        std::thread::sleep(Duration::from_millis(10));
    }
    // Give any excess worker a brief chance to run if unbounded.
    std::thread::sleep(Duration::from_millis(60));
    let peak = auth.peak_in_flight.load(Ordering::SeqCst);
    assert!(
        (2..=16).contains(&peak),
        "expected bounded concurrency in 2..=16, observed peak={peak}"
    );

    auth.release_bulk();
    let mut seen = HashMap::new();
    op.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    while seen.len() < total as usize {
        let frame = read_frame(&mut op).unwrap().unwrap();
        let id = frame["id"].as_u64().unwrap();
        seen.insert(id, frame);
    }
    assert_eq!(seen.len(), total as usize);
}

#[test]
fn jobs_update_with_name_and_jobs_pause_share_job_id_lane() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = ControlledAuthority::new();
    let hub = EventHub::new();
    let svc = BridgeService::new(store, auth.clone(), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut op = connect_operator(&server.socket_path);

    // Send jobs.update carrying both stable `id` and mutable display `name`, followed immediately
    // by jobs.pause carrying only `id`. Both MUST execute strictly in order on the same job lane.
    send_frame(
        &mut op,
        &json!({
            "id": 201,
            "method": "live.command",
            "params": {
                "callId": "cmd-a1",
                "method": "jobs.update",
                "params": {"id": "job_shared", "name": "Renamed Morning Check"},
                "operatorProof": {"sig": "stub"}
            }
        }),
    );
    assert!(auth.wait_until_cmd_a1_entered(Duration::from_secs(2)));

    send_frame(
        &mut op,
        &json!({
            "id": 202,
            "method": "live.command",
            "params": {
                "callId": "cmd-a2",
                "method": "jobs.pause",
                "params": {"id": "job_shared"},
                "operatorProof": {"sig": "stub"}
            }
        }),
    );

    // While jobs.update is still held, jobs.pause MUST NOT jump ahead on a separate lane.
    op.set_read_timeout(Some(Duration::from_millis(120)))
        .unwrap();
    let premature = read_frame(&mut op);
    assert!(
        premature.is_err(),
        "jobs.pause jumped ahead of jobs.update on a different lane: {:?}",
        premature
    );

    auth.release_cmd_a1();
    op.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let first = read_frame(&mut op).unwrap().unwrap();
    let second = read_frame(&mut op).unwrap().unwrap();
    assert_eq!(first["id"], 201);
    assert_eq!(second["id"], 202);
    assert!(
        auth.cmd_a2_saw_a1_finished.load(Ordering::SeqCst),
        "jobs.pause started before jobs.update finished"
    );
}

#[test]
fn queued_same_lane_commands_count_against_concurrency_permit_cap() {
    let home = tempdir().unwrap();
    let store = Arc::new(Mutex::new(Store::open(home.path()).unwrap()));
    let auth = ControlledAuthority::new();
    let hub = EventHub::new();
    let svc = BridgeService::new(store, auth.clone(), hub);
    let server = SocketServer::start(home.path(), svc).unwrap();

    let mut op = connect_operator(&server.socket_path);

    // 1. Hold command #1 on job lane `job_cap`.
    send_frame(
        &mut op,
        &json!({
            "id": 301,
            "method": "live.command",
            "params": {
                "callId": "cmd-a1",
                "method": "jobs.update",
                "params": {"id": "job_cap", "name": "Hold"},
                "operatorProof": {"sig": "stub"}
            }
        }),
    );
    assert!(auth.wait_until_cmd_a1_entered(Duration::from_secs(2)));

    // 2. Queue 15 more commands on the SAME lane (total 16 = MAX_CONCURRENT_REQUESTS).
    for idx in 0..15u64 {
        send_frame(
            &mut op,
            &json!({
                "id": 302 + idx,
                "method": "live.command",
                "params": {
                    "callId": format!("cmd-cap-{idx}"),
                    "method": "jobs.pause",
                    "params": {"id": "job_cap"},
                    "operatorProof": {"sig": "stub"}
                }
            }),
        );
    }

    // 3. Send a 17th request (fast query) right after the 16 same-lane commands.
    //    Because the 16 in-flight + queued commands hold all 16 permits, this 17th request
    //    MUST wait until a permit is freed instead of bypassing the cap.
    send_frame(
        &mut op,
        &json!({
            "id": 999,
            "method": "core.query",
            "params": {"method": "whoami", "params": {"tag": 999}}
        }),
    );

    op.set_read_timeout(Some(Duration::from_millis(150)))
        .unwrap();
    let premature = read_frame(&mut op);
    assert!(
        premature.is_err(),
        "17th request bypassed the 16-permit concurrency cap while 16 same-lane commands were queued: {:?}",
        premature
    );

    // 4. Release command #1; all 17 responses must complete cleanly without deadlock.
    auth.release_cmd_a1();
    op.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut seen = HashMap::new();
    while seen.len() < 17 {
        let frame = read_frame(&mut op).unwrap().unwrap();
        let id = frame["id"].as_u64().unwrap();
        seen.insert(id, frame);
    }
    assert!(seen.contains_key(&999));
    assert_eq!(seen.len(), 17);
}

//! Persistent bidirectional local socket for Lens (`lens-bridge.sock`).
//!
//! - First frame on every connection is `hello` (version + capabilities + caller proof verified once with Nexus).
//! - Large answers (>256 KiB) are sent in pieces of at most 256 KiB with live events interleaved between pieces.
//! - Slow listeners are dropped with a `live.gap` notice; the bridge never blocks on a client.
//! - Commands with an `idempotencyKey` are executed once, even across disconnects and reconnects.
//! - Coexists with the existing `--plugin-worker` stdio RPC so older Lens clients continue working.

use crate::database::Store;
#[cfg(unix)]
use crate::lifecycle::{BridgeLock, write_private_file};
use crate::live_stream::{CoreLiveStatus, LiveBridge};
use crate::nexus_ipc::{ConnectionIdentity, NexusAuthority};
use crate::plugin_registry;
use crate::sql_passthrough::SqlRouter;
use crate::{Error, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_PIECE_BYTES: usize = 256 * 1024;
pub const CLIENT_QUEUE_CAP: usize = 256;
pub const CLIENT_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
pub const MAX_CONCURRENT_REQUESTS: usize = 16;
const IDEMPOTENCY_CACHE_CAP: usize = 1024;
const IDEMPOTENCY_MAX_ENTRY_BYTES: usize = 256 * 1024;
const IDEMPOTENCY_MAX_TOTAL_BYTES: usize = 4 * 1024 * 1024;

pub const BASE_CAPABILITIES: &[&str] = &[
    "storage_v1",
    "piece_256k",
    "live_events",
    "live_wal",
    "agents",
    "history",
    "send",
    "messaging",
    "agent_lifecycle",
    "agent_health",
    "jobs",
    "daemon_status",
    "accounts",
    "approval_rules",
    "queue",
    "plugins",
    "core_commands",
    "operator_proof",
    "session_facts",
    "delivery_states",
];

type InFlightOutcome = std::result::Result<Value, (String, String)>;

#[derive(Clone)]
struct InFlightWaiter {
    intent_hash: String,
    result: Arc<(Mutex<Option<InFlightOutcome>>, Condvar)>,
}

enum IdempotencyEntry {
    InFlight(InFlightWaiter),
    Done {
        intent_hash: String,
        value: Value,
        approx_bytes: usize,
    },
    DoneNoPayload {
        intent_hash: String,
    },
}

enum IdempotencySlot {
    Run(InFlightWaiter),
    Wait(InFlightWaiter),
    Cached(Value),
    CompletedWithoutPayload,
    Conflict,
}

#[derive(Default)]
struct IdempotencyCache {
    entries: HashMap<String, IdempotencyEntry>,
    order: VecDeque<String>,
    total_bytes: usize,
}

impl IdempotencyCache {
    fn evict_done(&mut self, incoming_bytes: usize) {
        let mut checked = 0usize;
        let max_checks = self.order.len();
        while (self.order.len() >= IDEMPOTENCY_CACHE_CAP
            || self.total_bytes.saturating_add(incoming_bytes) > IDEMPOTENCY_MAX_TOTAL_BYTES)
            && checked < max_checks
        {
            checked += 1;
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            match self.entries.get(&oldest) {
                Some(IdempotencyEntry::Done { approx_bytes, .. }) => {
                    let freed = *approx_bytes;
                    self.entries.remove(&oldest);
                    self.total_bytes = self.total_bytes.saturating_sub(freed);
                }
                Some(IdempotencyEntry::DoneNoPayload { .. }) => {
                    if self.order.len() + 1 >= IDEMPOTENCY_CACHE_CAP {
                        self.entries.remove(&oldest);
                    } else {
                        self.order.push_back(oldest);
                    }
                }
                Some(IdempotencyEntry::InFlight(_)) => {
                    self.order.push_back(oldest);
                }
                None => {}
            }
        }
    }

    fn acquire(&mut self, key: String, intent_hash: String) -> IdempotencySlot {
        match self.entries.get(&key) {
            Some(IdempotencyEntry::Done {
                intent_hash: existing,
                value,
                ..
            }) => {
                if existing != &intent_hash {
                    return IdempotencySlot::Conflict;
                }
                IdempotencySlot::Cached(value.clone())
            }
            Some(IdempotencyEntry::DoneNoPayload {
                intent_hash: existing,
            }) => {
                if existing != &intent_hash {
                    return IdempotencySlot::Conflict;
                }
                IdempotencySlot::CompletedWithoutPayload
            }
            Some(IdempotencyEntry::InFlight(waiter)) => {
                if waiter.intent_hash != intent_hash {
                    return IdempotencySlot::Conflict;
                }
                IdempotencySlot::Wait(waiter.clone())
            }
            None => {
                self.evict_done(0);
                let waiter = InFlightWaiter {
                    intent_hash,
                    result: Arc::new((Mutex::new(None), Condvar::new())),
                };
                self.order.push_back(key.clone());
                self.entries.insert(key, IdempotencyEntry::InFlight(waiter.clone()));
                IdempotencySlot::Run(waiter)
            }
        }
    }

    fn finish_ok(&mut self, key: &str, intent_hash: String, value: Value, waiter: &InFlightWaiter) {
        let approx_bytes = serde_json::to_vec(&value).map_or(usize::MAX, |b| b.len());
        if approx_bytes <= IDEMPOTENCY_MAX_ENTRY_BYTES {
            self.evict_done(approx_bytes);
            if self.total_bytes.saturating_add(approx_bytes) <= IDEMPOTENCY_MAX_TOTAL_BYTES {
                self.total_bytes = self.total_bytes.saturating_add(approx_bytes);
                self.entries.insert(
                    key.to_string(),
                    IdempotencyEntry::Done {
                        intent_hash,
                        value: value.clone(),
                        approx_bytes,
                    },
                );
            } else {
                // Keep bounded completion receipt so repeats/conflicts never re-execute.
                self.entries
                    .insert(key.to_string(), IdempotencyEntry::DoneNoPayload { intent_hash });
            }
        } else {
            // Keep bounded completion receipt so repeats/conflicts never re-execute.
            self.entries
                .insert(key.to_string(), IdempotencyEntry::DoneNoPayload { intent_hash });
        }
        let (lock, cv) = &*waiter.result;
        *lock.lock().unwrap_or_else(|e| e.into_inner()) = Some(Ok(value));
        cv.notify_all();
    }

    fn finish_err(&mut self, key: &str, kind: String, msg: String, waiter: &InFlightWaiter) {
        self.entries.remove(key);
        let (lock, cv) = &*waiter.result;
        *lock.lock().unwrap_or_else(|e| e.into_inner()) = Some(Err((kind, msg)));
        cv.notify_all();
    }
}

/// Per-connection outbound queue that strictly prioritizes live events over
/// 256 KiB response pieces, holds `live.*` frames behind the `live.subscribe`
/// response until the replay handoff completes, and drops slow listeners
/// without ever blocking.
pub struct ClientQueue {
    inner: Mutex<QueueState>,
    wake: Condvar,
}

enum ResponseEntry {
    Frame(Vec<u8>),
    Chunked(ChunkedResponse),
    ArmLive,
}

struct ChunkedResponse {
    id: Value,
    raw: Vec<u8>,
    raw_chunk_cap: usize,
    next_idx: usize,
    total: usize,
}

impl ChunkedResponse {
    fn next_frame(&mut self) -> Result<Option<Vec<u8>>> {
        if self.next_idx >= self.total {
            return Ok(None);
        }
        let start = self.next_idx * self.raw_chunk_cap;
        let end = (start + self.raw_chunk_cap).min(self.raw.len());
        let piece = json!({
            "id": self.id,
            "piece": {
                "index": self.next_idx,
                "total": self.total,
                "more": self.next_idx + 1 < self.total,
                "encoding": "base64",
                "data": STANDARD.encode(&self.raw[start..end]),
            }
        });
        self.next_idx += 1;
        encode_frame(&piece).map(Some)
    }
}

struct QueueState {
    live: VecDeque<Vec<u8>>,
    pending_live: VecDeque<Vec<u8>>,
    live_armed: bool,
    responses: VecDeque<ResponseEntry>,
    closed: bool,
    gap_dropped: bool,
}

impl ClientQueue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(QueueState {
                live: VecDeque::new(),
                pending_live: VecDeque::new(),
                live_armed: false,
                responses: VecDeque::new(),
                closed: false,
                gap_dropped: false,
            }),
            wake: Condvar::new(),
        })
    }

    #[cfg(test)]
    pub(crate) fn new_for_test() -> Arc<Self> {
        let q = Self::new();
        q.inner.lock().unwrap().live_armed = true;
        q
    }

    #[cfg(test)]
    pub(crate) fn drain_live_for_test(&self) -> Vec<Vec<u8>> {
        let mut st = self.inner.lock().unwrap();
        let mut out = Vec::new();
        while let Some(frame) = st.pending_live.pop_front() {
            out.push(frame);
        }
        while let Some(frame) = st.live.pop_front() {
            out.push(frame);
        }
        out
    }

    fn disarm_live(&self) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.live_armed = false;
        st.pending_live.clear();
    }

    /// Non-blocking enqueue of a general event (e.g. `data.saved`). If the
    /// client is slow (queue full), marks the connection for gap+drop.
    fn try_push_live(&self, frame: Vec<u8>) -> bool {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed || st.gap_dropped {
            return false;
        }
        if st.live.len() + st.pending_live.len() >= CLIENT_QUEUE_CAP {
            st.gap_dropped = true;
            st.live.clear();
            st.pending_live.clear();
            st.responses.clear();
            self.wake.notify_all();
            return false;
        }
        st.live.push_back(frame);
        self.wake.notify_one();
        true
    }

    /// Non-blocking enqueue of a `live.*` stream frame. While `live_armed` is
    /// false (the `live.subscribe` response is still being written), frames
    /// buffer in `pending_live` so the replay response is always delivered
    /// before any subsequent live frame.
    fn try_push_live_stream(&self, frame: Vec<u8>) -> bool {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed || st.gap_dropped {
            return false;
        }
        if st.live.len() + st.pending_live.len() >= CLIENT_QUEUE_CAP {
            st.gap_dropped = true;
            st.live.clear();
            st.pending_live.clear();
            st.responses.clear();
            self.wake.notify_all();
            return false;
        }
        if st.live_armed {
            st.live.push_back(frame);
            self.wake.notify_one();
        } else {
            st.pending_live.push_back(frame);
        }
        true
    }

    fn push_response_entry(&self, entry: ResponseEntry, arm_live: bool) -> bool {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.closed || st.gap_dropped {
            return false;
        }
        let needed = 1 + usize::from(arm_live);
        if st.responses.len() + needed > CLIENT_QUEUE_CAP * 4 {
            st.gap_dropped = true;
            st.live.clear();
            st.pending_live.clear();
            st.responses.clear();
            self.wake.notify_all();
            return false;
        }
        st.responses.push_back(entry);
        if arm_live {
            st.responses.push_back(ResponseEntry::ArmLive);
        }
        self.wake.notify_one();
        true
    }

    fn close(&self) {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        self.wake.notify_all();
    }

    /// Pops next frame: armed live events ALWAYS win over response pieces so a
    /// large response never delays a live chat piece, while `ArmLive` ensures
    /// the `live.subscribe` response completes before `pending_live` drains.
    fn pop_next(&self) -> QueueItem {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if st.gap_dropped {
                st.closed = true;
                return QueueItem::GapDrop;
            }
            if let Some(frame) = st.live.pop_front() {
                return QueueItem::Frame(frame);
            }
            if let Some(entry) = st.responses.pop_front() {
                match entry {
                    ResponseEntry::Frame(frame) => return QueueItem::Frame(frame),
                    ResponseEntry::Chunked(mut chunked) => {
                        let next = chunked.next_frame();
                        if chunked.next_idx < chunked.total {
                            st.responses.push_front(ResponseEntry::Chunked(chunked));
                        }
                        match next {
                            Ok(Some(frame)) => return QueueItem::Frame(frame),
                            Ok(None) => continue,
                            Err(_) => {
                                st.gap_dropped = true;
                                st.closed = true;
                                return QueueItem::GapDrop;
                            }
                        }
                    }
                    ResponseEntry::ArmLive => {
                        st.live_armed = true;
                        while let Some(f) = st.pending_live.pop_front() {
                            st.live.push_back(f);
                        }
                        continue;
                    }
                }
            }
            if st.closed {
                return QueueItem::Closed;
            }
            st = self.wake.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }
}

enum QueueItem {
    Frame(Vec<u8>),
    GapDrop,
    Closed,
}

struct RegisteredClient {
    id: u64,
    operator_only: bool,
    queue: Arc<ClientQueue>,
}

struct LiveSubscriber {
    id: u64,
    min_bridge_seq: u64,
    queue: Arc<ClientQueue>,
}

/// Non-blocking fan-out hub for storage events (`data.saved`) and live chat
/// stream events (`live.*`, delivered only to explicit `live.subscribe` callers).
#[derive(Default)]
pub struct EventHub {
    next_id: AtomicU64,
    clients: Mutex<Vec<RegisteredClient>>,
    live_clients: Mutex<Vec<LiveSubscriber>>,
}

impl EventHub {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn register(&self, operator_only: bool, queue: Arc<ClientQueue>) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.push(RegisteredClient {
            id,
            operator_only,
            queue,
        });
        id
    }

    fn unregister(&self, id: u64) {
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.retain(|c| c.id != id);
    }

    pub fn register_live(&self, queue: Arc<ClientQueue>, min_bridge_seq: u64) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let mut live = self.live_clients.lock().unwrap_or_else(|e| e.into_inner());
        live.push(LiveSubscriber {
            id,
            min_bridge_seq,
            queue,
        });
        id
    }

    pub fn unregister_live(&self, id: u64) {
        let mut live = self.live_clients.lock().unwrap_or_else(|e| e.into_inner());
        live.retain(|c| c.id != id);
    }

    /// Broadcast a general event frame (e.g. `data.saved`) to all operator
    /// subscribers without ever blocking.
    pub fn publish_event(&self, event_name: &str, data: Value) {
        let frame = match encode_frame(&json!({
            "event": event_name,
            "data": data,
        })) {
            Ok(f) => f,
            Err(_) => return,
        };
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.retain(|c| !c.operator_only || c.queue.try_push_live(frame.clone()));
    }

    /// Broadcast a `live.*` stream frame strictly to clients registered via
    /// `live.subscribe` whose `min_bridge_seq <= bridge_seq`.
    pub fn publish_live(&self, event_name: &str, data: Value, bridge_seq: u64) {
        let frame = match encode_frame(&json!({
            "event": event_name,
            "data": data,
        })) {
            Ok(f) => f,
            Err(_) => return,
        };
        let mut live = self.live_clients.lock().unwrap_or_else(|e| e.into_inner());
        live.retain(|c| {
            if bridge_seq < c.min_bridge_seq {
                true
            } else {
                c.queue.try_push_live_stream(frame.clone())
            }
        });
    }
}

/// Shared state served by the bridge socket and worker stdio alike.
pub struct BridgeService {
    pub home: Option<PathBuf>,
    pub store: Arc<Mutex<Store>>,
    pub authority: Arc<dyn NexusAuthority>,
    pub hub: Arc<EventHub>,
    pub live: Option<Arc<LiveBridge>>,
    pub sql: Option<Arc<SqlRouter>>,
    idempotency: Mutex<IdempotencyCache>,
    next_conn_id: AtomicU64,
    pub max_piece_bytes: usize,
}

fn log_startup_registry_drift(store: &Arc<Mutex<Store>>, home: &Path) {
    let db = store.lock().unwrap_or_else(|e| e.into_inner());
    match plugin_registry::verify(db.conn(), home) {
        Ok(report) => {
            if report["ok"] != true {
                eprintln!("lens-bridge: plugin table registry drift detected: {report}");
            }
        }
        Err(err) => {
            eprintln!("lens-bridge: plugin table registry verification failed: {err}");
        }
    }
}

impl BridgeService {
    pub fn new(
        store: Arc<Mutex<Store>>,
        authority: Arc<dyn NexusAuthority>,
        hub: Arc<EventHub>,
    ) -> Arc<Self> {
        Arc::new(Self {
            home: None,
            store,
            authority,
            hub,
            live: None,
            sql: None,
            idempotency: Mutex::new(IdempotencyCache::default()),
            next_conn_id: AtomicU64::new(1),
            max_piece_bytes: MAX_PIECE_BYTES,
        })
    }

    pub fn new_with_live(
        store: Arc<Mutex<Store>>,
        authority: Arc<dyn NexusAuthority>,
        hub: Arc<EventHub>,
        live: Arc<LiveBridge>,
    ) -> Arc<Self> {
        Arc::new(Self {
            home: None,
            store,
            authority,
            hub,
            live: Some(live),
            sql: None,
            idempotency: Mutex::new(IdempotencyCache::default()),
            next_conn_id: AtomicU64::new(1),
            max_piece_bytes: MAX_PIECE_BYTES,
        })
    }

    pub fn new_full(
        home: &Path,
        store: Arc<Mutex<Store>>,
        authority: Arc<dyn NexusAuthority>,
        hub: Arc<EventHub>,
        live: Arc<LiveBridge>,
    ) -> Arc<Self> {
        log_startup_registry_drift(&store, home);
        let sql = SqlRouter::with_registry(home, Arc::clone(&hub), Arc::clone(&store));
        Arc::new(Self {
            home: Some(home.to_path_buf()),
            store,
            authority,
            hub,
            live: Some(live),
            sql: Some(sql),
            idempotency: Mutex::new(IdempotencyCache::default()),
            next_conn_id: AtomicU64::new(1),
            max_piece_bytes: MAX_PIECE_BYTES,
        })
    }

    pub fn new_with_sql(
        home: &Path,
        store: Arc<Mutex<Store>>,
        authority: Arc<dyn NexusAuthority>,
        hub: Arc<EventHub>,
    ) -> Arc<Self> {
        log_startup_registry_drift(&store, home);
        let sql = SqlRouter::with_registry(home, Arc::clone(&hub), Arc::clone(&store));
        Arc::new(Self {
            home: Some(home.to_path_buf()),
            store,
            authority,
            hub,
            live: None,
            sql: Some(sql),
            idempotency: Mutex::new(IdempotencyCache::default()),
            next_conn_id: AtomicU64::new(1),
            max_piece_bytes: MAX_PIECE_BYTES,
        })
    }

    pub fn with_max_piece_bytes(
        store: Arc<Mutex<Store>>,
        authority: Arc<dyn NexusAuthority>,
        hub: Arc<EventHub>,
        max_piece_bytes: usize,
    ) -> Arc<Self> {
        Arc::new(Self {
            home: None,
            store,
            authority,
            hub,
            live: None,
            sql: None,
            idempotency: Mutex::new(IdempotencyCache::default()),
            next_conn_id: AtomicU64::new(1),
            max_piece_bytes: max_piece_bytes.clamp(64, MAX_PIECE_BYTES),
        })
    }

    pub fn capabilities(&self) -> Vec<&'static str> {
        let mut caps = match self.live.as_ref() {
            None => BASE_CAPABILITIES.to_vec(),
            Some(live) => {
                let mut out = vec![
                    "storage_v1",
                    "piece_256k",
                    "live_events",
                    "live_wal",
                    "live_wal_read",
                    "send",
                    "core_commands",
                    "operator_proof",
                    "session_facts",
                    "delivery_states",
                ];
                if live.supports_event("live.agent_health") {
                    out.extend_from_slice(&[
                        "agents",
                        "history",
                        "agent_lifecycle",
                        "agent_health",
                        "jobs",
                        "daemon_status",
                    ]);
                }
                if live.has_core_capability("queue") {
                    out.push("queue");
                }
                if live.supports_event("live.message") {
                    out.push("messaging");
                }
                if live.supports_event("live.accounts") {
                    out.push("accounts");
                }
                if live.supports_event("live.approval_rules") {
                    out.push("approval_rules");
                }
                if live.supports_event("live.plugins") {
                    out.push("plugins");
                }
                out
            }
        };
        if self.sql.is_some() {
            caps.push("sql_passthrough");
        }
        if self.home.is_some() {
            caps.push("plugin_registry");
        }
        caps
    }

    fn handle_request(
        &self,
        conn_id: u64,
        identity: &ConnectionIdentity,
        req: &Value,
        queue: &Arc<ClientQueue>,
        live_sub_id: &mut Option<u64>,
    ) -> (Value, bool) {
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req["method"].as_str().unwrap_or("");
        let params = &req["params"];

        if method == "ping" {
            return (json!({"id": id, "result": {"ok": true}}), false);
        }

        if let Err(err) = self.authority.check_boot_id(identity) {
            return (error_frame(id, err), false);
        }

        if !identity.is_operator() {
            eprintln!(
                "lens-bridge: refused operator-only method '{}' for agent '{}'",
                method, identity.name
            );
            return (
                error_frame(
                    id,
                    Error::Refused("forbidden", "requires the local operator".into()),
                ),
                false,
            );
        }

        if method == "live.subscribe" {
            let Some(ref live) = self.live else {
                return (
                    error_frame(
                        id,
                        Error::Unavailable("live stream bridge not initialized".into()),
                    ),
                    false,
                );
            };
            let mut from_offsets: HashMap<String, u64> = HashMap::new();
            if let Some(obj) = params["fromOffsets"].as_object() {
                for (k, v) in obj {
                    if let Some(n) = v.as_u64() {
                        from_offsets.insert(k.clone(), n);
                    }
                }
            }
            if let Some(prev) = live_sub_id.take() {
                self.hub.unregister_live(prev);
            }
            queue.disarm_live();
            return match live.subscribe_client(Arc::clone(queue), &from_offsets) {
                Ok((sub_id, result)) => {
                    *live_sub_id = Some(sub_id);
                    (json!({"id": id, "result": result}), true)
                }
                Err(err) => (error_frame(id, err), false),
            };
        }

        if method == "live.wal.read" {
            let Some(ref live) = self.live else {
                return (
                    error_frame(
                        id,
                        Error::Unavailable("live stream bridge not initialized".into()),
                    ),
                    false,
                );
            };
            let sid = params["sessionId"].as_str().unwrap_or("").trim();
            if sid.is_empty() {
                return (error_frame(id, Error::invalid("sessionId required")), false);
            }
            return match live.read_session_wal(sid) {
                Ok(result) => (json!({"id": id, "result": result}), false),
                Err(err) => (error_frame(id, err), false),
            };
        }

        if method == "session.facts" {
            let sid = params["sessionId"].as_str().unwrap_or("").trim();
            if sid.is_empty() {
                return (error_frame(id, Error::invalid("sessionId required")), false);
            }
            let limit = params["limit"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(200);
            let working_since = self.live.as_ref().and_then(|l| l.working_since(sid));
            let files = {
                let store = self.store.lock().unwrap_or_else(|e| e.into_inner());
                match store.list_session_files(sid, limit) {
                    Ok(f) => f,
                    Err(err) => return (error_frame(id, err), false),
                }
            };
            return (
                json!({
                    "id": id,
                    "result": {
                        "sessionId": sid,
                        "workingSince": working_since,
                        "files": files,
                        "filesScope": "session",
                    }
                }),
                false,
            );
        }

        if method == "session.compact" {
            let call = if let Some(proof) = params.get("operatorProof") {
                let inner_params = if let Some(nested) = params.get("params").filter(|v| v.is_object()) {
                    nested.clone()
                } else {
                    let mut obj = serde_json::Map::new();
                    if let Some(map) = params.as_object() {
                        for (k, v) in map {
                            if !matches!(k.as_str(), "callId" | "operatorProof" | "method") {
                                obj.insert(k.clone(), v.clone());
                            }
                        }
                    }
                    Value::Object(obj)
                };
                json!({
                    "mode": "query",
                    "method": "live.command",
                    "params": {
                        "callId": params["callId"],
                        "method": "chat.compact",
                        "params": inner_params,
                        "operatorProof": proof,
                    }
                })
            } else {
                let cmd_id = params["callId"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| format!("compact-{}-{}", std::process::id(), conn_id));
                json!({
                    "mode": "command",
                    "commandId": cmd_id,
                    "kind": "harness.compact",
                    "params": params,
                })
            };
            return match self.authority.forward_call(identity, call) {
                Ok(result) => (json!({"id": id, "result": result}), false),
                Err(err) => (error_frame(id, err), false),
            };
        }

        if method == "live.command" || method == "live.command.status" {
            // Pass-through unchanged so Nexus verifies the client's signed
            // operatorProof and deduplicates by callId directly.
            let call = json!({
                "mode": "query",
                "method": method,
                "params": params,
            });
            return match self.authority.forward_call(identity, call) {
                Ok(result) => (json!({"id": id, "result": result}), false),
                Err(err) => (error_frame(id, err), false),
            };
        }

        if let Some(reg_method) = method.strip_prefix("registry.") {
            let Some(ref home) = self.home else {
                return (
                    error_frame(
                        id,
                        Error::Refused(
                            "disabled",
                            "plugin table registry is not initialized".into(),
                        ),
                    ),
                    false,
                );
            };
            if reg_method == "remove"
                && params["confirmed"].as_bool() == Some(true)
                && let (Some(router), Some(plugin), Some(store_name)) = (
                    self.sql.as_ref(),
                    params["plugin"].as_str(),
                    params["store"].as_str(),
                )
            {
                router.close_store(plugin, store_name);
            }
            let db = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let res = match reg_method {
                "sync" => plugin_registry::sync_manifest(db.conn(), home, params),
                "list" => plugin_registry::list_tables(db.conn(), params),
                "verify" => plugin_registry::verify(db.conn(), home),
                "set_enabled" => plugin_registry::set_enabled(db.conn(), params),
                "remove" => plugin_registry::remove(db.conn(), home, params),
                _ => Err(Error::invalid(format!("unknown registry method '{reg_method}'"))),
            };
            return match res {
                Ok(result) => (json!({"id": id, "result": result}), false),
                Err(err) => (error_frame(id, err), false),
            };
        }

        if let Some(sql_method) = method.strip_prefix("sql.") {
            let Some(ref router) = self.sql else {
                return (
                    error_frame(
                        id,
                        Error::Refused("disabled", "SQL pass-through is disabled by default".into()),
                    ),
                    false,
                );
            };
            return match router.dispatch(conn_id, sql_method, params) {
                Ok(result) => (json!({"id": id, "result": result}), false),
                Err(err) => (error_frame(id, err), false),
            };
        }

        if let Some(storage_method) = method.strip_prefix("storage.") {
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            let resp = match store.request(storage_method, params) {
                Ok(result) => {
                    if matches!(storage_method, "batch" | "tables")
                        && let Some(pos) = result.get("savedPosition").and_then(Value::as_i64)
                    {
                        self.hub.publish_event(
                            "data.saved",
                            json!({
                                "plugin": "lens",
                                "subject": params["subject"],
                                "savedPosition": pos,
                                "revision": result["revision"],
                            }),
                        );
                    }
                    json!({"id": id, "result": result})
                }
                Err(err) => error_frame(id, err),
            };
            return (resp, false);
        }

        if method == "core.command" || method == "core.query" {
            let idem_key = req["idempotencyKey"]
                .as_str()
                .or_else(|| params["idempotencyKey"].as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| format!("{}:{s}", identity.daemon_boot_id));

            let mut call = params.clone();
            if let Some(obj) = call.as_object_mut() {
                obj.remove("idempotencyKey");
                if !obj.contains_key("mode") {
                    obj.insert(
                        "mode".into(),
                        json!(if method == "core.command" { "command" } else { "query" }),
                    );
                }
            }

            let intent_hash = format!(
                "{:x}",
                Sha256::digest(json!([method, &call]).to_string().as_bytes())
            );

            let active_waiter = if let Some(ref key) = idem_key {
                let slot = self
                    .idempotency
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .acquire(key.clone(), intent_hash.clone());
                match slot {
                    IdempotencySlot::Cached(cached) => {
                        return (json!({"id": id, "result": cached}), false);
                    }
                    IdempotencySlot::CompletedWithoutPayload => {
                        return (
                            error_frame(
                                id,
                                Error::Refused(
                                    "idempotency_result_too_large",
                                    "request already completed; response exceeded replay cache limit".into(),
                                ),
                            ),
                            false,
                        );
                    }
                    IdempotencySlot::Conflict => {
                        return (
                            error_frame(
                                id,
                                Error::Refused(
                                    "idempotency_conflict",
                                    "idempotencyKey already used for a different request".into(),
                                ),
                            ),
                            false,
                        );
                    }
                    IdempotencySlot::Wait(waiter) => {
                        let (lock, cv) = &*waiter.result;
                        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                        while guard.is_none() {
                            guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                        }
                        let resp = match guard.as_ref().unwrap() {
                            Ok(v) => json!({"id": id, "result": v}),
                            Err((k, m)) => json!({"id": id, "error": {"kind": k, "message": m}}),
                        };
                        return (resp, false);
                    }
                    IdempotencySlot::Run(waiter) => Some(waiter),
                }
            } else {
                None
            };

            let resp = match self.authority.forward_call(identity, call) {
                Ok(result) => {
                    if let (Some(key), Some(waiter)) = (idem_key.as_deref(), active_waiter.as_ref())
                    {
                        self.idempotency
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .finish_ok(key, intent_hash, result.clone(), waiter);
                    }
                    json!({"id": id, "result": result})
                }
                Err(err) => {
                    let frame = error_frame(id, err);
                    if let (Some(key), Some(waiter)) = (idem_key.as_deref(), active_waiter.as_ref())
                    {
                        let k = frame["error"]["kind"]
                            .as_str()
                            .unwrap_or("unavailable")
                            .to_string();
                        let m = frame["error"]["message"]
                            .as_str()
                            .unwrap_or("request failed")
                            .to_string();
                        self.idempotency
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .finish_err(key, k, m, waiter);
                    }
                    frame
                }
            };
            return (resp, false);
        }

        (
            error_frame(id, Error::invalid(format!("unknown method '{method}'"))),
            false,
        )
    }
}

fn error_frame(id: Value, err: Error) -> Value {
    match err {
        Error::Refused(kind, message) => {
            json!({"id": id, "error": {"kind": kind, "message": message}})
        }
        Error::Unavailable(message) => {
            json!({"id": id, "error": {"kind": "unavailable", "message": message}})
        }
    }
}

pub fn encode_frame(value: &Value) -> Result<Vec<u8>> {
    let body =
        serde_json::to_vec(value).map_err(|_| Error::Unavailable("cannot encode frame".into()))?;
    if body.len() > MAX_FRAME_BYTES {
        return Err(Error::invalid("frame exceeds 16 MiB limit"));
    }
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

#[derive(Default)]
pub struct FrameReader {
    hdr: [u8; 4],
    hdr_read: usize,
    body: Vec<u8>,
    body_read: usize,
}

impl FrameReader {
    pub fn new() -> Self {
        Self {
            hdr: [0u8; 4],
            hdr_read: 0,
            body: Vec::new(),
            body_read: 0,
        }
    }

    pub fn read_next(&mut self, reader: &mut impl Read) -> std::io::Result<Option<Value>> {
        while self.hdr_read < 4 {
            match reader.read(&mut self.hdr[self.hdr_read..]) {
                Ok(0) => {
                    if self.hdr_read == 0 {
                        return Ok(None);
                    }
                    self.reset();
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "eof mid-frame header",
                    ));
                }
                Ok(n) => self.hdr_read += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        if self.body.is_empty() {
            let len = u32::from_be_bytes(self.hdr) as usize;
            if len == 0 || len > MAX_FRAME_BYTES {
                self.reset();
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "invalid frame length",
                ));
            }
            self.body = vec![0u8; len];
            self.body_read = 0;
        }
        while self.body_read < self.body.len() {
            match reader.read(&mut self.body[self.body_read..]) {
                Ok(0) => {
                    self.reset();
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "eof mid-frame payload",
                    ));
                }
                Ok(n) => self.body_read += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        let parsed = serde_json::from_slice(&self.body)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
        self.reset();
        parsed.map(Some)
    }

    fn reset(&mut self) {
        self.hdr_read = 0;
        self.body.clear();
        self.body_read = 0;
    }
}

pub fn read_frame(reader: &mut impl Read) -> std::io::Result<Option<Value>> {
    let mut hdr = [0u8; 4];
    match reader.read_exact(&mut hdr) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(hdr) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "invalid frame length",
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    let val: Value = serde_json::from_slice(&buf)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    Ok(Some(val))
}

fn piece_raw_chunk_cap(id: &Value, max_piece_bytes: usize) -> usize {
    let piece_cap = max_piece_bytes.min(MAX_FRAME_BYTES);
    let id_overhead = serde_json::to_vec(id).map(|v| v.len()).unwrap_or(16);
    ((piece_cap.saturating_sub(256 + id_overhead)) * 3 / 4).max(32)
}

fn prepare_response_entry(resp: &Value, max_piece_bytes: usize) -> Result<ResponseEntry> {
    let raw = serde_json::to_vec(resp)
        .map_err(|_| Error::Unavailable("cannot encode response".into()))?;
    let piece_cap = max_piece_bytes.min(MAX_FRAME_BYTES);
    if raw.len() <= piece_cap {
        let mut out = Vec::with_capacity(4 + raw.len());
        out.extend_from_slice(&(raw.len() as u32).to_be_bytes());
        out.extend_from_slice(&raw);
        return Ok(ResponseEntry::Frame(out));
    }
    let id = resp.get("id").cloned().unwrap_or(Value::Null);
    let raw_chunk_cap = piece_raw_chunk_cap(&id, piece_cap);
    let total = raw.len().div_ceil(raw_chunk_cap).max(1);
    Ok(ResponseEntry::Chunked(ChunkedResponse {
        id,
        raw,
        raw_chunk_cap,
        next_idx: 0,
        total,
    }))
}

/// Split a response into <= `max_piece_bytes` wire frames. Small responses go as a
/// single frame; large responses (including payloads larger than `MAX_FRAME_BYTES`)
/// go as base64-encoded UTF-8 JSON pieces so live events can interleave between pieces.
pub fn split_response_frames(resp: &Value, max_piece_bytes: usize) -> Result<Vec<Vec<u8>>> {
    match prepare_response_entry(resp, max_piece_bytes)? {
        ResponseEntry::Frame(frame) => Ok(vec![frame]),
        ResponseEntry::Chunked(mut chunked) => {
            let mut frames = Vec::with_capacity(chunked.total);
            while let Some(frame) = chunked.next_frame()? {
                frames.push(frame);
            }
            Ok(frames)
        }
        ResponseEntry::ArmLive => Ok(Vec::new()),
    }
}

#[cfg(unix)]
pub struct SocketServer {
    pub socket_path: PathBuf,
    pub endpoint_path: PathBuf,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
    _lock: BridgeLock,
}

#[cfg(unix)]
impl SocketServer {
    pub fn start(home: &Path, service: Arc<BridgeService>) -> Result<Self> {
        let dir = home.join("lens-bridge");
        let socket_path = dir.join("lens-bridge.sock");
        let endpoint_path = dir.join("lens-bridge-endpoint.json");
        let lock = BridgeLock::acquire(home, &socket_path, &endpoint_path)?;
        Self::start_with_lock(home, service, lock)
    }

    pub fn start_with_lock(
        home: &Path,
        service: Arc<BridgeService>,
        lock: BridgeLock,
    ) -> Result<Self> {
        use std::os::unix::net::UnixListener;

        let dir = home.join("lens-bridge");
        let socket_path = dir.join("lens-bridge.sock");
        let endpoint_path = dir.join("lens-bridge-endpoint.json");

        let listener = UnixListener::bind(&socket_path)
            .map_err(|_| Error::Unavailable("cannot bind lens-bridge.sock".into()))?;
        fs_set_mode_0600(&socket_path)?;
        listener
            .set_nonblocking(true)
            .map_err(|_| Error::Unavailable("cannot configure bridge socket".into()))?;

        let endpoint_json = serde_json::to_vec_pretty(&json!({
            "version": PROTOCOL_VERSION,
            "transport": "unix",
            "path": socket_path.to_string_lossy(),
            "capabilities": service.capabilities(),
            "maxPieceBytes": service.max_piece_bytes,
            "pid": std::process::id(),
        }))
        .map_err(|_| Error::Unavailable("cannot encode bridge endpoint".into()))?;
        write_private_file(&endpoint_path, &endpoint_json)?;

        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let handle = std::thread::Builder::new()
            .name("lens-bridge-accept".into())
            .spawn(move || {
                while !stop_flag.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let svc = Arc::clone(&service);
                            let _ = std::thread::Builder::new()
                                .name("lens-bridge-conn".into())
                                .spawn(move || handle_unix_client(stream, svc));
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(15));
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|_| Error::Unavailable("cannot spawn bridge accept thread".into()))?;

        Ok(Self {
            socket_path,
            endpoint_path,
            stop,
            handle: Some(handle),
            _lock: lock,
        })
    }

    pub fn shutdown(mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

#[cfg(unix)]
impl Drop for SocketServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

#[cfg(unix)]
fn fs_set_mode_0600(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|_| Error::Unavailable("cannot restrict lens-bridge.sock permissions".into()))
}

#[cfg(target_os = "linux")]
fn peer_pid_of(stream: &std::os::unix::net::UnixStream) -> Option<u32> {
    use std::os::fd::AsRawFd;
    #[repr(C)]
    struct Ucred {
        pid: i32,
        uid: u32,
        gid: u32,
    }
    unsafe extern "C" {
        fn getsockopt(
            sockfd: i32,
            level: i32,
            optname: i32,
            optval: *mut std::ffi::c_void,
            optlen: *mut u32,
        ) -> i32;
    }
    const SOL_SOCKET: i32 = 1;
    const SO_PEERCRED: i32 = 17;
    let mut cred = Ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<Ucred>() as u32;
    // SAFETY: `cred` is a valid `ucred` struct matching Linux `SO_PEERCRED`.
    let rc = unsafe {
        getsockopt(
            stream.as_raw_fd(),
            SOL_SOCKET,
            SO_PEERCRED,
            (&mut cred as *mut Ucred).cast(),
            &mut len,
        )
    };
    if rc == 0 && cred.pid > 0 {
        u32::try_from(cred.pid).ok()
    } else {
        None
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
fn peer_pid_of(_stream: &std::os::unix::net::UnixStream) -> Option<u32> {
    None
}

pub(crate) fn negotiate_hello(
    reader: &mut impl Read,
    writer: &mut impl Write,
    peer_pid: Option<u32>,
    service: &BridgeService,
) -> Option<ConnectionIdentity> {
    // Mandatory first-frame hello handshake + one-time proof check with Nexus.
    let hello = match read_frame(reader) {
        Ok(Some(v)) if v["type"] == "hello" => v,
        _ => return None,
    };
    let client_version = hello["version"].as_u64().unwrap_or(0);
    if client_version != u64::from(PROTOCOL_VERSION) {
        let err = json!({
            "type": "hello",
            "version": PROTOCOL_VERSION,
            "error": {"kind": "unsupported_version", "message": "unsupported protocol version"}
        });
        if let Ok(frame) = encode_frame(&err) {
            let _ = writer.write_all(&frame);
        }
        return None;
    }

    let identity = match service.authority.verify_hello(&hello["auth"], peer_pid) {
        Ok(id) => id,
        Err(err) => {
            let reply = json!({
                "type": "hello",
                "version": PROTOCOL_VERSION,
                "error": error_frame(Value::Null, err)["error"]
            });
            if let Ok(frame) = encode_frame(&reply) {
                let _ = writer.write_all(&frame);
            }
            return None;
        }
    };

    let (live_status, live_reason) = match service.live.as_ref().map(|l| l.status()) {
        Some(CoreLiveStatus::Connected) => ("connected", None),
        Some(CoreLiveStatus::Connecting) => ("connecting", None),
        Some(CoreLiveStatus::Unsupported { reason, .. }) => ("unsupported", Some(reason)),
        None => ("disabled", None),
    };
    let mut hello_ack = json!({
        "type": "hello",
        "version": PROTOCOL_VERSION,
        "capabilities": service.capabilities(),
        "identity": if identity.is_operator() { "operator" } else { "agent" },
        "daemonBootId": identity.daemon_boot_id,
        "maxPieceBytes": service.max_piece_bytes,
        "liveStatus": live_status,
    });
    if let Some(ref live) = service.live {
        hello_ack["walIncarnation"] = json!(live.wal.incarnation());
    }
    if let Some(reason) = live_reason {
        hello_ack["liveReason"] = json!(reason);
    }
    let frame = encode_frame(&hello_ack).ok()?;
    writer.write_all(&frame).ok()?;
    Some(identity)
}

enum DispatchKind {
    SyncLocal,
    ConcurrentQuery,
    OrderedCommand { lane: String },
}

fn non_empty_field<'a>(obj: &'a Value, field: &str) -> Option<&'a str> {
    obj.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn stable_agent_or_session_lane(params: &Value) -> String {
    if let Some(agent_id) = non_empty_field(params, "agentId") {
        return format!("agent:{agent_id}");
    }
    if let Some(sid) = non_empty_field(params, "expectedSessionId")
        .or_else(|| non_empty_field(params, "sessionId"))
    {
        return format!("session:{sid}");
    }
    "_global".to_string()
}

/// Derive the serialization lane for an ordered command from the method's own stable target
/// identifier (never a mutable display field such as `name` or `label`). Methods without an
/// unambiguous stable target fall back to `"_global"` and run strictly one after another.
fn extract_command_lane(outer_method: &str, outer_params: &Value) -> String {
    if outer_method == "session.compact" {
        return stable_agent_or_session_lane(outer_params);
    }
    let inner_method = outer_params["method"].as_str().unwrap_or("");
    let inner_params = outer_params.get("params").unwrap_or(&Value::Null);
    match inner_method {
        // Scheduled job mutations are keyed strictly by immutable job `id` (never mutable `name`).
        "jobs.update" | "jobs.pause" | "jobs.resume" | "jobs.delete" | "jobs.runNow" => {
            non_empty_field(inner_params, "id")
                .map(|id| format!("job:{id}"))
                .unwrap_or_else(|| "_global".to_string())
        }
        // Per-account mutations are keyed strictly by immutable account `id` / `accountId`.
        "accounts.rename"
        | "accounts.pause"
        | "accounts.resume"
        | "accounts.usage.refresh"
        | "accounts.refreshUsage"
        | "accounts.remove"
        | "accounts.proxy.set"
        | "accounts.setProxy" => non_empty_field(inner_params, "id")
            .or_else(|| non_empty_field(inner_params, "accountId"))
            .map(|id| format!("account:{id}"))
            .unwrap_or_else(|| "_global".to_string()),
        "accounts.login.cancel" => non_empty_field(inner_params, "loginId")
            .map(|id| format!("login:{id}"))
            .unwrap_or_else(|| "_global".to_string()),
        "accounts.attach" | "accounts.detach" => non_empty_field(inner_params, "agentId")
            .map(|id| format!("agent:{id}"))
            .unwrap_or_else(|| "_global".to_string()),
        // Per-rule mutations serialize by immutable `ruleId`.
        "approvalRules.setEnabled" | "approvalRules.delete" => non_empty_field(inner_params, "ruleId")
            .map(|id| format!("approval_rule:{id}"))
            .unwrap_or_else(|| "_global".to_string()),
        // Agent/session/chat commands serialize by stable `agentId`, else `expectedSessionId`/`sessionId`.
        "chat.prompt"
        | "chat.send"
        | "chat.send_now"
        | "chat.stop"
        | "chat.steer"
        | "chat.compact"
        | "queue.send_now"
        | "queue.edit"
        | "queue.cancel"
        | "queue.retry"
        | "queue.discard"
        | "question.answer"
        | "approvalRules.alwaysAllow"
        | "approvalRules.tryRule"
        | "agent.model"
        | "agent.effort"
        | "message.dm"
        | "agent.stop"
        | "agent.evict"
        | "agent.delete"
        | "agent.resume"
        | "agent.restart"
        | "settings.agentMemory.setAgent"
        | "settings.agentMemory.deleteAgent" => stable_agent_or_session_lane(inner_params),
        "message.post" => non_empty_field(inner_params, "threadId")
            .or_else(|| non_empty_field(inner_params, "thread"))
            .map(|t| format!("thread:{t}"))
            .unwrap_or_else(|| "_global".to_string()),
        // Creations, thread renames/lifecycle, global settings, and any command without an
        // unambiguous stable target execute strictly one after another on `_global`.
        _ => "_global".to_string(),
    }
}

fn classify_request(req: &Value) -> DispatchKind {
    let method = req["method"].as_str().unwrap_or("");
    match method {
        "core.query" | "live.command.status" => DispatchKind::ConcurrentQuery,
        "live.command" | "core.command" | "session.compact" => DispatchKind::OrderedCommand {
            lane: extract_command_lane(method, &req["params"]),
        },
        _ => DispatchKind::SyncLocal,
    }
}

struct ConcurrencyLimiter {
    limit: usize,
    in_flight: Mutex<usize>,
    cv: Condvar,
}

impl ConcurrencyLimiter {
    fn new(limit: usize) -> Arc<Self> {
        Arc::new(Self {
            limit: limit.max(1),
            in_flight: Mutex::new(0),
            cv: Condvar::new(),
        })
    }

    fn acquire(self: &Arc<Self>, aborted: &AtomicBool) -> Option<ConcurrencyPermit> {
        let mut count = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        while *count >= self.limit && !aborted.load(Ordering::Acquire) {
            count = self.cv.wait(count).unwrap_or_else(|e| e.into_inner());
        }
        if aborted.load(Ordering::Acquire) {
            return None;
        }
        *count += 1;
        Some(ConcurrencyPermit {
            limiter: Arc::clone(self),
        })
    }

    fn notify_all(&self) {
        let _guard = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        self.cv.notify_all();
    }
}

struct ConcurrencyPermit {
    limiter: Arc<ConcurrencyLimiter>,
}

impl Drop for ConcurrencyPermit {
    fn drop(&mut self) {
        let mut count = self
            .limiter
            .in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        self.limiter.cv.notify_one();
    }
}

#[derive(Default)]
struct LaneState {
    active: HashSet<String>,
    queues: HashMap<String, VecDeque<(Value, ConcurrencyPermit)>>,
}

struct CommandLaneScheduler {
    state: Mutex<LaneState>,
}

impl CommandLaneScheduler {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(LaneState::default()),
        })
    }

    /// Returns `Some((req, permit))` when the caller owns starting this lane's worker; returns
    /// `None` if a worker for `lane` is already active and will drain `(req, permit)` in FIFO order.
    /// Every queued command holds its own `ConcurrencyPermit` so waiting items count against
    /// `MAX_CONCURRENT_REQUESTS`.
    fn enqueue(
        &self,
        lane: &str,
        item: (Value, ConcurrencyPermit),
    ) -> Option<(Value, ConcurrencyPermit)> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.active.contains(lane) {
            st.queues.entry(lane.to_string()).or_default().push_back(item);
            None
        } else {
            st.active.insert(lane.to_string());
            Some(item)
        }
    }

    fn take_next_or_finish(
        &self,
        lane: &str,
        aborted: bool,
    ) -> Option<(Value, ConcurrencyPermit)> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if aborted {
            st.active.remove(lane);
            st.queues.remove(lane);
            return None;
        }
        if let Some(q) = st.queues.get_mut(lane)
            && let Some(next) = q.pop_front()
        {
            return Some(next);
        }
        st.queues.remove(lane);
        st.active.remove(lane);
        None
    }

    fn clear_all(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.queues.clear();
    }
}

fn deliver_response(
    service: &BridgeService,
    req_id: &Value,
    resp: &Value,
    arm_live: bool,
    queue: &Arc<ClientQueue>,
) -> (bool, bool) {
    let nexus_restarted = resp["error"]["kind"] == "nexus_restarted";
    let entry = match prepare_response_entry(resp, service.max_piece_bytes) {
        Ok(entry) => entry,
        Err(err) => match encode_frame(&error_frame(req_id.clone(), err)) {
            Ok(f) => ResponseEntry::Frame(f),
            Err(_) => return (false, nexus_restarted),
        },
    };
    let ok = queue.push_response_entry(entry, arm_live);
    (ok, nexus_restarted)
}

pub(crate) fn run_client_session<R, W, F>(
    mut reader: R,
    mut writer: W,
    identity: ConnectionIdentity,
    service: Arc<BridgeService>,
    shutdown_stream: F,
) where
    R: Read + Send + 'static,
    W: Write + Send + 'static,
    F: Fn() + Send + Sync + 'static,
{
    let queue = ClientQueue::new();
    let client_id = if identity.is_operator() {
        Some(service.hub.register(true, Arc::clone(&queue)))
    } else {
        None
    };

    let shutdown = Arc::new(shutdown_stream);
    let writer_shutdown = Arc::clone(&shutdown);
    let writer_queue = Arc::clone(&queue);
    let writer_handle = std::thread::Builder::new()
        .name("lens-bridge-write".into())
        .spawn(move || {
            loop {
                match writer_queue.pop_next() {
                    QueueItem::Frame(frame) => {
                        if writer.write_all(&frame).is_err() {
                            writer_queue.close();
                            writer_shutdown();
                            break;
                        }
                    }
                    QueueItem::GapDrop => {
                        if let Ok(gap) = encode_frame(&json!({
                            "event": "live.gap",
                            "data": {"reason": "slow_listener"}
                        })) {
                            let _ = writer.write_all(&gap);
                        }
                        writer_shutdown();
                        break;
                    }
                    QueueItem::Closed => break,
                }
            }
        });

    let conn_id = service.next_conn_id.fetch_add(1, Ordering::Relaxed);
    let identity = Arc::new(identity);
    let limiter = ConcurrencyLimiter::new(MAX_CONCURRENT_REQUESTS);
    let command_lanes = CommandLaneScheduler::new();
    let session_aborted = Arc::new(AtomicBool::new(false));

    // Read loop: handle fast local/connection-stateful calls synchronously,
    // run forwarded queries concurrently (bounded by MAX_CONCURRENT_REQUESTS),
    // and serialize commands targeting the same agent/resource in arrival order.
    let mut live_sub_id: Option<u64> = None;
    while !session_aborted.load(Ordering::Acquire) {
        let req = match read_frame(&mut reader) {
            Ok(Some(v)) => v,
            _ => break,
        };
        match classify_request(&req) {
            DispatchKind::SyncLocal => {
                let (resp, arm_live) =
                    service.handle_request(conn_id, &identity, &req, &queue, &mut live_sub_id);
                let (ok, nexus_restarted) =
                    deliver_response(&service, &req["id"], &resp, arm_live, &queue);
                if !ok || nexus_restarted {
                    session_aborted.store(true, Ordering::Release);
                    break;
                }
            }
            DispatchKind::ConcurrentQuery => {
                let Some(permit) = limiter.acquire(&session_aborted) else {
                    break;
                };
                let svc = Arc::clone(&service);
                let id_ref = Arc::clone(&identity);
                let q = Arc::clone(&queue);
                let aborted = Arc::clone(&session_aborted);
                let sd = Arc::clone(&shutdown);
                let lim = Arc::clone(&limiter);
                let req_id = req["id"].clone();
                let spawn_res = std::thread::Builder::new()
                    .name("lens-bridge-query".into())
                    .spawn(move || {
                        let _permit = permit;
                        let mut unused_sub = None;
                        let (resp, arm_live) =
                            svc.handle_request(conn_id, &id_ref, &req, &q, &mut unused_sub);
                        let (ok, nexus_restarted) =
                            deliver_response(&svc, &req["id"], &resp, arm_live, &q);
                        if !ok || nexus_restarted {
                            aborted.store(true, Ordering::Release);
                            lim.notify_all();
                            q.close();
                            sd();
                        }
                    });
                if spawn_res.is_err() {
                    let resp = error_frame(
                        req_id.clone(),
                        Error::Unavailable("bridge query worker unavailable".into()),
                    );
                    let _ = deliver_response(&service, &req_id, &resp, false, &queue);
                }
            }
            DispatchKind::OrderedCommand { lane } => {
                // Acquire a concurrency permit BEFORE queueing so waiting same-lane commands
                // count against MAX_CONCURRENT_REQUESTS too.
                let Some(permit) = limiter.acquire(&session_aborted) else {
                    break;
                };
                let Some((first_req, first_permit)) = command_lanes.enqueue(&lane, (req, permit))
                else {
                    continue;
                };
                let svc = Arc::clone(&service);
                let id_ref = Arc::clone(&identity);
                let q = Arc::clone(&queue);
                let lanes = Arc::clone(&command_lanes);
                let aborted = Arc::clone(&session_aborted);
                let sd = Arc::clone(&shutdown);
                let lim = Arc::clone(&limiter);
                let req_id = first_req["id"].clone();
                let lane_for_worker = lane.clone();
                let spawn_res = std::thread::Builder::new()
                    .name("lens-bridge-cmd".into())
                    .spawn(move || {
                        let mut current = first_req;
                        let mut current_permit = first_permit;
                        loop {
                            let mut unused_sub = None;
                            let (resp, arm_live) =
                                svc.handle_request(conn_id, &id_ref, &current, &q, &mut unused_sub);
                            let (ok, nexus_restarted) =
                                deliver_response(&svc, &current["id"], &resp, arm_live, &q);
                            drop(current_permit);
                            if !ok || nexus_restarted {
                                aborted.store(true, Ordering::Release);
                                lim.notify_all();
                                lanes.take_next_or_finish(&lane_for_worker, true);
                                q.close();
                                sd();
                                break;
                            }
                            match lanes.take_next_or_finish(
                                &lane_for_worker,
                                aborted.load(Ordering::Acquire),
                            ) {
                                Some((next_req, next_permit)) => {
                                    current = next_req;
                                    current_permit = next_permit;
                                }
                                None => break,
                            }
                        }
                    });
                if spawn_res.is_err() {
                    command_lanes.take_next_or_finish(&lane, true);
                    let resp = error_frame(
                        req_id.clone(),
                        Error::Unavailable("bridge command worker unavailable".into()),
                    );
                    let _ = deliver_response(&service, &req_id, &resp, false, &queue);
                }
            }
        }
    }

    session_aborted.store(true, Ordering::Release);
    command_lanes.clear_all();
    limiter.notify_all();

    if let Some(ref router) = service.sql {
        router.on_connection_closed(conn_id);
    }

    if let Some(cid) = client_id {
        service.hub.unregister(cid);
    }
    if let Some(lid) = live_sub_id {
        service.hub.unregister_live(lid);
    }
    queue.close();
    if let Ok(h) = writer_handle {
        let _ = h.join();
    }
    shutdown();
}

#[cfg(unix)]
fn handle_unix_client(mut stream: std::os::unix::net::UnixStream, service: Arc<BridgeService>) {
    let peer_pid = peer_pid_of(&stream);
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(CLIENT_WRITE_TIMEOUT));

    let Ok(mut write_stream) = stream.try_clone() else {
        return;
    };
    let Some(identity) = negotiate_hello(&mut stream, &mut write_stream, peer_pid, &service) else {
        return;
    };

    // Switch to persistent bidirectional mode: dedicated writer thread prioritizes live events.
    let _ = stream.set_read_timeout(None);
    let _ = write_stream.set_write_timeout(Some(CLIENT_WRITE_TIMEOUT));
    let shutdown_handle = stream.try_clone().ok();
    run_client_session(stream, write_stream, identity, service, move || {
        if let Some(ref s) = shutdown_handle {
            let _ = s.shutdown(std::net::Shutdown::Both);
        }
    });
}

#[cfg(test)]
mod waiting_messages_lane_tests {
    use super::{
        BridgeService, EventHub, IDEMPOTENCY_MAX_ENTRY_BYTES, IdempotencyCache, IdempotencySlot,
        extract_command_lane,
    };
    use crate::database::Store;
    use crate::live_stream::{CoreLiveStatus, LiveBridge};
    use crate::nexus_ipc::RealNexusAuthority;
    use serde_json::json;
    use std::collections::HashSet;
    use std::sync::{Arc, Mutex};
    use tempfile::tempdir;

    #[test]
    fn queue_capability_requires_explicit_core_capability_not_just_live_queue_event() {
        let dir = tempdir().unwrap();
        let store = Arc::new(Mutex::new(Store::open(&dir.path().join("bridge.db")).unwrap()));
        let auth = Arc::new(RealNexusAuthority::new(dir.path().to_path_buf()));
        let hub = Arc::new(EventHub::new());
        let live = LiveBridge::new(dir.path(), Arc::clone(&hub));
        let svc = BridgeService::new_with_live(store, auth, Arc::clone(&hub), Arc::clone(&live));

        // Older Core (e.g. 0.3.6): supports live.agent_health + live.queue, NO explicit "queue" capability.
        live.set_subscribed_events(&["live.piece", "live.agent_health", "live.queue"]);
        live.set_core_capabilities(HashSet::new());
        live.set_status(CoreLiveStatus::Connected);
        assert!(
            !svc.capabilities().contains(&"queue"),
            "older Core without explicit queue capability must not advertise queue"
        );

        // Newer Core advertising explicit "queue" capability in live.subscribe ack.
        live.set_core_capabilities(["queue".to_string()].into_iter().collect());
        assert!(
            svc.capabilities().contains(&"queue"),
            "Core advertising queue capability must expose queue"
        );
    }

    #[test]
    fn waiting_message_commands_serialize_per_agent_or_session_lane() {
        for method in [
            "chat.send_now",
            "queue.send_now",
            "queue.edit",
            "queue.cancel",
            "queue.retry",
            "queue.discard",
        ] {
            let agent_lane = extract_command_lane(
                "live.command",
                &json!({
                    "method": method,
                    "params": { "agentId": "ag_queue_worker", "expectedSessionId": "s_queue_worker" }
                }),
            );
            assert_eq!(agent_lane, "agent:ag_queue_worker", "method={method}");

            let session_lane = extract_command_lane(
                "live.command",
                &json!({
                    "method": method,
                    "params": { "expectedSessionId": "s_queue_worker" }
                }),
            );
            assert_eq!(session_lane, "session:s_queue_worker", "method={method}");
        }
    }

    #[test]
    fn idempotency_cache_keeps_bounded_receipt_for_large_success() {
        let mut cache = IdempotencyCache::default();
        let waiter = match cache.acquire("boot:k1".into(), "intent-a".into()) {
            IdempotencySlot::Run(w) => w,
            _ => panic!("expected Run slot"),
        };
        let huge = json!({"payload": "x".repeat(IDEMPOTENCY_MAX_ENTRY_BYTES + 1024)});
        cache.finish_ok("boot:k1", "intent-a".into(), huge, &waiter);
        assert_eq!(cache.total_bytes, 0, "large payload bytes must not be retained");

        assert!(matches!(
            cache.acquire("boot:k1".into(), "intent-a".into()),
            IdempotencySlot::CompletedWithoutPayload
        ));
        assert!(matches!(
            cache.acquire("boot:k1".into(), "intent-b".into()),
            IdempotencySlot::Conflict
        ));
    }
}

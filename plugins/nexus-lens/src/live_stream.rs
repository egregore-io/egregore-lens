//! Subscribes to Nexus core's `live.subscribe` stream from bridge boot,
//! appends open-turn pieces to `live.wal` FIRST (keyed strictly by
//! `(sessionId, helperId, turnId)`), then fans out to Lens clients over
//! `lens-bridge.sock` via `EventHub` with unlocked, strictly ordered,
//! zero-duplicate replay-to-live handoff keyed on Bridge's monotonic `bridgeSeq`.

use crate::database::Store;
use crate::live_wal::{AppendOutcome, LiveWal, WalEntryMeta, WalTurnIdentity, WalWriteError};
use crate::nexus_ipc::{DaemonEndpoint, exchange_daemon_ipc_with_timeout, read_daemon_endpoint};
use crate::socket_server::{ClientQueue, EventHub, FrameReader, encode_frame, read_frame};
use crate::{Error, Result};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TURN_SAVED_QUERY_TIMEOUT: Duration = Duration::from_secs(2);
const TURN_SAVED_QUEUE_CAP: usize = 256;

/// Positive proof returned by Core's `session.turn_saved` query confirming a turn is
/// durably finalized and complete (`1..=n`) in `.pact` storage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnSavedProof {
    pub agent_id: Option<String>,
    pub turn_id: Option<String>,
    pub step: Option<u64>,
}

/// Fail-closed verifier querying Core whether an open WAL turn is durably saved in `.pact`.
/// Returns `Some(TurnSavedProof)` ONLY on positive proof (`status == "saved" && saved == true`).
pub trait TurnSavedVerifier: Send + Sync {
    fn check_turn_saved(&self, identity: &WalTurnIdentity) -> Option<TurnSavedProof>;
}

struct RealTurnSavedVerifier {
    home: PathBuf,
}

impl RealTurnSavedVerifier {
    fn new(home: &Path) -> Self {
        Self {
            home: home.to_path_buf(),
        }
    }
}

impl TurnSavedVerifier for RealTurnSavedVerifier {
    fn check_turn_saved(&self, identity: &WalTurnIdentity) -> Option<TurnSavedProof> {
        let tid = identity
            .primary_turn_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        if identity.session_id.is_empty() {
            return None;
        }
        let ep = read_daemon_endpoint(&self.home).ok()?;
        let mut params = serde_json::Map::new();
        params.insert("sessionId".into(), json!(identity.session_id));
        if let Some(ref aid) = identity.agent_id {
            params.insert("agentId".into(), json!(aid));
        }
        if let Some(ref hid) = identity.helper_id {
            params.insert("helperId".into(), json!(hid));
        }
        params.insert("turnId".into(), json!(tid));

        let answer = exchange_daemon_ipc_with_timeout(
            &ep.path,
            &ep.token,
            "operator",
            json!({
                "mode": "query",
                "method": "session.turn_saved",
                "params": Value::Object(params),
            }),
            TURN_SAVED_QUERY_TIMEOUT,
        )
        .ok()?;
        if answer.get("error").is_some() {
            return None;
        }
        let result = answer.get("result")?;
        parse_turn_saved_proof(result, tid)
    }
}

fn parse_turn_saved_proof(result: &Value, expected_tid: &str) -> Option<TurnSavedProof> {
    if result["status"].as_str() != Some("saved") {
        return None;
    }
    if result["saved"].as_bool() != Some(true) {
        return None;
    }
    let resp_tid = result["turnId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if resp_tid != expected_tid {
        return None;
    }
    Some(TurnSavedProof {
        agent_id: result["agentId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        turn_id: Some(expected_tid.to_string()),
        step: result["step"].as_u64(),
    })
}

#[allow(dead_code)]
struct TurnSavedJob {
    meta: WalEntryMeta,
    snap_boot_id: Option<String>,
    occurred_at_ms: i64,
}

#[derive(Default)]
struct VerifierTracker {
    in_flight: HashSet<String>,
}

struct VerifierState {
    tracker: Mutex<VerifierTracker>,
    idle_cv: Condvar,
}

impl VerifierState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            tracker: Mutex::new(VerifierTracker::default()),
            idle_cv: Condvar::new(),
        })
    }

    #[allow(dead_code)]
    fn try_mark_in_flight(&self, wal_key: &str) -> bool {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.in_flight.insert(wal_key.to_string())
    }

    fn finish_in_flight(&self, wal_key: &str) {
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        guard.in_flight.remove(wal_key);
        if guard.in_flight.is_empty() {
            self.idle_cv.notify_all();
        }
    }

    fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut guard = self.tracker.lock().unwrap_or_else(|e| e.into_inner());
        while !guard.in_flight.is_empty() {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            let (next, res) = self
                .idle_cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
            if res.timed_out() && !guard.in_flight.is_empty() {
                return false;
            }
        }
        true
    }
}

const LIVE_EVENTS_BASE: &[&str] = &[
    "live.piece",
    "live.agent_status",
    "live.queue",
    "live.question",
    "live.settled",
];

#[cfg(test)]
const LIVE_EVENTS_WITH_ACCOUNTS: &[&str] = &[
    "live.piece",
    "live.agent_status",
    "live.agent_health",
    "live.queue",
    "live.question",
    "live.settled",
    "live.message",
    "live.thread",
    "live.unread",
    "live.accounts",
];

const LIVE_EVENTS: &[&str] = &[
    "live.piece",
    "live.agent_status",
    "live.agent_health",
    "live.queue",
    "live.question",
    "live.settled",
    "live.message",
    "live.thread",
    "live.unread",
    "live.accounts",
    "live.approval_rules",
    "live.plugins",
];

#[cfg(test)]
const LIVE_EVENTS_PRE_PLUGINS: &[&str] = LIVE_EVENTS_WITH_ACCOUNTS;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreLiveStatus {
    Connecting,
    Connected,
    Unsupported { boot_id: String, reason: String },
}

#[cfg(test)]
type BeforeReplayReadHook = Box<dyn FnOnce() + Send>;

const MAX_CACHED_OPEN_TURN_FRAMES: usize = 2048;
const MAX_CACHED_OPEN_TURNS: usize = 256;
const MAX_CACHED_OPEN_TURN_BYTES: usize = 16 * 1024 * 1024;

struct OpenTurnMeta<'a> {
    wal_key: &'a str,
    session_id: &'a str,
    agent_id: Option<&'a str>,
    helper_id: Option<&'a str>,
    turn_id: &'a str,
    started_at: i64,
    ended: bool,
}

#[derive(Debug, Clone)]
struct CachedOpenTurn {
    session_id: String,
    agent_id: Option<String>,
    helper_id: Option<String>,
    turn_id: String,
    started_at: i64,
    ended: bool,
    frames: Vec<Value>,
    bytes: usize,
    frames_truncated: bool,
    frames_omitted: u64,
    omitted_from_seq: Option<u64>,
    omitted_to_seq: Option<u64>,
    truncated_reason: Option<String>,
}

fn frame_seq_hint(frame: &Value) -> Option<u64> {
    frame["liveSeq"]
        .as_u64()
        .filter(|&v| v > 0)
        .or_else(|| frame["bridgeSeq"].as_u64().filter(|&v| v > 0))
        .or_else(|| frame["data"]["pieceSeq"].as_u64().filter(|&v| v > 0))
}

impl CachedOpenTurn {
    fn new(
        session_id: String,
        agent_id: Option<String>,
        helper_id: Option<String>,
        turn_id: String,
        started_at: i64,
        ended: bool,
    ) -> Self {
        Self {
            session_id,
            agent_id,
            helper_id,
            turn_id,
            started_at,
            ended,
            frames: Vec::new(),
            bytes: 0,
            frames_truncated: false,
            frames_omitted: 0,
            omitted_from_seq: None,
            omitted_to_seq: None,
            truncated_reason: None,
        }
    }

    fn record_omitted_frame(&mut self, frame: &Value, reason: &str) {
        self.frames_truncated = true;
        self.frames_omitted = self.frames_omitted.saturating_add(1);
        if let Some(seq) = frame_seq_hint(frame) {
            self.omitted_from_seq = Some(match self.omitted_from_seq {
                Some(prev) => prev.min(seq),
                None => seq,
            });
            self.omitted_to_seq = Some(match self.omitted_to_seq {
                Some(prev) => prev.max(seq),
                None => seq,
            });
        }
        if self.truncated_reason.is_none() {
            self.truncated_reason = Some(reason.to_string());
        }
    }

    fn merge_incoming_truncation(&mut self, raw_turn: &Value) {
        let omitted = raw_turn["framesOmitted"].as_u64().unwrap_or(0);
        let truncated = raw_turn["framesTruncated"].as_bool().unwrap_or(false) || omitted > 0;
        if truncated {
            self.frames_truncated = true;
            if omitted > self.frames_omitted {
                self.frames_omitted = omitted;
            }
            if let Some(from) = raw_turn["omittedFromSeq"].as_u64() {
                self.omitted_from_seq = Some(match self.omitted_from_seq {
                    Some(prev) => prev.min(from),
                    None => from,
                });
            }
            if let Some(to) = raw_turn["omittedToSeq"].as_u64() {
                self.omitted_to_seq = Some(match self.omitted_to_seq {
                    Some(prev) => prev.max(to),
                    None => to,
                });
            }
            if self.truncated_reason.is_none()
                && let Some(r) = raw_turn["truncatedReason"].as_str().filter(|s| !s.is_empty())
            {
                self.truncated_reason = Some(r.to_string());
            }
        }
    }
}

struct OpenTurnCache {
    entries: HashMap<String, CachedOpenTurn>,
    total_bytes: usize,
    evicted_turns: u64,
    max_frames_per_turn: usize,
    max_turns: usize,
    max_total_bytes: usize,
}

impl OpenTurnCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            total_bytes: 0,
            evicted_turns: 0,
            max_frames_per_turn: MAX_CACHED_OPEN_TURN_FRAMES,
            max_turns: MAX_CACHED_OPEN_TURNS,
            max_total_bytes: MAX_CACHED_OPEN_TURN_BYTES,
        }
    }

    fn remove(&mut self, wk: &str) {
        if let Some(removed) = self.entries.remove(wk) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
        }
    }

    fn retain<F>(&mut self, mut predicate: F)
    where
        F: FnMut(&String, &CachedOpenTurn) -> bool,
    {
        self.entries.retain(|k, v| predicate(k, v));
        self.total_bytes = self.entries.values().map(|e| e.bytes).sum();
    }

    fn evict_one_other(&mut self, protect_key: Option<&str>) -> bool {
        // Evict oldest ended turn first, then oldest turn overall (excluding `protect_key`).
        let victim_key = self
            .entries
            .iter()
            .filter(|(k, _)| Some(k.as_str()) != protect_key)
            .min_by_key(|(k, e)| (!e.ended, e.started_at, (*k).clone()))
            .map(|(k, _)| k.clone());
        let Some(vk) = victim_key else {
            return false;
        };
        if let Some(removed) = self.entries.remove(&vk) {
            self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            self.evicted_turns = self.evicted_turns.saturating_add(1);
            return true;
        }
        false
    }

    fn ensure_entry(&mut self, meta: OpenTurnMeta<'_>) -> &mut CachedOpenTurn {
        if !self.entries.contains_key(meta.wal_key) {
            while self.entries.len() >= self.max_turns {
                if !self.evict_one_other(Some(meta.wal_key)) {
                    break;
                }
            }
            self.entries.insert(
                meta.wal_key.to_string(),
                CachedOpenTurn::new(
                    meta.session_id.to_string(),
                    meta.agent_id.map(str::to_string),
                    meta.helper_id.map(str::to_string),
                    meta.turn_id.to_string(),
                    meta.started_at,
                    meta.ended,
                ),
            );
        }
        let entry = self.entries.get_mut(meta.wal_key).unwrap();
        if entry.agent_id.is_none() {
            entry.agent_id = meta.agent_id.map(str::to_string);
        }
        if meta.ended {
            entry.ended = true;
        }
        entry
    }

    fn push_frame(&mut self, wal_key: &str, frame: Value) {
        let already_present = self
            .entries
            .get(wal_key)
            .is_some_and(|e| cached_turn_has_frame(&e.frames, &frame));
        if already_present {
            return;
        }
        let frame_bytes = serde_json::to_vec(&frame).map(|b| b.len()).unwrap_or(512);
        let at_frame_cap = self
            .entries
            .get(wal_key)
            .is_some_and(|e| e.frames.len() >= self.max_frames_per_turn);
        if at_frame_cap {
            if let Some(entry) = self.entries.get_mut(wal_key) {
                entry.record_omitted_frame(&frame, "open_turn_frame_budget");
            }
            return;
        }
        // Precheck BEFORE evicting any sibling: if the protected turn + incoming frame cannot
        // fit within `max_total_bytes` even alone, record omission on this turn and leave
        // sibling turns intact.
        let protected_bytes = self.entries.get(wal_key).map(|e| e.bytes).unwrap_or(0);
        if protected_bytes.saturating_add(frame_bytes) > self.max_total_bytes {
            if let Some(entry) = self.entries.get_mut(wal_key) {
                entry.record_omitted_frame(&frame, "open_turn_byte_budget");
            }
            return;
        }
        while self.total_bytes.saturating_add(frame_bytes) > self.max_total_bytes {
            if !self.evict_one_other(Some(wal_key)) {
                break;
            }
        }
        if self.total_bytes.saturating_add(frame_bytes) > self.max_total_bytes {
            if let Some(entry) = self.entries.get_mut(wal_key) {
                entry.record_omitted_frame(&frame, "open_turn_byte_budget");
            }
            return;
        }
        if let Some(entry) = self.entries.get_mut(wal_key) {
            entry.frames.push(frame);
            entry.bytes = entry.bytes.saturating_add(frame_bytes);
            self.total_bytes = self.total_bytes.saturating_add(frame_bytes);
        }
    }

    fn clear_evicted_turns(&mut self) {
        self.evicted_turns = 0;
    }
}

fn cached_turn_has_frame(frames: &[Value], incoming: &Value) -> bool {
    let incoming_live_seq = incoming["liveSeq"].as_u64().unwrap_or(0);
    if incoming_live_seq > 0 {
        let incoming_boot = incoming["bootId"].as_str().unwrap_or("");
        return frames.iter().any(|existing| {
            existing["liveSeq"].as_u64().unwrap_or(0) == incoming_live_seq
                && existing["bootId"].as_str().unwrap_or("") == incoming_boot
        });
    }
    let incoming_bseq = incoming["bridgeSeq"].as_u64().unwrap_or(0);
    incoming_bseq > 0
        && frames
            .iter()
            .any(|existing| existing["bridgeSeq"].as_u64().unwrap_or(0) == incoming_bseq)
}

pub struct LiveBridge {
    pub wal: LiveWal,
    hub: Arc<EventHub>,
    store: Option<Arc<Mutex<Store>>>,
    /// Serializes WAL metadata updates + `bridgeSeq` assignment against `live.subscribe`
    /// pinning and registration. Actual replay file reads run completely OUTSIDE this lock.
    ingest_lock: Mutex<()>,
    bridge_seq: AtomicU64,
    latest_snapshot: Mutex<Option<Value>>,
    /// Bounded in-memory frames for currently open/unconfirmed turns (running and ended-unconfirmed),
    /// keyed by `LiveWal::turn_key(sid, helper_id, tid)`. Hydrated into `subscribe_client` snapshots
    /// so late subscribers preserve ended unconfirmed turns even when `cached_snap` strips frames
    /// and clients ignore disk WAL replay.
    open_turn_cache: Mutex<OpenTurnCache>,
    /// Open turn keys currently reported live by Core's latest snapshot so background
    /// `session.turn_saved` verification skips still-open turns.
    snapshot_open_keys: Mutex<HashSet<String>>,
    working_since: Mutex<HashMap<String, i64>>,
    status: Mutex<CoreLiveStatus>,
    subscribed_events: Mutex<Option<HashSet<String>>>,
    core_capabilities: Mutex<HashSet<String>>,
    turn_saved_verifier: Mutex<Arc<dyn TurnSavedVerifier>>,
    verifier_tx: Mutex<Option<SyncSender<TurnSavedJob>>>,
    verifier_state: Arc<VerifierState>,
    #[cfg(test)]
    before_replay_read_hook: Mutex<Option<BeforeReplayReadHook>>,
}

impl LiveBridge {
    fn build(home: &Path, hub: Arc<EventHub>, store: Option<Arc<Mutex<Store>>>) -> Arc<Self> {
        let (tx, rx) = mpsc::sync_channel::<TurnSavedJob>(TURN_SAVED_QUEUE_CAP);
        let verifier_state = VerifierState::new();
        let bridge = Arc::new(Self {
            wal: LiveWal::open(home),
            hub,
            store,
            ingest_lock: Mutex::new(()),
            bridge_seq: AtomicU64::new(0),
            latest_snapshot: Mutex::new(None),
            open_turn_cache: Mutex::new(OpenTurnCache::new()),
            snapshot_open_keys: Mutex::new(HashSet::new()),
            working_since: Mutex::new(HashMap::new()),
            status: Mutex::new(CoreLiveStatus::Connecting),
            subscribed_events: Mutex::new(None),
            core_capabilities: Mutex::new(HashSet::new()),
            turn_saved_verifier: Mutex::new(Arc::new(RealTurnSavedVerifier::new(home))),
            verifier_tx: Mutex::new(Some(tx)),
            verifier_state: Arc::clone(&verifier_state),
            #[cfg(test)]
            before_replay_read_hook: Mutex::new(None),
        });

        let weak_bridge = Arc::downgrade(&bridge);
        let _ = std::thread::Builder::new()
            .name("lens-turn-saved-worker".into())
            .spawn(move || run_turn_saved_worker(weak_bridge, rx, verifier_state));

        bridge
    }

    pub fn new(home: &Path, hub: Arc<EventHub>) -> Arc<Self> {
        Self::build(home, hub, None)
    }

    pub fn new_with_store(
        home: &Path,
        hub: Arc<EventHub>,
        store: Arc<Mutex<Store>>,
    ) -> Arc<Self> {
        Self::build(home, hub, Some(store))
    }

    #[cfg(test)]
    pub fn set_open_turn_cache_limits(
        &self,
        max_frames_per_turn: usize,
        max_turns: usize,
        max_total_bytes: usize,
    ) {
        let mut cache = self
            .open_turn_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.max_frames_per_turn = max_frames_per_turn;
        cache.max_turns = max_turns;
        cache.max_total_bytes = max_total_bytes;
    }

    pub fn set_turn_saved_verifier(&self, verifier: Arc<dyn TurnSavedVerifier>) {
        *self
            .turn_saved_verifier
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = verifier;
    }

    pub fn wait_for_verifier_idle(&self, timeout: Duration) -> bool {
        self.verifier_state.wait_idle(timeout)
    }

    #[cfg(test)]
    pub(crate) fn set_before_replay_read_hook(&self, hook: BeforeReplayReadHook) {
        *self
            .before_replay_read_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(hook);
    }

    pub fn working_since(&self, session_id: &str) -> Option<i64> {
        self.working_since
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .copied()
    }

    pub fn status(&self) -> CoreLiveStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn set_status(&self, next: CoreLiveStatus) {
        if !matches!(next, CoreLiveStatus::Connected) {
            *self
                .subscribed_events
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = None;
            self.core_capabilities
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
        }
        *self.status.lock().unwrap_or_else(|e| e.into_inner()) = next;
    }

    pub fn set_core_capabilities(&self, caps: HashSet<String>) {
        *self
            .core_capabilities
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = caps;
    }

    pub fn has_core_capability(&self, cap: &str) -> bool {
        self.core_capabilities
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(cap)
    }

    pub fn set_subscribed_events(&self, events: &[&str]) {
        let set: HashSet<String> = events.iter().map(|s| (*s).to_string()).collect();
        *self
            .subscribed_events
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(set);
    }

    pub fn supports_event(&self, event: &str) -> bool {
        self.subscribed_events
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|set| set.contains(event))
    }

    pub fn latest_snapshot(&self) -> Option<Value> {
        self.latest_snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Atomically capture `cutoff_bridge_seq` + `latest_snapshot`, pin open WAL fds to
    /// `[validated_requested_offset, pinned_len)`, register the client on `EventHub` for
    /// strictly newer `bridgeSeq` frames (`cutoff_bridge_seq + 1`), release `ingest_lock`,
    /// and read the pinned ranges OUTSIDE the lock so slow replay never stalls live ingest.
    pub fn subscribe_client(
        &self,
        queue: Arc<ClientQueue>,
        from_offsets: &HashMap<String, u64>,
    ) -> Result<(u64, Value)> {
        if let CoreLiveStatus::Unsupported { reason, .. } = self.status() {
            return Err(Error::Refused("unsupported_nexus", reason));
        }

        let (cutoff_seq, mut snap, cached_open_turns, evicted_open_turns, pinned, sub_id) = {
            let _guard = self.ingest_lock.lock().unwrap_or_else(|e| e.into_inner());
            let _ = self.wal.retry_unreadable_wals();
            let cutoff_seq = self.bridge_seq.load(Ordering::SeqCst);
            let pinned = self.wal.pin_open_files(from_offsets);
            let snap = self.latest_snapshot();
            let (cached_open_turns, evicted_open_turns): (HashMap<String, CachedOpenTurn>, u64) = {
                let cache = self
                    .open_turn_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let map = cache
                    .entries
                    .iter()
                    .filter(|(wk, _)| !self.wal.is_key_recorded(wk))
                    .map(|(wk, entry)| (wk.clone(), entry.clone()))
                    .collect();
                (map, cache.evicted_turns)
            };
            // Register for live frames strictly AFTER `cutoff_seq` while holding `ingest_lock`.
            // ClientQueue buffers live frames in `pending_live` until `ArmLive` fires after
            // this subscribe response finishes writing.
            let sub_id = self.hub.register_live(queue, cutoff_seq + 1);
            (cutoff_seq, snap, cached_open_turns, evicted_open_turns, pinned, sub_id)
        };

        // Hydrate `snapshot.data.openTurns` from the in-memory open-turn cache so late
        // subscribers receive full frames and explicit truncation markers for both running
        // and ended-unconfirmed turns without relying on legacy disk WAL replay.
        if !cached_open_turns.is_empty() || evicted_open_turns > 0 {
            let mut remaining = cached_open_turns;
            let apply_truncation = |obj: &mut serde_json::Map<String, Value>, entry: &CachedOpenTurn| {
                if entry.frames_truncated || entry.frames_omitted > 0 {
                    obj.insert("framesTruncated".into(), json!(true));
                    if entry.frames_omitted > 0 {
                        let prev = obj.get("framesOmitted").and_then(|v| v.as_u64()).unwrap_or(0);
                        obj.insert("framesOmitted".into(), json!(prev.max(entry.frames_omitted)));
                    }
                    if let Some(from) = entry.omitted_from_seq {
                        let prev = obj.get("omittedFromSeq").and_then(|v| v.as_u64());
                        obj.insert(
                            "omittedFromSeq".into(),
                            json!(prev.map_or(from, |p| p.min(from))),
                        );
                    }
                    if let Some(to) = entry.omitted_to_seq {
                        let prev = obj.get("omittedToSeq").and_then(|v| v.as_u64());
                        obj.insert(
                            "omittedToSeq".into(),
                            json!(prev.map_or(to, |p| p.max(to))),
                        );
                    }
                    if let Some(ref reason) = entry.truncated_reason {
                        obj.entry("truncatedReason".to_string())
                            .or_insert_with(|| json!(reason));
                    }
                }
            };
            let to_open_turn_json = |entry: &CachedOpenTurn| -> Value {
                let mut obj = serde_json::Map::new();
                obj.insert("sessionId".into(), json!(entry.session_id));
                if let Some(ref aid) = entry.agent_id {
                    obj.insert("agentId".into(), json!(aid));
                }
                if let Some(ref hid) = entry.helper_id {
                    obj.insert("helperId".into(), json!(hid));
                }
                obj.insert("turnId".into(), json!(entry.turn_id));
                obj.insert("startedAt".into(), json!(entry.started_at));
                obj.insert("ended".into(), json!(entry.ended));
                obj.insert("frames".into(), Value::Array(entry.frames.clone()));
                apply_truncation(&mut obj, entry);
                Value::Object(obj)
            };
            if let Some(ref mut s) = snap {
                if let Some(open_turns) = s["data"]["openTurns"].as_array_mut() {
                    for t in open_turns.iter_mut() {
                        let sid = t["sessionId"].as_str().map(str::trim).unwrap_or("");
                        let hid = t["helperId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|v| !v.is_empty());
                        let tid = t["turnId"].as_str().map(str::trim).unwrap_or("");
                        if sid.is_empty() || tid.is_empty() {
                            continue;
                        }
                        let wk = LiveWal::turn_key(sid, hid, tid);
                        if let Some(entry) = remaining.remove(&wk)
                            && let Some(obj) = t.as_object_mut()
                        {
                            let existing_len = obj
                                .get("frames")
                                .and_then(|v| v.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0);
                            if entry.frames.len() > existing_len {
                                obj.insert("frames".into(), Value::Array(entry.frames.clone()));
                            }
                            if entry.ended {
                                obj.insert("ended".into(), json!(true));
                            }
                            apply_truncation(obj, &entry);
                        }
                    }
                    let mut extra: Vec<CachedOpenTurn> = remaining.into_values().collect();
                    extra.sort_by_key(|e| (e.started_at, e.turn_id.clone()));
                    for entry in extra {
                        open_turns.push(to_open_turn_json(&entry));
                    }
                }
                if evicted_open_turns > 0
                    && let Some(data_obj) = s["data"].as_object_mut()
                {
                    data_obj.insert("openTurnsTruncated".into(), json!(true));
                    data_obj.insert("openTurnsOmitted".into(), json!(evicted_open_turns));
                }
            } else {
                let mut extra: Vec<CachedOpenTurn> = remaining.into_values().collect();
                extra.sort_by_key(|e| (e.started_at, e.turn_id.clone()));
                let open_turns: Vec<Value> = extra.iter().map(to_open_turn_json).collect();
                let mut data_obj = serde_json::Map::new();
                data_obj.insert("openTurns".into(), Value::Array(open_turns));
                if evicted_open_turns > 0 {
                    data_obj.insert("openTurnsTruncated".into(), json!(true));
                    data_obj.insert("openTurnsOmitted".into(), json!(evicted_open_turns));
                }
                snap = Some(json!({
                    "event": "live.snapshot",
                    "data": Value::Object(data_obj),
                }));
            }
        }

        #[cfg(test)]
        if let Some(hook) = self
            .before_replay_read_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            hook();
        }

        // Read strictly [validated_requested_offset, pinned_len) OUTSIDE `ingest_lock`.
        let (replayed, read_errors) = LiveWal::read_pinned_files_with_errors(pinned);
        let turns: Vec<Value> = replayed
            .into_iter()
            .map(|t| {
                json!({
                    "walKey": t.wal_key,
                    "turnId": t.turn_id,
                    "helperId": t.helper_id,
                    "frames": t.frames,
                    "nextOffset": t.next_offset,
                    "corruptedLines": t.corrupted_lines,
                })
            })
            .collect();
        let mut wal_errors: Vec<Value> = self
            .wal
            .startup_diagnostics()
            .into_iter()
            .map(|d| d.to_json())
            .collect();
        for err in read_errors {
            wal_errors.push(err.to_json());
        }

        Ok((
            sub_id,
            json!({
                "subscribed": true,
                "cutoffSeq": cutoff_seq,
                "snapshot": snap,
                "replay": turns,
                "walErrors": wal_errors,
            }),
        ))
    }

    /// Read all open WAL turns belonging to `session_id` from byte `0` without opening file
    /// descriptors for any other session. Retries any unreadable startup WAL files first and
    /// surfaces active diagnostics in `walErrors`.
    pub fn read_session_wal(&self, session_id: &str) -> Result<Value> {
        let pinned = {
            let _guard = self.ingest_lock.lock().unwrap_or_else(|e| e.into_inner());
            let _ = self.wal.retry_unreadable_wals();
            self.wal.pin_open_files_for_session(session_id)
        };
        let (replayed, read_errors) = LiveWal::read_pinned_files_with_errors(pinned);
        let turns: Vec<Value> = replayed
            .into_iter()
            .map(|t| {
                json!({
                    "walKey": t.wal_key,
                    "turnId": t.turn_id,
                    "helperId": t.helper_id,
                    "frames": t.frames,
                    "nextOffset": t.next_offset,
                    "corruptedLines": t.corrupted_lines,
                })
            })
            .collect();
        let mut wal_errors: Vec<Value> = self
            .wal
            .diagnostics_for_session(session_id)
            .into_iter()
            .map(|d| d.to_json())
            .collect();
        for err in read_errors {
            wal_errors.push(err.to_json());
        }
        Ok(json!({
            "sessionId": session_id,
            "turns": turns,
            "walErrors": wal_errors,
        }))
    }

    fn emit_wal_error(
        &self,
        boot_id: Option<&str>,
        session_id: &str,
        helper_id: Option<&str>,
        turn_id: &str,
        err: &WalWriteError,
        occurred_at_ms: i64,
    ) {
        let err_seq = self.bridge_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let err_frame = json!({
            "event": "live.wal_error",
            "bootId": boot_id,
            "bridgeSeq": err_seq,
            "sessionId": session_id,
            "helperId": helper_id,
            "occurredAt": occurred_at_ms,
            "data": {
                "reason": err.reason(),
                "sessionId": session_id,
                "helperId": helper_id,
                "turnId": turn_id,
                "message": err.message(),
            }
        });
        self.hub.publish_live("live.wal_error", err_frame, err_seq);
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_reconciled_turn_recorded_frame(
        &self,
        snap_boot_id: Option<&str>,
        session_id: &str,
        helper_id: Option<&str>,
        agent_id: Option<String>,
        turn_id: &str,
        step: Option<u64>,
        occurred_at_ms: i64,
    ) {
        let wal_key = LiveWal::turn_key(session_id, helper_id, turn_id);
        if helper_id.is_none()
            && !session_id.is_empty()
            && !self.wal.has_open_foreground_turn(session_id)
        {
            self.working_since
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(session_id);
        }
        if !session_id.is_empty() {
            let rec_seq = self.bridge_seq.fetch_add(1, Ordering::SeqCst) + 1;
            let rec_frame = json!({
                "event": "live.piece",
                "bootId": snap_boot_id,
                "bridgeSeq": rec_seq,
                "agentId": agent_id,
                "sessionId": session_id,
                "helperId": helper_id,
                "step": step,
                "walKey": wal_key,
                "occurredAt": occurred_at_ms,
                "data": {
                    "pieceKind": "turn_recorded",
                    "turnId": turn_id,
                    "complete": true,
                    "dropped": false,
                    "payload": { "recorded": true, "complete": true, "reconciled": true }
                }
            });
            self.hub.publish_live("live.piece", rec_frame, rec_seq);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn complete_turn_and_emit_reconciled(
        &self,
        snap_boot_id: Option<&str>,
        session_id: &str,
        helper_id: Option<&str>,
        agent_id: Option<String>,
        turn_id: &str,
        step: Option<u64>,
        occurred_at_ms: i64,
    ) {
        let had_open = match self.wal.complete_and_unlink(session_id, helper_id, turn_id) {
            Ok(had_open) => had_open,
            Err(err) => {
                self.emit_wal_error(
                    snap_boot_id,
                    session_id,
                    helper_id,
                    turn_id,
                    &err,
                    occurred_at_ms,
                );
                return;
            }
        };
        if had_open {
            self.emit_reconciled_turn_recorded_frame(
                snap_boot_id,
                session_id,
                helper_id,
                agent_id,
                turn_id,
                step,
                occurred_at_ms,
            );
        }
    }

    /// Process one frame received from Nexus core's `live.subscribe` stream:
    /// append numbered turn pieces to `live.wal` FIRST (strictly by `turnId`),
    /// then publish to Lens over `EventHub`.
    pub fn ingest_core_frame(&self, mut frame: Value) {
        let event_name = match frame["event"].as_str() {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => return,
        };

        let occurred_at_ms = frame["occurredAt"].as_i64().unwrap_or_else(now_epoch_ms);

        {
            let _guard = self.ingest_lock.lock().unwrap_or_else(|e| e.into_inner());

            if event_name == "live.snapshot" {
                let snap_boot_id = frame["bootId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);

                let mut live_wal_keys: HashSet<String> = HashSet::new();
                let mut snapshot_truncated = frame["data"]["truncated"].as_bool().unwrap_or(false);
                let mut omitted_sessions: Vec<String> = Vec::new();
                let mut omitted_session_set: HashSet<String> = HashSet::new();
                let mut omitted_from_seq: Option<u64> = None;
                let mut omitted_to_seq: Option<u64> = None;
                let mut total_omitted_frames: u64 = 0;

                if let Some(arr) = frame["data"]["omittedSessions"].as_array() {
                    for s in arr.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()) {
                        if omitted_session_set.insert(s.to_string()) {
                            omitted_sessions.push(s.to_string());
                        }
                    }
                }

                // 1. Reconcile strictly matching complete recordedTurns in one atomic tombstone batch.
                if let Some(rec_turns) = frame["data"]["recordedTurns"].as_array() {
                    struct PendingRecorded {
                        sid: String,
                        helper_id: Option<String>,
                        tid: String,
                        agent_id: Option<String>,
                        step: Option<u64>,
                    }
                    let mut pending: Vec<PendingRecorded> = Vec::new();
                    for rec in rec_turns {
                        let Some(sid) = rec["sessionId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let helper_id = rec["helperId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let Some(tid) = extract_turn_id(rec) else {
                            continue;
                        };
                        if !is_complete_receipt(rec) {
                            continue;
                        }
                        if self.wal.open_turn_key(sid, helper_id, tid).is_some()
                            || !self.wal.is_recorded(sid, helper_id, tid)
                        {
                            pending.push(PendingRecorded {
                                sid: sid.to_string(),
                                helper_id: helper_id.map(str::to_string),
                                tid: tid.to_string(),
                                agent_id: rec["agentId"]
                                    .as_str()
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string),
                                step: rec["step"].as_u64(),
                            });
                        }
                    }
                    if !pending.is_empty() {
                        let batch_keys: Vec<(String, Option<String>, String)> = pending
                            .iter()
                            .map(|p| (p.sid.clone(), p.helper_id.clone(), p.tid.clone()))
                            .collect();
                        match self.wal.complete_and_unlink_batch(&batch_keys) {
                            Ok(had_open_flags) => {
                                for (p, had_open) in pending.into_iter().zip(had_open_flags) {
                                    if had_open {
                                        self.emit_reconciled_turn_recorded_frame(
                                            snap_boot_id.as_deref(),
                                            &p.sid,
                                            p.helper_id.as_deref(),
                                            p.agent_id,
                                            &p.tid,
                                            p.step,
                                            occurred_at_ms,
                                        );
                                    }
                                }
                            }
                            Err(err) => {
                                if let Some(first) = pending.first() {
                                    self.emit_wal_error(
                                        snap_boot_id.as_deref(),
                                        &first.sid,
                                        first.helper_id.as_deref(),
                                        &first.tid,
                                        &err,
                                        occurred_at_ms,
                                    );
                                }
                            }
                        }
                    }
                }

                // 2. Backfill openTurns strictly by (sessionId, helperId, turnId).
                let has_open_turns_array = frame["data"]["openTurns"].is_array();
                let mut open_fg_sessions: HashSet<String> = HashSet::new();
                let mut failed_wal_keys: HashSet<String> = HashSet::new();
                if let Some(open_turns) = frame["data"]["openTurns"].as_array() {
                    for t in open_turns {
                        let Some(sid) = t["sessionId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let helper_id = t["helperId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let agent_id = t["agentId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());

                        let Some(tid) = t["turnId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let wal_key = LiveWal::turn_key(sid, helper_id, tid);
                        if self.wal.is_key_recorded(&wal_key) {
                            continue;
                        }
                        live_wal_keys.insert(wal_key.clone());

                        let started = t["startedAt"]
                            .as_i64()
                            .or_else(|| t["workingSince"].as_i64())
                            .unwrap_or(occurred_at_ms);
                        if helper_id.is_none() {
                            open_fg_sessions.insert(sid.to_string());
                            self.working_since
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .entry(sid.to_string())
                                .or_insert(started);
                        }

                        let turn_omitted = t["framesOmitted"].as_u64().unwrap_or(0);
                        let open_q_omitted = t["openQuestionsOmitted"].as_u64().unwrap_or(0);
                        let turn_truncated = t["framesTruncated"].as_bool().unwrap_or(false)
                            || turn_omitted > 0
                            || open_q_omitted > 0;
                        if turn_truncated {
                            snapshot_truncated = true;
                            total_omitted_frames = total_omitted_frames
                                .saturating_add(turn_omitted.saturating_add(open_q_omitted));
                            if let Some(from_s) = t["omittedFromSeq"].as_u64() {
                                omitted_from_seq =
                                    Some(omitted_from_seq.map_or(from_s, |cur| cur.min(from_s)));
                            }
                            if let Some(to_s) = t["omittedToSeq"].as_u64() {
                                omitted_to_seq =
                                    Some(omitted_to_seq.map_or(to_s, |cur| cur.max(to_s)));
                            }
                            if omitted_session_set.insert(sid.to_string()) {
                                omitted_sessions.push(sid.to_string());
                            }
                        }

                        let snap_frames =
                            t["frames"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                        let turn_ended = t["ended"].as_bool().unwrap_or(false)
                            || t["completed"].as_bool().unwrap_or(false)
                            || snap_frames.iter().any(|f| {
                                f["data"]["pieceKind"].as_str() == Some("turn_end")
                                    || f["data"]["kind"].as_str() == Some("turn_end")
                            });
                        let mut cached_frames: Vec<Value> = Vec::new();
                        for raw_frame in snap_frames {
                            let Some(raw_event) = raw_frame["event"].as_str() else {
                                continue;
                            };
                            if !matches!(raw_event, "live.piece" | "live.question" | "live.settled")
                            {
                                continue;
                            }
                            let piece_kind = raw_frame["data"]["pieceKind"].as_str().unwrap_or("");
                            if raw_event == "live.piece" && is_non_turn_piece(piece_kind, raw_frame)
                            {
                                continue;
                            }
                            let frame_tid = extract_turn_id(raw_frame).unwrap_or(tid);
                            if frame_tid != tid {
                                continue;
                            }

                            let mut backfilled = raw_frame.clone();
                            let bseq = self.bridge_seq.fetch_add(1, Ordering::SeqCst) + 1;
                            if let Some(obj) = backfilled.as_object_mut() {
                                obj.insert("bridgeSeq".into(), json!(bseq));
                                obj.insert("snapshotBackfill".into(), json!(true));
                                if turn_ended {
                                    obj.insert("snapshotTurnEnded".into(), json!(true));
                                }
                            }
                            cached_frames.push(backfilled.clone());
                            let frame_ts = backfilled["occurredAt"]
                                .as_i64()
                                .unwrap_or(occurred_at_ms);
                            let frame_boot: Option<String> = backfilled["bootId"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .or(snap_boot_id.as_deref())
                                .map(str::to_string);
                            let frame_agent: Option<String> = backfilled["agentId"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .or(agent_id)
                                .map(str::to_string);

                            match self.wal.append_turn_frame(
                                sid,
                                helper_id,
                                frame_agent.as_deref(),
                                tid,
                                frame_boot.as_deref(),
                                &backfilled,
                            ) {
                                Ok(AppendOutcome::Appended { wal_key: wk, offset }) => {
                                    if let Some(obj) = backfilled.as_object_mut() {
                                        obj.insert("walKey".into(), json!(wk));
                                        obj.insert("walOffset".into(), json!(offset));
                                    }
                                    if raw_event == "live.piece" {
                                        self.record_file_activity_if_any(
                                            sid,
                                            tid,
                                            &backfilled["data"],
                                            frame_ts,
                                        );
                                    }
                                    if !turn_ended {
                                        self.hub.publish_live(raw_event, backfilled, bseq);
                                    }
                                }
                                Ok(AppendOutcome::Duplicate) => {}
                                Err(WalWriteError::AlreadyCompleted) => {}
                                Err(err) => {
                                    failed_wal_keys.insert(wal_key.clone());
                                    if !turn_ended {
                                        self.hub.publish_live(raw_event, backfilled, bseq);
                                    }
                                    self.emit_wal_error(
                                        frame_boot.as_deref(),
                                        sid,
                                        helper_id,
                                        tid,
                                        &err,
                                        frame_ts,
                                    );
                                }
                            }
                        }

                        {
                            let mut cache = self
                                .open_turn_cache
                                .lock()
                                .unwrap_or_else(|e| e.into_inner());
                            let entry = cache.ensure_entry(OpenTurnMeta {
                                wal_key: &wal_key,
                                session_id: sid,
                                agent_id,
                                helper_id,
                                turn_id: tid,
                                started_at: started,
                                ended: turn_ended,
                            });
                            if !turn_truncated && !cached_frames.is_empty() {
                                // Authoritative non-truncated snapshot for this turn recovers
                                // prior frame-budget omissions cleanly.
                                entry.frames_truncated = false;
                                entry.frames_omitted = 0;
                                entry.omitted_from_seq = None;
                                entry.omitted_to_seq = None;
                                entry.truncated_reason = None;
                            }
                            entry.merge_incoming_truncation(t);
                            for f in cached_frames {
                                cache.push_frame(&wal_key, f);
                            }
                        }
                    }
                }

                if has_open_turns_array {
                    let open_turns_truncated = frame["data"]["truncatedSections"]
                        .as_array()
                        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("openTurns")));
                    let preserve_sessions: HashSet<String> = if open_turns_truncated {
                        omitted_session_set.clone()
                    } else {
                        HashSet::new()
                    };
                    let preserve_all = open_turns_truncated && preserve_sessions.is_empty();

                    let mut next_snapshot_open = live_wal_keys.clone();
                    if open_turns_truncated {
                        for meta in self.wal.open_entries_snapshot() {
                            if preserve_all || preserve_sessions.contains(&meta.session_id) {
                                next_snapshot_open.insert(meta.wal_key);
                            }
                        }
                    }
                    *self
                        .snapshot_open_keys
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = next_snapshot_open;

                    // Authoritative cleanup: `live-wal` is only a transport log for
                    // currently open turns. Preserve sessions omitted from a truncated
                    // `openTurns` snapshot; remove everything else and surface unlink errors.
                    let (_removed, unlink_errors) =
                        self.wal
                            .prune_except(&live_wal_keys, &preserve_sessions, preserve_all);
                    for (path, msg) in unlink_errors {
                        let err = WalWriteError::Io(format!("failed to remove {}: {msg}", path.display()));
                        self.emit_wal_error(
                            snap_boot_id.as_deref(),
                            "",
                            None,
                            "",
                            &err,
                            occurred_at_ms,
                        );
                    }
                    if !preserve_all {
                        self.working_since
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .retain(|sid, _| {
                                open_fg_sessions.contains(sid) || preserve_sessions.contains(sid)
                            });
                        let mut cache = self
                            .open_turn_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        cache.retain(|wk, entry| {
                            !self.wal.is_key_recorded(wk)
                                && (live_wal_keys.contains(wk)
                                    || preserve_sessions.contains(&entry.session_id))
                        });
                        // Authoritative non-truncated openTurns snapshot clears prior cumulative
                        // eviction counts whenever every live openTurn fit in the cache.
                        if !open_turns_truncated
                            && live_wal_keys.iter().all(|wk| cache.entries.contains_key(wk))
                        {
                            cache.clear_evicted_turns();
                        }
                    } else {
                        self.open_turn_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .retain(|wk, _| !self.wal.is_key_recorded(wk));
                    }
                }

                // Never publish or cache finished/tombstoned turns inside `openTurns`.
                if let Some(open_turns) = frame["data"]["openTurns"].as_array_mut() {
                    open_turns.retain(|t| {
                        let sid = t["sessionId"].as_str().map(str::trim).unwrap_or("");
                        let helper_id = t["helperId"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let tid = t["turnId"].as_str().map(str::trim).unwrap_or("");
                        if sid.is_empty() || tid.is_empty() {
                            return false;
                        }
                        !self
                            .wal
                            .is_key_recorded(&LiveWal::turn_key(sid, helper_id, tid))
                    });
                }

                let snap_seq = self.bridge_seq.fetch_add(1, Ordering::SeqCst) + 1;
                if let Some(obj) = frame.as_object_mut() {
                    obj.insert("bridgeSeq".into(), json!(snap_seq));
                }
                // Strip duplicate `openTurns[].frames` from the cached snapshot once
                // persisted in `live-wal` so memory holds only compact metadata (clients
                // replay open-turn frames directly from `live-wal` on `live.subscribe`).
                let mut cached_snap = frame.clone();
                if let Some(open_turns) = cached_snap["data"]["openTurns"].as_array_mut() {
                    for t in open_turns.iter_mut() {
                        let sid = t["sessionId"].as_str().map(str::trim).unwrap_or("");
                        let helper_id = t["helperId"].as_str().map(str::trim).filter(|s| !s.is_empty());
                        let tid = t["turnId"].as_str().map(str::trim).unwrap_or("");
                        let keep_frames = !sid.is_empty()
                            && !tid.is_empty()
                            && failed_wal_keys.contains(&LiveWal::turn_key(sid, helper_id, tid));
                        if !keep_frames
                            && let Some(obj) = t.as_object_mut()
                            && obj.contains_key("frames")
                        {
                            obj.insert("frames".into(), json!([]));
                        }
                    }
                }
                *self
                    .latest_snapshot
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = Some(cached_snap);
                self.hub.publish_live(&event_name, frame, snap_seq);

                if snapshot_truncated {
                    let gap_seq = self.bridge_seq.fetch_add(1, Ordering::SeqCst) + 1;
                    let gap_frame = json!({
                        "event": "live.gap",
                        "bootId": snap_boot_id,
                        "bridgeSeq": gap_seq,
                        "occurredAt": occurred_at_ms,
                        "data": {
                            "reason": "snapshot_truncated",
                            "fromSeq": omitted_from_seq,
                            "toSeq": omitted_to_seq,
                            "omittedFrames": total_omitted_frames,
                            "sessions": omitted_sessions,
                        }
                    });
                    self.hub.publish_live("live.gap", gap_frame, gap_seq);
                }
            } else {
                let seq = self.bridge_seq.fetch_add(1, Ordering::SeqCst) + 1;
                if let Some(obj) = frame.as_object_mut() {
                    obj.insert("bridgeSeq".into(), json!(seq));
                }

                let session_id = frame["sessionId"]
                    .as_str()
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                let helper_id = frame["helperId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let agent_id = frame["agentId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let boot_id = frame["bootId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let piece_kind = frame["data"]["pieceKind"]
                    .as_str()
                    .unwrap_or("")
                    .to_string();

                if event_name == "live.agent_status"
                    && !session_id.is_empty()
                    && let Some(active) = frame["data"]["turnActive"].as_bool()
                {
                    let mut ws = self.working_since.lock().unwrap_or_else(|e| e.into_inner());
                    if active {
                        ws.entry(session_id.clone()).or_insert(occurred_at_ms);
                    } else {
                        ws.remove(&session_id);
                    }
                }

                // Strict complete receipt handling: ONLY delete WAL when exact turnId +
                // complete === true && dropped !== true. Persists tombstone BEFORE unlink.
                if event_name == "live.turn_recorded"
                    || (event_name == "live.piece" && piece_kind == "turn_recorded")
                {
                    if !session_id.is_empty()
                        && let Some(tid) = extract_turn_id(&frame).map(str::to_string)
                        && is_complete_receipt(&frame)
                    {
                        match self
                            .wal
                            .complete_and_unlink(&session_id, helper_id.as_deref(), &tid)
                        {
                            Ok(_) => {
                                let wk =
                                    LiveWal::turn_key(&session_id, helper_id.as_deref(), &tid);
                                self.snapshot_open_keys
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&wk);
                                self.open_turn_cache
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&wk);
                                if let Some(ref mut cached_snap) =
                                    *self.latest_snapshot.lock().unwrap_or_else(|e| e.into_inner())
                                    && let Some(open_turns) =
                                        cached_snap["data"]["openTurns"].as_array_mut()
                                {
                                    open_turns.retain(|t| {
                                        let t_sid = t["sessionId"].as_str().map(str::trim).unwrap_or("");
                                        let t_hid = t["helperId"]
                                            .as_str()
                                            .map(str::trim)
                                            .filter(|v| !v.is_empty());
                                        let t_tid = t["turnId"].as_str().map(str::trim).unwrap_or("");
                                        LiveWal::turn_key(t_sid, t_hid, t_tid) != wk
                                    });
                                }
                                if helper_id.is_none()
                                    && !self.wal.has_open_foreground_turn(&session_id)
                                {
                                    self.working_since
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .remove(&session_id);
                                }
                            }
                            Err(err) => {
                                self.hub.publish_live(&event_name, frame, seq);
                                self.emit_wal_error(
                                    boot_id.as_deref(),
                                    &session_id,
                                    helper_id.as_deref(),
                                    &tid,
                                    &err,
                                    occurred_at_ms,
                                );
                                return;
                            }
                        }
                    }
                    self.hub.publish_live(&event_name, frame, seq);
                    return;
                }

                // Non-turn events pass through ONCE without touching WAL.
                if event_name == "live.piece" && is_non_turn_piece(&piece_kind, &frame) {
                    self.hub.publish_live(&event_name, frame, seq);
                    return;
                }

                // Numbered turn pieces (and turn-scoped questions/settled): strictly keyed by turnId.
                if !session_id.is_empty()
                    && matches!(
                        event_name.as_str(),
                        "live.piece" | "live.question" | "live.settled"
                    )
                {
                    let Some(tid) = extract_turn_id(&frame).map(str::to_string) else {
                        if event_name == "live.piece" {
                            eprintln!(
                                "lens-bridge: rejecting anonymous turn piece missing turnId (session={session_id}, kind={piece_kind})"
                            );
                            return;
                        }
                        // Non-turn live.question / live.settled without turnId pass once without WAL.
                        self.hub.publish_live(&event_name, frame, seq);
                        return;
                    };

                    let cache_frame = |frame_val: &Value| {
                        let wk = LiveWal::turn_key(&session_id, helper_id.as_deref(), &tid);
                        if self.wal.is_key_recorded(&wk) {
                            return;
                        }
                        let mut cache = self
                            .open_turn_cache
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        cache.ensure_entry(OpenTurnMeta {
                            wal_key: &wk,
                            session_id: &session_id,
                            agent_id: agent_id.as_deref(),
                            helper_id: helper_id.as_deref(),
                            turn_id: &tid,
                            started_at: occurred_at_ms,
                            ended: piece_kind == "turn_end",
                        });
                        cache.push_frame(&wk, frame_val.clone());
                    };

                    match self.wal.append_turn_frame(
                        &session_id,
                        helper_id.as_deref(),
                        agent_id.as_deref(),
                        &tid,
                        boot_id.as_deref(),
                        &frame,
                    ) {
                        Ok(AppendOutcome::Appended { wal_key, offset }) => {
                            if let Some(obj) = frame.as_object_mut() {
                                obj.insert("walKey".into(), json!(wal_key));
                                obj.insert("walOffset".into(), json!(offset));
                            }
                            cache_frame(&frame);
                            if helper_id.is_none() && event_name == "live.piece" {
                                self.working_since
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .entry(session_id.clone())
                                    .or_insert(occurred_at_ms);
                            }
                            if event_name == "live.piece" {
                                self.record_file_activity_if_any(
                                    &session_id,
                                    &tid,
                                    &frame["data"],
                                    occurred_at_ms,
                                );
                            }
                            self.hub.publish_live(&event_name, frame, seq);
                        }
                        Ok(AppendOutcome::Duplicate) => {}
                        Err(WalWriteError::AlreadyCompleted) => {
                            // Turn was already tombstoned complete: drop late frame cleanly.
                        }
                        Err(err) => {
                            cache_frame(&frame);
                            self.hub.publish_live(&event_name, frame, seq);
                            self.emit_wal_error(
                                boot_id.as_deref(),
                                &session_id,
                                helper_id.as_deref(),
                                &tid,
                                &err,
                                occurred_at_ms,
                            );
                        }
                    }
                    return;
                }

                self.hub.publish_live(&event_name, frame, seq);
            }
        }
    }

    fn record_file_activity_if_any(
        &self,
        session_id: &str,
        turn_id: &str,
        data: &Value,
        occurred_at_ms: i64,
    ) {
        if let Some(ref store) = self.store
            && let Some((path, action)) = extract_file_activity(data)
        {
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            let _ = guard.record_session_file(session_id, &path, action, turn_id, occurred_at_ms);
        }
    }
}

impl Drop for LiveBridge {
    fn drop(&mut self) {
        // Dropping the channel sender wakes and cleanly terminates `lens-turn-saved-worker`.
        self.verifier_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
}

fn run_turn_saved_worker(
    weak_bridge: Weak<LiveBridge>,
    rx: mpsc::Receiver<TurnSavedJob>,
    state: Arc<VerifierState>,
) {
    while let Ok(job) = rx.recv() {
        let wal_key = job.meta.wal_key.clone();
        let Some(bridge) = weak_bridge.upgrade() else {
            state.finish_in_flight(&wal_key);
            break;
        };
        let verifier = bridge
            .turn_saved_verifier
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let identity = WalTurnIdentity::from_meta(&job.meta);
        let proof = verifier.check_turn_saved(&identity);
        if let Some(proof) = proof
            && let Some(ref tid) = job.meta.turn_id
        {
            let _guard = bridge.ingest_lock.lock().unwrap_or_else(|e| e.into_inner());
            let still_open_in_snapshot = bridge
                .snapshot_open_keys
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&wal_key);
            if !still_open_in_snapshot && !bridge.wal.is_key_recorded(&wal_key) {
                let agent_id = job.meta.agent_id.clone().or(proof.agent_id);
                bridge.complete_turn_and_emit_reconciled(
                    job.snap_boot_id.as_deref(),
                    &job.meta.session_id,
                    job.meta.helper_id.as_deref(),
                    agent_id,
                    tid,
                    proof.step,
                    job.occurred_at_ms,
                );
            }
        }
        state.finish_in_flight(&wal_key);
    }
}

fn extract_turn_id(frame: &Value) -> Option<&str> {
    frame["data"]["turnId"]
        .as_str()
        .or_else(|| frame["turnId"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn is_complete_receipt(frame: &Value) -> bool {
    let complete = frame["complete"]
        .as_bool()
        .or_else(|| frame["data"]["complete"].as_bool())
        .or_else(|| frame["data"]["payload"]["complete"].as_bool());
    let dropped = frame["dropped"]
        .as_bool()
        .or_else(|| frame["data"]["dropped"].as_bool())
        .or_else(|| frame["data"]["payload"]["dropped"].as_bool())
        .unwrap_or(false);
    let expected_pieces = frame["expectedPieces"]
        .as_u64()
        .or_else(|| frame["data"]["expectedPieces"].as_u64())
        .or_else(|| frame["data"]["payload"]["expectedPieces"].as_u64());
    let recorded_pieces = frame["recordedPieces"]
        .as_u64()
        .or_else(|| frame["data"]["recordedPieces"].as_u64())
        .or_else(|| frame["data"]["payload"]["recordedPieces"].as_u64());
    let counts_ok = match (expected_pieces, recorded_pieces) {
        (Some(expected), Some(recorded)) => expected >= 1 && recorded == expected,
        (Some(expected), None) => expected >= 1,
        (None, Some(recorded)) => recorded >= 1,
        (None, None) => true,
    };
    let missing_ok = [
        frame.get("missingPieces"),
        frame["data"].get("missingPieces"),
        frame["data"]["payload"].get("missingPieces"),
    ]
    .into_iter()
    .flatten()
    .all(|v| v.is_null() || v.as_array().is_some_and(Vec::is_empty));
    complete == Some(true) && !dropped && counts_ok && missing_ok
}

fn is_non_turn_piece(piece_kind: &str, frame: &Value) -> bool {
    match piece_kind {
        "text_preview"
        | "text_preview_clear"
        | "commands"
        | "agent_status"
        | "queue"
        | "status"
        | "heartbeat" => true,
        "delivery_status" => {
            let payload = &frame["data"]["payload"];
            let scoped_after_end = payload["scopedAfterEnd"].as_bool() == Some(true)
                || frame["data"]["scopedAfterEnd"].as_bool() == Some(true)
                || frame["scopedAfterEnd"].as_bool() == Some(true);
            if scoped_after_end {
                return true;
            }
            let is_turn_error = payload["kind"].as_str() == Some("turn_error")
                || payload["errorKind"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty());
            if !is_turn_error {
                return true;
            }
            // An untagged `turn_error` (no active turnId) passes straight through to Lens once
            // without creating or touching any WAL.
            extract_turn_id(frame).is_none()
        }
        _ => false,
    }
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
        .unwrap_or(0)
}

/// Extract `(path, action)` from a `live.piece` tool call touching a file so
/// files touched across earlier turns persist in `lens.db`.
fn extract_file_activity(data: &Value) -> Option<(String, &'static str)> {
    let piece_kind = data["pieceKind"].as_str().unwrap_or("");
    if !matches!(piece_kind, "tool_call" | "toolCall" | "file_change") {
        return None;
    }
    let payload = &data["payload"];
    if piece_kind == "file_change" {
        let path = payload["path"].as_str()?.trim();
        if path.is_empty() {
            return None;
        }
        let action = match payload["action"].as_str().unwrap_or("edited") {
            "created" => "created",
            "read" => "read",
            _ => "edited",
        };
        return Some((path.to_string(), action));
    }
    let tool = payload["tool"]
        .as_str()
        .or_else(|| payload["name"].as_str())
        .or_else(|| payload["toolName"].as_str())?;
    let action = match tool {
        "write_file" | "Write" | "write_to_file" | "create_file" => "created",
        "edit_file"
        | "Edit"
        | "MultiEdit"
        | "NotebookEdit"
        | "replace_file_content"
        | "multi_replace_file_content" => "edited",
        "read_file" | "Read" | "view_file" => "read",
        _ => return None,
    };
    let args = payload
        .get("args")
        .or_else(|| payload.get("input"))
        .or_else(|| payload.get("arguments"))
        .unwrap_or(payload);
    let path = args["path"]
        .as_str()
        .or_else(|| args["file_path"].as_str())
        .or_else(|| args["Path"].as_str())
        .or_else(|| args["TargetFile"].as_str())
        .or_else(|| args["AbsolutePath"].as_str())
        .or_else(|| args["filePath"].as_str())?
        .trim();
    if path.is_empty() {
        return None;
    }
    Some((path.to_string(), action))
}

/// Background subscriber keeping a persistent `live.subscribe` stream open to
/// Nexus core's `daemon-ipc.sock` from bridge startup (reconnecting on restart,
/// pausing cleanly if an older Nexus does not support `live.subscribe`).
pub struct CoreLiveRunner {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl CoreLiveRunner {
    pub fn start(home: &Path, live: Arc<LiveBridge>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let home_buf = home.to_path_buf();
        let handle = std::thread::Builder::new()
            .name("lens-core-live".into())
            .spawn(move || run_loop(&home_buf, live, stop_flag))
            .ok();
        Self { stop, handle }
    }
}

impl Drop for CoreLiveRunner {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

enum RunOutcome {
    Disconnected { received_any_frame: bool },
    Unsupported { boot_id: String, reason: String },
}

fn run_loop(home: &Path, live: Arc<LiveBridge>, stop: Arc<AtomicBool>) {
    let mut backoff_ms = 200u64;
    let mut unsupported_boot: Option<String> = None;

    while !stop.load(Ordering::Relaxed) {
        if let Some(ref old_boot) = unsupported_boot {
            // Pause retries until Nexus restarts/upgrades (daemonBootId changes).
            if let Ok(ep) = read_daemon_endpoint(home)
                && !ep.daemon_boot_id.is_empty()
                && &ep.daemon_boot_id != old_boot
            {
                unsupported_boot = None;
                live.set_status(CoreLiveStatus::Connecting);
                backoff_ms = 200;
            } else {
                sleep_interruptible(500, &stop);
                continue;
            }
        }

        match run_once(home, &live, &stop) {
            Ok(RunOutcome::Disconnected { received_any_frame }) => {
                live.set_status(CoreLiveStatus::Connecting);
                if received_any_frame {
                    backoff_ms = 200;
                } else {
                    backoff_ms = (backoff_ms * 2).min(2000);
                }
            }
            Ok(RunOutcome::Unsupported { boot_id, reason }) => {
                eprintln!("lens-bridge: {reason}");
                live.set_status(CoreLiveStatus::Unsupported {
                    boot_id: boot_id.clone(),
                    reason,
                });
                unsupported_boot = Some(boot_id);
                continue;
            }
            Err(_) => {
                live.set_status(CoreLiveStatus::Connecting);
                backoff_ms = (backoff_ms * 2).min(2000);
            }
        }
        sleep_interruptible(backoff_ms, &stop);
    }
}

fn sleep_interruptible(total_ms: u64, stop: &AtomicBool) {
    let mut slept = 0u64;
    while slept < total_ms && !stop.load(Ordering::Relaxed) {
        std::thread::sleep(Duration::from_millis(50));
        slept += 50;
    }
}

fn is_unsupported_event_kind_error(err: &Value) -> bool {
    if err["code"].as_i64() != Some(-32602) {
        return false;
    }
    let msg = err["message"].as_str().unwrap_or("").to_ascii_lowercase();
    msg.contains("unsupported event kind")
        || msg.contains("unsupported live event")
        || msg.contains("unknown live event")
        || msg.contains("live.accounts")
        || msg.contains("live.approval_rules")
        || msg.contains("live.plugins")
        || msg.contains("live.agent_health")
        || msg.contains("live.message")
        || msg.contains("live.thread")
        || msg.contains("live.unread")
}

fn is_unsupported_method_error(err: &Value) -> bool {
    if is_unsupported_event_kind_error(err) {
        return false;
    }
    if err["code"].as_i64() == Some(-32601) {
        return true;
    }
    let msg = err["message"].as_str().unwrap_or("").to_ascii_lowercase();
    msg.contains("unknown")
        || msg.contains("not found")
        || msg.contains("unsupported")
        || msg.contains("method")
}

enum SubscribeOutcome {
    Connected(HashSet<String>),
    RetryWithoutEvent(&'static str),
    RetryBaseEvents,
    Unsupported(RunOutcome),
}

fn subscribe_live_ack_with_events<S: Read + Write>(
    stream: &mut S,
    ep: &DaemonEndpoint,
    events: &[&str],
) -> std::io::Result<SubscribeOutcome> {
    let envelope = json!({
        "version": 1,
        "token": ep.token,
        "requestId": format!("lens-live-{}", std::process::id()),
        "caller": {
            "name": "operator",
            "project": "default",
            "sessionId": "local-operator",
            "runtimeId": "local-operator",
            "kind": "human",
            "locality": "local",
            "tier": "admin"
        },
        "call": {
            "mode": "query",
            "method": "live.subscribe",
            "params": {
                "events": events
            }
        }
    });
    let frame = encode_frame(&envelope)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "encode failed"))?;
    stream.write_all(&frame)?;

    let Some(ack) = read_frame(stream)? else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "eof before subscribe ack",
        ));
    };
    if let Some(err) = ack.get("error") {
        if is_unsupported_event_kind_error(err) && events.len() > LIVE_EVENTS_BASE.len() {
            let msg = err["message"].as_str().unwrap_or("").to_ascii_lowercase();
            if msg.contains("live.approval_rules") && events.contains(&"live.approval_rules") {
                return Ok(SubscribeOutcome::RetryWithoutEvent("live.approval_rules"));
            }
            if msg.contains("live.plugins") && events.contains(&"live.plugins") {
                return Ok(SubscribeOutcome::RetryWithoutEvent("live.plugins"));
            }
            return Ok(SubscribeOutcome::RetryBaseEvents);
        }
        if is_unsupported_method_error(err) {
            return Ok(SubscribeOutcome::Unsupported(RunOutcome::Unsupported {
                boot_id: ep.daemon_boot_id.clone(),
                reason: "This Nexus version does not support live.subscribe; upgrade Nexus for live chat streaming.".into(),
            }));
        }
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "live.subscribe refused",
        ));
    }
    let caps: HashSet<String> = ack
        .get("result")
        .and_then(|r| r.get("capabilities"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(SubscribeOutcome::Connected(caps))
}

fn read_live_frames<S: Read>(
    stream: &mut S,
    live: &LiveBridge,
    stop: &AtomicBool,
) -> std::io::Result<RunOutcome> {
    let mut received_any_frame = false;
    let mut frame_reader = FrameReader::new();
    while !stop.load(Ordering::Relaxed) {
        match frame_reader.read_next(stream) {
            Ok(Some(msg)) => {
                received_any_frame = true;
                live.ingest_core_frame(msg);
            }
            Ok(None) => break,
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                continue;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(RunOutcome::Disconnected { received_any_frame })
}

fn subscription_events(ep: &DaemonEndpoint) -> Vec<&'static str> {
    let mut events = LIVE_EVENTS.to_vec();
    if ep.command_events {
        events.extend(["command.done", "command.refused"]);
    }
    events
}

fn run_once(home: &Path, live: &LiveBridge, stop: &AtomicBool) -> std::io::Result<RunOutcome> {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixStream;
        let ep = read_daemon_endpoint(home)
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::NotConnected, "no endpoint"))?;
        let mut next_events: Option<Vec<&'static str>> = Some(subscription_events(&ep));
        while let Some(events) = next_events.take() {
            let mut stream = UnixStream::connect(&ep.path)?;
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

            match subscribe_live_ack_with_events(&mut stream, &ep, &events)? {
                SubscribeOutcome::Connected(core_caps) => {
                    live.set_subscribed_events(&events);
                    live.set_core_capabilities(core_caps);
                    live.set_status(CoreLiveStatus::Connected);
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
                    return read_live_frames(&mut stream, live, stop);
                }
                SubscribeOutcome::RetryWithoutEvent(unsupported) => {
                    let filtered: Vec<&'static str> = events
                        .into_iter()
                        .filter(|e| *e != unsupported)
                        .collect();
                    next_events = (!filtered.is_empty()).then_some(filtered);
                }
                SubscribeOutcome::RetryBaseEvents => {
                    next_events =
                        (events.len() > LIVE_EVENTS_BASE.len()).then(|| LIVE_EVENTS_BASE.to_vec());
                }
                SubscribeOutcome::Unsupported(outcome) => return Ok(outcome),
            }
        }
        Ok(RunOutcome::Disconnected {
            received_any_frame: false,
        })
    }
    #[cfg(windows)]
    {
        let ep = read_daemon_endpoint(home)
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::NotConnected, "no endpoint"))?;
        let mut next_events: Option<Vec<&'static str>> = Some(subscription_events(&ep));
        while let Some(events) = next_events.take() {
            let mut stream = crate::windows_pipe::connect_pipe(&ep.path)?;
            stream.set_read_timeout(Some(Duration::from_secs(5)));

            match subscribe_live_ack_with_events(&mut stream, &ep, &events)? {
                SubscribeOutcome::Connected(core_caps) => {
                    live.set_subscribed_events(&events);
                    live.set_core_capabilities(core_caps);
                    live.set_status(CoreLiveStatus::Connected);
                    stream.set_read_timeout(Some(Duration::from_millis(250)));
                    return read_live_frames(&mut stream, live, stop);
                }
                SubscribeOutcome::RetryWithoutEvent(unsupported) => {
                    let filtered: Vec<&'static str> = events
                        .into_iter()
                        .filter(|e| *e != unsupported)
                        .collect();
                    next_events = (!filtered.is_empty()).then_some(filtered);
                }
                SubscribeOutcome::RetryBaseEvents => {
                    next_events =
                        (events.len() > LIVE_EVENTS_BASE.len()).then(|| LIVE_EVENTS_BASE.to_vec());
                }
                SubscribeOutcome::Unsupported(outcome) => return Ok(outcome),
            }
        }
        Ok(RunOutcome::Disconnected {
            received_any_frame: false,
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (home, live, stop);
        Ok(RunOutcome::Disconnected {
            received_any_frame: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn piece_frame(
        boot_id: &str,
        live_seq: u64,
        step: u64,
        turn_id: &str,
        kind: &str,
        payload: Value,
    ) -> Value {
        json!({
            "event": "live.piece",
            "bootId": boot_id,
            "liveSeq": live_seq,
            "filterEpoch": 1,
            "sessionId": "s_restart",
            "step": step,
            "streamEventId": live_seq as i64,
            "occurredAt": 1_000 + live_seq as i64,
            "data": {
                "pieceKind": kind,
                "turnId": turn_id,
                "pieceSeq": live_seq,
                "stepId": format!("step_{step}"),
                "payload": payload,
            }
        })
    }

    #[test]
    fn snapshot_backfills_missing_steps_and_completed_tools_after_bridge_restart_without_duplicates()
    {
        let home = tempdir().unwrap();
        let p1 = piece_frame("boot_1", 1, 1001, "turn_r1", "text", json!({"text": "piece-1 "}));
        let p2 = piece_frame("boot_1", 2, 1001, "turn_r1", "text", json!({"text": "piece-2 "}));
        let t_start = piece_frame(
            "boot_1",
            3,
            1002,
            "turn_r1",
            "tool_call",
            json!({"id": "tc_1", "tool": "read_file", "status": "in_progress"}),
        );
        let t_done = piece_frame(
            "boot_1",
            4,
            1002,
            "turn_r1",
            "tool_call",
            json!({"id": "tc_1", "tool": "read_file", "status": "completed", "content": "tool-out"}),
        );
        let p3 = piece_frame("boot_1", 5, 1003, "turn_r1", "text", json!({"text": "piece-3 "}));
        let p4 = piece_frame("boot_1", 6, 1003, "turn_r1", "text", json!({"text": "piece-4 "}));
        let p5 = piece_frame("boot_1", 7, 1004, "turn_r1", "text", json!({"text": "piece-5 "}));

        let hub1 = EventHub::new();
        let bridge1 = LiveBridge::new(home.path(), hub1);
        bridge1.ingest_core_frame(p1.clone());
        bridge1.ingest_core_frame(p2.clone());

        let pre_turns = bridge1.wal.read_all_open(&HashMap::new());
        assert_eq!(pre_turns.len(), 1);
        assert_eq!(pre_turns[0].frames.len(), 2);
        let mut reader_offsets = HashMap::new();
        reader_offsets.insert(pre_turns[0].wal_key.clone(), pre_turns[0].next_offset);
        drop(bridge1);

        let hub2 = EventHub::new();
        let bridge2 = LiveBridge::new(home.path(), hub2);
        bridge2.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_1",
            "liveSeq": 6,
            "filterEpoch": 1,
            "data": {
                "agents": [],
                "queues": [],
                "openTurns": [{
                    "sessionId": "s_restart",
                    "turnId": "turn_r1",
                    "step": 1003,
                    "text": "piece-1 piece-2 piece-3 piece-4 ",
                    "openToolCalls": [],
                    "openQuestions": [],
                    "frames": [p1, p2, t_start, t_done, p3, p4.clone()],
                    "ended": false,
                    "startedAt": 1001,
                    "updatedAt": 1006,
                }],
            }
        }));
        bridge2.ingest_core_frame(p4);
        bridge2.ingest_core_frame(p5);

        let resumed = bridge2.wal.read_all_open(&reader_offsets);
        assert_eq!(resumed.len(), 1);
        assert_eq!(resumed[0].wal_key, pre_turns[0].wal_key);
        let resumed_seqs: Vec<u64> = resumed[0]
            .frames
            .iter()
            .map(|f| f["liveSeq"].as_u64().unwrap())
            .collect();
        assert_eq!(resumed_seqs, vec![3, 4, 5, 6, 7]);
        assert_eq!(resumed[0].frames[1]["data"]["payload"]["content"], "tool-out");

        let full = bridge2.wal.read_all_open(&HashMap::new());
        assert_eq!(full.len(), 1);
        let full_seqs: Vec<u64> = full[0]
            .frames
            .iter()
            .map(|f| f["liveSeq"].as_u64().unwrap())
            .collect();
        assert_eq!(full_seqs, vec![1, 2, 3, 4, 5, 6, 7]);
    }

    #[test]
    fn live_agent_health_passes_through_without_wal_and_snapshot_preserves_agent_health() {
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"agent_lifecycle"));
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"agent_health"));
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"jobs"));
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"daemon_status"));
        assert!(LIVE_EVENTS.contains(&"live.agent_health"));

        let home = tempfile::tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), hub);

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_h",
            "liveSeq": 1,
            "filterEpoch": 1,
            "data": {
                "agents": [],
                "agentHealth": [{
                    "agentId": "a_1",
                    "sessionId": "s_1",
                    "healthy": true,
                    "discrepancies": [],
                }],
                "queues": [],
                "openTurns": [],
            }
        }));
        bridge.ingest_core_frame(json!({
            "event": "live.agent_health",
            "bootId": "boot_h",
            "liveSeq": 2,
            "agentId": "a_1",
            "sessionId": "s_1",
            "occurredAt": 2000,
            "data": {
                "agentId": "a_1",
                "sessionId": "s_1",
                "healthy": false,
                "discrepancies": ["delivery_stalled"],
            }
        }));

        let snap = bridge.latest_snapshot().expect("snapshot captured");
        assert_eq!(snap["data"]["agentHealth"].as_array().unwrap().len(), 1);
        assert_eq!(snap["data"]["agentHealth"][0]["sessionId"], "s_1");
        assert!(
            bridge.wal.read_all_open(&HashMap::new()).is_empty(),
            "live.agent_health must not create WAL turn files"
        );
    }

    #[test]
    fn older_core_unsupported_event_kind_triggers_base_events_fallback() {
        let err = json!({
            "code": -32602,
            "message": "unsupported event kind: live.agent_health"
        });
        assert!(is_unsupported_event_kind_error(&err));
        assert!(!is_unsupported_method_error(&err));

        let ep = DaemonEndpoint {
            path: "/tmp/unused.sock".into(),
            token: "tok".into(),
            daemon_boot_id: "boot-old".into(),
            command_events: false,
        };
        let ack_err = encode_frame(&json!({ "error": err })).unwrap();
        struct StubIo {
            read: std::io::Cursor<Vec<u8>>,
        }
        impl Read for StubIo {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.read.read(buf)
            }
        }
        impl Write for StubIo {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut io = StubIo {
            read: std::io::Cursor::new(ack_err),
        };
        match subscribe_live_ack_with_events(&mut io, &ep, LIVE_EVENTS).unwrap() {
            SubscribeOutcome::RetryBaseEvents => {}
            _ => panic!("expected RetryBaseEvents fallback on -32602 unsupported event kind"),
        }

        let ack_ok = encode_frame(&json!({ "result": { "events": LIVE_EVENTS_BASE } })).unwrap();
        let mut io_ok = StubIo {
            read: std::io::Cursor::new(ack_ok),
        };
        match subscribe_live_ack_with_events(&mut io_ok, &ep, LIVE_EVENTS_BASE).unwrap() {
            SubscribeOutcome::Connected(_) => {}
            _ => panic!("expected Connected on base events retry"),
        }
    }

    #[test]
    fn consecutive_turns_starting_with_delivery_status_never_poison_wal_key() {
        let home = tempfile::tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _ack) = bridge
            .subscribe_client(Arc::clone(&queue), &HashMap::new())
            .unwrap();

        let mut seq = 1u64;
        for turn in 1..=10u64 {
            let tid = format!("turn_hd_{turn}");
            let step_u = 1_000_000_000 + turn * 2;
            let step_a = step_u + 1;
            // Non-turn proxy delivery_status passes straight through without touching WAL.
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_hd",
                "liveSeq": seq,
                "agentId": "a_hd",
                "sessionId": "s_hd",
                "occurredAt": 1000 + turn as i64 * 100,
                "data": {
                    "pieceKind": "delivery_status",
                    "payload": { "kind": "proxy_input_seen", "confirmed": true }
                }
            }));
            seq += 1;
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_hd",
                "liveSeq": seq,
                "agentId": "a_hd",
                "sessionId": "s_hd",
                "step": step_u,
                "streamEventId": seq,
                "occurredAt": 1010 + turn as i64 * 100,
                "data": {
                    "pieceKind": "user_input",
                    "turnId": tid,
                    "pieceSeq": 1,
                    "stepId": format!("st_u_{turn}"),
                    "payload": { "text": format!("prompt {turn}") }
                }
            }));
            seq += 1;
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_hd",
                "liveSeq": seq,
                "agentId": "a_hd",
                "sessionId": "s_hd",
                "step": step_a,
                "streamEventId": seq,
                "occurredAt": 1020 + turn as i64 * 100,
                "data": {
                    "pieceKind": "tool_call",
                    "turnId": tid,
                    "pieceSeq": 2,
                    "stepId": format!("st_a_{turn}"),
                    "payload": { "toolCallId": format!("tc_{turn}"), "tool": "Bash", "status": "in_progress" }
                }
            }));
            seq += 1;
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_hd",
                "liveSeq": seq,
                "agentId": "a_hd",
                "sessionId": "s_hd",
                "step": step_a,
                "streamEventId": seq,
                "occurredAt": 1030 + turn as i64 * 100,
                "data": {
                    "pieceKind": "text",
                    "turnId": tid,
                    "pieceSeq": 3,
                    "stepId": format!("st_a_{turn}"),
                    "payload": { "text": format!("answer {turn}") }
                }
            }));
            seq += 1;
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_hd",
                "liveSeq": seq,
                "agentId": "a_hd",
                "sessionId": "s_hd",
                "streamEventId": seq,
                "occurredAt": 1040 + turn as i64 * 100,
                "data": {
                    "pieceKind": "turn_end",
                    "turnId": tid,
                    "pieceSeq": 4,
                    "pieceCount": 4,
                    "payload": { "status": "completed" }
                }
            }));
            seq += 1;
            bridge.ingest_core_frame(json!({
                "event": "live.turn_recorded",
                "bootId": "boot_hd",
                "liveSeq": seq,
                "agentId": "a_hd",
                "sessionId": "s_hd",
                "turnId": tid,
                "complete": true,
                "dropped": false,
                "occurredAt": 1045 + turn as i64 * 100
            }));
            seq += 1;
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_hd",
                "liveSeq": seq,
                "agentId": "a_hd",
                "sessionId": "s_hd",
                "occurredAt": 1050 + turn as i64 * 100,
                "data": {
                    "pieceKind": "delivery_status",
                    "payload": { "kind": "proxy_input_seen", "confirmed": true }
                }
            }));
            seq += 1;
        }

        let mut tool_ids = Vec::new();
        let mut answers = Vec::new();
        for raw in queue.drain_live_for_test() {
            let parsed: Value = serde_json::from_slice(&raw[4..]).unwrap();
            let kind = parsed["data"]["data"]["pieceKind"].as_str().unwrap_or("");
            if kind == "tool_call" {
                tool_ids.push(
                    parsed["data"]["data"]["payload"]["toolCallId"]
                        .as_str()
                        .unwrap()
                        .to_string(),
                );
            } else if kind == "text" {
                answers.push(
                    parsed["data"]["data"]["payload"]["text"]
                        .as_str()
                        .unwrap()
                        .to_string(),
                );
            }
        }
        assert_eq!(tool_ids.len(), 10, "all 10 turns must deliver tool_call live");
        assert_eq!(answers.len(), 10, "all 10 turns must deliver text live");
        assert_eq!(tool_ids[1], "tc_2");
        assert_eq!(answers[9], "answer 10");
        assert!(
            bridge.wal.read_all_open(&HashMap::new()).is_empty(),
            "post-turn delivery_status must not leave stray open WAL files"
        );
    }

    #[test]
    fn accounts_capability_and_live_accounts_passthrough_without_wal() {
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"accounts"));
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), hub);
        bridge.ingest_core_frame(json!({
            "event": "live.accounts",
            "bootId": "boot_1",
            "liveSeq": 1,
            "filterEpoch": 1,
            "occurredAt": 2000,
            "data": {
                "reason": "renamed",
                "accountId": "acc_primary"
            }
        }));
        assert!(bridge.wal.read_all_open(&HashMap::new()).is_empty());
        assert!(is_unsupported_event_kind_error(&json!({
            "code": -32602,
            "message": "unsupported live event kind: live.accounts"
        })));
    }

    #[test]
    fn command_results_cross_the_bridge_once_without_chat_replay() {
        let ep: DaemonEndpoint = serde_json::from_value(json!({"path":"unused"})).unwrap();
        assert!(!subscription_events(&ep).contains(&"command.done"));
        let ep: DaemonEndpoint = serde_json::from_value(json!({"path":"unused","commandEvents":true})).unwrap();
        let home = tempdir().unwrap();
        let bridge = LiveBridge::new(home.path(), EventHub::new());
        let queue = ClientQueue::new_for_test();
        let _subscription = bridge.subscribe_client(queue.clone(), &HashMap::new()).unwrap();
        for event in ["command.done", "command.refused"] {
            assert!(subscription_events(&ep).contains(&event));
            let data = json!({"callId":"order","generation":"boot","target":"thread","result":null});
            bridge.ingest_core_frame(json!({"event":event,"bootId":"boot","data":data}));
            let frames = queue.drain_live_for_test();
            assert_eq!(frames.len(), 1);
            let envelope: Value = serde_json::from_slice(&frames[0][4..]).unwrap();
            assert_eq!(envelope["event"], event);
            assert_eq!(envelope["data"]["data"], data);
        }
        assert!(bridge.wal.read_all_open(&HashMap::new()).is_empty());
    }

    #[test]
    fn plugins_capability_and_live_plugins_passthrough_without_wal() {
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"plugins"));
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), hub);
        bridge.ingest_core_frame(json!({
            "event": "live.plugins",
            "bootId": "boot_1",
            "liveSeq": 1,
            "filterEpoch": 1,
            "occurredAt": 2000,
            "data": {
                "reason": "enabled",
                "pluginId": "proxy",
                "plugins": [{
                    "id": "proxy",
                    "name": "Model Proxy",
                    "version": "0.1.0",
                    "description": "Routes model traffic",
                    "enabled": true,
                    "running": true,
                    "state": "enabled",
                    "error": null,
                    "capabilities": ["proxy.routing"]
                }]
            }
        }));
        assert!(bridge.wal.read_all_open(&HashMap::new()).is_empty());
        assert!(is_unsupported_event_kind_error(&json!({
            "code": -32602,
            "message": "unsupported event kind for live.subscribe: live.plugins"
        })));
    }

    #[test]
    fn capabilities_gate_on_subscribed_core_events() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let live = LiveBridge::new(home.path(), hub);
        assert!(!live.supports_event("live.message"));
        assert!(!live.supports_event("live.agent_health"));
        assert!(!live.supports_event("live.accounts"));
        assert!(!live.supports_event("live.plugins"));

        live.set_subscribed_events(LIVE_EVENTS_BASE);
        assert!(live.supports_event("live.piece"));
        assert!(!live.supports_event("live.message"));
        assert!(!live.supports_event("live.agent_health"));
        assert!(!live.supports_event("live.accounts"));
        assert!(!live.supports_event("live.plugins"));

        live.set_subscribed_events(LIVE_EVENTS_PRE_PLUGINS);
        assert!(live.supports_event("live.message"));
        assert!(live.supports_event("live.agent_health"));
        assert!(live.supports_event("live.accounts"));
        assert!(!live.supports_event("live.plugins"));

        live.set_subscribed_events(LIVE_EVENTS);
        assert!(live.supports_event("live.message"));
        assert!(live.supports_event("live.agent_health"));
        assert!(live.supports_event("live.accounts"));
        assert!(live.supports_event("live.approval_rules"));
        assert!(live.supports_event("live.plugins"));

        live.set_subscribed_events(LIVE_EVENTS_WITH_ACCOUNTS);
        assert!(live.supports_event("live.accounts"));
        assert!(!live.supports_event("live.approval_rules"));
        assert!(!live.supports_event("live.plugins"));

        live.set_status(CoreLiveStatus::Connecting);
        assert!(!live.supports_event("live.message"));
        assert!(!live.supports_event("live.plugins"));
    }

    #[test]
    fn approval_rules_capability_and_passthrough_without_wal() {
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"approval_rules"));
        assert!(crate::socket_server::BASE_CAPABILITIES.contains(&"delivery_states"));
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), hub);
        bridge.ingest_core_frame(json!({
            "event": "live.approval_rules",
            "bootId": "boot_1",
            "liveSeq": 1,
            "filterEpoch": 1,
            "occurredAt": 2000,
            "data": {
                "reason": "rule_created",
                "ruleId": "rule_1",
                "agentId": "a_1"
            }
        }));
        assert!(bridge.wal.read_all_open(&HashMap::new()).is_empty());
        assert!(is_unsupported_event_kind_error(&json!({
            "code": -32602,
            "message": "unsupported event kind for live.subscribe: live.approval_rules"
        })));
    }

    #[test]
    fn reconciles_partial_wal_when_complete_turn_recorded_while_bridge_disconnected() {
        let home = tempdir().unwrap();

        let hub1 = EventHub::new();
        let bridge1 = LiveBridge::new(home.path(), Arc::clone(&hub1));
        bridge1.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_6",
            "liveSeq": 1,
            "agentId": "a_6",
            "sessionId": "s_cut",
            "step": 11,
            "streamEventId": 1,
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "t_cut",
                "pieceSeq": 1,
                "stepId": "st_11",
                "payload": { "text": "half answer..." }
            }
        }));
        let open_before = bridge1.wal.read_all_open(&HashMap::new());
        assert_eq!(open_before.len(), 1);
        let old_wal_key = open_before[0].wal_key.clone();
        let old_offset = open_before[0].next_offset;

        drop(bridge1);
        let hub2 = EventHub::new();
        let bridge2 = LiveBridge::new(home.path(), Arc::clone(&hub2));
        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _sub_res) = bridge2
            .subscribe_client(Arc::clone(&queue), &HashMap::new())
            .unwrap();

        bridge2.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_6",
            "liveSeq": 5,
            "filterEpoch": 1,
            "occurredAt": 2000,
            "data": {
                "agents": [],
                "openTurns": [],
                "recordedTurns": [{
                    "agentId": "a_6",
                    "sessionId": "s_cut",
                    "helperId": null,
                    "turnId": "t_cut",
                    "complete": true,
                    "dropped": false,
                    "step": 11,
                    "occurredAt": 1900
                }],
                "queues": []
            }
        }));

        assert!(bridge2.wal.read_all_open(&HashMap::new()).is_empty());
        let mut from_offsets = HashMap::new();
        from_offsets.insert(old_wal_key, old_offset);
        let q_late = crate::socket_server::ClientQueue::new_for_test();
        let (_late_id, late_res) = bridge2.subscribe_client(q_late, &from_offsets).unwrap();
        assert_eq!(late_res["replay"].as_array().map(Vec::len), Some(0));

        let saw_reconciled_recorded = queue.drain_live_for_test().into_iter().any(|raw| {
            let parsed: Value = serde_json::from_slice(&raw[4..]).unwrap();
            parsed["data"]["sessionId"].as_str() == Some("s_cut")
                && parsed["data"]["data"]["pieceKind"].as_str() == Some("turn_recorded")
                && parsed["data"]["data"]["turnId"].as_str() == Some("t_cut")
                && parsed["data"]["data"]["complete"].as_bool() == Some(true)
        });
        assert!(saw_reconciled_recorded);
    }

    #[test]
    fn bounded_snapshot_omission_preserves_wal_and_emits_explicit_gap() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        bridge.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_8",
            "liveSeq": 10,
            "agentId": "a_big",
            "sessionId": "s_big",
            "step": 21,
            "streamEventId": 10,
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "t_big",
                "pieceSeq": 1,
                "payload": { "text": "part 1" }
            }
        }));
        let big_wal_key = bridge.wal.read_all_open(&HashMap::new())[0].wal_key.clone();

        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _sub_res) = bridge
            .subscribe_client(Arc::clone(&queue), &HashMap::new())
            .unwrap();

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_8",
            "liveSeq": 632,
            "filterEpoch": 1,
            "occurredAt": 2000,
            "data": {
                "agents": [],
                "openTurns": [{
                    "agentId": "a_big",
                    "sessionId": "s_big",
                    "helperId": null,
                    "turnId": "t_big",
                    "step": 21,
                    "frames": [],
                    "framesTruncated": true,
                    "framesOmitted": 120,
                    "omittedFromSeq": 513,
                    "omittedToSeq": 632,
                    "truncatedReason": "snapshot_budget",
                    "ended": false,
                    "startedAt": 1000,
                    "updatedAt": 1999
                }],
                "truncated": true,
                "omittedSessions": ["s_big"],
                "queues": []
            }
        }));

        let open_after = bridge.wal.read_all_open(&HashMap::new());
        assert!(open_after.iter().any(|t| t.wal_key == big_wal_key));

        let gap = queue
            .drain_live_for_test()
            .into_iter()
            .filter_map(|raw| serde_json::from_slice::<Value>(&raw[4..]).ok())
            .find(|v| v["event"].as_str() == Some("live.gap"))
            .expect("bridge must emit explicit live.gap on truncated snapshot");
        assert_eq!(gap["data"]["data"]["reason"], "snapshot_truncated");
        assert_eq!(gap["data"]["data"]["fromSeq"], 513);
        assert_eq!(gap["data"]["data"]["toSeq"], 632);
        assert_eq!(gap["data"]["data"]["sessions"], json!(["s_big"]));
    }

    #[test]
    fn snapshot_absence_from_open_turns_prunes_stale_wal_and_strips_cached_frames() {
        let home = tempdir().unwrap();

        let hub1 = EventHub::new();
        let bridge1 = LiveBridge::new(home.path(), Arc::clone(&hub1));
        bridge1.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_unsaved",
            "step": 10,
            "streamEventId": 1,
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "t_unsaved_a",
                "pieceSeq": 1,
                "payload": { "text": "unsaved answer A" }
            }
        }));
        let wal_key_a = bridge1.wal.read_all_open(&HashMap::new())[0].wal_key.clone();
        drop(bridge1);

        let hub2 = EventHub::new();
        let bridge2 = LiveBridge::new(home.path(), Arc::clone(&hub2));
        bridge2.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_1",
            "liveSeq": 20,
            "filterEpoch": 1,
            "occurredAt": 40_000,
            "data": {
                "agents": [],
                "openTurns": [{
                    "agentId": "a_2",
                    "sessionId": "s_open",
                    "turnId": "t_open",
                    "startedAt": 39_000,
                    "frames": [{
                        "event": "live.piece",
                        "bootId": "boot_1",
                        "liveSeq": 19,
                        "agentId": "a_2",
                        "sessionId": "s_open",
                        "occurredAt": 39_500,
                        "data": {
                            "pieceKind": "text",
                            "turnId": "t_open",
                            "pieceSeq": 1,
                            "payload": { "text": "still streaming" }
                        }
                    }]
                }],
                "recordedTurns": [],
                "queues": []
            }
        }));

        let open_after = bridge2.wal.read_all_open(&HashMap::new());
        assert!(!open_after.iter().any(|t| t.wal_key == wal_key_a));
        assert!(!bridge2.wal.dir().join(format!("{wal_key_a}.wal")).exists());
        assert_eq!(open_after.len(), 1);
        assert_eq!(open_after[0].turn_id.as_deref(), Some("t_open"));

        // Cached snapshot keeps metadata while stripping duplicate persisted frames.
        let cached = bridge2.latest_snapshot().unwrap();
        assert_eq!(cached["data"]["openTurns"][0]["turnId"], "t_open");
        assert_eq!(cached["data"]["openTurns"][0]["frames"], json!([]));
    }

    #[test]
    fn recorded_turn_for_different_turn_in_same_slot_prunes_old_boot_wal_absent_from_open_turns() {
        let home = tempdir().unwrap();

        let hub1 = EventHub::new();
        let bridge1 = LiveBridge::new(home.path(), Arc::clone(&hub1));
        bridge1.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_slot",
            "step": 1,
            "streamEventId": 1,
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "t_A",
                "pieceSeq": 1,
                "payload": { "text": "unsaved turn A" }
            }
        }));
        let wal_key_a = bridge1.wal.read_all_open(&HashMap::new())[0].wal_key.clone();
        drop(bridge1);

        let hub2 = EventHub::new();
        let bridge2 = LiveBridge::new(home.path(), Arc::clone(&hub2));
        bridge2.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_2",
            "liveSeq": 5,
            "filterEpoch": 1,
            "occurredAt": 5000,
            "data": {
                "agents": [],
                "openTurns": [],
                "recordedTurns": [{
                    "agentId": "a_1",
                    "sessionId": "s_slot",
                    "helperId": null,
                    "turnId": "t_B",
                    "complete": true,
                    "dropped": false,
                    "step": 2,
                    "occurredAt": 4900
                }],
                "queues": []
            }
        }));

        let open_after = bridge2.wal.read_all_open(&HashMap::new());
        assert!(!open_after.iter().any(|t| t.wal_key == wal_key_a));
        assert!(!bridge2.wal.dir().join(format!("{wal_key_a}.wal")).exists());
    }

    #[test]
    fn snapshot_prunes_all_non_open_wals_without_waiting_for_turn_saved_verifier() {
        struct CountingVerifier(Arc<std::sync::atomic::AtomicUsize>);
        impl TurnSavedVerifier for CountingVerifier {
            fn check_turn_saved(&self, _identity: &WalTurnIdentity) -> Option<TurnSavedProof> {
                self.0.fetch_add(1, Ordering::SeqCst);
                None
            }
        }

        let home = tempdir().unwrap();
        let hub1 = EventHub::new();
        let bridge1 = LiveBridge::new(home.path(), Arc::clone(&hub1));
        bridge1.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_verify",
            "sessionId": "s_saved",
            "step": 7,
            "streamEventId": 1,
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "t_saved",
                "pieceSeq": 1,
                "payload": { "text": "saved while disconnected" }
            }
        }));
        bridge1.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 2,
            "agentId": "a_verify",
            "sessionId": "s_not_saved",
            "step": 8,
            "streamEventId": 2,
            "occurredAt": 1001,
            "data": {
                "pieceKind": "text",
                "turnId": "t_not_saved",
                "pieceSeq": 1,
                "payload": { "text": "never committed to pact" }
            }
        }));
        let open_before = bridge1.wal.read_all_open(&HashMap::new());
        assert_eq!(open_before.len(), 2);
        drop(bridge1);

        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hub2 = EventHub::new();
        let bridge2 = LiveBridge::new(home.path(), Arc::clone(&hub2));
        bridge2.set_turn_saved_verifier(Arc::new(CountingVerifier(Arc::clone(&calls))));
        bridge2.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_2",
            "liveSeq": 1,
            "filterEpoch": 1,
            "occurredAt": 5000,
            "data": {
                "agents": [],
                "openTurns": [],
                "recordedTurns": [],
                "queues": []
            }
        }));

        assert!(bridge2.wait_for_verifier_idle(Duration::from_secs(2)));
        assert!(bridge2.wal.read_all_open(&HashMap::new()).is_empty());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn unlocked_replay_nonzero_offset_across_core_seq_reset_concurrent_append_and_unlink() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        // 1. Ingest pieces 1..=3 on boot_1 (Core liveSeq 1..=3).
        for i in 1..=3u64 {
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_1",
                "liveSeq": i,
                "agentId": "a_1",
                "sessionId": "s_replay",
                "step": 100,
                "occurredAt": 1000 + i as i64,
                "data": {
                    "pieceKind": "text",
                    "turnId": "turn_replay_1",
                    "pieceSeq": i,
                    "payload": { "text": format!("p{i}") }
                }
            }));
        }
        let initial = bridge.wal.read_all_open(&HashMap::new());
        assert_eq!(initial.len(), 1);
        let wal_key = initial[0].wal_key.clone();
        // Client already received pieces 1 & 2, saved piece 2's exact walOffset.
        let offset_after_2 = initial[0].frames[1]["walOffset"].as_u64().unwrap();

        // 2. Install hook firing RIGHT AFTER ingest_lock is released and BEFORE pinned fd read.
        // While replay is unlocked, Core restarts (boot_2, liveSeq resets back to 1!), appends
        // pieces 4..=5 + non-turn text_preview, and emits complete live.turn_recorded unlinking WAL!
        let bridge_concurrent = Arc::clone(&bridge);
        bridge.set_before_replay_read_hook(Box::new(move || {
            bridge_concurrent.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_2",
                "liveSeq": 1,
                "agentId": "a_1",
                "sessionId": "s_replay",
                "occurredAt": 2000,
                "data": {
                    "pieceKind": "text_preview",
                    "payload": { "text": "preview-once" }
                }
            }));
            for i in 4..=5u64 {
                bridge_concurrent.ingest_core_frame(json!({
                    "event": "live.piece",
                    "bootId": "boot_2",
                    "liveSeq": i - 2, // Core liveSeq reset below boot_1's liveSeq!
                    "agentId": "a_1",
                    "sessionId": "s_replay",
                    "step": 100,
                    "occurredAt": 2000 + i as i64,
                    "data": {
                        "pieceKind": "text",
                        "turnId": "turn_replay_1",
                        "pieceSeq": i,
                        "payload": { "text": format!("p{i}") }
                    }
                }));
            }
            bridge_concurrent.ingest_core_frame(json!({
                "event": "live.turn_recorded",
                "bootId": "boot_2",
                "liveSeq": 4,
                "agentId": "a_1",
                "sessionId": "s_replay",
                "turnId": "turn_replay_1",
                "complete": true,
                "dropped": false,
                "occurredAt": 2010
            }));
        }));

        let mut from_offsets = HashMap::new();
        from_offsets.insert(wal_key.clone(), offset_after_2);
        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, sub_res) = bridge
            .subscribe_client(Arc::clone(&queue), &from_offsets)
            .unwrap();

        // Replay must contain ONLY piece 3 from [offset_after_2, pinned_len), even though the
        // file was extended with p4, p5 AND unlinked on disk before read_pinned_files ran!
        let replay = sub_res["replay"].as_array().unwrap();
        assert_eq!(replay.len(), 1);
        let replay_texts: Vec<&str> = replay[0]["frames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["data"]["payload"]["text"].as_str().unwrap())
            .collect();
        assert_eq!(replay_texts, vec!["p3"]);

        // Live queue must contain preview-once, p4, p5, and live.turn_recorded — each ONCE!
        let mut live_items = Vec::new();
        for raw in queue.drain_live_for_test() {
            let parsed: Value = serde_json::from_slice(&raw[4..]).unwrap();
            let ev = parsed["event"].as_str().unwrap();
            if ev == "live.turn_recorded" {
                live_items.push("turn_recorded".to_string());
            } else {
                let kind = parsed["data"]["data"]["pieceKind"].as_str().unwrap();
                let txt = parsed["data"]["data"]["payload"]["text"]
                    .as_str()
                    .unwrap_or("");
                live_items.push(format!("{kind}:{txt}"));
            }
        }
        assert_eq!(
            live_items,
            vec!["text_preview:preview-once", "text:p4", "text:p5", "turn_recorded"]
        );
        assert!(
            !bridge.wal.dir().join(format!("{wal_key}.wal")).exists(),
            "WAL should be unlinked by the concurrent complete receipt"
        );
    }

    #[test]
    fn enospc_wal_write_error_emits_disk_full_live_wal_error_and_preserves_stream() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _) = bridge
            .subscribe_client(Arc::clone(&queue), &HashMap::new())
            .unwrap();

        bridge
            .wal
            .set_inject_write_error_for_test(Some(WalWriteError::DiskFull("ENOSPC".into())));
        bridge.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_full",
            "occurredAt": 1000,
            "data": {
                "pieceKind": "text",
                "turnId": "turn_full_1",
                "pieceSeq": 1,
                "payload": { "text": "hello" }
            }
        }));

        let frames: Vec<Value> = queue
            .drain_live_for_test()
            .into_iter()
            .map(|raw| serde_json::from_slice(&raw[4..]).unwrap())
            .collect();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["event"], "live.piece");
        assert_eq!(frames[1]["event"], "live.wal_error");
        assert_eq!(frames[1]["data"]["data"]["reason"], "disk_full");
        assert_eq!(frames[1]["data"]["data"]["turnId"], "turn_full_1");
    }

    #[test]
    fn unconfirmed_child_helper_wals_are_never_silently_evicted() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        for i in 1..=25u64 {
            bridge.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_1",
                "liveSeq": i,
                "agentId": "a_1",
                "sessionId": "s_parent",
                "helperId": format!("h_child_{i}"),
                "occurredAt": 1000 + i as i64,
                "data": {
                    "pieceKind": "text",
                    "turnId": format!("turn_child_{i}"),
                    "pieceSeq": 1,
                    "payload": { "text": format!("child-{i}") }
                }
            }));
        }

        let open = bridge.wal.read_all_open(&HashMap::new());
        assert_eq!(
            open.len(),
            25,
            "all unconfirmed child helper WALs must be retained until confirmed saved"
        );
    }

    #[test]
    fn parse_turn_saved_proof_fails_closed_on_missing_status_or_turn_id() {
        assert!(parse_turn_saved_proof(
            &json!({"saved": true, "source": "pact", "turnId": "t_1"}),
            "t_1"
        )
        .is_none());
        assert!(parse_turn_saved_proof(
            &json!({"status": "saved", "saved": true}),
            "t_1"
        )
        .is_none());
        assert!(parse_turn_saved_proof(
            &json!({"status": "saved", "saved": true, "turnId": "t_other"}),
            "t_1"
        )
        .is_none());
        assert!(parse_turn_saved_proof(
            &json!({"status": "incomplete", "saved": false, "turnId": "t_1"}),
            "t_1"
        )
        .is_none());
        assert!(parse_turn_saved_proof(
            &json!({"status": "saved", "saved": true, "turnId": "t_1", "agentId": "a_1"}),
            "t_1"
        )
        .is_some());
    }

    #[test]
    fn scoped_after_end_and_untagged_turn_error_pass_through_without_wal() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _) = bridge
            .subscribe_client(Arc::clone(&queue), &HashMap::new())
            .unwrap();

        // Complete and tombstone turn A.
        bridge.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_err_notice",
            "occurredAt": 1000,
            "data": { "pieceKind": "text", "turnId": "turn_A", "pieceSeq": 1, "payload": { "text": "ok" } }
        }));
        bridge.ingest_core_frame(json!({
            "event": "live.turn_recorded",
            "bootId": "boot_1",
            "liveSeq": 2,
            "agentId": "a_1",
            "sessionId": "s_err_notice",
            "turnId": "turn_A",
            "complete": true,
            "dropped": false,
            "missingPieces": [],
            "occurredAt": 1001
        }));
        let _ = queue.drain_live_for_test();

        // 1. Post-end scopedAfterEnd: true notice for tombstoned turn A passes through without recreating WAL.
        bridge.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 3,
            "agentId": "a_1",
            "sessionId": "s_err_notice",
            "occurredAt": 1002,
            "data": {
                "pieceKind": "delivery_status",
                "turnId": "turn_A",
                "payload": { "kind": "turn_error", "scopedAfterEnd": true, "message": "proxy aborted after stop" }
            }
        }));
        // 2. Untagged turn_error without turnId passes through without creating any WAL.
        bridge.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 4,
            "agentId": "a_1",
            "sessionId": "s_err_notice",
            "occurredAt": 1003,
            "data": {
                "pieceKind": "delivery_status",
                "payload": { "kind": "turn_error", "message": "proxy unavailable" }
            }
        }));

        let received: Vec<String> = queue
            .drain_live_for_test()
            .into_iter()
            .map(|raw| {
                let parsed: Value = serde_json::from_slice(&raw[4..]).unwrap();
                parsed["data"]["data"]["payload"]["message"]
                    .as_str()
                    .unwrap_or("")
                    .to_string()
            })
            .collect();
        assert_eq!(received, vec!["proxy aborted after stop", "proxy unavailable"]);
        assert!(
            bridge.wal.read_all_open(&HashMap::new()).is_empty(),
            "post-end and untagged turn_error notices must never recreate or open WAL files"
        );
    }

    #[test]
    fn read_live_frames_preserves_partial_header_and_payload_across_timeouts() {
        struct ChunkedTimeoutReader {
            steps: std::collections::VecDeque<std::io::Result<Vec<u8>>>,
        }
        impl Read for ChunkedTimeoutReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                match self.steps.pop_front() {
                    None => Ok(0),
                    Some(Err(e)) => Err(e),
                    Some(Ok(chunk)) => {
                        let n = chunk.len().min(buf.len());
                        buf[..n].copy_from_slice(&chunk[..n]);
                        if n < chunk.len() {
                            self.steps.push_front(Ok(chunk[n..].to_vec()));
                        }
                        Ok(n)
                    }
                }
            }
        }

        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _) = bridge
            .subscribe_client(Arc::clone(&queue), &HashMap::new())
            .unwrap();

        let f1 = encode_frame(&json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_1",
            "sessionId": "s_timeout",
            "occurredAt": 1000,
            "data": { "pieceKind": "text", "turnId": "turn_timeout", "pieceSeq": 1, "payload": { "text": "first-chunk" } }
        }))
        .unwrap();
        let f2 = encode_frame(&json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 2,
            "agentId": "a_1",
            "sessionId": "s_timeout",
            "occurredAt": 1001,
            "data": { "pieceKind": "text", "turnId": "turn_timeout", "pieceSeq": 2, "payload": { "text": "second-chunk" } }
        }))
        .unwrap();

        let split_body = 4 + 17;
        let mut combined_tail = f1[split_body..].to_vec();
        combined_tail.extend_from_slice(&f2[..1]);

        let mut reader = ChunkedTimeoutReader {
            steps: std::collections::VecDeque::from([
                Ok(f1[..2].to_vec()),
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "mid-header timeout",
                )),
                Ok(f1[2..split_body].to_vec()),
                Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "mid-payload wouldblock",
                )),
                Ok(combined_tail),
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "mid-next-header timeout",
                )),
                Ok(f2[1..].to_vec()),
            ]),
        };

        let stop = AtomicBool::new(false);
        let outcome = read_live_frames(&mut reader, &bridge, &stop)
            .expect("mid-frame timeouts must not corrupt framing or drop frames");
        assert!(matches!(
            outcome,
            RunOutcome::Disconnected {
                received_any_frame: true
            }
        ));

        let texts: Vec<String> = queue
            .drain_live_for_test()
            .into_iter()
            .filter_map(|raw| {
                let parsed: Value = serde_json::from_slice(&raw[4..]).ok()?;
                parsed["data"]["data"]["payload"]["text"]
                    .as_str()
                    .map(str::to_string)
            })
            .collect();
        assert_eq!(texts, vec!["first-chunk", "second-chunk"]);
    }

    #[test]
    fn truncated_open_turns_snapshot_preserves_omitted_session_and_working_since() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        bridge.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_omit",
            "sessionId": "s_omitted",
            "occurredAt": 1000,
            "data": {"pieceKind": "text", "turnId": "t_omitted", "pieceSeq": 1, "payload": {"text": "keep"}}
        }));
        bridge.ingest_core_frame(json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 2,
            "agentId": "a_stale",
            "sessionId": "s_stale",
            "occurredAt": 1001,
            "data": {"pieceKind": "text", "turnId": "t_stale", "pieceSeq": 1, "payload": {"text": "drop"}}
        }));

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_1",
            "liveSeq": 10,
            "occurredAt": 2000,
            "data": {
                "agents": [],
                "openTurns": [],
                "truncated": true,
                "truncatedSections": ["openTurns"],
                "omittedSessions": ["s_omitted"],
                "queues": []
            }
        }));

        let open = bridge.wal.read_all_open(&HashMap::new());
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].turn_id.as_deref(), Some("t_omitted"));
        assert_eq!(bridge.working_since("s_omitted"), Some(1000));
        assert_eq!(bridge.working_since("s_stale"), None);
    }

    #[cfg(unix)]
    #[test]
    fn complete_empty_snapshot_retires_pending_unreadable_and_surfaces_unlink_error() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempdir().unwrap();
        let wal_dir = home.path().join("lens-bridge").join("live-wal");
        std::fs::create_dir_all(&wal_dir).unwrap();
        let stale_key = LiveWal::turn_key("s_unr", None, "t_unr");
        let stale_path = wal_dir.join(format!("{stale_key}.wal"));
        let line = json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_unr",
            "sessionId": "s_unr",
            "data": {"pieceKind": "text", "turnId": "t_unr", "pieceSeq": 1, "payload": {"text": "stale unreadable"}}
        });
        std::fs::write(&stale_path, format!("{line}\n")).unwrap();
        std::fs::set_permissions(&stale_path, std::fs::Permissions::from_mode(0o000)).unwrap();

        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _ack) = bridge.subscribe_client(Arc::clone(&queue), &HashMap::new()).unwrap();

        // Make parent dir read-only so prune_except unlink fails and must emit live.wal_error.
        let orig_dir_mode = std::fs::metadata(&wal_dir).unwrap().permissions().mode();
        std::fs::set_permissions(&wal_dir, std::fs::Permissions::from_mode(0o500)).unwrap();

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_2",
            "liveSeq": 1,
            "occurredAt": 5000,
            "data": {"agents": [], "openTurns": [], "recordedTurns": [], "queues": []}
        }));

        // Restore permissions immediately.
        let _ = std::fs::set_permissions(&wal_dir, std::fs::Permissions::from_mode(orig_dir_mode));
        let _ = std::fs::set_permissions(&stale_path, std::fs::Permissions::from_mode(0o600));

        let events = queue.drain_live_for_test();
        assert!(
            events.iter().any(|raw| {
                serde_json::from_slice::<Value>(&raw[4..]).ok().is_some_and(|v| {
                    v["event"] == "live.wal_error"
                        && v["data"]["data"]["message"]
                            .as_str()
                            .is_some_and(|m| m.contains("failed to remove"))
                })
            }),
            "failed unlink during snapshot prune must emit live.wal_error"
        );

        // Next subscribe must NOT revive or replay the retired unreadable turn.
        let q2 = crate::socket_server::ClientQueue::new_for_test();
        let (_id2, ack2) = bridge.subscribe_client(q2, &HashMap::new()).unwrap();
        assert!(
            ack2["replay"].as_array().unwrap().is_empty(),
            "retired unreadable stale turn must not be revived on next subscribe: {ack2}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_or_truncated_snapshot_preserves_unreadable_wal_and_recovers_after_chmod() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempdir().unwrap();
        let wal_dir = home.path().join("lens-bridge").join("live-wal");
        std::fs::create_dir_all(&wal_dir).unwrap();
        let unr_key = LiveWal::turn_key("s_unr", None, "t_unr");
        let unr_path = wal_dir.join(format!("{unr_key}.wal"));
        let line = json!({
            "event": "live.piece",
            "bootId": "boot_1",
            "liveSeq": 1,
            "agentId": "a_unr",
            "sessionId": "s_unr",
            "data": {"pieceKind": "text", "turnId": "t_unr", "pieceSeq": 1, "payload": {"text": "still open"}}
        });
        std::fs::write(&unr_path, format!("{line}\n")).unwrap();
        std::fs::set_permissions(&unr_path, std::fs::Permissions::from_mode(0o000)).unwrap();

        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        // 1. Truncated snapshot with another omitted session must keep unidentified unreadable WAL.
        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_1",
            "liveSeq": 2,
            "occurredAt": 2000,
            "data": {
                "agents": [],
                "openTurns": [],
                "truncated": true,
                "truncatedSections": ["openTurns"],
                "omittedSessions": ["s_other"],
                "queues": []
            }
        }));
        assert!(unr_path.exists(), "truncated snapshot must preserve unidentified unreadable WAL");

        // 2. Complete snapshot listing s_unr/t_unr in openTurns (even with empty frames) must keep it.
        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_1",
            "liveSeq": 3,
            "occurredAt": 3000,
            "data": {
                "agents": [],
                "openTurns": [{"sessionId": "s_unr", "turnId": "t_unr", "frames": []}],
                "recordedTurns": [],
                "queues": []
            }
        }));
        assert!(unr_path.exists(), "openTurns entry must preserve unreadable WAL absent from by_key");

        // Restore permissions -> next subscribe recovers and replays the open turn.
        std::fs::set_permissions(&unr_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let q = crate::socket_server::ClientQueue::new_for_test();
        let (_id, ack) = bridge.subscribe_client(q, &HashMap::new()).unwrap();
        let replay = ack["replay"].as_array().unwrap();
        assert_eq!(replay.len(), 1, "expected recovered open WAL replay, got {ack}");
        assert_eq!(replay[0]["turnId"], "t_unr");
        assert_eq!(replay[0]["frames"][0]["data"]["payload"]["text"], "still open");
    }

    #[test]
    fn snapshot_never_contains_finished_turn_and_removes_leftover_wals() {
        let home = tempdir().unwrap();
        let hub1 = EventHub::new();
        let bridge1 = LiveBridge::new(home.path(), Arc::clone(&hub1));
        for (sid, tid, seq) in [
            ("s_done", "t_done", 1u64),
            ("s_leftover", "t_leftover", 2u64),
            ("s_open", "t_open", 3u64),
        ] {
            bridge1.ingest_core_frame(json!({
                "event": "live.piece",
                "bootId": "boot_1",
                "liveSeq": seq,
                "agentId": "a_1",
                "sessionId": sid,
                "occurredAt": 1000 + seq as i64,
                "data": {"pieceKind": "text", "turnId": tid, "pieceSeq": 1, "payload": {"text": tid}}
            }));
        }
        let done_key = LiveWal::turn_key("s_done", None, "t_done");
        let leftover_key = LiveWal::turn_key("s_leftover", None, "t_leftover");
        let open_key = LiveWal::turn_key("s_open", None, "t_open");
        drop(bridge1);

        let hub2 = EventHub::new();
        let bridge2 = LiveBridge::new(home.path(), Arc::clone(&hub2));
        let queue = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, _ack) = bridge2.subscribe_client(Arc::clone(&queue), &HashMap::new()).unwrap();

        // Snapshot mistakenly includes finished `t_done` inside `openTurns` too, plus omits `t_leftover`.
        bridge2.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_2",
            "liveSeq": 1,
            "occurredAt": 5000,
            "data": {
                "agents": [],
                "recordedTurns": [{
                    "agentId": "a_1",
                    "sessionId": "s_done",
                    "turnId": "t_done",
                    "complete": true,
                    "dropped": false,
                    "step": 1
                }],
                "openTurns": [
                    {"agentId": "a_1", "sessionId": "s_done", "turnId": "t_done", "startedAt": 1001, "frames": []},
                    {"agentId": "a_1", "sessionId": "s_open", "turnId": "t_open", "startedAt": 1003, "frames": []}
                ],
                "queues": []
            }
        }));

        // Both finished and leftover WAL files must be gone; only `t_open` remains.
        assert!(!bridge2.wal.dir().join(format!("{done_key}.wal")).exists());
        assert!(!bridge2.wal.dir().join(format!("{leftover_key}.wal")).exists());
        assert!(bridge2.wal.dir().join(format!("{open_key}.wal")).exists());
        assert_eq!(bridge2.working_since("s_done"), None);
        assert_eq!(bridge2.working_since("s_leftover"), None);
        assert_eq!(bridge2.working_since("s_open"), Some(1003));

        // Published live.snapshot must never include the finished turn.
        let published_snap = queue
            .drain_live_for_test()
            .into_iter()
            .filter_map(|raw| serde_json::from_slice::<Value>(&raw[4..]).ok())
            .find(|v| v["event"] == "live.snapshot")
            .expect("expected published live.snapshot");
        let pub_turns: Vec<&str> = published_snap["data"]["data"]["openTurns"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["turnId"].as_str())
            .collect();
        assert_eq!(pub_turns, vec!["t_open"]);

        // Cached snapshot and subsequent subscribe replay must never include finished or leftover turns.
        let cached_snap = bridge2.latest_snapshot().unwrap();
        let cached_turns: Vec<&str> = cached_snap["data"]["openTurns"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["turnId"].as_str())
            .collect();
        assert_eq!(cached_turns, vec!["t_open"]);

        let q2 = crate::socket_server::ClientQueue::new_for_test();
        let (_id2, ack2) = bridge2.subscribe_client(q2, &HashMap::new()).unwrap();
        let replay_turns: Vec<&str> = ack2["replay"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["turnId"].as_str())
            .collect();
        assert_eq!(replay_turns, vec!["t_open"]);
    }

    #[test]
    fn late_subscribe_client_preserves_ended_unconfirmed_turn_a_alongside_running_turn_b_in_snapshot() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        // Core snapshot delivers ended-unconfirmed turn A alongside running turn B.
        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_late_sub",
            "occurredAt": 2000,
            "data": {
                "openTurns": [
                    {
                        "agentId": "a_1",
                        "sessionId": "s_1",
                        "turnId": "t_ended_A",
                        "startedAt": 1000,
                        "ended": true,
                        "frames": [
                            {
                                "event": "live.piece",
                                "bootId": "boot_late_sub",
                                "liveSeq": 1,
                                "agentId": "a_1",
                                "sessionId": "s_1",
                                "step": 1,
                                "occurredAt": 1000,
                                "data": {
                                    "pieceKind": "text",
                                    "turnId": "t_ended_A",
                                    "pieceSeq": 1,
                                    "payload": { "text": "Ended unconfirmed A" }
                                }
                            },
                            {
                                "event": "live.piece",
                                "bootId": "boot_late_sub",
                                "liveSeq": 2,
                                "agentId": "a_1",
                                "sessionId": "s_1",
                                "step": 1,
                                "occurredAt": 1500,
                                "data": {
                                    "pieceKind": "turn_end",
                                    "turnId": "t_ended_A",
                                    "pieceSeq": 2,
                                    "pieceCount": 2,
                                    "payload": { "status": "completed" }
                                }
                            }
                        ]
                    },
                    {
                        "agentId": "a_1",
                        "sessionId": "s_1",
                        "turnId": "t_running_B",
                        "startedAt": 2000,
                        "ended": false,
                        "frames": [
                            {
                                "event": "live.piece",
                                "bootId": "boot_late_sub",
                                "liveSeq": 3,
                                "agentId": "a_1",
                                "sessionId": "s_1",
                                "step": 2,
                                "occurredAt": 2000,
                                "data": {
                                    "pieceKind": "text",
                                    "turnId": "t_running_B",
                                    "pieceSeq": 1,
                                    "payload": { "text": "Running turn B" }
                                }
                            }
                        ]
                    }
                ],
                "recordedTurns": [],
                "queues": []
            }
        }));

        // Compact cached snapshot keeps metadata only (`frames: []`).
        let cached = bridge.latest_snapshot().unwrap();
        assert_eq!(cached["data"]["openTurns"][0]["frames"], json!([]));

        // Real late subscribe_client must hydrate full in-memory frames for BOTH A and B!
        let q = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, ack) = bridge.subscribe_client(q, &HashMap::new()).unwrap();
        let open_turns = ack["snapshot"]["data"]["openTurns"]
            .as_array()
            .expect("openTurns array in subscribe ack snapshot");
        assert_eq!(open_turns.len(), 2);
        let turn_a = open_turns
            .iter()
            .find(|t| t["turnId"] == "t_ended_A")
            .expect("ended unconfirmed turn A preserved");
        assert_eq!(turn_a["ended"], json!(true));
        let a_frames = turn_a["frames"].as_array().unwrap();
        assert_eq!(a_frames.len(), 2);
        assert_eq!(a_frames[0]["data"]["payload"]["text"], "Ended unconfirmed A");

        let turn_b = open_turns
            .iter()
            .find(|t| t["turnId"] == "t_running_B")
            .expect("running turn B preserved");
        assert_eq!(turn_b["ended"], json!(false));
        let b_frames = turn_b["frames"].as_array().unwrap();
        assert_eq!(b_frames.len(), 1);
        assert_eq!(b_frames[0]["data"]["payload"]["text"], "Running turn B");

        // Once turn A is confirmed complete & non-dropped via live.turn_recorded,
        // a subsequent subscribe_client omits turn A and retains only running turn B.
        bridge.ingest_core_frame(json!({
            "event": "live.turn_recorded",
            "bootId": "boot_late_sub",
            "agentId": "a_1",
            "sessionId": "s_1",
            "occurredAt": 2500,
            "data": {
                "turnId": "t_ended_A",
                "complete": true,
                "dropped": false
            }
        }));
        let q2 = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id2, ack2) = bridge.subscribe_client(q2, &HashMap::new()).unwrap();
        let open_turns_after = ack2["snapshot"]["data"]["openTurns"]
            .as_array()
            .expect("openTurns after recording");
        let ids_after: Vec<&str> = open_turns_after
            .iter()
            .filter_map(|t| t["turnId"].as_str())
            .collect();
        assert_eq!(ids_after, vec!["t_running_B"]);
    }

    #[test]
    fn open_turn_cache_exposes_truncation_on_late_tail_past_frame_cap() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        bridge.set_open_turn_cache_limits(3, 16, 1024 * 1024);

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_cap",
            "occurredAt": 1000,
            "data": { "openTurns": [], "recordedTurns": [], "queues": [] }
        }));

        for seq in 1..=6u64 {
            bridge.ingest_core_frame(piece_frame(
                "boot_cap",
                seq,
                10,
                "turn_long_tail",
                "text",
                json!({ "text": format!("chunk-{seq}") }),
            ));
        }

        let q = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, ack) = bridge.subscribe_client(q, &HashMap::new()).unwrap();
        let open_turns = ack["snapshot"]["data"]["openTurns"]
            .as_array()
            .expect("openTurns in subscribe ack");
        let turn = open_turns
            .iter()
            .find(|t| t["turnId"] == "turn_long_tail")
            .expect("turn present in openTurns");
        assert_eq!(turn["frames"].as_array().unwrap().len(), 3);
        assert_eq!(turn["framesTruncated"], json!(true));
        assert_eq!(turn["framesOmitted"], json!(3));
        assert_eq!(turn["omittedFromSeq"], json!(4));
        assert_eq!(turn["omittedToSeq"], json!(6));
        assert_eq!(turn["truncatedReason"], json!("open_turn_frame_budget"));
    }

    #[test]
    fn open_turn_cache_enforces_global_key_and_byte_bounds_with_explicit_truncation() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        // Tight global caps: at most 2 open turns and 2048 total bytes across cache.
        bridge.set_open_turn_cache_limits(64, 2, 2048);

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_bounds",
            "occurredAt": 1000,
            "data": { "openTurns": [], "recordedTurns": [], "queues": [] }
        }));

        // Ingest 3 ended turns — the 3rd forces eviction of the oldest turn under max_turns=2.
        for idx in 1..=3u64 {
            let tid = format!("turn_k{idx}");
            bridge.ingest_core_frame(piece_frame(
                "boot_bounds",
                idx * 2 - 1,
                idx,
                &tid,
                "text",
                json!({ "text": format!("body-{idx}") }),
            ));
            bridge.ingest_core_frame(piece_frame(
                "boot_bounds",
                idx * 2,
                idx,
                &tid,
                "turn_end",
                json!({ "status": "completed" }),
            ));
        }

        // Now stream a large late-tail frame onto turn_k3 that exceeds the 2048-byte global cap.
        bridge.ingest_core_frame(piece_frame(
            "boot_bounds",
            99,
            4,
            "turn_k3",
            "text",
            json!({ "text": "x".repeat(3000) }),
        ));

        let q = crate::socket_server::ClientQueue::new_for_test();
        let (_sub_id, ack) = bridge.subscribe_client(q, &HashMap::new()).unwrap();
        let data = &ack["snapshot"]["data"];
        let open_turns = data["openTurns"].as_array().expect("openTurns array");
        assert!(open_turns.len() <= 2, "global turn key cap must be enforced");
        assert_eq!(data["openTurnsTruncated"], json!(true));
        assert!(
            data["openTurnsOmitted"].as_u64().unwrap_or(0) >= 1,
            "evicted turns must be reported"
        );
        let turn3 = open_turns
            .iter()
            .find(|t| t["turnId"] == "turn_k3")
            .expect("newest turn retained");
        assert_eq!(turn3["framesTruncated"], json!(true));
        assert_eq!(turn3["framesOmitted"], json!(1));
        assert_eq!(turn3["omittedFromSeq"], json!(99));
        assert_eq!(turn3["truncatedReason"], json!("open_turn_byte_budget"));
    }

    #[test]
    fn open_turn_cache_prechecks_oversized_frame_without_evicting_sibling_and_clears_omissions_on_authoritative_recovery()
    {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        bridge.set_open_turn_cache_limits(64, 2, 2048);

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_precheck",
            "occurredAt": 1000,
            "data": { "openTurns": [], "recordedTurns": [], "queues": [] }
        }));

        // Sibling turn B and turn A are both open and fit comfortably inside 2048 bytes.
        bridge.ingest_core_frame(piece_frame(
            "boot_precheck",
            1,
            1,
            "turn_B",
            "text",
            json!({ "text": "sibling B" }),
        ));
        bridge.ingest_core_frame(piece_frame(
            "boot_precheck",
            2,
            2,
            "turn_A",
            "text",
            json!({ "text": "turn A prefix" }),
        ));

        // Oversized frame on turn A cannot fit even alone -> must NOT evict sibling B!
        bridge.ingest_core_frame(piece_frame(
            "boot_precheck",
            3,
            2,
            "turn_A",
            "text",
            json!({ "text": "z".repeat(2600) }),
        ));

        let q1 = crate::socket_server::ClientQueue::new_for_test();
        let (_sub1, ack1) = bridge.subscribe_client(q1, &HashMap::new()).unwrap();
        let data1 = &ack1["snapshot"]["data"];
        let open1 = data1["openTurns"].as_array().unwrap();
        assert!(
            open1.iter().any(|t| t["turnId"] == "turn_B"),
            "sibling B must NOT be evicted when turn A + oversized frame cannot fit alone"
        );
        assert!(
            data1.get("openTurnsTruncated").is_none(),
            "no turn eviction should be reported when sibling B was preserved"
        );
        let turn_a1 = open1.iter().find(|t| t["turnId"] == "turn_A").unwrap();
        assert_eq!(turn_a1["framesTruncated"], json!(true));
        assert_eq!(turn_a1["framesOmitted"], json!(1));
        assert_eq!(turn_a1["truncatedReason"], json!("open_turn_byte_budget"));

        // Now force a turn-key eviction (3rd turn with max_turns = 2).
        bridge.ingest_core_frame(piece_frame(
            "boot_precheck",
            4,
            3,
            "turn_C",
            "text",
            json!({ "text": "turn C" }),
        ));
        let q2 = crate::socket_server::ClientQueue::new_for_test();
        let (_sub2, ack2) = bridge.subscribe_client(q2, &HashMap::new()).unwrap();
        assert_eq!(ack2["snapshot"]["data"]["openTurnsTruncated"], json!(true));
        assert_eq!(ack2["snapshot"]["data"]["openTurnsOmitted"], json!(1));

        // Authoritative non-truncated live.snapshot with only turn_A recovered clears cumulative
        // openTurnsOmitted AND clears turn_A's prior frame-budget truncation.
        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_precheck",
            "occurredAt": 3000,
            "data": {
                "openTurns": [
                    {
                        "sessionId": "s_restart",
                        "turnId": "turn_A",
                        "startedAt": 1002,
                        "ended": false,
                        "frames": [
                            piece_frame("boot_precheck", 10, 2, "turn_A", "text", json!({ "text": "recovered A" }))
                        ]
                    }
                ],
                "recordedTurns": [],
                "queues": []
            }
        }));
        let q3 = crate::socket_server::ClientQueue::new_for_test();
        let (_sub3, ack3) = bridge.subscribe_client(q3, &HashMap::new()).unwrap();
        let data3 = &ack3["snapshot"]["data"];
        assert!(
            data3.get("openTurnsTruncated").is_none(),
            "authoritative non-truncated snapshot must clear openTurnsTruncated"
        );
        assert!(
            data3.get("openTurnsOmitted").is_none(),
            "authoritative non-truncated snapshot must clear openTurnsOmitted"
        );
        let turn_a3 = data3["openTurns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["turnId"] == "turn_A")
            .unwrap();
        assert!(
            turn_a3.get("framesTruncated").is_none(),
            "recovered turn must clear prior framesTruncated"
        );
    }
}

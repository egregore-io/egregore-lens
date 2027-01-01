//! Subscribes to Nexus core's `live.subscribe` stream from bridge boot,
//! appends open-turn pieces to `live.wal` FIRST (keyed strictly by
//! `(sessionId, helperId, turnId)`), then fans out to Lens clients over
//! `lens-bridge.sock` via `EventHub` with unlocked, strictly ordered,
//! zero-duplicate replay-to-live handoff keyed on Bridge's monotonic `bridgeSeq`.

use crate::database::Store;
use crate::live_wal::{AppendOutcome, LiveWal, WalEntryMeta, WalTurnIdentity};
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
            .turn_id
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
    "logs.settings.changed",
];

#[cfg(test)]
const LIVE_EVENTS_PRE_PLUGINS: &[&str] = LIVE_EVENTS_WITH_ACCOUNTS;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreLiveStatus {
    Connecting,
    Connected,
    Unsupported { boot_id: String, reason: String },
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
            snapshot_open_keys: Mutex::new(HashSet::new()),
            working_since: Mutex::new(HashMap::new()),
            status: Mutex::new(CoreLiveStatus::Connecting),
            subscribed_events: Mutex::new(None),
            core_capabilities: Mutex::new(HashSet::new()),
            turn_saved_verifier: Mutex::new(Arc::new(RealTurnSavedVerifier::new(home))),
            verifier_tx: Mutex::new(Some(tx)),
            verifier_state: Arc::clone(&verifier_state),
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

    pub fn set_turn_saved_verifier(&self, verifier: Arc<dyn TurnSavedVerifier>) {
        *self
            .turn_saved_verifier
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = verifier;
    }

    pub fn wait_for_verifier_idle(&self, timeout: Duration) -> bool {
        self.verifier_state.wait_idle(timeout)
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

    /// Atomically capture `cutoff_bridge_seq`, `latest_snapshot`, and the current
    /// state of every running turn, register the client on `EventHub` for strictly
    /// newer `bridgeSeq` frames (`cutoff_bridge_seq + 1`), and return the whole state.
    pub fn subscribe_client(
        &self,
        queue: Arc<ClientQueue>,
        _from_offsets: &HashMap<String, u64>,
    ) -> Result<(u64, Value)> {
        if let CoreLiveStatus::Unsupported { reason, .. } = self.status() {
            return Err(Error::Refused("unsupported_nexus", reason));
        }

        let (cutoff_seq, mut snap, open_turns, sub_id) = {
            let _guard = self.ingest_lock.lock().unwrap_or_else(|e| e.into_inner());
            let cutoff_seq = self.bridge_seq.load(Ordering::SeqCst);
            let open_turns = self.wal.snapshot_all();
            let snap = self.latest_snapshot();
            // Register for live frames strictly AFTER `cutoff_seq` while holding `ingest_lock`.
            // ClientQueue buffers live frames in `pending_live` until `ArmLive` fires after
            // this subscribe response finishes writing.
            let sub_id = self.hub.register_live(queue, cutoff_seq + 1);
            (cutoff_seq, snap, open_turns, sub_id)
        };

        // Populate `snapshot.data.openTurns` with current state for readers that ignore
        // `replay`, keeping `replay` populated alongside it for older Lens versions.
        if !open_turns.is_empty() {
            let s = snap.get_or_insert_with(|| {
                json!({
                    "event": "live.snapshot",
                    "data": { "agents": [], "queues": [], "openTurns": [] }
                })
            });
            if !s["data"].is_object() {
                s["data"] = json!({});
            }
            if !s["data"]["openTurns"].is_array() {
                s["data"]["openTurns"] = json!([]);
            }
            if let Some(arr) = s["data"]["openTurns"].as_array_mut() {
                for t in &open_turns {
                    let Some(tid) = t.turn_id.as_deref() else {
                        continue;
                    };
                    if let Some(existing) = arr.iter_mut().find(|e| {
                        e["sessionId"].as_str() == Some(t.session_id.as_str())
                            && e["helperId"].as_str() == t.helper_id.as_deref()
                            && e["turnId"].as_str() == Some(tid)
                    }) {
                        existing["frames"] = json!(t.frames);
                        existing["ended"] = json!(t.ended);
                        if t.truncated {
                            existing["framesTruncated"] = json!(true);
                        }
                    } else {
                        let mut entry = json!({
                            "agentId": t.agent_id,
                            "sessionId": t.session_id,
                            "helperId": t.helper_id,
                            "turnId": tid,
                            "ended": t.ended,
                            "frames": t.frames,
                        });
                        if t.truncated {
                            entry["framesTruncated"] = json!(true);
                        }
                        arr.push(entry);
                    }
                }
            }
        }

        let turns: Vec<Value> = open_turns
            .into_iter()
            .map(|t| {
                let mut item = json!({
                    "walKey": t.wal_key,
                    "turnId": t.turn_id,
                    "helperId": t.helper_id,
                    "frames": t.frames,
                    "nextOffset": 0,
                    "corruptedLines": 0,
                });
                if t.truncated {
                    item["truncated"] = json!(true);
                }
                item
            })
            .collect();

        Ok((
            sub_id,
            json!({
                "subscribed": true,
                "cutoffSeq": cutoff_seq,
                "snapshot": snap,
                "replay": turns,
                "walErrors": [],
            }),
        ))
    }

    /// Legacy compatibility endpoint: `live-wal` files no longer exist, so always
    /// answer empty with no errors and let older Lens versions stop asking.
    pub fn read_session_wal(&self, session_id: &str) -> Result<Value> {
        Ok(json!({
            "sessionId": session_id,
            "turns": [],
            "walErrors": [],
        }))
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
        let had_open = self.wal.remove_turn(session_id, helper_id, turn_id);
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

                // 1. Remove turns confirmed complete in `recordedTurns`.
                let mut recorded_in_snapshot: HashSet<String> = HashSet::new();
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
                        recorded_in_snapshot.insert(LiveWal::turn_key(sid, helper_id, tid));
                        if self.wal.open_turn_key(sid, helper_id, tid).is_some() {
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
                        let had_open_flags = self.wal.remove_batch(&batch_keys);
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
                }

                // 2. Fold openTurns strictly by (sessionId, helperId, turnId).
                let has_open_turns_array = frame["data"]["openTurns"].is_array();
                let mut open_fg_sessions: HashSet<String> = HashSet::new();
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
                        if recorded_in_snapshot.contains(&wal_key) {
                            continue;
                        }
                        live_wal_keys.insert(wal_key.clone());

                        if helper_id.is_none() {
                            open_fg_sessions.insert(sid.to_string());
                            let started = t["startedAt"]
                                .as_i64()
                                .or_else(|| t["workingSince"].as_i64())
                                .unwrap_or(occurred_at_ms);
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

                        let turn_ended = t["ended"].as_bool().unwrap_or(false);
                        let snap_frames =
                            t["frames"].as_array().map(Vec::as_slice).unwrap_or(&[]);
                        let mut valid_frames: Vec<Value> = Vec::new();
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
                                obj.insert("walKey".into(), json!(wal_key));
                                obj.insert("snapshotBackfill".into(), json!(true));
                                obj.insert("snapshotTurnEnded".into(), json!(turn_ended));
                            }
                            let frame_ts = backfilled["occurredAt"]
                                .as_i64()
                                .unwrap_or(occurred_at_ms);
                            if raw_event == "live.piece" {
                                self.record_file_activity_if_any(
                                    sid,
                                    tid,
                                    &backfilled["data"],
                                    frame_ts,
                                );
                            }
                            valid_frames.push(backfilled.clone());
                            // Suppress ended backfill from ordinary live.piece broadcast so
                            // readers gate unconfirmed ended turns cleanly via live.snapshot.
                            if !turn_ended {
                                self.hub.publish_live(raw_event, backfilled, bseq);
                            }
                        }
                        self.wal.replace_turn_from_snapshot(
                            sid,
                            helper_id,
                            agent_id,
                            tid,
                            snap_boot_id.as_deref(),
                            &valid_frames,
                            turn_truncated,
                            turn_ended,
                        );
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

                    let _removed =
                        self.wal
                            .prune_except(&live_wal_keys, &preserve_sessions, preserve_all);
                    if !preserve_all {
                        self.working_since
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .retain(|sid, _| {
                                open_fg_sessions.contains(sid) || preserve_sessions.contains(sid)
                            });
                    }
                }

                // Never publish or cache finished turns inside `openTurns`.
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
                        !recorded_in_snapshot.contains(&LiveWal::turn_key(sid, helper_id, tid))
                    });
                }

                let snap_seq = self.bridge_seq.fetch_add(1, Ordering::SeqCst) + 1;
                if let Some(obj) = frame.as_object_mut() {
                    obj.insert("bridgeSeq".into(), json!(snap_seq));
                }
                // Strip duplicate `openTurns[].frames` from cached snapshot; clients receive
                // current open-turn state directly from `self.wal.snapshot_all()`.
                let mut cached_snap = frame.clone();
                if let Some(open_turns) = cached_snap["data"]["openTurns"].as_array_mut() {
                    for t in open_turns.iter_mut() {
                        if let Some(obj) = t.as_object_mut()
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

                // Complete receipt: drop the running turn from memory.
                if event_name == "live.turn_recorded"
                    || (event_name == "live.piece" && piece_kind == "turn_recorded")
                {
                    if !session_id.is_empty()
                        && let Some(tid) = extract_turn_id(&frame).map(str::to_string)
                        && is_complete_receipt(&frame)
                    {
                        self.wal.remove_turn(&session_id, helper_id.as_deref(), &tid);
                        let wk = LiveWal::turn_key(&session_id, helper_id.as_deref(), &tid);
                        self.snapshot_open_keys
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&wk);
                        if helper_id.is_none()
                            && !self.wal.has_open_foreground_turn(&session_id)
                        {
                            self.working_since
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .remove(&session_id);
                        }
                    }
                    self.hub.publish_live(&event_name, frame, seq);
                    return;
                }

                // Non-turn events pass through ONCE without touching running-turn state.
                if event_name == "live.piece" && is_non_turn_piece(&piece_kind, &frame) {
                    self.hub.publish_live(&event_name, frame, seq);
                    return;
                }

                // Turn pieces (and turn-scoped questions/settled): fold into running turn state.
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
                        self.hub.publish_live(&event_name, frame, seq);
                        return;
                    };

                    if let AppendOutcome::Appended { wal_key } = self.wal.apply_frame(
                        &session_id,
                        helper_id.as_deref(),
                        agent_id.as_deref(),
                        &tid,
                        boot_id.as_deref(),
                        &frame,
                    ) {
                        if let Some(obj) = frame.as_object_mut() {
                            obj.insert("walKey".into(), json!(wal_key));
                        }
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
            if !still_open_in_snapshot {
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
        || msg.contains("logs.settings.changed")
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
            if msg.contains("logs.settings.changed") && events.contains(&"logs.settings.changed") {
                return Ok(SubscribeOutcome::RetryWithoutEvent("logs.settings.changed"));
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

fn run_once(home: &Path, live: &LiveBridge, stop: &AtomicBool) -> std::io::Result<RunOutcome> {
    #[cfg(unix)]
    {
        use std::os::unix::net::UnixStream;
        let ep = read_daemon_endpoint(home)
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::NotConnected, "no endpoint"))?;
        let mut next_events: Option<Vec<&'static str>> = Some(LIVE_EVENTS.to_vec());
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
        let mut next_events: Option<Vec<&'static str>> = Some(LIVE_EVENTS.to_vec());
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
            bridge.wal.snapshot_all().is_empty(),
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
        assert!(bridge.wal.snapshot_all().is_empty());
        assert!(is_unsupported_event_kind_error(&json!({
            "code": -32602,
            "message": "unsupported live event kind: live.accounts"
        })));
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
        assert!(bridge.wal.snapshot_all().is_empty());
        assert!(is_unsupported_event_kind_error(&json!({
            "code": -32602,
            "message": "unsupported event kind for live.subscribe: live.plugins"
        })));
        assert!(is_unsupported_event_kind_error(&json!({
            "code": -32602,
            "message": "unsupported event kind for live.subscribe: logs.settings.changed"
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
        assert!(live.supports_event("logs.settings.changed"));

        live.set_subscribed_events(LIVE_EVENTS_WITH_ACCOUNTS);
        assert!(live.supports_event("live.accounts"));
        assert!(!live.supports_event("live.approval_rules"));
        assert!(!live.supports_event("live.plugins"));
        assert!(!live.supports_event("logs.settings.changed"));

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
        assert!(bridge.wal.snapshot_all().is_empty());
        assert!(is_unsupported_event_kind_error(&json!({
            "code": -32602,
            "message": "unsupported event kind for live.subscribe: live.approval_rules"
        })));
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
            bridge.wal.snapshot_all().is_empty(),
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
    fn running_turn_state_sent_whole_on_subscribe_and_wal_read_returns_empty() {
        let home = tempdir().unwrap();
        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));

        bridge.ingest_core_frame(piece_frame("boot_1", 1, 1001, "turn_s1", "text", json!({"text": "hello "})));
        bridge.ingest_core_frame(piece_frame("boot_1", 2, 1002, "turn_s1", "text", json!({"text": "world"})));

        let q = crate::socket_server::ClientQueue::new_for_test();
        let mut stale_offsets = HashMap::new();
        stale_offsets.insert("anything".to_string(), 999);
        let (_sub_id, ack) = bridge.subscribe_client(q, &stale_offsets).unwrap();
        let replay = ack["replay"].as_array().unwrap();
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0]["frames"].as_array().unwrap().len(), 1);
        assert_eq!(replay[0]["frames"][0]["data"]["payload"]["text"], "hello world");
        assert_eq!(ack["walErrors"].as_array().unwrap().len(), 0);

        let wal_read = bridge.read_session_wal("s_restart").unwrap();
        assert_eq!(wal_read["turns"].as_array().unwrap().len(), 0);
        assert_eq!(wal_read["walErrors"].as_array().unwrap().len(), 0);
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

        let open = bridge.wal.snapshot_all();
        assert_eq!(open.len(), 1);
        assert_eq!(open[0].turn_id.as_deref(), Some("t_omitted"));
        assert_eq!(bridge.working_since("s_omitted"), Some(1000));
        assert_eq!(bridge.working_since("s_stale"), None);
    }

    #[test]
    fn completed_turn_in_snapshot_removed_and_legacy_dir_wiped() {
        let home = tempdir().unwrap();
        let legacy = home.path().join("lens-bridge").join("live-wal");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("stale.wal"), "{}\n").unwrap();

        let hub = EventHub::new();
        let bridge = LiveBridge::new(home.path(), Arc::clone(&hub));
        assert!(!legacy.exists(), "legacy live-wal dir must be deleted on startup");

        bridge.ingest_core_frame(json!({
            "event": "live.snapshot",
            "bootId": "boot_1",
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
                    {"agentId": "a_1", "sessionId": "s_open", "turnId": "t_open", "startedAt": 1003, "frames": [{"event": "live.piece", "liveSeq": 2, "data": {"pieceKind": "text", "turnId": "t_open", "payload": {"text": "active"}}}]}
                ],
                "queues": []
            }
        }));

        let cached = bridge.latest_snapshot().unwrap();
        let open_ids: Vec<&str> = cached["data"]["openTurns"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["turnId"].as_str())
            .collect();
        assert_eq!(open_ids, vec!["t_open"]);
        assert_eq!(bridge.working_since("s_done"), None);
        assert_eq!(bridge.working_since("s_open"), Some(1003));
        assert!(!legacy.exists(), "no live-wal files may be written");

        let q = crate::socket_server::ClientQueue::new_for_test();
        let (_id, ack) = bridge.subscribe_client(q, &HashMap::new()).unwrap();
        let replay_ids: Vec<&str> = ack["replay"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["turnId"].as_str())
            .collect();
        assert_eq!(replay_ids, vec!["t_open"]);
        let snap_open = ack["snapshot"]["data"]["openTurns"].as_array().unwrap();
        let snap_entry = snap_open.iter().find(|t| t["turnId"] == "t_open").unwrap();
        assert_eq!(snap_entry["frames"].as_array().unwrap().len(), 1);
        assert_eq!(snap_entry["frames"][0]["data"]["payload"]["text"], "active");
    }
}

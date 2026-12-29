//! In-memory buffer for currently open live turns.
//!
//! No `live-wal` files are written or read on disk. On startup, any legacy
//! `<NEXUS_HOME>/lens-bridge/live-wal/` directory left behind by earlier
//! versions is deleted best-effort so stale files are never replayed.
//!
//! Preserves the wire contract expected by Lens (`walKey`, monotonic
//! `walOffset`, `fromOffsets` replay on `live.subscribe`, and `live.wal.read`).
//! Every `LiveWal` instance mints a unique `incarnation` embedded in the wire
//! `walKey` and advertised in `hello.walIncarnation`, so a bridge restart with
//! the same Nexus daemon never collides on reset offsets. When a turn finishes
//! (`turn_recorded` complete / `recordedTurns`) or drops out of Nexus's
//! authoritative `openTurns` snapshot, its buffer is freed at once.
//!
//! Strict memory bounds apply to ALL buffers including single-frame turns,
//! oversized single frames, and metadata. When frames or buffers are evicted
//! or a client sends a stale/out-of-range offset, `omittedPrefixes` reports
//! the omitted prefix without triggering a reconnect loop.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const TOMBSTONE_PER_SESSION_CAP: usize = 1024;
const TOMBSTONE_GLOBAL_CAP: usize = 2048;
const MAX_FALLBACK_IDENTITIES: usize = 512;
const MAX_PIECE_RANGES: usize = 512;
const MAX_OPEN_TURN_BUFFERS: usize = 512;
const MAX_EVICTED_TOMBSTONES: usize = 512;
pub const MAX_BUFFER_BYTES_PER_TURN: usize = 4 * 1024 * 1024;
pub const MAX_TOTAL_BUFFER_BYTES: usize = 32 * 1024 * 1024;

fn estimate_json_str_bytes(s: &str) -> usize {
    let mut len = 2usize; // surrounding quotes
    for b in s.bytes() {
        len = len.saturating_add(match b {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 2,
            0x00..=0x1f => 6,
            _ => 1,
        });
    }
    len
}

/// Zero-allocation serialized JSON byte length estimator (counts escapes and structural bytes)
/// so append accounting avoids running `serde_json::to_vec` under `ingest_lock`.
fn estimate_json_bytes(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(n) => n.to_string().len(),
        Value::String(s) => estimate_json_str_bytes(s),
        Value::Array(items) => {
            let mut len = 2usize;
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    len = len.saturating_add(1);
                }
                len = len.saturating_add(estimate_json_bytes(item));
            }
            len
        }
        Value::Object(map) => {
            let mut len = 2usize;
            for (i, (k, v)) in map.iter().enumerate() {
                if i > 0 {
                    len = len.saturating_add(1);
                }
                len = len
                    .saturating_add(estimate_json_str_bytes(k))
                    .saturating_add(1);
                len = len.saturating_add(estimate_json_bytes(v));
            }
            len
        }
    }
}

static INCARNATION_COUNTER: AtomicU64 = AtomicU64::new(1);

fn mint_incarnation() -> String {
    let seq = INCARNATION_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let pid = std::process::id() as u64;
    let mixed = nanos ^ pid.rotate_left(17) ^ seq.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    format!("m{mixed:x}{seq:x}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalDiagnostic {
    pub wal_key: String,
    pub session_id: Option<String>,
    pub path: String,
    pub reason: String,
    pub message: String,
    pub corrupted_lines: usize,
}

impl WalDiagnostic {
    pub fn to_json(&self) -> Value {
        json!({
            "walKey": self.wal_key,
            "sessionId": self.session_id,
            "path": self.path,
            "reason": self.reason,
            "message": self.message,
            "corruptedLines": self.corrupted_lines,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OmittedPrefix {
    pub wal_key: String,
    pub session_id: Option<String>,
    pub requested_offset: u64,
    pub available_from: u64,
    pub reason: &'static str,
}

impl OmittedPrefix {
    pub fn to_json(&self) -> Value {
        json!({
            "walKey": self.wal_key,
            "sessionId": self.session_id,
            "requestedOffset": self.requested_offset,
            "availableFrom": self.available_from,
            "reason": self.reason,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WalWriteError {
    AlreadyCompleted,
    DiskFull(String),
    Io(String),
}

impl WalWriteError {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::AlreadyCompleted => "already_completed",
            Self::DiskFull(_) => "disk_full",
            Self::Io(_) => "io_error",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::AlreadyCompleted => "turn already completed",
            Self::DiskFull(msg) | Self::Io(msg) => msg.as_str(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppendOutcome {
    Appended { wal_key: String, offset: u64 },
    Duplicate,
}

#[derive(Debug, Clone)]
pub struct WalEntryMeta {
    pub wal_key: String,
    pub session_id: String,
    pub helper_id: Option<String>,
    pub agent_id: Option<String>,
    pub turn_id: Option<String>,
    pub boot_id: Option<String>,
    pub byte_len: u64,
}

pub struct PinnedWalFile {
    pub wal_key: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub helper_id: Option<String>,
    pub start_offset: u64,
    pub pinned_len: u64,
    pub omitted_prefix: bool,
    pub omitted_before_offset: u64,
    frames: Vec<Value>,
}

pub struct WalReplayTurn {
    pub wal_key: String,
    pub turn_id: Option<String>,
    pub helper_id: Option<String>,
    pub frames: Vec<Value>,
    pub next_offset: u64,
    pub corrupted_lines: usize,
    pub omitted_prefix: bool,
    pub omitted_before_offset: u64,
}

#[derive(Debug, Clone, Default)]
struct SeenIdentities {
    piece_ranges: Vec<(u64, u64)>,
    fallback_order: VecDeque<String>,
    fallback_set: HashSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FrameIdentity {
    PieceSeq(u64),
    Fallback(String),
}

impl SeenIdentities {
    fn contains(&self, id: &FrameIdentity) -> bool {
        match id {
            FrameIdentity::PieceSeq(seq) => {
                let idx = self.piece_ranges.partition_point(|&(_, end)| end < *seq);
                self.piece_ranges
                    .get(idx)
                    .is_some_and(|&(start, end)| *seq >= start && *seq <= end)
            }
            FrameIdentity::Fallback(key) => self.fallback_set.contains(key),
        }
    }

    fn insert(&mut self, id: FrameIdentity) {
        match id {
            FrameIdentity::PieceSeq(seq) => {
                let idx = self
                    .piece_ranges
                    .partition_point(|&(_, end)| end.saturating_add(1) < seq);
                if let Some(&(start, end)) = self.piece_ranges.get(idx) {
                    if seq >= start && seq <= end {
                        return;
                    }
                    if seq.saturating_add(1) < start {
                        self.piece_ranges.insert(idx, (seq, seq));
                    } else {
                        let new_start = start.min(seq);
                        let mut new_end = end.max(seq);
                        let mut merge_to = idx + 1;
                        while let Some(&(nstart, nend)) = self.piece_ranges.get(merge_to) {
                            if nstart <= new_end.saturating_add(1) {
                                new_end = new_end.max(nend);
                                merge_to += 1;
                            } else {
                                break;
                            }
                        }
                        self.piece_ranges[idx] = (new_start, new_end);
                        if merge_to > idx + 1 {
                            self.piece_ranges.drain((idx + 1)..merge_to);
                        }
                    }
                } else {
                    self.piece_ranges.push((seq, seq));
                }
                while self.piece_ranges.len() > MAX_PIECE_RANGES {
                    self.piece_ranges.remove(0);
                }
            }
            FrameIdentity::Fallback(key) => {
                if self.fallback_set.contains(&key) {
                    return;
                }
                while self.fallback_order.len() >= MAX_FALLBACK_IDENTITIES {
                    if let Some(old) = self.fallback_order.pop_front() {
                        self.fallback_set.remove(&old);
                    }
                }
                self.fallback_set.insert(key.clone());
                self.fallback_order.push_back(key);
            }
        }
    }
}

#[derive(Default)]
struct CompletedStore {
    wal_keys: HashSet<String>,
    per_session: HashMap<String, VecDeque<String>>,
    global_order: VecDeque<(String, String)>,
}

impl CompletedStore {
    fn contains(&self, wal_key: &str) -> bool {
        self.wal_keys.contains(wal_key)
    }

    fn insert(&mut self, session_id: &str, wal_key: String) {
        if self.wal_keys.contains(&wal_key) {
            return;
        }
        // Global FIFO cap across all sessions so unbounded sessions cannot grow memory.
        while self.wal_keys.len() >= TOMBSTONE_GLOBAL_CAP {
            let Some((old_sid, old_key)) = self.global_order.pop_front() else {
                break;
            };
            if self.wal_keys.remove(&old_key)
                && let Some(sq) = self.per_session.get_mut(&old_sid)
            {
                if sq.front().is_some_and(|k| k == &old_key) {
                    sq.pop_front();
                } else if let Some(pos) = sq.iter().position(|k| k == &old_key) {
                    sq.remove(pos);
                }
                if sq.is_empty() {
                    self.per_session.remove(&old_sid);
                }
            }
        }
        let q = self.per_session.entry(session_id.to_string()).or_default();
        while q.len() >= TOMBSTONE_PER_SESSION_CAP {
            if let Some(evicted) = q.pop_front() {
                self.wal_keys.remove(&evicted);
                if let Some(pos) = self
                    .global_order
                    .iter()
                    .position(|(_, k)| k == &evicted)
                {
                    self.global_order.remove(pos);
                }
            }
        }
        self.wal_keys.insert(wal_key.clone());
        q.push_back(wal_key.clone());
        self.global_order.push_back((session_id.to_string(), wal_key));
    }
}

struct BufferedFrame {
    offset: u64,
    approx_bytes: usize,
    value: Value,
}

struct OpenTurnBuffer {
    meta: WalEntryMeta,
    wire_wal_key: String,
    seen_identities: SeenIdentities,
    frames: VecDeque<BufferedFrame>,
    next_offset: u64,
    buffered_bytes: usize,
    /// Exclusive upper bound of evicted/omitted offsets (`0` when no prefix was dropped).
    min_retained_offset: u64,
    omitted_prefix: bool,
    touched_seq: u64,
}

#[derive(Default)]
struct BufferState {
    by_key: HashMap<String, OpenTurnBuffer>,
    by_turn: HashMap<(String, String, String), String>,
    completed: CompletedStore,
    evicted_wire_order: VecDeque<String>,
    evicted_wire_sessions: HashMap<String, String>,
    total_bytes: usize,
    touch_clock: u64,
    buffer_seq: u64,
}

impl BufferState {
    fn next_touch(&mut self) -> u64 {
        self.touch_clock = self.touch_clock.saturating_add(1);
        self.touch_clock
    }

    fn next_buffer_seq(&mut self) -> u64 {
        self.buffer_seq = self.buffer_seq.saturating_add(1);
        self.buffer_seq
    }

    fn record_evicted_wire_key(&mut self, wire_key: String, session_id: String) {
        if self.evicted_wire_sessions.contains_key(&wire_key) {
            return;
        }
        while self.evicted_wire_order.len() >= MAX_EVICTED_TOMBSTONES {
            if let Some(old) = self.evicted_wire_order.pop_front() {
                self.evicted_wire_sessions.remove(&old);
            }
        }
        self.evicted_wire_sessions.insert(wire_key.clone(), session_id);
        self.evicted_wire_order.push_back(wire_key);
    }

    fn remove_buffer(&mut self, base_key: &str, record_tombstone: bool) -> Option<OpenTurnBuffer> {
        let entry = self.by_key.remove(base_key)?;
        self.total_bytes = self.total_bytes.saturating_sub(entry.buffered_bytes);
        if let Some(ref tid) = entry.meta.turn_id {
            self.by_turn.remove(&(
                entry.meta.session_id.clone(),
                entry.meta.helper_id.clone().unwrap_or_default(),
                tid.clone(),
            ));
        }
        if record_tombstone {
            self.record_evicted_wire_key(entry.wire_wal_key.clone(), entry.meta.session_id.clone());
        }
        Some(entry)
    }

    fn evict_if_over_cap(&mut self, wal_key: &str) {
        // 1. Strict per-turn cap (evicts even single-frame turns; never retains > 4 MiB).
        if let Some(entry) = self.by_key.get_mut(wal_key) {
            while entry.buffered_bytes > MAX_BUFFER_BYTES_PER_TURN {
                let Some(old) = entry.frames.pop_front() else {
                    break;
                };
                entry.buffered_bytes = entry.buffered_bytes.saturating_sub(old.approx_bytes);
                self.total_bytes = self.total_bytes.saturating_sub(old.approx_bytes);
                entry.min_retained_offset = entry.min_retained_offset.max(old.offset);
                entry.omitted_prefix = true;
            }
        }

        // 2. Strict global cap (prefer multi-frame buffers, then evict oldest/largest singletons).
        while self.total_bytes > MAX_TOTAL_BUFFER_BYTES {
            let candidate = self
                .by_key
                .iter()
                .filter(|(_, e)| !e.frames.is_empty())
                .max_by_key(|(_, e)| (e.frames.len() > 1, e.buffered_bytes, std::cmp::Reverse(e.touched_seq)))
                .map(|(k, _)| k.clone());
            let Some(victim_key) = candidate else {
                break;
            };
            if let Some(entry) = self.by_key.get_mut(&victim_key)
                && let Some(old) = entry.frames.pop_front()
            {
                entry.buffered_bytes = entry.buffered_bytes.saturating_sub(old.approx_bytes);
                self.total_bytes = self.total_bytes.saturating_sub(old.approx_bytes);
                entry.min_retained_offset = entry.min_retained_offset.max(old.offset);
                entry.omitted_prefix = true;
            }
        }

        // 3. Strict metadata count cap so empty/singleton tombstones cannot grow unbounded.
        while self.by_key.len() > MAX_OPEN_TURN_BUFFERS {
            let victim = self
                .by_key
                .iter()
                .min_by_key(|(_, e)| (!e.frames.is_empty(), e.touched_seq))
                .map(|(k, _)| k.clone());
            let Some(victim_key) = victim else {
                break;
            };
            let _ = self.remove_buffer(&victim_key, true);
        }
    }
}

pub struct LiveWal {
    legacy_dir: PathBuf,
    incarnation: String,
    state: Arc<Mutex<BufferState>>,
}

impl LiveWal {
    /// Initialize the in-memory open-turn buffer and remove any legacy
    /// `<NEXUS_HOME>/lens-bridge/live-wal/` directory left by older builds.
    pub fn open(home: &Path) -> Self {
        let legacy_dir = home.join("lens-bridge").join("live-wal");
        if legacy_dir.exists()
            && let Err(err) = fs::remove_dir_all(&legacy_dir)
        {
            eprintln!(
                "lens-bridge: failed to remove legacy live-wal directory {}: {err}",
                legacy_dir.display()
            );
        }
        Self {
            legacy_dir,
            incarnation: mint_incarnation(),
            state: Arc::new(Mutex::new(BufferState::default())),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.legacy_dir
    }

    pub fn incarnation(&self) -> &str {
        &self.incarnation
    }

    /// Deterministic base turn key (used internally for turn tracking and tombstones).
    pub fn turn_key(session_id: &str, helper_id: Option<&str>, turn_id: &str) -> String {
        let mut h = Sha256::new();
        h.update(session_id.as_bytes());
        h.update(b"\0");
        h.update(helper_id.unwrap_or("").as_bytes());
        h.update(b"\0");
        h.update(turn_id.as_bytes());
        format!("{:x}", h.finalize())[..24].to_string()
    }

    /// Current wire `walKey` for an open turn, or an incarnation-scoped fallback if not open.
    /// Each newly allocated `OpenTurnBuffer` gets a unique `-g<seq>` generation suffix so
    /// eviction or `prune_except` followed by recreation never reuses an offset-1 key.
    pub fn wire_turn_key(&self, session_id: &str, helper_id: Option<&str>, turn_id: &str) -> String {
        let base = Self::turn_key(session_id, helper_id, turn_id);
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.by_key
            .get(&base)
            .map(|e| e.wire_wal_key.clone())
            .unwrap_or_else(|| format!("{base}-{}", self.incarnation))
    }

    fn split_wire_key<'a>(&self, wire_key: &'a str) -> (&'a str, Option<&'a str>) {
        let Some((base, rest)) = wire_key.split_once('-') else {
            return (wire_key, None);
        };
        if base.len() != 24 || !base.bytes().all(|b| b.is_ascii_hexdigit()) {
            return (wire_key, None);
        }
        let inc = rest.split_once('-').map_or(rest, |(i, _)| i);
        if inc.starts_with('m') {
            (base, Some(inc))
        } else {
            (wire_key, None)
        }
    }

    pub fn startup_diagnostics(&self) -> Vec<WalDiagnostic> {
        Vec::new()
    }

    pub fn diagnostics_for_session(&self, _session_id: &str) -> Vec<WalDiagnostic> {
        Vec::new()
    }

    pub fn is_recorded(&self, session_id: &str, helper_id: Option<&str>, turn_id: &str) -> bool {
        self.is_key_recorded(&Self::turn_key(session_id, helper_id, turn_id))
    }

    pub fn is_key_recorded(&self, wal_key: &str) -> bool {
        let (base, _) = self.split_wire_key(wal_key);
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .completed
            .contains(base)
    }

    pub fn open_entries_snapshot(&self) -> Vec<WalEntryMeta> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<WalEntryMeta> = st.by_key.values().map(|e| e.meta.clone()).collect();
        out.sort_by(|a, b| a.wal_key.cmp(&b.wal_key));
        out
    }

    pub fn open_turn_key(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        turn_id: &str,
    ) -> Option<String> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.by_turn
            .get(&(
                session_id.to_string(),
                helper_id.unwrap_or("").to_string(),
                turn_id.to_string(),
            ))
            .cloned()
    }

    pub fn has_open_foreground_turn(&self, session_id: &str) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.by_key
            .values()
            .any(|e| e.meta.session_id == session_id && e.meta.helper_id.is_none())
    }

    /// Drop every buffered turn whose base `wal_key` is not in `keep_keys` unless its
    /// session is protected by a truncated `openTurns` snapshot.
    pub fn prune_except(
        &self,
        keep_keys: &HashSet<String>,
        preserve_sessions: &HashSet<String>,
        preserve_all: bool,
    ) -> usize {
        if preserve_all {
            return 0;
        }
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let stale: Vec<String> = st
            .by_key
            .iter()
            .filter(|(k, e)| {
                !keep_keys.contains(*k) && !preserve_sessions.contains(&e.meta.session_id)
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in &stale {
            let _ = st.remove_buffer(key, true);
        }
        stale.len()
    }

    pub fn append_turn_frame(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        agent_id: Option<&str>,
        turn_id: &str,
        boot_id: Option<&str>,
        frame: &Value,
    ) -> std::result::Result<AppendOutcome, WalWriteError> {
        let base_key = Self::turn_key(session_id, helper_id, turn_id);
        let fid = frame_identity(frame);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.completed.contains(&base_key) {
            return Err(WalWriteError::AlreadyCompleted);
        }
        if let Some(ref id) = fid
            && st
                .by_key
                .get(&base_key)
                .is_some_and(|e| e.seen_identities.contains(id))
        {
            return Ok(AppendOutcome::Duplicate);
        }

        let raw_bytes = estimate_json_bytes(frame);
        let touch = st.next_touch();
        let next_gen = if st.by_key.contains_key(&base_key) {
            None
        } else {
            Some(st.next_buffer_seq())
        };
        let inc = &self.incarnation;
        let entry = st
            .by_key
            .entry(base_key.clone())
            .or_insert_with(|| {
                let buf_gen = next_gen.unwrap_or(1);
                OpenTurnBuffer {
                    meta: WalEntryMeta {
                        wal_key: base_key.clone(),
                        session_id: session_id.to_string(),
                        helper_id: helper_id.map(str::to_string),
                        agent_id: agent_id.map(str::to_string),
                        turn_id: Some(turn_id.to_string()),
                        boot_id: boot_id.map(str::to_string),
                        byte_len: 0,
                    },
                    wire_wal_key: format!("{base_key}-{inc}-g{buf_gen}"),
                    seen_identities: SeenIdentities::default(),
                    frames: VecDeque::new(),
                    next_offset: 0,
                    buffered_bytes: 0,
                    min_retained_offset: 0,
                    omitted_prefix: false,
                    touched_seq: touch,
                }
            });
        let wire_key = entry.wire_wal_key.clone();
        entry.touched_seq = touch;
        entry.next_offset = entry.next_offset.saturating_add(1);
        let offset = entry.next_offset;
        entry.meta.byte_len = offset;
        if entry.meta.agent_id.is_none() && agent_id.is_some() {
            entry.meta.agent_id = agent_id.map(str::to_string);
        }
        if let Some(b) = boot_id {
            entry.meta.boot_id = Some(b.to_string());
        }
        if let Some(id) = fid {
            entry.seen_identities.insert(id);
        }

        // Single frame larger than the per-turn budget: record omission without cloning or storing it.
        if raw_bytes > MAX_BUFFER_BYTES_PER_TURN {
            // Also drop earlier frames so the omitted prefix remains contiguous.
            let mut dropped_bytes = 0usize;
            while let Some(old) = entry.frames.pop_front() {
                entry.buffered_bytes = entry.buffered_bytes.saturating_sub(old.approx_bytes);
                dropped_bytes = dropped_bytes.saturating_add(old.approx_bytes);
            }
            entry.min_retained_offset = offset;
            entry.omitted_prefix = true;
            st.total_bytes = st.total_bytes.saturating_sub(dropped_bytes);
            st.by_turn.insert(
                (
                    session_id.to_string(),
                    helper_id.unwrap_or("").to_string(),
                    turn_id.to_string(),
                ),
                base_key.clone(),
            );
            st.evict_if_over_cap(&base_key);
            return Ok(AppendOutcome::Appended {
                wal_key: wire_key,
                offset,
            });
        }

        let mut stored = frame.clone();
        if let Some(obj) = stored.as_object_mut() {
            obj.insert("walKey".into(), json!(wire_key));
            obj.insert("walOffset".into(), json!(offset));
        }
        // Account for inserted metadata fields without a second JSON serialization pass.
        let approx_bytes = raw_bytes
            .saturating_add(wire_key.len())
            .saturating_add(48);

        entry.frames.push_back(BufferedFrame {
            offset,
            approx_bytes,
            value: stored,
        });
        entry.buffered_bytes = entry.buffered_bytes.saturating_add(approx_bytes);
        st.total_bytes = st.total_bytes.saturating_add(approx_bytes);
        st.by_turn.insert(
            (
                session_id.to_string(),
                helper_id.unwrap_or("").to_string(),
                turn_id.to_string(),
            ),
            base_key.clone(),
        );
        st.evict_if_over_cap(&base_key);
        Ok(AppendOutcome::Appended {
            wal_key: wire_key,
            offset,
        })
    }

    pub fn append(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        turn_id: &str,
        frame: &Value,
    ) -> Option<(String, u64)> {
        let agent_id = frame["agentId"].as_str().filter(|s| !s.is_empty());
        let boot_id = frame["bootId"].as_str().filter(|s| !s.is_empty());
        match self.append_turn_frame(session_id, helper_id, agent_id, turn_id, boot_id, frame) {
            Ok(AppendOutcome::Appended { wal_key, offset }) => Some((wal_key, offset)),
            _ => None,
        }
    }

    pub fn complete_and_unlink(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        turn_id: &str,
    ) -> std::result::Result<bool, WalWriteError> {
        let res = self.complete_and_unlink_batch(&[(
            session_id.to_string(),
            helper_id.map(str::to_string),
            turn_id.to_string(),
        )])?;
        Ok(res.first().copied().unwrap_or(false))
    }

    pub fn complete_and_unlink_batch(
        &self,
        items: &[(String, Option<String>, String)],
    ) -> std::result::Result<Vec<bool>, WalWriteError> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut had_open_flags = Vec::with_capacity(items.len());
        for (session_id, helper_id, turn_id) in items {
            let base_key = Self::turn_key(session_id, helper_id.as_deref(), turn_id);
            st.completed.insert(session_id, base_key.clone());
            let removed = st.remove_buffer(&base_key, false);
            had_open_flags.push(removed.is_some());
        }
        Ok(had_open_flags)
    }

    pub fn cut_off(&self, session_id: &str, helper_id: Option<&str>, turn_id: &str) {
        let _ = self.complete_and_unlink(session_id, helper_id, turn_id);
    }

    pub fn pin_open_files(&self, from_offsets: &HashMap<String, u64>) -> Vec<PinnedWalFile> {
        self.pin_open_files_with_omissions(from_offsets).0
    }

    pub fn pin_open_files_with_omissions(
        &self,
        from_offsets: &HashMap<String, u64>,
    ) -> (Vec<PinnedWalFile>, Vec<OmittedPrefix>) {
        self.snapshot_filtered(from_offsets, None)
    }

    pub fn pin_open_files_for_session(&self, session_id: &str) -> Vec<PinnedWalFile> {
        self.pin_open_files_for_session_with_omissions(session_id).0
    }

    pub fn pin_open_files_for_session_with_omissions(
        &self,
        session_id: &str,
    ) -> (Vec<PinnedWalFile>, Vec<OmittedPrefix>) {
        self.snapshot_filtered(&HashMap::new(), Some(session_id))
    }

    fn snapshot_filtered(
        &self,
        from_offsets: &HashMap<String, u64>,
        session_filter: Option<&str>,
    ) -> (Vec<PinnedWalFile>, Vec<OmittedPrefix>) {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut omissions = Vec::new();

        // Detect stale incarnation keys, recreated buffers, or evicted/pruned buffers in `fromOffsets`.
        if session_filter.is_none() {
            let mut req_keys: Vec<&String> = from_offsets.keys().collect();
            req_keys.sort();
            for req_key in req_keys {
                let req_off = from_offsets[req_key];
                let (base, inc) = self.split_wire_key(req_key);
                if let Some(got_inc) = inc
                    && got_inc != self.incarnation
                {
                    let live_entry = st.by_key.get(base);
                    omissions.push(OmittedPrefix {
                        wal_key: req_key.clone(),
                        session_id: live_entry
                            .map(|e| e.meta.session_id.clone())
                            .or_else(|| st.evicted_wire_sessions.get(req_key).cloned()),
                        requested_offset: req_off,
                        available_from: live_entry.map_or(0, |e| e.min_retained_offset),
                        reason: "incarnation_changed",
                    });
                    continue;
                }
                if let Some(live_entry) = st.by_key.get(base)
                    && live_entry.wire_wal_key != *req_key
                {
                    omissions.push(OmittedPrefix {
                        wal_key: req_key.clone(),
                        session_id: Some(live_entry.meta.session_id.clone()),
                        requested_offset: req_off,
                        available_from: live_entry.min_retained_offset,
                        reason: "buffer_recreated",
                    });
                    continue;
                }
                if let Some(evicted_sid) = st.evicted_wire_sessions.get(req_key)
                    && !st.by_key.contains_key(base)
                {
                    omissions.push(OmittedPrefix {
                        wal_key: req_key.clone(),
                        session_id: Some(evicted_sid.clone()),
                        requested_offset: req_off,
                        available_from: 0,
                        reason: "evicted",
                    });
                }
            }
        }

        let mut keys: Vec<String> = st.by_key.keys().cloned().collect();
        keys.sort();
        let mut out = Vec::with_capacity(keys.len());
        for base_key in keys {
            if st.completed.contains(&base_key) {
                continue;
            }
            let Some(entry) = st.by_key.get(&base_key) else {
                continue;
            };
            if let Some(target) = session_filter
                && entry.meta.session_id != target
            {
                continue;
            }
            let pinned_len = entry.next_offset;
            // Only honor offsets scoped to this exact buffer generation.
            let requested = from_offsets.get(&entry.wire_wal_key).copied().unwrap_or(0);
            let mut omitted_prefix = entry.omitted_prefix && requested < entry.min_retained_offset;
            let start_offset = if requested > pinned_len {
                omitted_prefix = true;
                omissions.push(OmittedPrefix {
                    wal_key: entry.wire_wal_key.clone(),
                    session_id: (!entry.meta.session_id.is_empty())
                        .then(|| entry.meta.session_id.clone()),
                    requested_offset: requested,
                    available_from: entry.min_retained_offset,
                    reason: "offset_ahead_of_buffer",
                });
                entry.min_retained_offset
            } else if requested < entry.min_retained_offset {
                omitted_prefix = true;
                omissions.push(OmittedPrefix {
                    wal_key: entry.wire_wal_key.clone(),
                    session_id: (!entry.meta.session_id.is_empty())
                        .then(|| entry.meta.session_id.clone()),
                    requested_offset: requested,
                    available_from: entry.min_retained_offset,
                    reason: "evicted",
                });
                entry.min_retained_offset
            } else {
                requested
            };
            let frames: Vec<Value> = if start_offset >= pinned_len {
                Vec::new()
            } else {
                entry
                    .frames
                    .iter()
                    .filter(|f| f.offset > start_offset && f.offset <= pinned_len)
                    .map(|f| f.value.clone())
                    .collect()
            };
            if frames.is_empty() && start_offset == 0 && !omitted_prefix {
                continue;
            }
            out.push(PinnedWalFile {
                wal_key: entry.wire_wal_key.clone(),
                session_id: (!entry.meta.session_id.is_empty())
                    .then(|| entry.meta.session_id.clone()),
                turn_id: entry.meta.turn_id.clone(),
                helper_id: entry.meta.helper_id.clone(),
                start_offset,
                pinned_len,
                omitted_prefix,
                omitted_before_offset: entry.min_retained_offset,
                frames,
            });
        }
        (out, omissions)
    }

    pub fn read_pinned_files_with_errors(
        pinned: Vec<PinnedWalFile>,
    ) -> (Vec<WalReplayTurn>, Vec<WalDiagnostic>) {
        let turns = pinned
            .into_iter()
            .map(|p| WalReplayTurn {
                wal_key: p.wal_key,
                turn_id: p.turn_id,
                helper_id: p.helper_id,
                frames: p.frames,
                next_offset: p.pinned_len,
                corrupted_lines: 0,
                omitted_prefix: p.omitted_prefix,
                omitted_before_offset: p.omitted_before_offset,
            })
            .collect();
        (turns, Vec::new())
    }

    pub fn read_pinned_files(pinned: Vec<PinnedWalFile>) -> Vec<WalReplayTurn> {
        Self::read_pinned_files_with_errors(pinned).0
    }

    pub fn read_turn(&self, wal_key: &str, from_offset: u64) -> (Vec<Value>, u64) {
        let (frames, next, _) = self.read_turn_with_omission(wal_key, from_offset);
        (frames, next)
    }

    pub fn read_turn_with_omission(
        &self,
        wal_key: &str,
        from_offset: u64,
    ) -> (Vec<Value>, u64, Option<OmittedPrefix>) {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (base, inc) = self.split_wire_key(wal_key);
        if let Some(got_inc) = inc
            && got_inc != self.incarnation
        {
            let live_entry = st.by_key.get(base);
            return (
                Vec::new(),
                0,
                Some(OmittedPrefix {
                    wal_key: wal_key.to_string(),
                    session_id: live_entry
                        .map(|e| e.meta.session_id.clone())
                        .or_else(|| st.evicted_wire_sessions.get(wal_key).cloned()),
                    requested_offset: from_offset,
                    available_from: live_entry.map_or(0, |e| e.min_retained_offset),
                    reason: "incarnation_changed",
                }),
            );
        }
        let Some(entry) = st.by_key.get(base) else {
            let omitted = st
                .evicted_wire_sessions
                .get(wal_key)
                .map(|sid| OmittedPrefix {
                    wal_key: wal_key.to_string(),
                    session_id: Some(sid.clone()),
                    requested_offset: from_offset,
                    available_from: 0,
                    reason: "evicted",
                });
            return (Vec::new(), from_offset, omitted);
        };
        if entry.wire_wal_key != wal_key {
            return (
                Vec::new(),
                0,
                Some(OmittedPrefix {
                    wal_key: wal_key.to_string(),
                    session_id: Some(entry.meta.session_id.clone()),
                    requested_offset: from_offset,
                    available_from: entry.min_retained_offset,
                    reason: "buffer_recreated",
                }),
            );
        }
        let (start, omitted) = if from_offset > entry.next_offset {
            (
                entry.min_retained_offset,
                Some(OmittedPrefix {
                    wal_key: entry.wire_wal_key.clone(),
                    session_id: (!entry.meta.session_id.is_empty())
                        .then(|| entry.meta.session_id.clone()),
                    requested_offset: from_offset,
                    available_from: entry.min_retained_offset,
                    reason: "offset_ahead_of_buffer",
                }),
            )
        } else if from_offset < entry.min_retained_offset {
            (
                entry.min_retained_offset,
                Some(OmittedPrefix {
                    wal_key: entry.wire_wal_key.clone(),
                    session_id: (!entry.meta.session_id.is_empty())
                        .then(|| entry.meta.session_id.clone()),
                    requested_offset: from_offset,
                    available_from: entry.min_retained_offset,
                    reason: "evicted",
                }),
            )
        } else {
            (from_offset, None)
        };
        let frames: Vec<Value> = entry
            .frames
            .iter()
            .filter(|f| f.offset > start)
            .map(|f| f.value.clone())
            .collect();
        (frames, entry.next_offset, omitted)
    }

    pub fn read_all_open(&self, from_offsets: &HashMap<String, u64>) -> Vec<WalReplayTurn> {
        Self::read_pinned_files(self.pin_open_files(from_offsets))
    }

    #[cfg(test)]
    pub(crate) fn total_bytes(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .total_bytes
    }
}

fn frame_identity(frame: &Value) -> Option<FrameIdentity> {
    let turn_id = frame["data"]["turnId"]
        .as_str()
        .or_else(|| frame["turnId"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let piece_seq = frame["data"]["pieceSeq"]
        .as_u64()
        .or_else(|| frame["pieceSeq"].as_u64())
        .filter(|&seq| seq >= 1);
    if turn_id.is_some()
        && let Some(seq) = piece_seq
    {
        return Some(FrameIdentity::PieceSeq(seq));
    }
    let boot_id = frame["bootId"].as_str().filter(|s| !s.is_empty())?;
    if let Some(live_seq) = frame["liveSeq"].as_u64() {
        return Some(FrameIdentity::Fallback(format!("seq:{boot_id}:{live_seq}")));
    }
    if let Some(stream_event_id) = frame["streamEventId"].as_i64() {
        return Some(FrameIdentity::Fallback(format!(
            "se:{boot_id}:{stream_event_id}"
        )));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn removes_legacy_dir_on_start_and_never_creates_files() {
        let home = tempdir().unwrap();
        let legacy = home.path().join("lens-bridge").join("live-wal");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("old.wal"), b"{\"stale\":true}\n").unwrap();

        let wal = LiveWal::open(home.path());
        assert!(!legacy.exists(), "legacy live-wal dir must be removed on start");

        let (key, off1) = wal
            .append(
                "s_1",
                None,
                "t_1",
                &json!({"sessionId": "s_1", "data": {"turnId": "t_1", "pieceSeq": 1, "payload": {"text": "a"}}}),
            )
            .unwrap();
        let (_, off2) = wal
            .append(
                "s_1",
                None,
                "t_1",
                &json!({"sessionId": "s_1", "data": {"turnId": "t_1", "pieceSeq": 2, "payload": {"text": "b"}}}),
            )
            .unwrap();
        assert!(off2 > off1);
        assert!(!legacy.exists(), "appending must never recreate live-wal dir");

        let (tail, next) = wal.read_turn(&key, off1);
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0]["data"]["payload"]["text"], "b");
        assert_eq!(next, off2);

        wal.cut_off("s_1", None, "t_1");
        assert!(wal.read_all_open(&HashMap::new()).is_empty());
        assert!(wal.is_recorded("s_1", None, "t_1"));
    }

    #[test]
    fn dedups_numbered_pieces_and_blocks_late_frames_after_completion() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        let f1 = json!({"sessionId": "s_1", "bootId": "b1", "liveSeq": 1, "data": {"turnId": "t_1", "pieceSeq": 1, "payload": {"text": "p1"}}});
        let f1_dup = json!({"sessionId": "s_1", "bootId": "b2", "liveSeq": 99, "data": {"turnId": "t_1", "pieceSeq": 1, "payload": {"text": "p1-dup"}}});
        assert!(matches!(
            wal.append_turn_frame("s_1", None, None, "t_1", Some("b1"), &f1),
            Ok(AppendOutcome::Appended { .. })
        ));
        assert_eq!(
            wal.append_turn_frame("s_1", None, None, "t_1", Some("b2"), &f1_dup),
            Ok(AppendOutcome::Duplicate)
        );
        wal.cut_off("s_1", None, "t_1");
        assert_eq!(
            wal.append_turn_frame("s_1", None, None, "t_1", Some("b2"), &f1_dup),
            Err(WalWriteError::AlreadyCompleted)
        );
    }

    #[test]
    fn single_frame_turns_and_oversized_frame_stay_within_bounds() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());

        // 170 single-frame sessions × ~200 KiB would exceed 32 MiB without evicting singletons.
        let payload = "x".repeat(200 * 1024);
        for i in 0..170 {
            let sid = format!("s_single_{i}");
            let tid = format!("t_single_{i}");
            let f = json!({"sessionId": sid, "data": {"turnId": tid, "pieceSeq": 1, "payload": {"text": payload}}});
            wal.append(&sid, None, &tid, &f).unwrap();
        }
        assert!(
            wal.total_bytes() <= MAX_TOTAL_BUFFER_BYTES,
            "total_bytes {} exceeded {}",
            wal.total_bytes(),
            MAX_TOTAL_BUFFER_BYTES
        );

        // A single frame > 4 MiB is dropped cleanly and marks omitted_prefix.
        let huge = "y".repeat(MAX_BUFFER_BYTES_PER_TURN + 1024);
        let (huge_key, off) = wal
            .append(
                "s_huge",
                None,
                "t_huge",
                &json!({"sessionId": "s_huge", "data": {"turnId": "t_huge", "pieceSeq": 1, "payload": {"text": huge}}}),
            )
            .unwrap();
        assert!(wal.total_bytes() <= MAX_TOTAL_BUFFER_BYTES);
        let (frames, next, omitted) = wal.read_turn_with_omission(&huge_key, 0);
        assert!(frames.is_empty());
        assert_eq!(next, off);
        assert!(omitted.is_some());
    }

    #[test]
    fn expired_offsets_report_omitted_prefixes_on_subscribe_and_read() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        let chunk = "z".repeat(1024 * 1024);
        let mut key = String::new();
        for seq in 1..=6_u64 {
            let (k, _) = wal
                .append(
                    "s_gap",
                    None,
                    "t_gap",
                    &json!({"sessionId": "s_gap", "data": {"turnId": "t_gap", "pieceSeq": seq, "payload": {"text": chunk}}}),
                )
                .unwrap();
            key = k;
        }
        // Offset 1 has been evicted under the 4 MiB per-turn cap.
        let mut from = HashMap::new();
        from.insert(key.clone(), 1);
        let (pinned, omissions) = wal.pin_open_files_with_omissions(&from);
        assert!(!omissions.is_empty(), "expected omission for expired offset");
        assert_eq!(omissions[0].wal_key, key);
        assert_eq!(omissions[0].requested_offset, 1);
        assert_eq!(omissions[0].reason, "evicted");
        assert!(pinned[0].omitted_prefix);

        let (_, _, read_omission) = wal.read_turn_with_omission(&key, 1);
        assert_eq!(
            read_omission.as_ref().map(|o| o.reason),
            Some("evicted")
        );
    }

    #[test]
    fn bridge_restart_same_daemon_fences_stale_offsets_via_incarnation() {
        let home = tempdir().unwrap();
        let wal1 = LiveWal::open(home.path());
        let (key1, off1) = wal1
            .append(
                "s_same",
                None,
                "t_open",
                &json!({"sessionId": "s_same", "bootId": "daemon_1", "data": {"turnId": "t_open", "pieceSeq": 1, "payload": {"text": "piece1"}}}),
            )
            .unwrap();
        assert_eq!(off1, 1);

        // Simulated bridge restart while Nexus daemon stays up (same bootId).
        let wal2 = LiveWal::open(home.path());
        assert_ne!(wal1.incarnation(), wal2.incarnation());
        let (key2, off2) = wal2
            .append(
                "s_same",
                None,
                "t_open",
                &json!({"sessionId": "s_same", "bootId": "daemon_1", "data": {"turnId": "t_open", "pieceSeq": 2, "payload": {"text": "piece2"}}}),
            )
            .unwrap();
        assert_eq!(off2, 1);
        assert_ne!(key1, key2, "wire walKey must differ across bridge incarnations");

        let mut stale_from = HashMap::new();
        stale_from.insert(key1.clone(), 1);
        let (pinned, omissions) = wal2.pin_open_files_with_omissions(&stale_from);
        assert_eq!(pinned.len(), 1);
        assert_eq!(pinned[0].wal_key, key2);
        assert_eq!(pinned[0].frames.len(), 1);
        assert_eq!(pinned[0].frames[0]["data"]["payload"]["text"], "piece2");
        assert!(omissions.iter().any(|o| o.wal_key == key1 && o.reason == "incarnation_changed"));
    }

    #[test]
    fn eviction_and_prune_recreation_mint_new_generation_and_report_omission() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        let (old_key, off1) = wal
            .append(
                "s_a",
                None,
                "t_a",
                &json!({"sessionId": "s_a", "data": {"turnId": "t_a", "pieceSeq": 1, "payload": {"text": "p1"}}}),
            )
            .unwrap();
        assert_eq!(off1, 1);

        // Evict s_a/t_a by filling past MAX_OPEN_TURN_BUFFERS (512).
        for i in 0..513 {
            let sid = format!("s_fill_{i}");
            let tid = format!("t_fill_{i}");
            wal.append(
                &sid,
                None,
                &tid,
                &json!({"sessionId": sid, "data": {"turnId": tid, "pieceSeq": 1, "payload": {"text": "x"}}}),
            )
            .unwrap();
        }

        // Recreate s_a/t_a with piece 2.
        let (new_key, off2) = wal
            .append(
                "s_a",
                None,
                "t_a",
                &json!({"sessionId": "s_a", "data": {"turnId": "t_a", "pieceSeq": 2, "payload": {"text": "p2"}}}),
            )
            .unwrap();
        assert_eq!(off2, 1);
        assert_ne!(old_key, new_key, "recreated buffer after eviction must get a new generation key");

        let mut from = HashMap::new();
        from.insert(old_key.clone(), 1);
        let (pinned, omissions) = wal.pin_open_files_with_omissions(&from);
        let recreated = pinned.iter().find(|p| p.wal_key == new_key).expect("new buffer replayed");
        assert_eq!(recreated.frames.len(), 1);
        assert_eq!(recreated.frames[0]["data"]["payload"]["text"], "p2");
        assert!(omissions.iter().any(|o| o.wal_key == old_key && o.reason == "buffer_recreated"));

        // Same check for prune_except followed by recreation.
        wal.prune_except(&HashSet::new(), &HashSet::new(), false);
        let (pruned_new_key, off3) = wal
            .append(
                "s_a",
                None,
                "t_a",
                &json!({"sessionId": "s_a", "data": {"turnId": "t_a", "pieceSeq": 3, "payload": {"text": "p3"}}}),
            )
            .unwrap();
        assert_eq!(off3, 1);
        assert_ne!(new_key, pruned_new_key);
        let mut from2 = HashMap::new();
        from2.insert(new_key.clone(), 1);
        let (pinned2, omissions2) = wal.pin_open_files_with_omissions(&from2);
        let after_prune = pinned2.iter().find(|p| p.wal_key == pruned_new_key).expect("recreated after prune");
        assert_eq!(after_prune.frames[0]["data"]["payload"]["text"], "p3");
        assert!(omissions2.iter().any(|o| o.wal_key == new_key && o.reason == "buffer_recreated"));
    }

    #[test]
    fn completed_store_enforces_global_cap_across_sessions() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        for i in 0..(TOMBSTONE_GLOBAL_CAP + 50) {
            let sid = format!("s_done_{i}");
            let tid = format!("t_done_{i}");
            wal.complete_and_unlink(&sid, None, &tid).unwrap();
        }
        {
            let st = wal.state.lock().unwrap();
            assert!(
                st.completed.wal_keys.len() <= TOMBSTONE_GLOBAL_CAP,
                "wal_keys {} exceeded global cap {}",
                st.completed.wal_keys.len(),
                TOMBSTONE_GLOBAL_CAP
            );
            assert!(st.completed.per_session.len() <= TOMBSTONE_GLOBAL_CAP);
            assert_eq!(st.completed.global_order.len(), st.completed.wal_keys.len());
        }

        // Single-session burst must also keep global_order strictly bounded (no leak).
        let wal2 = LiveWal::open(home.path());
        for i in 0..10_000 {
            let tid = format!("t_burst_{i}");
            wal2.complete_and_unlink("s_single_burst", None, &tid).unwrap();
        }
        let st2 = wal2.state.lock().unwrap();
        assert_eq!(st2.completed.wal_keys.len(), TOMBSTONE_PER_SESSION_CAP);
        assert_eq!(st2.completed.global_order.len(), TOMBSTONE_PER_SESSION_CAP);
    }

    #[test]
    fn estimate_json_bytes_escapes_object_keys() {
        let ctrl_key = "\x01".repeat(800_000);
        let mut map = serde_json::Map::new();
        map.insert(ctrl_key, json!(1));
        let val = Value::Object(map);
        let est = estimate_json_bytes(&val);
        let exact = serde_json::to_vec(&val).unwrap().len();
        assert_eq!(est, exact, "estimator must match escaped object key serialized size");
        assert!(est > MAX_BUFFER_BYTES_PER_TURN);
    }
}

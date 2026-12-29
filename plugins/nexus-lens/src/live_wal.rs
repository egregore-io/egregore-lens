//! Append-only per-open-turn write-ahead log (`live.wal`) for the local live stream.
//!
//! - One small NDJSON file per open turn `(session_id, helper_id, turn_id)` under
//!   `<NEXUS_HOME>/lens-bridge/live-wal/`.
//! - Maintains an O(1) in-memory index of open WAL files and their validated byte
//!   lengths so receipts and `live.subscribe` never scan or re-read all files.
//! - Cut off (deleted) ONLY after persisting a durable completion tombstone on disk
//!   (`completed-turns.log`, `sync_data`) BEFORE calling `fs::remove_file` on the
//!   `.wal` file. On restart, tombstones are reloaded first so a crash between
//!   tombstone persistence and unlink (or a late live frame after restart) never
//!   recreates a completed turn.
//! - Pre-upgrade legacy `.wal` files on disk without a `turnId` stay readable for
//!   replay and are never auto-deleted by slot.
//! - Unconfirmed WAL files (both main and child/helper turns) are never silently
//!   evicted; write errors (`ENOSPC` / I/O) are returned explicitly so callers
//!   surface `live.wal_error` to Lens instead of silently dropping durability.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};

const TOMBSTONE_PER_SESSION_CAP: usize = 1024;
const TOMBSTONE_LOG_FILE: &str = "completed-turns.log";
const MAX_PINNED_FDS: usize = 32;
const MAX_FALLBACK_IDENTITIES: usize = 512;

/// Compact per-turn deduplication tracker.
///
/// Numbered turn pieces (`pieceSeq >= 1`) are stored as sorted, merged inclusive
/// ranges so a turn with tens of thousands of pieces takes bytes rather than
/// megabytes of heap-allocated strings. Non-numbered envelope identities fall
/// back to a bounded FIFO set.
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
            FrameIdentity::PieceSeq(seq) => self.contains_seq(*seq),
            FrameIdentity::Fallback(key) => self.fallback_set.contains(key),
        }
    }

    fn contains_seq(&self, seq: u64) -> bool {
        let idx = self.piece_ranges.partition_point(|&(_, end)| end < seq);
        self.piece_ranges
            .get(idx)
            .is_some_and(|&(start, end)| seq >= start && seq <= end)
    }

    fn insert(&mut self, id: FrameIdentity) {
        match id {
            FrameIdentity::PieceSeq(seq) => self.insert_seq(seq),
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

    fn insert_seq(&mut self, seq: u64) {
        let idx = self.piece_ranges.partition_point(|&(_, end)| end.saturating_add(1) < seq);
        if let Some(&(start, end)) = self.piece_ranges.get(idx) {
            if seq >= start && seq <= end {
                return;
            }
            if seq.saturating_add(1) < start {
                self.piece_ranges.insert(idx, (seq, seq));
                return;
            }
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
        } else {
            self.piece_ranges.push((seq, seq));
        }
    }

    fn extend_from(&mut self, other: &SeenIdentities) {
        for &(start, end) in &other.piece_ranges {
            if start == end {
                self.insert_seq(start);
            } else {
                // Insert range boundaries via direct merge helper.
                self.insert_range(start, end);
            }
        }
        for key in &other.fallback_order {
            self.insert(FrameIdentity::Fallback(key.clone()));
        }
    }

    fn insert_range(&mut self, mut new_start: u64, mut new_end: u64) {
        let idx = self
            .piece_ranges
            .partition_point(|&(_, end)| end.saturating_add(1) < new_start);
        let mut merge_to = idx;
        while let Some(&(start, end)) = self.piece_ranges.get(merge_to) {
            if start <= new_end.saturating_add(1) {
                new_start = new_start.min(start);
                new_end = new_end.max(end);
                merge_to += 1;
            } else {
                break;
            }
        }
        if merge_to == idx {
            self.piece_ranges.insert(idx, (new_start, new_end));
        } else {
            self.piece_ranges[idx] = (new_start, new_end);
            if merge_to > idx + 1 {
                self.piece_ranges.drain((idx + 1)..merge_to);
            }
        }
    }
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

fn classify_io_error(err: &std::io::Error) -> WalWriteError {
    if err.kind() == std::io::ErrorKind::StorageFull
        || matches!(err.raw_os_error(), Some(28 | 122))
    {
        WalWriteError::DiskFull(err.to_string())
    } else {
        WalWriteError::Io(err.to_string())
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

#[derive(Debug, Clone)]
struct WalSegmentMeta {
    segment: u32,
    logical_start: u64,
    byte_len: u64,
}

#[derive(Debug, Clone)]
struct WalEntry {
    meta: WalEntryMeta,
    segments: Vec<WalSegmentMeta>,
    seen_identities: SeenIdentities,
    /// Minimum client `fromOffset` safe to resume from; raised to `meta.byte_len` whenever an
    /// unreadable prefix segment recovers ahead of newer segments so stale pre-recovery offsets
    /// replay cleanly from byte `0`.
    min_safe_resume_offset: u64,
}

#[derive(Debug, Clone)]
struct TombstoneRecord {
    wal_key: String,
    session_id: String,
    helper_id: Option<String>,
    turn_id: String,
}

#[derive(Default)]
struct TombstoneStore {
    wal_keys: HashSet<String>,
    per_session: HashMap<String, VecDeque<TombstoneRecord>>,
    log_lines: usize,
}

impl TombstoneStore {
    fn contains(&self, wal_key: &str) -> bool {
        self.wal_keys.contains(wal_key)
    }

    fn insert(&mut self, rec: TombstoneRecord) -> bool {
        if self.wal_keys.contains(&rec.wal_key) {
            return false;
        }
        let queue = self.per_session.entry(rec.session_id.clone()).or_default();
        while queue.len() >= TOMBSTONE_PER_SESSION_CAP {
            if let Some(evicted) = queue.pop_front() {
                self.wal_keys.remove(&evicted.wal_key);
            }
        }
        self.wal_keys.insert(rec.wal_key.clone());
        queue.push_back(rec);
        self.log_lines = self.log_lines.saturating_add(1);
        true
    }

    fn all_records(&self) -> Vec<&TombstoneRecord> {
        let mut sessions: Vec<&String> = self.per_session.keys().collect();
        sessions.sort();
        let mut out = Vec::new();
        for sid in sessions {
            if let Some(q) = self.per_session.get(sid) {
                for rec in q {
                    out.push(rec);
                }
            }
        }
        out
    }
}

#[derive(Debug, Clone)]
struct PendingUnreadableSegment {
    wal_key: String,
    segment: u32,
    path: PathBuf,
    last_error: String,
}

#[derive(Default)]
struct WalState {
    by_key: HashMap<String, WalEntry>,
    by_turn: HashMap<(String, String, String), String>,
    tombstones: TombstoneStore,
    startup_errors: Vec<WalDiagnostic>,
    pending_dir_error: Option<String>,
    pending_unreadable: HashMap<PathBuf, PendingUnreadableSegment>,
    next_write_segment: HashMap<String, u32>,
    preserved_unreadable_paths: HashSet<PathBuf>,
    active_deferred_replays: usize,
    deferred_unlinks: Vec<PathBuf>,
}

impl WalState {
    fn active_diagnostics(&self, dir: &Path) -> Vec<WalDiagnostic> {
        let mut out: Vec<WalDiagnostic> = Vec::new();
        if let Some(ref msg) = self.pending_dir_error {
            out.push(WalDiagnostic {
                wal_key: "_dir".into(),
                session_id: None,
                path: dir.display().to_string(),
                reason: "dir_read_error".into(),
                message: msg.clone(),
                corrupted_lines: 0,
            });
        }
        let mut pending: Vec<&PendingUnreadableSegment> = self.pending_unreadable.values().collect();
        pending.sort_by(|a, b| a.wal_key.cmp(&b.wal_key).then_with(|| a.segment.cmp(&b.segment)));
        for rec in pending {
            let session_id = self
                .by_key
                .get(&rec.wal_key)
                .map(|e| e.meta.session_id.clone())
                .filter(|s| !s.is_empty());
            out.push(WalDiagnostic {
                wal_key: rec.wal_key.clone(),
                session_id,
                path: rec.path.display().to_string(),
                reason: "read_error".into(),
                message: rec.last_error.clone(),
                corrupted_lines: 0,
            });
        }
        out.extend(self.startup_errors.iter().cloned());
        out
    }
}

struct DeferredReplayGuard {
    state: Arc<Mutex<WalState>>,
}

impl Drop for DeferredReplayGuard {
    fn drop(&mut self) {
        let paths_to_unlink = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.active_deferred_replays = st.active_deferred_replays.saturating_sub(1);
            if st.active_deferred_replays == 0 && !st.deferred_unlinks.is_empty() {
                let preserved = st.preserved_unreadable_paths.clone();
                st.deferred_unlinks
                    .drain(..)
                    .filter(|p| !preserved.contains(p))
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            }
        };
        for path in paths_to_unlink {
            let _ = fs::remove_file(&path);
        }
    }
}

pub struct PinnedWalFile {
    pub wal_key: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub helper_id: Option<String>,
    pub start_offset: u64,
    pub pinned_len: u64,
    segments: Vec<PinnedSegment>,
    open_errors: Vec<WalDiagnostic>,
    _deferred_guard: Option<Arc<DeferredReplayGuard>>,
}

enum PinnedSegmentSource {
    Open(File),
    Deferred(PathBuf),
}

struct PinnedSegment {
    path: PathBuf,
    source: PinnedSegmentSource,
    start: u64,
    end: u64,
    logical_base: u64,
}

pub struct WalReplayTurn {
    pub wal_key: String,
    pub turn_id: Option<String>,
    pub helper_id: Option<String>,
    pub frames: Vec<Value>,
    pub next_offset: u64,
    pub corrupted_lines: usize,
}

/// Extracted turn identity used when querying `session.turn_saved` for an open WAL turn.
#[derive(Debug, Clone, Default)]
pub struct WalTurnIdentity {
    pub session_id: String,
    pub helper_id: Option<String>,
    pub agent_id: Option<String>,
    pub boot_id: Option<String>,
    pub turn_ids: HashSet<String>,
    pub step_ids: HashSet<String>,
    pub client_message_ids: HashSet<String>,
    pub steps: HashSet<u64>,
    pub primary_turn_id: Option<String>,
    pub primary_step_id: Option<String>,
    pub primary_client_message_id: Option<String>,
    pub max_step: Option<u64>,
}

impl WalTurnIdentity {
    pub fn from_meta(meta: &WalEntryMeta) -> Self {
        let mut id = Self {
            session_id: meta.session_id.clone(),
            helper_id: meta.helper_id.clone(),
            agent_id: meta.agent_id.clone(),
            boot_id: meta.boot_id.clone(),
            primary_turn_id: meta.turn_id.clone(),
            ..Self::default()
        };
        if let Some(ref tid) = meta.turn_id {
            id.turn_ids.insert(tid.clone());
        }
        id
    }

    pub fn from_frames(frames: &[Value]) -> Self {
        let mut id = Self::default();
        for f in frames {
            if let Some(b) = f["bootId"].as_str().filter(|s| !s.is_empty()) {
                id.boot_id = Some(b.to_string());
            }
            if let Some(s) = f["sessionId"].as_str().filter(|s| !s.is_empty()) {
                id.session_id = s.to_string();
            }
            if let Some(h) = f["helperId"].as_str().filter(|s| !s.trim().is_empty()) {
                id.helper_id = Some(h.to_string());
            }
            if let Some(a) = f["agentId"].as_str().filter(|s| !s.is_empty()) {
                id.agent_id = Some(a.to_string());
            }
            if let Some(t) = f["data"]["turnId"]
                .as_str()
                .or_else(|| f["turnId"].as_str())
                .filter(|s| !s.trim().is_empty())
            {
                id.turn_ids.insert(t.to_string());
                id.primary_turn_id = Some(t.to_string());
            }
            if let Some(si) = f["data"]["stepId"]
                .as_str()
                .or_else(|| f["stepId"].as_str())
                .filter(|s| !s.trim().is_empty())
            {
                id.step_ids.insert(si.to_string());
                id.primary_step_id = Some(si.to_string());
            }
            if let Some(cm) = f["clientMessageId"]
                .as_str()
                .or_else(|| f["data"]["clientMessageId"].as_str())
                .or_else(|| f["data"]["payload"]["clientMessageId"].as_str())
                .or_else(|| f["data"]["payload"]["client_message_id"].as_str())
                .filter(|s| !s.trim().is_empty())
            {
                id.client_message_ids.insert(cm.to_string());
                id.primary_client_message_id = Some(cm.to_string());
            }
            if let Some(st) = f["step"].as_u64() {
                id.steps.insert(st);
                id.max_step = Some(id.max_step.map_or(st, |cur| cur.max(st)));
            }
        }
        id
    }

    pub fn has_positive_identity(&self) -> bool {
        self.primary_turn_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
    }
}

pub struct LiveWal {
    dir: PathBuf,
    state: Arc<Mutex<WalState>>,
    #[cfg(test)]
    skip_unlink_after_tombstone: AtomicBool,
    #[cfg(test)]
    inject_write_error: Mutex<Option<WalWriteError>>,
    #[cfg(test)]
    inject_partial_write_error: AtomicBool,
    #[cfg(test)]
    inject_rollback_failure: AtomicBool,
}

impl LiveWal {
    pub fn open(home: &Path) -> Self {
        let dir = home.join("lens-bridge").join("live-wal");
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        let _ = builder.recursive(true).create(&dir);

        let mut state = WalState::default();
        Self::load_tombstones(&dir, &mut state.tombstones);
        Self::scan_existing_wals(&dir, &mut state);

        Self {
            dir,
            state: Arc::new(Mutex::new(state)),
            #[cfg(test)]
            skip_unlink_after_tombstone: AtomicBool::new(false),
            #[cfg(test)]
            inject_write_error: Mutex::new(None),
            #[cfg(test)]
            inject_partial_write_error: AtomicBool::new(false),
            #[cfg(test)]
            inject_rollback_failure: AtomicBool::new(false),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Deterministic filename-safe key for one open turn `(session_id, helper_id, turn_id)`.
    /// Includes `helper_id` so helper streams never collide with the main chat.
    pub fn turn_key(session_id: &str, helper_id: Option<&str>, turn_id: &str) -> String {
        let mut h = Sha256::new();
        h.update(session_id.as_bytes());
        h.update(b"\0");
        h.update(helper_id.unwrap_or("").as_bytes());
        h.update(b"\0");
        h.update(turn_id.as_bytes());
        let hex = format!("{:x}", h.finalize());
        hex[..24].to_string()
    }

    fn path_for_key(&self, key: &str) -> PathBuf {
        self.path_for_segment(key, 0)
    }

    fn path_for_segment(&self, key: &str, segment: u32) -> PathBuf {
        path_for_segment_in_dir(&self.dir, key, segment)
    }

    pub fn startup_diagnostics(&self) -> Vec<WalDiagnostic> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_diagnostics(&self.dir)
    }

    pub fn diagnostics_for_session(&self, session_id: &str) -> Vec<WalDiagnostic> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_diagnostics(&self.dir)
            .into_iter()
            .filter(|d| {
                d.session_id.is_none() || d.session_id.as_deref() == Some(session_id)
            })
            .collect()
    }

    /// Retry reading any WAL directory or segment files that could not be read at startup.
    ///
    /// - If the WAL directory itself was unreadable, retries scanning it and surfaces
    ///   `dir_read_error` until access recovers.
    /// - If a file is still unreadable, it stays preserved untouched on disk and remains reported
    ///   in `startup_diagnostics()` / `diagnostics_for_session()`.
    /// - If a file becomes readable, its valid frames are merged back into the turn index in
    ///   segment order (with stale pre-recovery resume offsets invalidated when a prefix segment
    ///   recovers ahead of newer segments) and its error diagnostic clears.
    /// - If a file was deleted externally (`NotFound`), its stale error entry is removed cleanly.
    pub fn retry_unreadable_wals(&self) -> usize {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut recovered_count: usize = 0;
        if st.pending_dir_error.is_some() {
            let before_keys = st.by_key.len();
            Self::load_tombstones(&self.dir, &mut st.tombstones);
            Self::scan_existing_wals(&self.dir, &mut st);
            if st.pending_dir_error.is_none() {
                recovered_count = recovered_count.saturating_add(
                    st.by_key.len().saturating_sub(before_keys).max(1),
                );
            }
        }
        if st.pending_unreadable.is_empty() {
            return recovered_count;
        }
        let mut candidates: Vec<PendingUnreadableSegment> =
            st.pending_unreadable.values().cloned().collect();
        candidates
            .sort_by(|a, b| a.wal_key.cmp(&b.wal_key).then_with(|| a.segment.cmp(&b.segment)));
        for rec in candidates {
            if st.tombstones.contains(&rec.wal_key) {
                st.pending_unreadable.remove(&rec.path);
                st.preserved_unreadable_paths.remove(&rec.path);
                let _ = fs::remove_file(&rec.path);
                continue;
            }
            let mut f = match File::open(&rec.path) {
                Ok(file) => file,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    st.pending_unreadable.remove(&rec.path);
                    st.preserved_unreadable_paths.remove(&rec.path);
                    continue;
                }
                Err(err) => {
                    if let Some(slot) = st.pending_unreadable.get_mut(&rec.path) {
                        slot.last_error = err.to_string();
                    }
                    continue;
                }
            };
            let raw_len = match f.metadata().map(|m| m.len()) {
                Ok(len) => len,
                Err(err) => {
                    if let Some(slot) = st.pending_unreadable.get_mut(&rec.path) {
                        slot.last_error = err.to_string();
                    }
                    continue;
                }
            };
            let read_res = match scan_metadata_from_file(&mut f, 0, raw_len) {
                Ok(res) => res,
                Err(err) => {
                    if let Some(slot) = st.pending_unreadable.get_mut(&rec.path) {
                        slot.last_error = err.to_string();
                    }
                    continue;
                }
            };

            // File is now readable: clear pending unreadable state.
            st.pending_unreadable.remove(&rec.path);
            st.preserved_unreadable_paths.remove(&rec.path);

            let id = read_res.identity;
            let recovered_sid = (!id.session_id.is_empty()).then(|| id.session_id.clone());
            if let Some(ref tid) = id.primary_turn_id
                && !id.session_id.is_empty()
            {
                let canonical_key = Self::turn_key(&id.session_id, id.helper_id.as_deref(), tid);
                if st.tombstones.contains(&canonical_key) {
                    let _ = fs::remove_file(&rec.path);
                    continue;
                }
            }

            if read_res.corrupted_lines > 0 {
                st.startup_errors.push(WalDiagnostic {
                    wal_key: rec.wal_key.clone(),
                    session_id: recovered_sid.clone(),
                    path: rec.path.display().to_string(),
                    reason: "corrupted_lines".into(),
                    message: format!(
                        "skipped {} malformed line(s) in recovered WAL file",
                        read_res.corrupted_lines
                    ),
                    corrupted_lines: read_res.corrupted_lines,
                });
            }

            if read_res.next_offset == 0 || !read_res.saw_valid_frame {
                continue;
            }

            let recovered_identities = read_res.seen_identities;

            if let Some(entry) = st.by_key.get_mut(&rec.wal_key) {
                let inserted_before_existing = entry
                    .segments
                    .iter()
                    .any(|existing| rec.segment < existing.segment);
                if let Some(existing) = entry
                    .segments
                    .iter_mut()
                    .find(|seg| seg.segment == rec.segment)
                {
                    existing.byte_len = read_res.next_offset;
                } else {
                    entry.segments.push(WalSegmentMeta {
                        segment: rec.segment,
                        logical_start: 0,
                        byte_len: read_res.next_offset,
                    });
                    entry.segments.sort_by_key(|seg| seg.segment);
                }
                let mut cursor: u64 = 0;
                for seg in &mut entry.segments {
                    seg.logical_start = cursor;
                    cursor = cursor.saturating_add(seg.byte_len);
                }
                entry.meta.byte_len = cursor;
                if inserted_before_existing {
                    entry.min_safe_resume_offset = cursor;
                }
                if entry.meta.session_id.is_empty() && !id.session_id.is_empty() {
                    entry.meta.session_id = id.session_id.clone();
                }
                if entry.meta.helper_id.is_none() {
                    entry.meta.helper_id = id.helper_id.clone();
                }
                if entry.meta.agent_id.is_none() {
                    entry.meta.agent_id = id.agent_id.clone();
                }
                if entry.meta.turn_id.is_none() {
                    entry.meta.turn_id = id.primary_turn_id.clone();
                }
                if entry.meta.boot_id.is_none() {
                    entry.meta.boot_id = id.boot_id.clone();
                }
                entry.seen_identities.extend_from(&recovered_identities);
                let meta_tid = entry.meta.turn_id.clone();
                let meta_sid = entry.meta.session_id.clone();
                let meta_hid = entry.meta.helper_id.clone().unwrap_or_default();
                if let Some(tid) = meta_tid
                    && !meta_sid.is_empty()
                {
                    st.by_turn
                        .insert((meta_sid, meta_hid, tid), rec.wal_key.clone());
                }
            } else {
                let meta = WalEntryMeta {
                    wal_key: rec.wal_key.clone(),
                    session_id: id.session_id.clone(),
                    helper_id: id.helper_id.clone(),
                    agent_id: id.agent_id.clone(),
                    turn_id: id.primary_turn_id.clone(),
                    boot_id: id.boot_id.clone(),
                    byte_len: read_res.next_offset,
                };
                if let Some(ref tid) = meta.turn_id
                    && !meta.session_id.is_empty()
                {
                    st.by_turn.insert(
                        (
                            meta.session_id.clone(),
                            meta.helper_id.clone().unwrap_or_default(),
                            tid.clone(),
                        ),
                        rec.wal_key.clone(),
                    );
                }
                st.by_key.insert(
                    rec.wal_key.clone(),
                    WalEntry {
                        meta,
                        segments: vec![WalSegmentMeta {
                            segment: rec.segment,
                            logical_start: 0,
                            byte_len: read_res.next_offset,
                        }],
                        seen_identities: recovered_identities,
                        min_safe_resume_offset: 0,
                    },
                );
            }
            if read_res.trailing_incomplete {
                let next_seg = st
                    .by_key
                    .get(&rec.wal_key)
                    .and_then(|e| e.segments.iter().map(|s| s.segment).max())
                    .unwrap_or(rec.segment)
                    .saturating_add(1);
                st.next_write_segment
                    .entry(rec.wal_key.clone())
                    .and_modify(|cur| *cur = (*cur).max(next_seg))
                    .or_insert(next_seg);
            }
            recovered_count = recovered_count.saturating_add(1);
        }
        recovered_count
    }

    fn tombstone_log_path(&self) -> PathBuf {
        self.dir.join(TOMBSTONE_LOG_FILE)
    }

    fn load_tombstones(dir: &Path, tombstones: &mut TombstoneStore) {
        let path = dir.join(TOMBSTONE_LOG_FILE);
        let Ok(raw) = fs::read(&path) else {
            return;
        };
        for chunk in raw.split_inclusive(|&b| b == b'\n') {
            if !chunk.ends_with(b"\n") {
                // Torn last line after crash: discard cleanly.
                break;
            }
            let trimmed = &chunk[..chunk.len() - 1];
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_slice::<Value>(trimmed) else {
                break;
            };
            let Some(wal_key) = val["walKey"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(session_id) = val["sessionId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let helper_id = val["helperId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let turn_id = val["turnId"]
                .as_str()
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            tombstones.insert(TombstoneRecord {
                wal_key: wal_key.to_string(),
                session_id: session_id.to_string(),
                helper_id,
                turn_id,
            });
        }
    }

    fn scan_existing_wals(dir: &Path, state: &mut WalState) {
        Self::scan_existing_wals_with_reader(dir, state, scan_metadata_from_file);
    }

    fn scan_existing_wals_with_reader<F>(dir: &Path, state: &mut WalState, mut read_fn: F)
    where
        F: FnMut(&mut File, u64, u64) -> std::io::Result<WalMetadataScan>,
    {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => {
                state.pending_dir_error = None;
                entries
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                state.pending_dir_error = None;
                return;
            }
            Err(err) => {
                eprintln!(
                    "lens-bridge: WAL startup directory read error on {}: {err}",
                    dir.display()
                );
                state.pending_dir_error = Some(err.to_string());
                return;
            }
        };
        let mut by_key_files: HashMap<String, Vec<(u32, PathBuf)>> = HashMap::new();
        for entry_res in entries {
            match entry_res {
                Ok(entry) => {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if let Some((key, seg)) = parse_wal_filename(&name) {
                        by_key_files.entry(key).or_default().push((seg, entry.path()));
                    }
                }
                Err(err) => {
                    eprintln!(
                        "lens-bridge: WAL directory entry read error in {}: {err}",
                        dir.display()
                    );
                    state.startup_errors.push(WalDiagnostic {
                        wal_key: "_dir".into(),
                        session_id: None,
                        path: dir.display().to_string(),
                        reason: "dir_entry_error".into(),
                        message: err.to_string(),
                        corrupted_lines: 0,
                    });
                }
            }
        }
        let mut keys: Vec<String> = by_key_files.keys().cloned().collect();
        keys.sort();

        for key in keys {
            let Some(mut seg_files) = by_key_files.remove(&key) else {
                continue;
            };
            if state.by_key.contains_key(&key) {
                continue;
            }
            seg_files.sort_by_key(|(seg, _)| *seg);

            if state.tombstones.contains(&key) {
                // Crash occurred after tombstone persistence and before WAL unlink: finish cleanup.
                for (_, path) in &seg_files {
                    let _ = fs::remove_file(path);
                }
                continue;
            }

            let max_seg = seg_files.iter().map(|(seg, _)| *seg).max().unwrap_or(0);
            let mut saw_valid_frame = false;
            let mut merged_identity = WalTurnIdentity::default();
            let mut merged_seen = SeenIdentities::default();
            let mut segments: Vec<WalSegmentMeta> = Vec::new();
            let mut key_corrupted_errors: Vec<WalDiagnostic> = Vec::new();
            let mut logical_cursor: u64 = 0;
            let mut must_roll_new_segment = false;

            for (seg, path) in &seg_files {
                let mut f = match File::open(path) {
                    Ok(file) => file,
                    Err(err) => {
                        eprintln!(
                            "lens-bridge: WAL startup read error opening {}: {err}",
                            path.display()
                        );
                        state.pending_unreadable.insert(
                            path.clone(),
                            PendingUnreadableSegment {
                                wal_key: key.clone(),
                                segment: *seg,
                                path: path.clone(),
                                last_error: err.to_string(),
                            },
                        );
                        state.preserved_unreadable_paths.insert(path.clone());
                        must_roll_new_segment = true;
                        continue;
                    }
                };
                let raw_len = match f.metadata().map(|m| m.len()) {
                    Ok(len) => len,
                    Err(err) => {
                        eprintln!(
                            "lens-bridge: WAL startup stat error on {}: {err}",
                            path.display()
                        );
                        state.pending_unreadable.insert(
                            path.clone(),
                            PendingUnreadableSegment {
                                wal_key: key.clone(),
                                segment: *seg,
                                path: path.clone(),
                                last_error: err.to_string(),
                            },
                        );
                        state.preserved_unreadable_paths.insert(path.clone());
                        must_roll_new_segment = true;
                        continue;
                    }
                };

                // NEVER truncate or empty an existing WAL file on startup.
                match read_fn(&mut f, 0, raw_len) {
                    Ok(read_res) => {
                        if read_res.corrupted_lines > 0 {
                            eprintln!(
                                "lens-bridge: skipped {} malformed line(s) in WAL {} while keeping valid lines",
                                read_res.corrupted_lines,
                                path.display()
                            );
                            key_corrupted_errors.push(WalDiagnostic {
                                wal_key: key.clone(),
                                session_id: None,
                                path: path.display().to_string(),
                                reason: "corrupted_lines".into(),
                                message: format!(
                                    "skipped {} malformed line(s) in WAL file",
                                    read_res.corrupted_lines
                                ),
                                corrupted_lines: read_res.corrupted_lines,
                            });
                        }
                        if read_res.trailing_incomplete {
                            // Keep the original file untouched and direct future appends to a new segment.
                            must_roll_new_segment = true;
                        }
                        if read_res.next_offset > 0 {
                            segments.push(WalSegmentMeta {
                                segment: *seg,
                                logical_start: logical_cursor,
                                byte_len: read_res.next_offset,
                            });
                            logical_cursor = logical_cursor.saturating_add(read_res.next_offset);
                            if read_res.saw_valid_frame {
                                saw_valid_frame = true;
                            }
                            merge_turn_identity(&mut merged_identity, &read_res.identity);
                            merged_seen.extend_from(&read_res.seen_identities);
                        }
                    }
                    Err(err) => {
                        eprintln!(
                            "lens-bridge: WAL startup read error on {} (preserving original file untouched): {err}",
                            path.display()
                        );
                        state.pending_unreadable.insert(
                            path.clone(),
                            PendingUnreadableSegment {
                                wal_key: key.clone(),
                                segment: *seg,
                                path: path.clone(),
                                last_error: err.to_string(),
                            },
                        );
                        state.preserved_unreadable_paths.insert(path.clone());
                        must_roll_new_segment = true;
                    }
                }
            }

            if must_roll_new_segment {
                state
                    .next_write_segment
                    .insert(key.clone(), max_seg.saturating_add(1));
            }

            if !saw_valid_frame {
                state.startup_errors.extend(key_corrupted_errors);
                continue;
            }
            let id = merged_identity;
            let parsed_sid = (!id.session_id.is_empty()).then(|| id.session_id.clone());
            for diag in &mut key_corrupted_errors {
                diag.session_id = parsed_sid.clone();
            }
            state.startup_errors.extend(key_corrupted_errors);
            if let Some(ref tid) = id.primary_turn_id
                && !id.session_id.is_empty()
            {
                let canonical_key = Self::turn_key(&id.session_id, id.helper_id.as_deref(), tid);
                if state.tombstones.contains(&canonical_key) {
                    for (_, path) in &seg_files {
                        if !state.preserved_unreadable_paths.contains(path) {
                            let _ = fs::remove_file(path);
                        }
                    }
                    state.next_write_segment.remove(&key);
                    continue;
                }
            }
            let meta = WalEntryMeta {
                wal_key: key.clone(),
                session_id: id.session_id.clone(),
                helper_id: id.helper_id.clone(),
                agent_id: id.agent_id.clone(),
                turn_id: id.primary_turn_id.clone(),
                boot_id: id.boot_id.clone(),
                byte_len: logical_cursor,
            };
            if let Some(ref tid) = meta.turn_id
                && !meta.session_id.is_empty()
            {
                state.by_turn.insert(
                    (
                        meta.session_id.clone(),
                        meta.helper_id.clone().unwrap_or_default(),
                        tid.clone(),
                    ),
                    key.clone(),
                );
            }
            state.by_key.insert(
                key,
                WalEntry {
                    meta,
                    segments,
                    seen_identities: merged_seen,
                    min_safe_resume_offset: 0,
                },
            );
        }
    }

    pub fn is_recorded(&self, session_id: &str, helper_id: Option<&str>, turn_id: &str) -> bool {
        let key = Self::turn_key(session_id, helper_id, turn_id);
        self.is_key_recorded(&key)
    }

    pub fn is_key_recorded(&self, wal_key: &str) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tombstones
            .contains(wal_key)
    }

    pub fn open_entries_snapshot(&self) -> Vec<WalEntryMeta> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries: Vec<WalEntryMeta> = st.by_key.values().map(|e| e.meta.clone()).collect();
        entries.sort_by(|a, b| a.wal_key.cmp(&b.wal_key));
        entries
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

    pub fn open_foreground_sessions(&self) -> HashSet<String> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.by_key
            .values()
            .filter(|e| e.meta.helper_id.is_none() && !e.meta.session_id.is_empty())
            .map(|e| e.meta.session_id.clone())
            .collect()
    }

    /// Remove every open WAL entry and on-disk `.wal` / `.seg-*.wal` file whose
    /// `wal_key` is not in `keep_keys` (unless its session is protected by a
    /// truncated `openTurns` snapshot).
    ///
    /// Retires stale `pending_unreadable` / `preserved_unreadable_paths` retries
    /// so a later `live.subscribe` cannot revive turns dropped by an authoritative
    /// snapshot, and returns `(removed_count, unlink_errors)` so unlink failures
    /// are surfaced explicitly.
    pub fn prune_except(
        &self,
        keep_keys: &HashSet<String>,
        preserve_sessions: &HashSet<String>,
        preserve_all: bool,
    ) -> (usize, Vec<(PathBuf, String)>) {
        if preserve_all {
            return (0, Vec::new());
        }
        let preserve_unidentified = !preserve_sessions.is_empty();
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let stale_keys: Vec<String> = st
            .by_key
            .iter()
            .filter(|(k, e)| !keep_keys.contains(*k) && !preserve_sessions.contains(&e.meta.session_id))
            .map(|(k, _)| k.clone())
            .collect();
        // Start from ALL `keep_keys` even when absent from `st.by_key` (e.g. an unreadable
        // startup WAL whose turn IS listed as open in Nexus's `openTurns`).
        let mut kept_keys: HashSet<String> = keep_keys.clone();
        for (k, e) in &st.by_key {
            if preserve_sessions.contains(&e.meta.session_id) {
                kept_keys.insert(k.clone());
            }
        }

        let mut paths_to_remove: HashSet<PathBuf> = HashSet::new();
        for key in &stale_keys {
            if let Some(entry) = st.by_key.remove(key) {
                if let Some(ref tid) = entry.meta.turn_id {
                    st.by_turn.remove(&(
                        entry.meta.session_id.clone(),
                        entry.meta.helper_id.clone().unwrap_or_default(),
                        tid.clone(),
                    ));
                }
                for seg in &entry.segments {
                    paths_to_remove.insert(self.path_for_segment(key, seg.segment));
                }
            }
            st.next_write_segment.remove(key);
            paths_to_remove.insert(self.path_for_key(key));
        }

        // Retire stale unreadable retry entries unless protected by keep_keys/preserve_sessions.
        // During a truncated `openTurns` snapshot (`preserve_unidentified == true`), keep any
        // unreadable path whose session could not be identified until a complete snapshot arrives.
        let retired_unreadable: Vec<PathBuf> = st
            .pending_unreadable
            .iter()
            .filter(|(_, rec)| {
                if kept_keys.contains(&rec.wal_key) {
                    return false;
                }
                if preserve_unidentified && !st.by_key.contains_key(&rec.wal_key) {
                    return false;
                }
                true
            })
            .map(|(p, _)| p.clone())
            .collect();
        let preserved_unreadable_keys: HashSet<String> = st
            .pending_unreadable
            .values()
            .filter(|rec| kept_keys.contains(&rec.wal_key) || (preserve_unidentified && !st.by_key.contains_key(&rec.wal_key)))
            .map(|rec| rec.wal_key.clone())
            .collect();
        for p in retired_unreadable {
            st.pending_unreadable.remove(&p);
            st.preserved_unreadable_paths.remove(&p);
            paths_to_remove.insert(p);
        }

        // Also sweep any orphaned `.wal` / `.seg-*.wal` files on disk not indexed
        // (e.g. empty/corrupt/old-boot files skipped at startup).
        if let Ok(entries) = fs::read_dir(&self.dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if let Some((key, _)) = parse_wal_filename(&name)
                    && !kept_keys.contains(&key)
                    && !preserved_unreadable_keys.contains(&key)
                    && !(preserve_unidentified && !st.by_key.contains_key(&key))
                {
                    paths_to_remove.insert(entry.path());
                }
            }
        }

        st.startup_errors.retain(|d| {
            kept_keys.contains(&d.wal_key)
                || preserved_unreadable_keys.contains(&d.wal_key)
                || d.wal_key == "_dir"
        });
        st.next_write_segment
            .retain(|k, _| kept_keys.contains(k) || preserved_unreadable_keys.contains(k));

        let mut removed = stale_keys.len();
        let mut unlink_errors: Vec<(PathBuf, String)> = Vec::new();
        for path in paths_to_remove {
            if st.active_deferred_replays > 0 {
                st.deferred_unlinks.push(path);
                continue;
            }
            match fs::remove_file(&path) {
                Ok(()) => {
                    if stale_keys.is_empty() {
                        removed += 1;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    let msg = err.to_string();
                    eprintln!(
                        "lens-bridge: failed to remove stale WAL {}: {msg}",
                        path.display()
                    );
                    unlink_errors.push((path, msg));
                }
            }
        }
        (removed, unlink_errors)
    }

    #[cfg(test)]
    pub fn set_skip_unlink_after_tombstone_for_test(&self, skip: bool) {
        self.skip_unlink_after_tombstone
            .store(skip, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub fn set_inject_write_error_for_test(&self, err: Option<WalWriteError>) {
        *self
            .inject_write_error
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = err;
    }

    #[cfg(test)]
    pub fn set_inject_partial_write_error_for_test(&self, enabled: bool) {
        self.inject_partial_write_error
            .store(enabled, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub fn set_inject_rollback_failure_for_test(&self, enabled: bool) {
        self.inject_rollback_failure
            .store(enabled, Ordering::SeqCst);
    }

    /// Append one JSON frame line to the open turn's WAL file (no per-piece fsync).
    /// Keyed strictly by `(session_id, helper_id, turn_id)`.
    pub fn append_turn_frame(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        agent_id: Option<&str>,
        turn_id: &str,
        boot_id: Option<&str>,
        frame: &Value,
    ) -> std::result::Result<AppendOutcome, WalWriteError> {
        let wal_key = Self::turn_key(session_id, helper_id, turn_id);
        let fid = frame_identity(frame);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.tombstones.contains(&wal_key) {
            return Err(WalWriteError::AlreadyCompleted);
        }
        if let Some(ref id) = fid
            && st
                .by_key
                .get(&wal_key)
                .is_some_and(|entry| entry.seen_identities.contains(id))
        {
            return Ok(AppendOutcome::Duplicate);
        }

        #[cfg(test)]
        if let Some(err) = self
            .inject_write_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Err(err);
        }

        let mut line = serde_json::to_vec(frame).map_err(|e| WalWriteError::Io(e.to_string()))?;
        line.push(b'\n');

        let write_segment = st
            .next_write_segment
            .get(&wal_key)
            .copied()
            .or_else(|| {
                st.by_key
                    .get(&wal_key)
                    .and_then(|entry| entry.segments.last().map(|s| s.segment))
            })
            .unwrap_or(0);
        let path = self.path_for_segment(&wal_key, write_segment);
        #[cfg(test)]
        let partial_fault = self
            .inject_partial_write_error
            .swap(false, Ordering::SeqCst);
        #[cfg(not(test))]
        let partial_fault = false;

        let mut rollback_failed = false;
        let write_result = (|| -> std::io::Result<u64> {
            if !self.dir.exists() {
                fs::create_dir_all(&self.dir)?;
            }
            let existed = path.exists();
            let mut f = OpenOptions::new().create(true).append(true).open(&path)?;
            let prev_len = f.metadata()?.len();
            let io_res: std::io::Result<()> = if partial_fault {
                let prefix_len = line.len().saturating_sub(1).min(12);
                let _ = f.write_all(&line[..prefix_len]);
                let _ = f.flush();
                Err(std::io::Error::from_raw_os_error(28))
            } else {
                f.write_all(&line).and_then(|()| f.flush())
            };
            if let Err(err) = io_res {
                // Drop the append-only handle first: on Windows `.append(true)` grants only
                // FILE_APPEND_DATA (not FILE_WRITE_DATA), so `set_len` fails with ACCESS_DENIED.
                // Re-open with `.write(true)` to truncate; if rollback still fails, roll to a new
                // segment so subsequent appends never concatenate onto a torn JSON prefix.
                drop(f);
                #[cfg(test)]
                let force_rollback_fail = self.inject_rollback_failure.swap(false, Ordering::SeqCst);
                #[cfg(not(test))]
                let force_rollback_fail = false;
                if force_rollback_fail || !rollback_partial_wal_write(&path, prev_len, existed) {
                    rollback_failed = true;
                }
                return Err(err);
            }
            Ok(f.metadata()?.len())
        })();

        let seg_disk_len = write_result.map_err(|err| {
            if rollback_failed {
                let next_seg = write_segment.saturating_add(1);
                st.next_write_segment
                    .entry(wal_key.clone())
                    .and_modify(|cur| *cur = (*cur).max(next_seg))
                    .or_insert(next_seg);
            }
            classify_io_error(&err)
        })?;
        st.next_write_segment.remove(&wal_key);

        let entry = st.by_key.entry(wal_key.clone()).or_insert_with(|| WalEntry {
            meta: WalEntryMeta {
                wal_key: wal_key.clone(),
                session_id: session_id.to_string(),
                helper_id: helper_id.map(str::to_string),
                agent_id: agent_id.map(str::to_string),
                turn_id: Some(turn_id.to_string()),
                boot_id: boot_id.map(str::to_string),
                byte_len: 0,
            },
            segments: Vec::new(),
            seen_identities: SeenIdentities::default(),
            min_safe_resume_offset: 0,
        });
        if let Some(last) = entry
            .segments
            .last_mut()
            .filter(|seg| seg.segment == write_segment)
        {
            last.byte_len = seg_disk_len;
        } else {
            let logical_start = entry.meta.byte_len;
            entry.segments.push(WalSegmentMeta {
                segment: write_segment,
                logical_start,
                byte_len: seg_disk_len,
            });
        }
        let offset = entry
            .segments
            .last()
            .map(|s| s.logical_start.saturating_add(s.byte_len))
            .unwrap_or(seg_disk_len);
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
        st.by_turn.insert(
            (
                session_id.to_string(),
                helper_id.unwrap_or("").to_string(),
                turn_id.to_string(),
            ),
            wal_key.clone(),
        );
        Ok(AppendOutcome::Appended { wal_key, offset })
    }

    /// Convenience append helper kept for unit tests.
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

    /// Persist a durable completion tombstone on disk (`sync_data`) FIRST, remove the turn
    /// from the O(1) open index, and ONLY THEN unlink the `.wal` file.
    ///
    /// If persisting the tombstone fails (e.g. disk full), fails closed: leaves the WAL intact
    /// and returns `Err(WalWriteError)` so the caller can surface `live.wal_error`.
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

    /// Atomically persist completion tombstones for a batch of completed turns in a single
    /// `temp + sync_data + rename + dir sync` write BEFORE unlinking their `.wal` files.
    /// Returns a `Vec<bool>` aligned with `items` where `true` means an open WAL existed and
    /// was closed/unlinked. Fails closed (zero unlinks) if tombstone persistence fails.
    pub fn complete_and_unlink_batch(
        &self,
        items: &[(String, Option<String>, String)],
    ) -> std::result::Result<Vec<bool>, WalWriteError> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut new_recs: Vec<TombstoneRecord> = Vec::new();
        let mut new_keys_seen: HashSet<String> = HashSet::new();

        for (session_id, helper_id, turn_id) in items {
            let wal_key = Self::turn_key(session_id, helper_id.as_deref(), turn_id);
            if !st.tombstones.contains(&wal_key) && new_keys_seen.insert(wal_key.clone()) {
                new_recs.push(TombstoneRecord {
                    wal_key,
                    session_id: session_id.clone(),
                    helper_id: helper_id.clone(),
                    turn_id: turn_id.clone(),
                });
            }
        }

        if !new_recs.is_empty() {
            #[cfg(test)]
            if let Some(err) = self
                .inject_write_error
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                return Err(err);
            }

            let mut next_store = TombstoneStore::default();
            for existing in st.tombstones.all_records().into_iter().cloned() {
                next_store.insert(existing);
            }
            for rec in new_recs {
                next_store.insert(rec);
            }
            self.write_tombstones_atomic(&next_store)?;
            st.tombstones = next_store;
        }

        let mut had_open_flags = Vec::with_capacity(items.len());
        for (session_id, helper_id, turn_id) in items {
            let wal_key = Self::turn_key(session_id, helper_id.as_deref(), turn_id);
            let removed_entry = st.by_key.remove(&wal_key);
            let had_open = removed_entry.is_some();
            st.by_turn.remove(&(
                session_id.clone(),
                helper_id.clone().unwrap_or_default(),
                turn_id.clone(),
            ));
            st.next_write_segment.remove(&wal_key);
            had_open_flags.push(had_open);

            #[cfg(test)]
            if self.skip_unlink_after_tombstone.load(Ordering::SeqCst) {
                continue;
            }
            let mut paths_to_remove: Vec<PathBuf> = Vec::new();
            if let Some(entry) = removed_entry {
                for seg in &entry.segments {
                    paths_to_remove.push(self.path_for_segment(&wal_key, seg.segment));
                }
            }
            let primary_path = self.path_for_key(&wal_key);
            if !paths_to_remove.contains(&primary_path) {
                paths_to_remove.push(primary_path);
            }
            for path in paths_to_remove {
                if !st.preserved_unreadable_paths.contains(&path) {
                    if st.active_deferred_replays > 0 {
                        st.deferred_unlinks.push(path);
                    } else {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }

        Ok(had_open_flags)
    }

    pub fn cut_off(&self, session_id: &str, helper_id: Option<&str>, turn_id: &str) {
        let _ = self.complete_and_unlink(session_id, helper_id, turn_id);
    }

    fn write_tombstones_atomic(
        &self,
        tombstones: &TombstoneStore,
    ) -> std::result::Result<(), WalWriteError> {
        let tmp_path = self.dir.join(format!("{TOMBSTONE_LOG_FILE}.tmp"));
        let final_path = self.tombstone_log_path();
        let res = (|| -> std::io::Result<()> {
            if !self.dir.exists() {
                fs::create_dir_all(&self.dir)?;
            }
            let mut opts = OpenOptions::new();
            opts.create(true).write(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&tmp_path)?;
            for rec in tombstones.all_records() {
                let line = json!({
                    "walKey": rec.wal_key,
                    "sessionId": rec.session_id,
                    "helperId": rec.helper_id,
                    "turnId": rec.turn_id,
                });
                let mut bytes = serde_json::to_vec(&line)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
                bytes.push(b'\n');
                f.write_all(&bytes)?;
            }
            f.flush()?;
            f.sync_data()?;
            drop(f);
            fs::rename(&tmp_path, &final_path)?;
            #[cfg(unix)]
            if let Ok(dir_file) = File::open(&self.dir) {
                let _ = dir_file.sync_all();
            }
            Ok(())
        })();
        if res.is_err() {
            let _ = fs::remove_file(&tmp_path);
        }
        res.map_err(|err| classify_io_error(&err))
    }

    /// Pin open file descriptors and exact `[validated_requested_offset, pinned_len)` byte ranges
    /// for all open WAL files using the in-memory O(1) index (ZERO file reads under lock).
    ///
    /// - Finished (tombstoned) and already-consumed (`start_offset >= pinned_len`) WALs open ZERO
    ///   file descriptors.
    /// - Simultaneous pinned file descriptors are capped at `MAX_PINNED_FDS`; additional open
    ///   unconsumed WALs use deferred one-at-a-time opens during `read_pinned_files` so
    ///   accumulating unconfirmed child WALs never hit the FD limit or hide later turns.
    /// - Failed opens are recorded explicitly in `PinnedWalFile.open_errors` (never silently
    ///   dropped).
    pub fn pin_open_files(&self, from_offsets: &HashMap<String, u64>) -> Vec<PinnedWalFile> {
        self.pin_open_files_filtered(from_offsets, None)
    }

    /// Pin only open WAL turns belonging to `session_id`, always starting from byte `0`.
    /// Opens ZERO file descriptors for any other session.
    pub fn pin_open_files_for_session(&self, session_id: &str) -> Vec<PinnedWalFile> {
        self.pin_open_files_filtered(&HashMap::new(), Some(session_id))
    }

    fn pin_open_files_filtered(
        &self,
        from_offsets: &HashMap<String, u64>,
        session_filter: Option<&str>,
    ) -> Vec<PinnedWalFile> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut keys: Vec<String> = st.by_key.keys().cloned().collect();
        keys.sort();
        let mut pinned = Vec::with_capacity(keys.len());
        let mut opened_fds: usize = 0;
        let mut has_deferred = false;

        for key in &keys {
            if st.tombstones.contains(key) {
                continue;
            }
            let Some(entry) = st.by_key.get(key) else {
                continue;
            };
            if let Some(target_sid) = session_filter
                && entry.meta.session_id != target_sid
            {
                continue;
            }
            let pinned_len = entry.meta.byte_len;
            let requested = from_offsets.get(key).copied().unwrap_or(0);
            let start_offset = if requested <= pinned_len && requested >= entry.min_safe_resume_offset
            {
                requested
            } else {
                0
            };
            if start_offset == pinned_len && requested == 0 {
                continue;
            }
            let entry_sid = (!entry.meta.session_id.is_empty())
                .then(|| entry.meta.session_id.clone());
            // Already fully consumed: return metadata without opening ANY file descriptor.
            if start_offset >= pinned_len {
                pinned.push(PinnedWalFile {
                    wal_key: key.clone(),
                    session_id: entry_sid,
                    turn_id: entry.meta.turn_id.clone(),
                    helper_id: entry.meta.helper_id.clone(),
                    start_offset,
                    pinned_len,
                    segments: Vec::new(),
                    open_errors: Vec::new(),
                    _deferred_guard: None,
                });
                continue;
            }

            let mut pinned_segments: Vec<PinnedSegment> = Vec::new();
            let mut open_errors: Vec<WalDiagnostic> = Vec::new();
            for seg in &entry.segments {
                let seg_end_logical = seg.logical_start.saturating_add(seg.byte_len);
                if seg_end_logical <= start_offset || seg.logical_start >= pinned_len {
                    continue;
                }
                let local_start = start_offset.saturating_sub(seg.logical_start);
                let local_end = pinned_len
                    .min(seg_end_logical)
                    .saturating_sub(seg.logical_start);
                if local_start >= local_end {
                    continue;
                }
                let path = self.path_for_segment(key, seg.segment);
                if opened_fds < MAX_PINNED_FDS {
                    match open_for_pinned_read(&path) {
                        Ok(file) => {
                            opened_fds += 1;
                            pinned_segments.push(PinnedSegment {
                                path,
                                source: PinnedSegmentSource::Open(file),
                                start: local_start,
                                end: local_end,
                                logical_base: seg.logical_start,
                            });
                        }
                        Err(err) => {
                            eprintln!(
                                "lens-bridge: failed to open WAL {} for replay: {err}",
                                path.display()
                            );
                            open_errors.push(WalDiagnostic {
                                wal_key: key.clone(),
                                session_id: entry_sid.clone(),
                                path: path.display().to_string(),
                                reason: "open_error".into(),
                                message: err.to_string(),
                                corrupted_lines: 0,
                            });
                        }
                    }
                } else {
                    has_deferred = true;
                    pinned_segments.push(PinnedSegment {
                        path,
                        source: PinnedSegmentSource::Deferred(self.path_for_segment(key, seg.segment)),
                        start: local_start,
                        end: local_end,
                        logical_base: seg.logical_start,
                    });
                }
            }

            pinned.push(PinnedWalFile {
                wal_key: key.clone(),
                session_id: entry_sid,
                turn_id: entry.meta.turn_id.clone(),
                helper_id: entry.meta.helper_id.clone(),
                start_offset,
                pinned_len,
                segments: pinned_segments,
                open_errors,
                _deferred_guard: None,
            });
        }
        if has_deferred {
            st.active_deferred_replays = st.active_deferred_replays.saturating_add(1);
            let guard = Arc::new(DeferredReplayGuard {
                state: Arc::clone(&self.state),
            });
            for item in &mut pinned {
                if item
                    .segments
                    .iter()
                    .any(|seg| matches!(seg.source, PinnedSegmentSource::Deferred(_)))
                {
                    item._deferred_guard = Some(Arc::clone(&guard));
                }
            }
        }
        pinned
    }

    /// Number of live file descriptors currently held open inside `pinned`.
    pub fn pinned_fd_count(pinned: &[PinnedWalFile]) -> usize {
        pinned
            .iter()
            .flat_map(|item| item.segments.iter())
            .filter(|seg| matches!(seg.source, PinnedSegmentSource::Open(_)))
            .count()
    }

    /// Read strictly `[start_offset, pinned_len)` from each previously pinned WAL handle/segment,
    /// returning both the replayed turns and any open/read/corruption diagnostics.
    pub fn read_pinned_files_with_errors(
        pinned: Vec<PinnedWalFile>,
    ) -> (Vec<WalReplayTurn>, Vec<WalDiagnostic>) {
        let mut out = Vec::with_capacity(pinned.len());
        let mut errors: Vec<WalDiagnostic> = Vec::new();
        for item in pinned {
            errors.extend(item.open_errors);
            if item.start_offset >= item.pinned_len {
                if item.start_offset > 0 {
                    out.push(WalReplayTurn {
                        wal_key: item.wal_key,
                        turn_id: item.turn_id,
                        helper_id: item.helper_id,
                        frames: Vec::new(),
                        next_offset: item.pinned_len,
                        corrupted_lines: 0,
                    });
                }
                continue;
            }
            let mut frames: Vec<Value> = Vec::new();
            let mut next_offset = item.start_offset;
            let mut corrupted_lines: usize = 0;

            for seg in item.segments {
                let mut file = match seg.source {
                    PinnedSegmentSource::Open(f) => f,
                    PinnedSegmentSource::Deferred(path) => match open_for_pinned_read(&path) {
                        Ok(f) => f,
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                            // Concurrently completed & unlinked after pin; safe to skip.
                            continue;
                        }
                        Err(err) => {
                            eprintln!(
                                "lens-bridge: failed deferred open of WAL {}: {err}",
                                path.display()
                            );
                            errors.push(WalDiagnostic {
                                wal_key: item.wal_key.clone(),
                                session_id: item.session_id.clone(),
                                path: path.display().to_string(),
                                reason: "open_error".into(),
                                message: err.to_string(),
                                corrupted_lines: 0,
                            });
                            continue;
                        }
                    },
                };
                match read_frames_from_file(
                    &mut file,
                    &item.wal_key,
                    seg.start,
                    seg.end,
                    seg.logical_base,
                ) {
                    Ok(read_res) => {
                        if read_res.corrupted_lines > 0 {
                            corrupted_lines =
                                corrupted_lines.saturating_add(read_res.corrupted_lines);
                            errors.push(WalDiagnostic {
                                wal_key: item.wal_key.clone(),
                                session_id: item.session_id.clone(),
                                path: seg.path.display().to_string(),
                                reason: "corrupted_lines".into(),
                                message: format!(
                                    "skipped {} malformed line(s) during WAL replay",
                                    read_res.corrupted_lines
                                ),
                                corrupted_lines: read_res.corrupted_lines,
                            });
                        }
                        next_offset = seg.logical_base.saturating_add(read_res.next_offset);
                        frames.extend(read_res.frames);
                    }
                    Err(err) => {
                        eprintln!(
                            "lens-bridge: WAL read error on {}: {err}",
                            seg.path.display()
                        );
                        errors.push(WalDiagnostic {
                            wal_key: item.wal_key.clone(),
                            session_id: item.session_id.clone(),
                            path: seg.path.display().to_string(),
                            reason: "read_error".into(),
                            message: err.to_string(),
                            corrupted_lines: 0,
                        });
                    }
                }
            }

            if !frames.is_empty() || item.start_offset > 0 {
                out.push(WalReplayTurn {
                    wal_key: item.wal_key,
                    turn_id: item.turn_id,
                    helper_id: item.helper_id,
                    frames,
                    next_offset,
                    corrupted_lines,
                });
            }
        }
        (out, errors)
    }

    /// Read strictly `[start_offset, pinned_len)` from each previously pinned WAL file handle.
    /// Safe to run completely outside `ingest_lock` even while concurrent appends extend the file
    /// past `pinned_len` or a complete receipt unlinks the file path on disk.
    pub fn read_pinned_files(pinned: Vec<PinnedWalFile>) -> Vec<WalReplayTurn> {
        Self::read_pinned_files_with_errors(pinned).0
    }

    /// Read complete JSON frames from `wal_key` starting at `from_offset`.
    pub fn read_turn(&self, wal_key: &str, from_offset: u64) -> (Vec<Value>, u64) {
        let segs_opt = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.by_key
                .get(wal_key)
                .map(|entry| (entry.meta.byte_len, entry.segments.clone()))
        };
        if let Some((total_len, segs)) = segs_opt
            && !segs.is_empty()
        {
            let start = if from_offset <= total_len {
                from_offset
            } else {
                0
            };
            let mut frames = Vec::new();
            let mut next_offset = start;
            for seg in segs {
                let seg_end_logical = seg.logical_start.saturating_add(seg.byte_len);
                if seg_end_logical <= start {
                    continue;
                }
                let local_start = start.saturating_sub(seg.logical_start);
                let path = self.path_for_segment(wal_key, seg.segment);
                let Ok(mut f) = File::open(&path) else {
                    continue;
                };
                let disk_len = f.metadata().map(|m| m.len()).unwrap_or(seg.byte_len);
                let local_end = seg.byte_len.min(disk_len);
                if let Ok(res) = read_frames_from_file(
                    &mut f,
                    wal_key,
                    local_start,
                    local_end,
                    seg.logical_start,
                ) {
                    next_offset = seg.logical_start.saturating_add(res.next_offset);
                    frames.extend(res.frames);
                }
            }
            return (frames, next_offset);
        }

        let path = self.path_for_key(wal_key);
        let Ok(mut f) = File::open(&path) else {
            return (Vec::new(), from_offset);
        };
        let Ok(len) = f.metadata().map(|m| m.len()) else {
            return (Vec::new(), from_offset);
        };
        let start = if from_offset <= len { from_offset } else { 0 };
        match read_frames_from_file(&mut f, wal_key, start, len, 0) {
            Ok(res) => (res.frames, res.next_offset),
            Err(_) => (Vec::new(), start),
        }
    }

    /// Read all currently open turn WAL files from their respective byte offsets.
    pub fn read_all_open(&self, from_offsets: &HashMap<String, u64>) -> Vec<WalReplayTurn> {
        let pinned = self.pin_open_files(from_offsets);
        Self::read_pinned_files(pinned)
    }
}

fn rollback_partial_wal_write(path: &Path, prev_len: u64, existed: bool) -> bool {
    if !existed && prev_len == 0 {
        return match fs::remove_file(path) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(_) => false,
        };
    }
    OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|rw| rw.set_len(prev_len))
        .is_ok()
}

fn open_for_pinned_read(path: &Path) -> std::io::Result<File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE
        OpenOptions::new().read(true).share_mode(0x7).open(path)
    }
    #[cfg(not(windows))]
    {
        File::open(path)
    }
}

fn path_for_segment_in_dir(dir: &Path, key: &str, segment: u32) -> PathBuf {
    if segment == 0 {
        dir.join(format!("{key}.wal"))
    } else {
        dir.join(format!("{key}.seg-{segment}.wal"))
    }
}

fn parse_wal_filename(name: &str) -> Option<(String, u32)> {
    let stem = name.strip_suffix(".wal")?;
    if stem.is_empty() {
        return None;
    }
    if let Some((key, seg_str)) = stem.rsplit_once(".seg-")
        && !key.is_empty()
        && let Ok(seg) = seg_str.parse::<u32>()
        && seg >= 1
    {
        return Some((key.to_string(), seg));
    }
    Some((stem.to_string(), 0))
}

struct WalFileRead {
    frames: Vec<Value>,
    next_offset: u64,
    corrupted_lines: usize,
}

struct WalMetadataScan {
    identity: WalTurnIdentity,
    seen_identities: SeenIdentities,
    saw_valid_frame: bool,
    next_offset: u64,
    corrupted_lines: usize,
    trailing_incomplete: bool,
}

fn merge_turn_identity(dst: &mut WalTurnIdentity, src: &WalTurnIdentity) {
    if src.boot_id.is_some() {
        dst.boot_id = src.boot_id.clone();
    }
    if !src.session_id.is_empty() {
        dst.session_id = src.session_id.clone();
    }
    if src.helper_id.is_some() {
        dst.helper_id = src.helper_id.clone();
    }
    if src.agent_id.is_some() {
        dst.agent_id = src.agent_id.clone();
    }
    if src.primary_turn_id.is_some() {
        dst.primary_turn_id = src.primary_turn_id.clone();
    }
    if src.primary_step_id.is_some() {
        dst.primary_step_id = src.primary_step_id.clone();
    }
    if src.primary_client_message_id.is_some() {
        dst.primary_client_message_id = src.primary_client_message_id.clone();
    }
    if let Some(ms) = src.max_step {
        dst.max_step = Some(dst.max_step.map_or(ms, |cur| cur.max(ms)));
    }
}

fn update_identity_from_frame(id: &mut WalTurnIdentity, f: &Value) {
    if let Some(b) = f["bootId"].as_str().filter(|s| !s.is_empty()) {
        id.boot_id = Some(b.to_string());
    }
    if let Some(s) = f["sessionId"].as_str().filter(|s| !s.is_empty()) {
        id.session_id = s.to_string();
    }
    if let Some(h) = f["helperId"].as_str().filter(|s| !s.trim().is_empty()) {
        id.helper_id = Some(h.to_string());
    }
    if let Some(a) = f["agentId"].as_str().filter(|s| !s.is_empty()) {
        id.agent_id = Some(a.to_string());
    }
    if let Some(t) = f["data"]["turnId"]
        .as_str()
        .or_else(|| f["turnId"].as_str())
        .filter(|s| !s.trim().is_empty())
    {
        id.primary_turn_id = Some(t.to_string());
    }
    if let Some(si) = f["data"]["stepId"]
        .as_str()
        .or_else(|| f["stepId"].as_str())
        .filter(|s| !s.trim().is_empty())
    {
        id.primary_step_id = Some(si.to_string());
    }
    if let Some(cm) = f["clientMessageId"]
        .as_str()
        .or_else(|| f["data"]["clientMessageId"].as_str())
        .or_else(|| f["data"]["payload"]["clientMessageId"].as_str())
        .or_else(|| f["data"]["payload"]["client_message_id"].as_str())
        .filter(|s| !s.trim().is_empty())
    {
        id.primary_client_message_id = Some(cm.to_string());
    }
    if let Some(st) = f["step"].as_u64() {
        id.max_step = Some(id.max_step.map_or(st, |cur| cur.max(st)));
    }
}

/// Stream a WAL segment line-by-line to index metadata and compact dedup ranges
/// without ever buffering the whole file or keeping parsed JSON values in RAM.
fn scan_metadata_from_file(
    f: &mut File,
    start: u64,
    end: u64,
) -> std::io::Result<WalMetadataScan> {
    if start >= end {
        return Ok(WalMetadataScan {
            identity: WalTurnIdentity::default(),
            seen_identities: SeenIdentities::default(),
            saw_valid_frame: false,
            next_offset: start,
            corrupted_lines: 0,
            trailing_incomplete: false,
        });
    }
    f.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::with_capacity(64 * 1024, f.take(end - start));
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut identity = WalTurnIdentity::default();
    let mut seen_identities = SeenIdentities::default();
    let mut saw_valid_frame = false;
    let mut pos = start;
    let mut corrupted_lines: usize = 0;
    let mut trailing_incomplete = false;

    loop {
        line_buf.clear();
        let n = reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        if !line_buf.ends_with(b"\n") {
            trailing_incomplete = true;
            break;
        }
        let trimmed = &line_buf[..line_buf.len() - 1];
        if trimmed.is_empty() {
            pos += n as u64;
            continue;
        }
        match serde_json::from_slice::<Value>(trimmed) {
            Ok(val) => {
                pos += n as u64;
                saw_valid_frame = true;
                update_identity_from_frame(&mut identity, &val);
                if let Some(fid) = frame_identity(&val) {
                    seen_identities.insert(fid);
                }
            }
            Err(_) => {
                pos += n as u64;
                corrupted_lines = corrupted_lines.saturating_add(1);
            }
        }
    }
    Ok(WalMetadataScan {
        identity,
        seen_identities,
        saw_valid_frame,
        next_offset: pos,
        corrupted_lines,
        trailing_incomplete,
    })
}

fn read_frames_from_file(
    f: &mut File,
    wal_key: &str,
    start: u64,
    end: u64,
    logical_base: u64,
) -> std::io::Result<WalFileRead> {
    if start >= end {
        return Ok(WalFileRead {
            frames: Vec::new(),
            next_offset: start,
            corrupted_lines: 0,
        });
    }
    f.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::with_capacity(64 * 1024, f.take(end - start));
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);

    let mut frames = Vec::new();
    let mut pos = start;
    let mut corrupted_lines: usize = 0;
    loop {
        line_buf.clear();
        let n = reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        if !line_buf.ends_with(b"\n") {
            // Torn last line after a crash: stop at last newline without truncating the file.
            break;
        }
        let trimmed = &line_buf[..line_buf.len() - 1];
        if trimmed.is_empty() {
            pos += n as u64;
            continue;
        }
        match serde_json::from_slice::<Value>(trimmed) {
            Ok(mut val) => {
                pos += n as u64;
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("walKey".into(), json!(wal_key));
                    obj.insert("walOffset".into(), json!(logical_base.saturating_add(pos)));
                }
                frames.push(val);
            }
            Err(_) => {
                // Malformed complete line: lose ONLY this line and keep recovering later lines.
                pos += n as u64;
                corrupted_lines = corrupted_lines.saturating_add(1);
            }
        }
    }
    Ok(WalFileRead {
        frames,
        next_offset: pos,
        corrupted_lines,
    })
}

/// Stable frame identity used to avoid duplicate appends when backfilling `live.wal` or
/// receiving redelivered pieces across envelopes/boots.
///
/// For numbered turn pieces carrying `(turnId, pieceSeq)`, deduplicates strictly by
/// `pieceSeq` within the turn's WAL regardless of envelope `bootId` / `liveSeq`.
/// Falls back to a bounded per-boot envelope identity only for legacy or non-numbered frames.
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
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn appends_recovers_torn_last_line_isolates_helpers_and_cuts_off_on_recorded() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());

        let (k1, off1) = wal
            .append(
                "s_1",
                None,
                "t_1",
                &json!({"sessionId": "s_1", "step": 1000000001, "data": {"turnId": "t_1"}, "text": "hello "}),
            )
            .unwrap();
        let (k2, off2) = wal
            .append(
                "s_1",
                None,
                "t_1",
                &json!({"sessionId": "s_1", "step": 1000000002, "data": {"turnId": "t_1"}, "text": "world"}),
            )
            .unwrap();
        let (kh, _) = wal
            .append(
                "s_1",
                Some("helper-1"),
                "t_1",
                &json!({"sessionId": "s_1", "helperId": "helper-1", "step": 1000000001, "data": {"turnId": "t_1"}, "text": "helper"}),
            )
            .unwrap();
        assert_eq!(k1, k2);
        assert_ne!(k1, kh, "helper stream must have its own WAL file");
        assert!(off2 > off1);

        // Simulate a crash leaving a torn/unterminated last line on disk.
        let mut f = OpenOptions::new()
            .append(true)
            .open(wal.dir().join(format!("{k1}.wal")))
            .unwrap();
        f.write_all(b"{\"step\": 1000000003, \"text\": \"torn").unwrap();
        drop(f);

        // Reading from 0 returns the 2 valid frames with per-frame walOffset and discards torn tail.
        let (frames, next_off) = wal.read_turn(&k1, 0);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["text"], "hello ");
        assert_eq!(frames[0]["walOffset"], off1);
        assert_eq!(frames[1]["text"], "world");
        assert_eq!(frames[1]["walOffset"], off2);
        assert_eq!(next_off, off2);

        // Reading from off1 resumes cleanly at the 2nd frame only.
        let (tail, tail_off) = wal.read_turn(&k1, off1);
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0]["text"], "world");
        assert_eq!(tail_off, off2);

        // Cutting off main turn leaves helper turn untouched.
        wal.cut_off("s_1", None, "t_1");
        assert!(!wal.dir().join(format!("{k1}.wal")).exists());
        assert!(wal.dir().join(format!("{kh}.wal")).exists());
        assert!(wal.is_recorded("s_1", None, "t_1"));
    }

    #[test]
    fn crash_between_tombstone_and_unlink_cleans_wal_on_restart_and_blocks_late_frame() {
        let home = tempdir().unwrap();
        let wal1 = LiveWal::open(home.path());
        let (k1, _) = wal1
            .append(
                "s_crash",
                None,
                "t_crash_1",
                &json!({"sessionId": "s_crash", "bootId": "b1", "liveSeq": 1, "data": {"turnId": "t_crash_1", "pieceKind": "text", "payload": {"text": "done"}}}),
            )
            .unwrap();

        // Simulate a crash right AFTER persisting the tombstone and BEFORE fs::remove_file.
        wal1.set_skip_unlink_after_tombstone_for_test(true);
        assert!(wal1.complete_and_unlink("s_crash", None, "t_crash_1").is_ok());
        assert!(
            wal1.dir().join(format!("{k1}.wal")).exists(),
            "test hook should leave .wal on disk to simulate crash before unlink"
        );
        drop(wal1);

        // Restart: LiveWal::open must reload the tombstone FIRST, clean up the lingering .wal,
        // return zero open replay entries, and reject any late frame for t_crash_1.
        let wal2 = LiveWal::open(home.path());
        assert!(
            !wal2.dir().join(format!("{k1}.wal")).exists(),
            "restart must unlink lingering .wal whose tombstone was persisted before crash"
        );
        assert!(wal2.read_all_open(&HashMap::new()).is_empty());
        assert!(wal2.is_recorded("s_crash", None, "t_crash_1"));

        let late_res = wal2.append_turn_frame(
            "s_crash",
            None,
            Some("a_1"),
            "t_crash_1",
            Some("b1"),
            &json!({"sessionId": "s_crash", "bootId": "b1", "liveSeq": 2, "data": {"turnId": "t_crash_1", "pieceKind": "text", "payload": {"text": "late"}}}),
        );
        assert_eq!(late_res, Err(WalWriteError::AlreadyCompleted));
        assert!(
            !wal2.dir().join(format!("{k1}.wal")).exists(),
            "late frame after crash+restart must never recreate completed turn WAL"
        );
    }

    #[test]
    fn tombstone_persist_failure_fails_closed_and_preserves_wal() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        let (k1, _) = wal
            .append(
                "s_fc",
                None,
                "t_fc_1",
                &json!({"sessionId": "s_fc", "bootId": "b1", "liveSeq": 1, "data": {"turnId": "t_fc_1", "pieceKind": "text", "payload": {"text": "safe"}}}),
            )
            .unwrap();

        wal.set_inject_write_error_for_test(Some(WalWriteError::DiskFull("no space left".into())));
        let res = wal.complete_and_unlink("s_fc", None, "t_fc_1");
        assert!(matches!(res, Err(WalWriteError::DiskFull(_))));
        assert!(
            wal.dir().join(format!("{k1}.wal")).exists(),
            "WAL must NOT be unlinked when persisting the completion tombstone fails"
        );
        assert!(!wal.is_recorded("s_fc", None, "t_fc_1"));
    }

    #[test]
    fn partial_write_on_enospc_truncates_back_and_subsequent_append_recovers_cleanly() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        let (k1, off1) = wal
            .append(
                "s_rec",
                None,
                "t_rec_1",
                &json!({"sessionId": "s_rec", "bootId": "b1", "liveSeq": 1, "data": {"turnId": "t_rec_1", "pieceKind": "text", "payload": {"text": "piece-1"}}}),
            )
            .unwrap();

        // Simulate a partial write failing mid-line with ENOSPC (28).
        wal.set_inject_partial_write_error_for_test(true);
        let err = wal.append_turn_frame(
            "s_rec",
            None,
            Some("a_1"),
            "t_rec_1",
            Some("b1"),
            &json!({"sessionId": "s_rec", "bootId": "b1", "liveSeq": 2, "data": {"turnId": "t_rec_1", "pieceKind": "text", "payload": {"text": "piece-2-failed"}}}),
        );
        assert!(matches!(err, Err(WalWriteError::DiskFull(_))));

        // File must be truncated back to exact prev_len (off1) with zero torn trailing bytes.
        let disk_len = fs::metadata(wal.dir().join(format!("{k1}.wal")))
            .unwrap()
            .len();
        assert_eq!(disk_len, off1);

        // Disk recovers: subsequent append writes cleanly and BOTH piece-1 and piece-3 replay!
        let ok = wal.append_turn_frame(
            "s_rec",
            None,
            Some("a_1"),
            "t_rec_1",
            Some("b1"),
            &json!({"sessionId": "s_rec", "bootId": "b1", "liveSeq": 3, "data": {"turnId": "t_rec_1", "pieceKind": "text", "payload": {"text": "piece-3-ok"}}}),
        );
        assert!(matches!(ok, Ok(AppendOutcome::Appended { .. })));

        let (frames, _) = wal.read_turn(&k1, 0);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["data"]["payload"]["text"], "piece-1");
        assert_eq!(frames[1]["data"]["payload"]["text"], "piece-3-ok");
    }

    #[test]
    fn startup_mid_read_io_error_never_truncates_writable_wal_and_rolls_new_segment() {
        let home = tempdir().unwrap();
        let dir = home.path().join("lens-bridge").join("live-wal");
        fs::create_dir_all(&dir).unwrap();

        let key = LiveWal::turn_key("s_io", None, "turn_io_1");
        let orig_path = dir.join(format!("{key}.wal"));
        let orig_bytes = format!(
            "{}\n",
            serde_json::to_string(&json!({
                "sessionId": "s_io",
                "bootId": "b1",
                "liveSeq": 1,
                "data": {"turnId": "turn_io_1", "pieceSeq": 1, "pieceKind": "text", "payload": {"text": "keep"}}
            }))
            .unwrap()
        );
        fs::write(&orig_path, &orig_bytes).unwrap();

        // Simulate a mid-read I/O error on a writable 0o600 WAL during startup scan.
        let mut state = WalState::default();
        LiveWal::scan_existing_wals_with_reader(&dir, &mut state, |_, _, _| {
            Err(std::io::Error::other("simulated disk read error"))
        });

        // Writable original must NOT be shortened or emptied!
        assert_eq!(
            fs::read_to_string(&orig_path).unwrap(),
            orig_bytes,
            "mid-read I/O error at startup must never truncate a writable WAL to zero"
        );
        assert!(
            state
                .active_diagnostics(&dir)
                .iter()
                .any(|d| d.wal_key == key && d.reason == "read_error"),
            "startup error must be recorded for reporting"
        );
        assert_eq!(
            state.next_write_segment.get(&key).copied(),
            Some(1),
            "subsequent appends must roll to a new segment file"
        );
        assert!(state.preserved_unreadable_paths.contains(&orig_path));
    }

    #[test]
    fn failed_partial_write_rollback_rolls_to_new_segment_and_preserves_replay() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        let (k1, off1) = wal
            .append(
                "s_rb",
                None,
                "t_rb_1",
                &json!({"sessionId": "s_rb", "bootId": "b1", "liveSeq": 1, "data": {"turnId": "t_rb_1", "pieceKind": "text", "payload": {"text": "piece-1"}}}),
            )
            .unwrap();

        wal.set_inject_partial_write_error_for_test(true);
        wal.set_inject_rollback_failure_for_test(true);
        let err = wal.append_turn_frame(
            "s_rb",
            None,
            Some("a_1"),
            "t_rb_1",
            Some("b1"),
            &json!({"sessionId": "s_rb", "bootId": "b1", "liveSeq": 2, "data": {"turnId": "t_rb_1", "pieceKind": "text", "payload": {"text": "piece-2-failed"}}}),
        );
        assert!(matches!(err, Err(WalWriteError::DiskFull(_))));

        // Segment 0 still carries the torn prefix because rollback failed.
        let seg0_len = fs::metadata(wal.dir().join(format!("{k1}.wal")))
            .unwrap()
            .len();
        assert!(seg0_len > off1);

        // Subsequent append must roll to segment 1 rather than concatenating onto the torn line.
        let ok = wal.append_turn_frame(
            "s_rb",
            None,
            Some("a_1"),
            "t_rb_1",
            Some("b1"),
            &json!({"sessionId": "s_rb", "bootId": "b1", "liveSeq": 3, "data": {"turnId": "t_rb_1", "pieceKind": "text", "payload": {"text": "piece-3-ok"}}}),
        );
        assert!(matches!(ok, Ok(AppendOutcome::Appended { .. })));
        assert!(
            wal.dir().join(format!("{k1}.seg-1.wal")).exists(),
            "failed rollback must advance to a new WAL segment"
        );

        let (frames, _) = wal.read_turn(&k1, 0);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["data"]["payload"]["text"], "piece-1");
        assert_eq!(frames[1]["data"]["payload"]["text"], "piece-3-ok");

        // Reopening from disk must also recover both valid pieces cleanly.
        drop(wal);
        let reopened = LiveWal::open(home.path());
        let (replayed, _) = reopened.read_turn(&k1, 0);
        assert_eq!(replayed.len(), 2);
        assert_eq!(replayed[0]["data"]["payload"]["text"], "piece-1");
        assert_eq!(replayed[1]["data"]["payload"]["text"], "piece-3-ok");
    }

    #[test]
    fn seen_identities_merges_piece_ranges_and_bounds_fallback_keys() {
        let mut seen = SeenIdentities::default();
        for seq in (1..=1000u64).rev() {
            seen.insert(FrameIdentity::PieceSeq(seq));
        }
        assert_eq!(
            seen.piece_ranges,
            vec![(1, 1000)],
            "contiguous pieces inserted out of order must collapse to one range"
        );
        assert!(seen.contains(&FrameIdentity::PieceSeq(1)));
        assert!(seen.contains(&FrameIdentity::PieceSeq(500)));
        assert!(seen.contains(&FrameIdentity::PieceSeq(1000)));
        assert!(!seen.contains(&FrameIdentity::PieceSeq(1001)));

        for i in 0..(MAX_FALLBACK_IDENTITIES + 200) {
            seen.insert(FrameIdentity::Fallback(format!("seq:b1:{i}")));
        }
        assert_eq!(seen.fallback_set.len(), MAX_FALLBACK_IDENTITIES);
        assert!(!seen.contains(&FrameIdentity::Fallback("seq:b1:0".into())));
        assert!(seen.contains(&FrameIdentity::Fallback(format!(
            "seq:b1:{}",
            MAX_FALLBACK_IDENTITIES + 199
        ))));
    }

    #[test]
    fn prune_except_removes_stale_previous_boot_and_orphan_files() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());

        let (k_open, _) = wal
            .append(
                "s_open",
                None,
                "t_open",
                &json!({"sessionId": "s_open", "bootId": "boot_2", "data": {"turnId": "t_open", "pieceSeq": 1, "payload": {"text": "live"}}}),
            )
            .unwrap();
        let (k_stale, _) = wal
            .append(
                "s_stale",
                None,
                "t_stale",
                &json!({"sessionId": "s_stale", "bootId": "boot_1", "data": {"turnId": "t_stale", "pieceSeq": 1, "payload": {"text": "old boot"}}}),
            )
            .unwrap();
        let orphan_seg = wal.dir().join(format!("{k_stale}.seg-1.wal"));
        fs::write(&orphan_seg, b"{\"orphan\":true}\n").unwrap();
        let orphan_legacy = wal.dir().join("legacyorphan000000000001.wal");
        fs::write(&orphan_legacy, b"{\"legacy\":true}\n").unwrap();

        let mut keep = HashSet::new();
        keep.insert(k_open.clone());
        let (removed, errs) = wal.prune_except(&keep, &HashSet::new(), false);
        assert!(removed >= 1);
        assert!(errs.is_empty(), "{errs:?}");

        assert!(wal.dir().join(format!("{k_open}.wal")).exists());
        assert!(!wal.dir().join(format!("{k_stale}.wal")).exists());
        assert!(!orphan_seg.exists());
        assert!(!orphan_legacy.exists());
        assert_eq!(wal.open_entries_snapshot().len(), 1);
        assert_eq!(wal.open_entries_snapshot()[0].wal_key, k_open);
    }
}

//! In-memory running-turn state for currently open live turns.
//!
//! No `live-wal` files are written or read on disk. On startup, any legacy
//! `<NEXUS_HOME>/lens-bridge/live-wal/` directory left behind by earlier
//! versions is deleted best-effort so stale files are never replayed.
//!
//! For each open turn, keeps only its current state (one text buffer per piece
//! kind, latest open tool calls/results by id, latest open questions by id) —
//! never a frame list, never offsets, never generations, and never tombstones.
//! When a turn finishes (`turn_recorded` complete) or leaves Nexus's
//! authoritative `openTurns` snapshot, its entry is removed. If the bridge
//! restarts mid-turn, the beginning is missing until PACT has the turn.
//!
//! If a turn exceeds `MAX_TURN_BYTES`, the oldest part of its text is trimmed
//! on a UTF-8 boundary and `truncated` is set to `true`.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const MAX_TURN_BYTES: usize = 1024 * 1024;
pub const MAX_OPEN_TURNS: usize = 256;
const MAX_MAP_ITEMS: usize = 128;
const MAX_TEXT_KINDS: usize = 32;
const MAX_COVERAGE_RANGES: usize = 64;
const PENDING_OOO_ENTRY_OVERHEAD: usize = 256;
const MIN_SHRINK_CAP: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalEntryMeta {
    pub wal_key: String,
    pub session_id: String,
    pub helper_id: Option<String>,
    pub agent_id: Option<String>,
    pub turn_id: Option<String>,
    pub boot_id: Option<String>,
    pub byte_len: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalTurnIdentity {
    pub wal_key: String,
    pub session_id: String,
    pub helper_id: Option<String>,
    pub agent_id: Option<String>,
    pub turn_id: Option<String>,
    pub boot_id: Option<String>,
}

impl WalTurnIdentity {
    pub fn from_meta(meta: &WalEntryMeta) -> Self {
        Self {
            wal_key: meta.wal_key.clone(),
            session_id: meta.session_id.clone(),
            helper_id: meta.helper_id.clone(),
            agent_id: meta.agent_id.clone(),
            turn_id: meta.turn_id.clone(),
            boot_id: meta.boot_id.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppendOutcome {
    Appended { wal_key: String },
    Duplicate,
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
            Self::DiskFull(m) | Self::Io(m) => m.as_str(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct TurnSnapshot {
    pub wal_key: String,
    pub session_id: String,
    pub agent_id: Option<String>,
    pub turn_id: Option<String>,
    pub helper_id: Option<String>,
    pub truncated: bool,
    pub ended: bool,
    pub frames: Vec<Value>,
}

/// Sorted, disjoint, non-adjacent inclusive ranges of turn-wide 1-based `pieceSeq`s.
#[derive(Debug, Clone, Default)]
struct SeqCoverage {
    ranges: Vec<(u64, u64)>,
}

impl SeqCoverage {
    fn contains(&self, seq: u64) -> bool {
        self.ranges.iter().any(|&(s, e)| seq >= s && seq <= e)
    }

    fn contiguous_prefix(&self) -> u64 {
        match self.ranges.first() {
            Some(&(1, end)) => end,
            _ => 0,
        }
    }

    fn insert(&mut self, seq: u64) -> bool {
        if seq == 0 || self.contains(seq) {
            return false;
        }
        let mut merged_start = seq;
        let mut merged_end = seq;
        let mut left = self.ranges.len();
        let mut right = 0;
        let mut any = false;
        for (i, &(s, e)) in self.ranges.iter().enumerate() {
            if seq.saturating_add(1) >= s && e.saturating_add(1) >= seq {
                merged_start = merged_start.min(s);
                merged_end = merged_end.max(e);
                left = left.min(i);
                right = i + 1;
                any = true;
            }
        }
        if any {
            self.ranges
                .splice(left..right, std::iter::once((merged_start, merged_end)));
            return true;
        }
        if self.ranges.len() >= MAX_COVERAGE_RANGES {
            return false;
        }
        let pos = self.ranges.partition_point(|&(s, _)| s < seq);
        self.ranges.insert(pos, (seq, seq));
        true
    }

    fn insert_prefix(&mut self, seq: u64) -> bool {
        if self.insert(seq) {
            return true;
        }
        if seq == 0 || self.contains(seq) {
            return false;
        }
        // Only non-text pieces can occupy disjoint ranges above the contiguous prefix.
        // Evicting the farthest disjoint range keeps prefix coverage exact and duplicate-free
        // without exceeding MAX_COVERAGE_RANGES.
        if self.ranges.len() >= MAX_COVERAGE_RANGES
            && self.ranges.last().is_some_and(|&(s, _)| seq < s)
        {
            self.ranges.pop();
            return self.insert(seq);
        }
        false
    }
}

#[derive(Debug, Clone)]
struct PendingTextPiece {
    text: String,
    live_seq: Option<u64>,
    step: Option<u64>,
    occurred_at: Option<i64>,
}

#[derive(Debug, Clone)]
struct TextSlot {
    text: String,
    live_seq: Option<u64>,
    step: Option<u64>,
    occurred_at: Option<i64>,
    /// Out-of-order text pieces waiting for a missing turn-wide `pieceSeq` gap below them.
    /// Empty for in-order turns; flushed into `text` in strict ascending `pieceSeq` order.
    pending_ooo: BTreeMap<u64, PendingTextPiece>,
}

impl TextSlot {
    fn new() -> Self {
        Self {
            text: String::new(),
            live_seq: None,
            step: None,
            occurred_at: None,
            pending_ooo: BTreeMap::new(),
        }
    }

    fn update_meta(
        &mut self,
        live_seq: Option<u64>,
        step: Option<u64>,
        occurred_at: Option<i64>,
    ) {
        if let Some(seq) = live_seq {
            self.live_seq = Some(self.live_seq.map_or(seq, |cur| cur.max(seq)));
        }
        if step.is_some() {
            self.step = step;
        }
        if occurred_at.is_some() {
            self.occurred_at = occurred_at;
        }
    }
}

struct RunningTurn {
    meta: WalEntryMeta,
    text_by_kind: BTreeMap<String, TextSlot>,
    tool_calls: BTreeMap<String, Value>,
    questions: BTreeMap<String, Value>,
    /// Turn-wide `pieceSeq` coverage across all piece kinds.
    coverage: SeqCoverage,
    truncated: bool,
    ended: bool,
    touched_seq: u64,
}

impl RunningTurn {
    fn new(meta: WalEntryMeta, touched_seq: u64) -> Self {
        Self {
            meta,
            text_by_kind: BTreeMap::new(),
            tool_calls: BTreeMap::new(),
            questions: BTreeMap::new(),
            coverage: SeqCoverage::default(),
            truncated: false,
            ended: false,
            touched_seq,
        }
    }

    fn estimated_bytes(&self) -> usize {
        let mut total = 0usize;
        for (k, v) in &self.text_by_kind {
            total = total.saturating_add(k.len()).saturating_add(v.text.len());
            for p in v.pending_ooo.values() {
                total = total
                    .saturating_add(p.text.len())
                    .saturating_add(PENDING_OOO_ENTRY_OVERHEAD);
            }
        }
        for (k, v) in &self.tool_calls {
            total = total.saturating_add(k.len()).saturating_add(json_size_hint(v));
        }
        for (k, v) in &self.questions {
            total = total.saturating_add(k.len()).saturating_add(json_size_hint(v));
        }
        total
    }

    /// Flush any out-of-order text pieces across all kinds whose `pieceSeq` is now contiguous
    /// with the turn-wide prefix, preserving strict ascending `pieceSeq` order.
    fn drain_contiguous_pending(&mut self) {
        loop {
            let next = self.coverage.contiguous_prefix().saturating_add(1);
            let mut matched_kind: Option<String> = None;
            for (kind, slot) in &self.text_by_kind {
                if slot.pending_ooo.contains_key(&next) {
                    matched_kind = Some(kind.clone());
                    break;
                }
            }
            let Some(kind) = matched_kind else {
                break;
            };
            if let Some(slot) = self.text_by_kind.get_mut(&kind)
                && let Some(p) = slot.pending_ooo.remove(&next)
            {
                slot.text.push_str(&p.text);
                slot.update_meta(p.live_seq, p.step, p.occurred_at);
                self.coverage.insert_prefix(next);
            }
        }
    }

    fn trim_to_budget(&mut self) {
        // Bound distinct text kinds so arbitrary kind keys cannot grow unbounded.
        while self.text_by_kind.len() > MAX_TEXT_KINDS {
            let victim = self
                .text_by_kind
                .iter()
                .min_by_key(|(_, slot)| slot.live_seq.unwrap_or(0))
                .map(|(k, _)| k.clone());
            if let Some(k) = victim {
                self.text_by_kind.remove(&k);
                self.truncated = true;
            } else {
                break;
            }
        }
        loop {
            let cur_bytes = self.estimated_bytes();
            if cur_bytes <= MAX_TURN_BYTES {
                break;
            }
            // Cut oldest UTF-8-safe prefix from the largest text buffer first.
            let largest_text = self
                .text_by_kind
                .iter()
                .filter(|(_, s)| !s.text.is_empty())
                .max_by_key(|(_, s)| s.text.len())
                .map(|(k, _)| k.clone());
            if let Some(kind) = largest_text {
                let mut remove_key = false;
                if let Some(slot) = self.text_by_kind.get_mut(&kind) {
                    let over = cur_bytes.saturating_sub(MAX_TURN_BYTES);
                    let cut_target = over.max(slot.text.len() / 4).min(slot.text.len());
                    let mut cut = cut_target;
                    while cut < slot.text.len() && !slot.text.is_char_boundary(cut) {
                        cut += 1;
                    }
                    slot.text.drain(..cut);
                    if slot.text.is_empty() && slot.pending_ooo.is_empty() {
                        remove_key = true;
                    } else if slot.text.capacity() > slot.text.len().saturating_mul(2).max(MIN_SHRINK_CAP) {
                        slot.text.shrink_to(slot.text.len().max(MIN_SHRINK_CAP));
                    }
                    self.truncated = true;
                }
                if remove_key {
                    self.text_by_kind.remove(&kind);
                }
                continue;
            }
            if let Some(ooo_kind) = self
                .text_by_kind
                .iter()
                .filter(|(_, s)| !s.pending_ooo.is_empty())
                .min_by_key(|(_, s)| s.pending_ooo.keys().next().copied().unwrap_or(u64::MAX))
                .map(|(k, _)| k.clone())
            {
                let mut remove_key = false;
                if let Some(slot) = self.text_by_kind.get_mut(&ooo_kind) {
                    if let Some(oldest_seq) = slot.pending_ooo.keys().next().copied() {
                        slot.pending_ooo.remove(&oldest_seq);
                        self.truncated = true;
                    }
                    if slot.text.is_empty() && slot.pending_ooo.is_empty() {
                        remove_key = true;
                    }
                }
                if remove_key {
                    self.text_by_kind.remove(&ooo_kind);
                }
                continue;
            }
            if let Some(oldest_tool) = self.tool_calls.keys().next().cloned() {
                self.tool_calls.remove(&oldest_tool);
                self.truncated = true;
                continue;
            }
            if let Some(oldest_q) = self.questions.keys().next().cloned() {
                self.questions.remove(&oldest_q);
                self.truncated = true;
                continue;
            }
            break;
        }
        self.meta.byte_len = self.estimated_bytes() as u64;
    }

    fn apply_frame(&mut self, frame: &Value) {
        let event = frame["event"].as_str().unwrap_or("");
        let frame_seq = frame["liveSeq"].as_u64();
        let frame_step = frame["step"].as_u64();
        let frame_ts = frame["occurredAt"].as_i64();
        if let Some(agent) = frame["agentId"].as_str().filter(|s| !s.is_empty())
            && self.meta.agent_id.is_none()
        {
            self.meta.agent_id = Some(agent.to_string());
        }
        if let Some(boot) = frame["bootId"].as_str().filter(|s| !s.is_empty()) {
            self.meta.boot_id = Some(boot.to_string());
        }

        match event {
            "live.question" => {
                let qid = frame["data"]["questionId"]
                    .as_str()
                    .or_else(|| frame["data"]["id"].as_str())
                    .unwrap_or("default")
                    .to_string();
                let pseq = frame["data"]["pieceSeq"].as_u64().filter(|&v| v > 0);
                self.questions.insert(qid, frame.clone());
                while self.questions.len() > MAX_MAP_ITEMS {
                    if let Some(k) = self.questions.keys().next().cloned() {
                        self.questions.remove(&k);
                        self.truncated = true;
                    }
                }
                if let Some(s) = pseq {
                    self.coverage.insert(s);
                    self.drain_contiguous_pending();
                }
            }
            "live.settled" => {
                if let Some(qid) = frame["data"]["questionId"]
                    .as_str()
                    .or_else(|| frame["data"]["id"].as_str())
                {
                    self.questions.remove(qid);
                }
                if let Some(s) = frame["data"]["pieceSeq"].as_u64().filter(|&v| v > 0) {
                    self.coverage.insert(s);
                    self.drain_contiguous_pending();
                }
            }
            _ => {
                let kind = frame["data"]["pieceKind"].as_str().unwrap_or("text");
                if kind == "turn_end" {
                    self.ended = true;
                    return;
                }
                let payload = &frame["data"]["payload"];
                let tool_id = payload["toolCallId"]
                    .as_str()
                    .or_else(|| payload["tool_call_id"].as_str())
                    .or_else(|| payload["callId"].as_str())
                    .or_else(|| frame["data"]["toolCallId"].as_str());
                let pseq = frame["data"]["pieceSeq"].as_u64().filter(|&v| v > 0);
                if let Some(id) = tool_id.filter(|s| !s.is_empty()) {
                    let slot = format!("{id}:{kind}");
                    self.tool_calls.insert(slot, frame.clone());
                    while self.tool_calls.len() > MAX_MAP_ITEMS {
                        if let Some(k) = self.tool_calls.keys().next().cloned() {
                            self.tool_calls.remove(&k);
                            self.truncated = true;
                        }
                    }
                    if let Some(s) = pseq {
                        self.coverage.insert(s);
                        self.drain_contiguous_pending();
                    }
                } else if let Some(text) = payload["text"]
                    .as_str()
                    .or_else(|| payload["delta"].as_str())
                    .or_else(|| payload["content"].as_str())
                {
                    if !text.is_empty() {
                        if let Some(s) = pseq {
                            // Drop duplicate pieceSeq before appending text.
                            if self.coverage.contains(s)
                                || self
                                    .text_by_kind
                                    .values()
                                    .any(|slot| slot.pending_ooo.contains_key(&s))
                            {
                                return;
                            }
                            let next_expected = self.coverage.contiguous_prefix().saturating_add(1);
                            let slot = self
                                .text_by_kind
                                .entry(kind.to_string())
                                .or_insert_with(TextSlot::new);
                            if s == next_expected {
                                slot.text.push_str(text);
                                slot.update_meta(frame_seq, frame_step, frame_ts);
                                self.coverage.insert_prefix(s);
                                self.drain_contiguous_pending();
                            } else {
                                // Bound out-of-order pieces by MAX_TURN_BYTES in trim_to_budget()
                                // (evicting oldest pending entries) so recent text is preserved
                                // even when a prefix gap stalls >128 pieces.
                                slot.pending_ooo.insert(
                                    s,
                                    PendingTextPiece {
                                        text: text.to_string(),
                                        live_seq: frame_seq,
                                        step: frame_step,
                                        occurred_at: frame_ts,
                                    },
                                );
                            }
                        } else {
                            let slot = self
                                .text_by_kind
                                .entry(kind.to_string())
                                .or_insert_with(TextSlot::new);
                            slot.text.push_str(text);
                            slot.update_meta(frame_seq, frame_step, frame_ts);
                        }
                    }
                } else {
                    self.tool_calls.insert(kind.to_string(), frame.clone());
                    while self.tool_calls.len() > MAX_MAP_ITEMS {
                        if let Some(k) = self.tool_calls.keys().next().cloned() {
                            self.tool_calls.remove(&k);
                            self.truncated = true;
                        }
                    }
                    if let Some(s) = pseq {
                        self.coverage.insert(s);
                        self.drain_contiguous_pending();
                    }
                }
            }
        }
        self.trim_to_budget();
    }

    fn to_snapshot(&self) -> TurnSnapshot {
        let mut frames = Vec::new();
        let covered_prefix = self.coverage.contiguous_prefix();
        let extra_ranges: Vec<[u64; 2]> = self
            .coverage
            .ranges
            .iter()
            .filter(|&&(s, _)| !(s == 1 && covered_prefix > 0))
            .map(|&(s, e)| [s, e])
            .collect();
        let has_coverage = covered_prefix > 0 || !extra_ranges.is_empty();
        let attach_coverage = |frame: &mut Value| {
            if let Some(obj) = frame["data"].as_object_mut() {
                if covered_prefix > 0 {
                    obj.insert("coveredThroughPieceSeq".into(), json!(covered_prefix));
                }
                if !extra_ranges.is_empty() {
                    obj.insert("coveredPieceRanges".into(), json!(extra_ranges));
                }
            }
        };
        let mut coverage_emitted = false;
        for (kind, slot) in &self.text_by_kind {
            if !slot.text.is_empty() || self.truncated {
                let mut frame = json!({
                    "event": "live.piece",
                    "sessionId": self.meta.session_id,
                    "agentId": self.meta.agent_id,
                    "helperId": self.meta.helper_id,
                    "bootId": self.meta.boot_id,
                    "liveSeq": slot.live_seq,
                    "step": slot.step,
                    "occurredAt": slot.occurred_at,
                    "walKey": self.meta.wal_key,
                    "data": {
                        "pieceKind": kind,
                        "turnId": self.meta.turn_id,
                        "aggregate": true,
                        "truncated": self.truncated,
                        "payload": { "text": slot.text },
                    }
                });
                if !self.truncated
                    && let Some(obj) = frame["data"].as_object_mut()
                {
                    obj.remove("truncated");
                }
                if self.ended
                    && let Some(obj) = frame["data"].as_object_mut()
                {
                    obj.insert("ended".into(), json!(true));
                }
                if has_coverage {
                    attach_coverage(&mut frame);
                    coverage_emitted = true;
                }
                frames.push(frame);
            }
            for (&pseq, p) in &slot.pending_ooo {
                let mut pf = json!({
                    "event": "live.piece",
                    "sessionId": self.meta.session_id,
                    "agentId": self.meta.agent_id,
                    "helperId": self.meta.helper_id,
                    "bootId": self.meta.boot_id,
                    "liveSeq": p.live_seq,
                    "step": p.step,
                    "occurredAt": p.occurred_at,
                    "walKey": self.meta.wal_key,
                    "data": {
                        "pieceKind": kind,
                        "turnId": self.meta.turn_id,
                        "pieceSeq": pseq,
                        "payload": { "text": p.text },
                    }
                });
                if self.ended
                    && let Some(obj) = pf["data"].as_object_mut()
                {
                    obj.insert("ended".into(), json!(true));
                }
                if has_coverage && !coverage_emitted {
                    attach_coverage(&mut pf);
                    coverage_emitted = true;
                }
                frames.push(pf);
            }
        }
        for frame in self.tool_calls.values() {
            let mut tf = frame.clone();
            if has_coverage && !coverage_emitted {
                attach_coverage(&mut tf);
                coverage_emitted = true;
            }
            frames.push(tf);
        }
        for frame in self.questions.values() {
            let mut qf = frame.clone();
            if let Some(obj) = qf.as_object_mut() {
                obj.entry("sessionId")
                    .or_insert_with(|| json!(self.meta.session_id));
                if let Some(agent_id) = &self.meta.agent_id {
                    obj.entry("agentId").or_insert_with(|| json!(agent_id));
                }
                if let Some(turn_id) = &self.meta.turn_id
                    && let Some(data_obj) = obj.get_mut("data").and_then(Value::as_object_mut)
                {
                    data_obj.entry("turnId").or_insert_with(|| json!(turn_id));
                }
            }
            if has_coverage && !coverage_emitted {
                attach_coverage(&mut qf);
                coverage_emitted = true;
            }
            frames.push(qf);
        }
        TurnSnapshot {
            wal_key: self.meta.wal_key.clone(),
            session_id: self.meta.session_id.clone(),
            agent_id: self.meta.agent_id.clone(),
            turn_id: self.meta.turn_id.clone(),
            helper_id: self.meta.helper_id.clone(),
            truncated: self.truncated,
            ended: self.ended,
            frames,
        }
    }
}

fn json_size_hint(v: &Value) -> usize {
    match v {
        Value::Null => 4,
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(_) => 16,
        Value::String(s) => s.len().saturating_add(2),
        Value::Array(arr) => arr.iter().map(json_size_hint).sum::<usize>().saturating_add(2),
        Value::Object(map) => map
            .iter()
            .map(|(k, val)| k.len().saturating_add(json_size_hint(val)).saturating_add(3))
            .sum::<usize>()
            .saturating_add(2),
    }
}

#[derive(Default)]
struct State {
    turns: HashMap<String, RunningTurn>,
    touch_clock: u64,
}

impl State {
    fn next_touch(&mut self) -> u64 {
        self.touch_clock = self.touch_clock.saturating_add(1);
        self.touch_clock
    }

    fn evict_excess(&mut self) {
        while self.turns.len() > MAX_OPEN_TURNS {
            let oldest = self
                .turns
                .iter()
                .min_by_key(|(_, t)| t.touched_seq)
                .map(|(k, _)| k.clone());
            let Some(k) = oldest else {
                break;
            };
            self.turns.remove(&k);
        }
    }
}

pub struct LiveWal {
    legacy_dir: PathBuf,
    state: Arc<Mutex<State>>,
}

impl LiveWal {
    /// Create an empty in-memory running-turn store and remove any leftover legacy
    /// `live-wal/` directory on disk best-effort.
    pub fn open(nexus_home: &Path) -> Self {
        let legacy_dir = nexus_home.join("lens-bridge").join("live-wal");
        if legacy_dir.exists() {
            let _ = fs::remove_dir_all(&legacy_dir);
        }
        Self {
            legacy_dir,
            state: Arc::new(Mutex::new(State::default())),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.legacy_dir
    }

    pub fn turn_key(session_id: &str, helper_id: Option<&str>, turn_id: &str) -> String {
        let mut h = Sha256::new();
        h.update(session_id.as_bytes());
        h.update(b"\0");
        h.update(helper_id.unwrap_or("").as_bytes());
        h.update(b"\0");
        h.update(turn_id.as_bytes());
        format!("{:x}", h.finalize())[..24].to_string()
    }

    pub fn open_turn_key(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        turn_id: &str,
    ) -> Option<String> {
        let key = Self::turn_key(session_id, helper_id, turn_id);
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.turns.contains_key(&key).then_some(key)
    }

    pub fn has_open_foreground_turn(&self, session_id: &str) -> bool {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.turns
            .values()
            .any(|t| t.meta.session_id == session_id && t.meta.helper_id.is_none())
    }

    pub fn open_entries_snapshot(&self) -> Vec<WalEntryMeta> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<WalEntryMeta> = st.turns.values().map(|t| t.meta.clone()).collect();
        out.sort_by(|a, b| a.wal_key.cmp(&b.wal_key));
        out
    }

    pub fn apply_frame(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        agent_id: Option<&str>,
        turn_id: &str,
        boot_id: Option<&str>,
        frame: &Value,
    ) -> AppendOutcome {
        let key = Self::turn_key(session_id, helper_id, turn_id);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let touch = st.next_touch();
        let entry = st.turns.entry(key.clone()).or_insert_with(|| {
            RunningTurn::new(
                WalEntryMeta {
                    wal_key: key.clone(),
                    session_id: session_id.to_string(),
                    helper_id: helper_id.map(str::to_string),
                    agent_id: agent_id.map(str::to_string),
                    turn_id: Some(turn_id.to_string()),
                    boot_id: boot_id.map(str::to_string),
                    byte_len: 0,
                },
                touch,
            )
        });
        entry.touched_seq = touch;
        entry.apply_frame(frame);
        st.evict_excess();
        AppendOutcome::Appended { wal_key: key }
    }

    /// Idempotently rebuild a running turn's state from an authoritative `openTurns` snapshot.
    /// Repeated snapshots (or snapshots overlapping already-streamed live frames) never append
    /// duplicate text. Propagates `snapshot_truncated` onto the turn's `truncated` flag.
    #[allow(clippy::too_many_arguments)]
    pub fn replace_turn_from_snapshot(
        &self,
        session_id: &str,
        helper_id: Option<&str>,
        agent_id: Option<&str>,
        turn_id: &str,
        boot_id: Option<&str>,
        frames: &[Value],
        snapshot_truncated: bool,
        snapshot_ended: bool,
    ) -> String {
        let key = Self::turn_key(session_id, helper_id, turn_id);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let touch = st.next_touch();
        if frames.is_empty() {
            if let Some(existing) = st.turns.get_mut(&key) {
                existing.touched_seq = touch;
                if snapshot_truncated {
                    existing.truncated = true;
                }
                if snapshot_ended {
                    existing.ended = true;
                }
                return key;
            }
            let mut turn = RunningTurn::new(
                WalEntryMeta {
                    wal_key: key.clone(),
                    session_id: session_id.to_string(),
                    helper_id: helper_id.map(str::to_string),
                    agent_id: agent_id.map(str::to_string),
                    turn_id: Some(turn_id.to_string()),
                    boot_id: boot_id.map(str::to_string),
                    byte_len: 0,
                },
                touch,
            );
            turn.truncated = snapshot_truncated;
            turn.ended = snapshot_ended;
            st.turns.insert(key.clone(), turn);
            st.evict_excess();
            return key;
        }

        let mut rebuilt = RunningTurn::new(
            WalEntryMeta {
                wal_key: key.clone(),
                session_id: session_id.to_string(),
                helper_id: helper_id.map(str::to_string),
                agent_id: agent_id.map(str::to_string),
                turn_id: Some(turn_id.to_string()),
                boot_id: boot_id.map(str::to_string),
                byte_len: 0,
            },
            touch,
        );
        let mut seen_seq = HashSet::new();
        for f in frames {
            if let Some(seq) = f["liveSeq"].as_u64()
                && !seen_seq.insert(seq)
            {
                continue;
            }
            rebuilt.apply_frame(f);
        }
        rebuilt.truncated |= snapshot_truncated;
        rebuilt.ended |= snapshot_ended;
        st.turns.insert(key.clone(), rebuilt);
        st.evict_excess();
        key
    }

    pub fn remove_turn(&self, session_id: &str, helper_id: Option<&str>, turn_id: &str) -> bool {
        let key = Self::turn_key(session_id, helper_id, turn_id);
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.turns.remove(&key).is_some()
    }

    pub fn remove_batch(&self, items: &[(String, Option<String>, String)]) -> Vec<bool> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        items
            .iter()
            .map(|(sid, hid, tid)| {
                let key = Self::turn_key(sid, hid.as_deref(), tid);
                st.turns.remove(&key).is_some()
            })
            .collect()
    }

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
        let before = st.turns.len();
        st.turns
            .retain(|k, t| keep_keys.contains(k) || preserve_sessions.contains(&t.meta.session_id));
        before.saturating_sub(st.turns.len())
    }

    /// Return the current state of every running turn (sent whole to new/returning listeners).
    pub fn snapshot_all(&self) -> Vec<TurnSnapshot> {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut keys: Vec<&String> = st.turns.keys().collect();
        keys.sort();
        keys.into_iter()
            .filter_map(|k| st.turns.get(k).map(RunningTurn::to_snapshot))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn open_deletes_legacy_live_wal_directory_and_writes_nothing() {
        let home = tempdir().unwrap();
        let legacy = home.path().join("lens-bridge").join("live-wal");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("old.wal"), "stale\n").unwrap();

        let wal = LiveWal::open(home.path());
        assert!(!legacy.exists(), "legacy live-wal dir must be removed on open");

        wal.apply_frame(
            "s_1",
            None,
            Some("a_1"),
            "t_1",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 1, "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "hello "}}}),
        );
        wal.apply_frame(
            "s_1",
            None,
            Some("a_1"),
            "t_1",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 2, "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "world"}}}),
        );
        assert!(!legacy.exists(), "no live-wal files may ever be created");

        let snap = wal.snapshot_all();
        assert_eq!(snap.len(), 1);
        assert!(!snap[0].truncated);
        assert_eq!(snap[0].frames.len(), 1);
        assert_eq!(snap[0].frames[0]["data"]["payload"]["text"], "hello world");

        assert!(wal.remove_turn("s_1", None, "t_1"));
        assert!(wal.snapshot_all().is_empty());
    }

    #[test]
    fn oversized_turn_trims_oldest_text_and_sets_truncated_flag() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        let chunk = "a".repeat(256 * 1024);
        for seq in 1..=6_u64 {
            let prefix = format!("S{seq}-");
            wal.apply_frame(
                "s_big",
                None,
                None,
                "t_big",
                None,
                &json!({"event": "live.piece", "liveSeq": seq, "data": {"pieceKind": "text", "turnId": "t_big", "payload": {"text": format!("{prefix}{chunk}")}}}),
            );
        }
        let snap = wal.snapshot_all();
        assert_eq!(snap.len(), 1);
        assert!(snap[0].truncated, "oversized turn must mark truncated=true");
        let text = snap[0].frames[0]["data"]["payload"]["text"].as_str().unwrap();
        assert!(text.len() <= MAX_TURN_BYTES);
        assert!(text.ends_with(&chunk), "newest text must remain intact");
        assert!(!text.starts_with("S1-"), "oldest prefix must be trimmed");
        assert_eq!(snap[0].frames[0]["data"]["truncated"], true);
    }

    #[test]
    fn restart_starts_empty_and_prune_removes_stale_turns() {
        let home = tempdir().unwrap();
        let wal1 = LiveWal::open(home.path());
        wal1.apply_frame(
            "s_a",
            None,
            None,
            "t_a",
            None,
            &json!({"event": "live.piece", "liveSeq": 1, "data": {"pieceKind": "text", "turnId": "t_a", "payload": {"text": "open"}}}),
        );
        assert_eq!(wal1.snapshot_all().len(), 1);
        drop(wal1);

        let wal2 = LiveWal::open(home.path());
        assert!(wal2.snapshot_all().is_empty(), "bridge restart starts empty");

        wal2.apply_frame(
            "s_keep",
            None,
            None,
            "t_keep",
            None,
            &json!({"event": "live.piece", "liveSeq": 1, "data": {"pieceKind": "text", "turnId": "t_keep", "payload": {"text": "keep"}}}),
        );
        wal2.apply_frame(
            "s_drop",
            None,
            None,
            "t_drop",
            None,
            &json!({"event": "live.piece", "liveSeq": 2, "data": {"pieceKind": "text", "turnId": "t_drop", "payload": {"text": "drop"}}}),
        );
        let mut keep = HashSet::new();
        keep.insert(LiveWal::turn_key("s_keep", None, "t_keep"));
        assert_eq!(wal2.prune_except(&keep, &HashSet::new(), false), 1);
        let snap = wal2.snapshot_all();
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].turn_id.as_deref(), Some("t_keep"));
    }

    #[test]
    fn open_turns_cap_evicts_oldest() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        for i in 0..(MAX_OPEN_TURNS + 20) {
            let sid = format!("s_{i}");
            let tid = format!("t_{i}");
            wal.apply_frame(
                &sid,
                None,
                None,
                &tid,
                None,
                &json!({"event": "live.piece", "liveSeq": i as u64, "data": {"pieceKind": "text", "turnId": tid, "payload": {"text": "x"}}}),
            );
        }
        assert_eq!(wal.snapshot_all().len(), MAX_OPEN_TURNS);
    }

    #[test]
    fn snapshot_rebuild_is_idempotent_propagates_truncated_and_keeps_per_kind_live_seq() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());

        let hi_live = json!({"event": "live.piece", "liveSeq": 2, "data": {"pieceKind": "text", "turnId": "t_1", "payload": {"text": "Hi"}}});
        let user_frame = json!({"event": "live.piece", "liveSeq": 1, "data": {"pieceKind": "user_input", "turnId": "t_1", "payload": {"text": "Prompt"}}});
        wal.apply_frame("s_1", None, None, "t_1", None, &hi_live);

        // Applying the same openTurns snapshot twice must yield "Hi", never "HiHiHi".
        let snap_frames = vec![user_frame, hi_live];
        wal.replace_turn_from_snapshot("s_1", None, None, "t_1", None, &snap_frames, false, false);
        wal.replace_turn_from_snapshot("s_1", None, None, "t_1", None, &snap_frames, true, true);

        let snap = wal.snapshot_all();
        assert_eq!(snap.len(), 1);
        assert!(snap[0].truncated, "framesOmitted/framesTruncated must propagate");
        let text_f = snap[0].frames.iter().find(|f| f["data"]["pieceKind"] == "text").unwrap();
        let user_f = snap[0].frames.iter().find(|f| f["data"]["pieceKind"] == "user_input").unwrap();
        assert_eq!(text_f["data"]["payload"]["text"], "Hi");
        assert_eq!(text_f["data"]["aggregate"], true);
        assert_eq!(text_f["data"]["truncated"], true);
        assert_eq!(text_f["data"]["ended"], true);
        assert_eq!(text_f["liveSeq"], 2);
        assert_eq!(user_f["liveSeq"], 1, "user_input must keep its own liveSeq");
        assert_ne!(text_f["liveSeq"], user_f["liveSeq"]);
    }

    #[test]
    fn text_kinds_are_bounded_and_empty_drained_keys_are_removed() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        for i in 0..(MAX_TEXT_KINDS + 10) {
            let kind = format!("kind_{i}");
            wal.apply_frame(
                "s_k",
                None,
                None,
                "t_k",
                None,
                &json!({"event": "live.piece", "liveSeq": i as u64, "data": {"pieceKind": kind, "turnId": "t_k", "payload": {"text": "x"}}}),
            );
        }
        // Oversized new text drains old buffers completely and removes empty keys.
        let big = "y".repeat(MAX_TURN_BYTES + 1024);
        wal.apply_frame(
            "s_k",
            None,
            None,
            "t_k",
            None,
            &json!({"event": "live.piece", "liveSeq": 999, "data": {"pieceKind": "text", "turnId": "t_k", "payload": {"text": big}}}),
        );
        let st = wal.state.lock().unwrap();
        let t = st.turns.values().next().unwrap();
        assert!(t.text_by_kind.len() <= MAX_TEXT_KINDS);
        assert!(t.text_by_kind.values().all(|s| !s.text.is_empty()), "empty drained keys must be removed");
        assert!(t.truncated);
    }

    #[test]
    fn live_turn_end_without_receipt_marks_ended_on_late_subscribe() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        wal.apply_frame(
            "s_e",
            None,
            Some("a_e"),
            "t_e",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 1, "data": {"pieceKind": "text", "turnId": "t_e", "payload": {"text": "A"}}}),
        );
        wal.apply_frame(
            "s_e",
            None,
            Some("a_e"),
            "t_e",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 2, "data": {"pieceKind": "turn_end", "turnId": "t_e", "payload": {}}}),
        );
        let snap = wal.snapshot_all();
        assert_eq!(snap.len(), 1);
        assert!(snap[0].ended, "live turn_end must set ended=true");
        assert_eq!(snap[0].frames[0]["data"]["ended"], true);
        assert_eq!(snap[0].frames[0]["data"]["payload"]["text"], "A");
    }

    #[test]
    fn turn_wide_coverage_ranges_handle_cross_kind_cap_out_of_order_and_duplicates() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());

        // 1. Cross-kind contiguous run past old 64-entry cap: thinking 1, then text 2..=66.
        wal.apply_frame(
            "s_cw",
            None,
            Some("a_cw"),
            "t_cw",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 1, "data": {"pieceKind": "thinking", "turnId": "t_cw", "pieceSeq": 1, "payload": {"text": "T"}}}),
        );
        for s in 2..=66_u64 {
            wal.apply_frame(
                "s_cw",
                None,
                Some("a_cw"),
                "t_cw",
                Some("boot_1"),
                &json!({"event": "live.piece", "liveSeq": s, "data": {"pieceKind": "text", "turnId": "t_cw", "pieceSeq": s, "payload": {"text": "x"}}}),
            );
        }
        let snap_cw = wal.snapshot_all();
        let cw = snap_cw.iter().find(|t| t.turn_id.as_deref() == Some("t_cw")).unwrap();
        let cw_text = cw.frames.iter().find(|f| f["data"]["pieceKind"] == "text").unwrap();
        assert_eq!(cw_text["data"]["coveredThroughPieceSeq"], 66);
        assert!(cw_text["data"].get("coveredPieceRanges").is_none());
        assert_eq!(cw_text["data"]["payload"]["text"].as_str().unwrap().len(), 65);

        // 2. Out-of-order 1, 3, 2 and duplicates -> "ABC" (never "ACB"), coveredThroughPieceSeq=3.
        wal.apply_frame(
            "s_ooo",
            None,
            Some("a_cw"),
            "t_ooo",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 10, "data": {"pieceKind": "text", "turnId": "t_ooo", "pieceSeq": 1, "payload": {"text": "A"}}}),
        );
        wal.apply_frame(
            "s_ooo",
            None,
            Some("a_cw"),
            "t_ooo",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 11, "data": {"pieceKind": "text", "turnId": "t_ooo", "pieceSeq": 1, "payload": {"text": "A"}}}),
        );
        wal.apply_frame(
            "s_ooo",
            None,
            Some("a_cw"),
            "t_ooo",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 12, "data": {"pieceKind": "text", "turnId": "t_ooo", "pieceSeq": 3, "payload": {"text": "C"}}}),
        );
        wal.apply_frame(
            "s_ooo",
            None,
            Some("a_cw"),
            "t_ooo",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 13, "data": {"pieceKind": "text", "turnId": "t_ooo", "pieceSeq": 3, "payload": {"text": "C"}}}),
        );
        // Before 2 arrives: aggregate covers only 1 ("A"), pending frame keeps pieceSeq 3 ("C").
        let mid_snap = wal.snapshot_all();
        let ooo_mid = mid_snap.iter().find(|t| t.turn_id.as_deref() == Some("t_ooo")).unwrap();
        let mid_agg = ooo_mid.frames.iter().find(|f| f["data"]["aggregate"] == true).unwrap();
        let mid_pending = ooo_mid.frames.iter().find(|f| f["data"]["pieceSeq"] == 3).unwrap();
        assert_eq!(mid_agg["data"]["payload"]["text"], "A");
        assert_eq!(mid_agg["data"]["coveredThroughPieceSeq"], 1);
        assert_eq!(mid_pending["data"]["payload"]["text"], "C");

        // Arrival of 2 flushes 2 and 3 in strict ascending order -> "ABC", coveredThrough=3.
        wal.apply_frame(
            "s_ooo",
            None,
            Some("a_cw"),
            "t_ooo",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 14, "data": {"pieceKind": "text", "turnId": "t_ooo", "pieceSeq": 2, "payload": {"text": "B"}}}),
        );
        wal.apply_frame(
            "s_ooo",
            None,
            Some("a_cw"),
            "t_ooo",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 15, "data": {"pieceKind": "text", "turnId": "t_ooo", "pieceSeq": 2, "payload": {"text": "B"}}}),
        );
        let end_snap = wal.snapshot_all();
        let ooo_end = end_snap.iter().find(|t| t.turn_id.as_deref() == Some("t_ooo")).unwrap();
        assert_eq!(ooo_end.frames.len(), 1);
        assert_eq!(ooo_end.frames[0]["data"]["payload"]["text"], "ABC");
        assert_eq!(ooo_end.frames[0]["data"]["coveredThroughPieceSeq"], 3);

        // 3. SeqCoverage cap boundaries: 64 disjoint ranges accepted, 65th unmergeable rejected.
        let mut cov = SeqCoverage::default();
        for i in 0..MAX_COVERAGE_RANGES as u64 {
            assert!(cov.insert(i * 2 + 1), "range {i} must fit");
        }
        assert_eq!(cov.ranges.len(), MAX_COVERAGE_RANGES);
        assert!(
            !cov.insert((MAX_COVERAGE_RANGES as u64) * 2 + 1),
            "65th disjoint range must be rejected rather than overflowing"
        );
        // Merging across an existing bridge still succeeds at the cap.
        assert!(cov.insert(2), "bridging two existing ranges must succeed at cap");
        assert_eq!(cov.ranges.len(), MAX_COVERAGE_RANGES - 1);
        assert_eq!(cov.contiguous_prefix(), 3);
    }

    #[test]
    fn missing_prefix_preserves_past_128_pending_and_bounds_by_bytes() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());

        // Missing seq 1, arrive seq 2..=131 (1 byte each) -> all 130 preserved.
        for s in 2..=131_u64 {
            wal.apply_frame(
                "s_mp",
                None,
                Some("a_mp"),
                "t_mp",
                Some("boot_1"),
                &json!({"event": "live.piece", "liveSeq": s, "data": {"pieceKind": "text", "turnId": "t_mp", "pieceSeq": s, "payload": {"text": "x"}}}),
            );
        }
        let mid = wal.snapshot_all();
        let mp_mid = mid.iter().find(|t| t.turn_id.as_deref() == Some("t_mp")).unwrap();
        assert!(!mp_mid.truncated);
        assert_eq!(mp_mid.frames.len(), 130, "all 130 pending pieces must survive");

        // Arrival of seq 1 flushes all 131 in order.
        wal.apply_frame(
            "s_mp",
            None,
            Some("a_mp"),
            "t_mp",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 1, "data": {"pieceKind": "text", "turnId": "t_mp", "pieceSeq": 1, "payload": {"text": "A"}}}),
        );
        let end = wal.snapshot_all();
        let mp_end = end.iter().find(|t| t.turn_id.as_deref() == Some("t_mp")).unwrap();
        assert_eq!(mp_end.frames.len(), 1);
        assert_eq!(mp_end.frames[0]["data"]["coveredThroughPieceSeq"], 131);
        let full = mp_end.frames[0]["data"]["payload"]["text"].as_str().unwrap();
        assert!(full.starts_with('A') && full.len() == 131);

        // Exceeding MAX_TURN_BYTES with missing prefix drops oldest pending, keeps newest.
        let chunk = "z".repeat(256 * 1024);
        for s in 2..=7_u64 {
            wal.apply_frame(
                "s_mb",
                None,
                Some("a_mp"),
                "t_mb",
                Some("boot_1"),
                &json!({"event": "live.piece", "liveSeq": s, "data": {"pieceKind": "text", "turnId": "t_mb", "pieceSeq": s, "payload": {"text": format!("P{s}-{chunk}")}}}),
            );
        }
        let mb_snap = wal.snapshot_all();
        let mb = mb_snap.iter().find(|t| t.turn_id.as_deref() == Some("t_mb")).unwrap();
        assert!(mb.truncated);
        assert!(
            mb.frames.iter().any(|f| f["data"]["pieceSeq"] == 7),
            "newest pending piece must be preserved when trimming oldest"
        );
        assert!(
            !mb.frames.iter().any(|f| f["data"]["pieceSeq"] == 2),
            "oldest pending piece must be evicted first"
        );
    }

    #[test]
    fn coverage_emitted_without_aggregate_when_question_precedes_pending_text() {
        let home = tempdir().unwrap();
        let wal = LiveWal::open(home.path());
        wal.apply_frame(
            "s_q",
            None,
            Some("a_q"),
            "t_q",
            Some("boot_1"),
            &json!({"event": "live.question", "liveSeq": 1, "data": {"questionId": "q1", "turnId": "t_q", "pieceSeq": 1}}),
        );
        wal.apply_frame(
            "s_q",
            None,
            Some("a_q"),
            "t_q",
            Some("boot_1"),
            &json!({"event": "live.piece", "liveSeq": 2, "data": {"pieceKind": "text", "turnId": "t_q", "pieceSeq": 3, "payload": {"text": "C"}}}),
        );
        let snap = wal.snapshot_all();
        assert_eq!(snap.len(), 1);
        let pending = snap[0]
            .frames
            .iter()
            .find(|f| f["event"] == "live.piece" && f["data"]["pieceSeq"] == 3)
            .unwrap();
        assert_eq!(pending["data"]["coveredThroughPieceSeq"], 1);
        assert!(pending["data"].get("aggregate").is_none());

        // Question-only snapshot (no aggregate, no pending text, no tool call) still carries coverage.
        let wal_q = LiveWal::open(home.path());
        wal_q.apply_frame(
            "s_qo",
            None,
            Some("a_qo"),
            "t_qo",
            Some("boot_1"),
            &json!({"event": "live.question", "liveSeq": 1, "data": {"questionId": "q1", "turnId": "t_qo", "pieceSeq": 1}}),
        );
        let q_snap = wal_q.snapshot_all();
        assert_eq!(q_snap.len(), 1);
        let qf = q_snap[0]
            .frames
            .iter()
            .find(|f| f["event"] == "live.question")
            .unwrap();
        assert_eq!(qf["sessionId"], "s_qo");
        assert_eq!(qf["agentId"], "a_qo");
        assert_eq!(qf["data"]["turnId"], "t_qo");
        assert_eq!(qf["data"]["coveredThroughPieceSeq"], 1);
    }
}

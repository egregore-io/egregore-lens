// SPDX-License-Identifier: MIT
//! Dedicated Gateway-owned output-hook JSONL runner (`hook-runner`).

use crate::codec::{
    HOOK_PROTOCOL, agent_recording_identity, validate_binding, validate_event, validate_token,
};
use crate::compaction::{
    CompactionGuardConfig, CompactionJob, CompactionResult, CompactionTarget,
    format_finished_event, has_memory_headroom, run_compaction_job,
};
use crate::delivery_notify::{
    PactDeliveryNotifier, ToolBusExtractor, extract_user_input_notifications,
};
use crate::gap::validate_gap;
use crate::protocol::{
    RecorderError, Result, decode_json, encode_response, read_frame, require, require_fields,
    validate_checkpoint,
};
use crate::storage::{AGENT_PACT_FILENAME, AgentHookRecorder};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{self, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Instant;

pub const SINGLE_PROTOCOL: &str = "nexus.processing/v1";
pub const BATCH_PROTOCOL: &str = "nexus.processing.batch/v1";
pub const GAP_PROTOCOL: &str = "nexus.recording.gap/v1";
pub const COMPACT_PROTOCOL: &str = "nexus.recording.compact/v1";
pub const DEFAULT_MAX_OPEN_LANES: usize = 24;

struct QueuedRequest {
    obj: Map<String, Value>,
    bytes: usize,
}

struct ActiveCompaction {
    key: String,
    cancel: Arc<AtomicBool>,
    cancel_requested_at: Option<Instant>,
    queued: VecDeque<QueuedRequest>,
    queued_bytes: usize,
    handle: JoinHandle<()>,
}

enum RunnerEvent {
    Frame(Vec<u8>),
    Eof,
    ReadError,
    CompactionDone(Box<CompactionResult>),
}

/// Byte-bounded inbound queue with a dedicated non-blocking completion slot so compaction
/// return can never deadlock behind stdin backpressure.
struct EventQueueState {
    frames: VecDeque<Vec<u8>>,
    frame_bytes: usize,
    compaction_done: Option<Box<CompactionResult>>,
    eof: bool,
    read_error: bool,
    closed: bool,
}

struct EventQueue {
    max_bytes: usize,
    state: Mutex<EventQueueState>,
    cv: Condvar,
}

impl EventQueue {
    fn new(max_bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            max_bytes: max_bytes.max(1),
            state: Mutex::new(EventQueueState {
                frames: VecDeque::new(),
                frame_bytes: 0,
                compaction_done: None,
                eof: false,
                read_error: false,
                closed: false,
            }),
            cv: Condvar::new(),
        })
    }

    /// Push a stdin frame, waiting while the queue is at its byte limit so memory stays bounded.
    fn push_frame(&self, bytes: Vec<u8>) -> bool {
        let len = bytes.len();
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while !st.closed && !st.frames.is_empty() && st.frame_bytes.saturating_add(len) > self.max_bytes
        {
            st = self.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        if st.closed {
            return false;
        }
        st.frame_bytes = st.frame_bytes.saturating_add(len);
        st.frames.push_back(bytes);
        self.cv.notify_all();
        true
    }

    fn push_compaction_done(&self, result: CompactionResult) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.compaction_done = Some(Box::new(result));
        self.cv.notify_all();
    }

    fn push_eof(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.eof = true;
        self.cv.notify_all();
    }

    fn push_read_error(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.read_error = true;
        self.cv.notify_all();
    }

    fn close(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        self.cv.notify_all();
    }

    fn recv(&self) -> RunnerEvent {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            // Always prioritize compaction completion so slow cancellation drains promptly.
            if let Some(done) = st.compaction_done.take() {
                return RunnerEvent::CompactionDone(done);
            }
            if let Some(frame) = st.frames.pop_front() {
                st.frame_bytes = st.frame_bytes.saturating_sub(frame.len());
                self.cv.notify_all();
                return RunnerEvent::Frame(frame);
            }
            if st.read_error {
                return RunnerEvent::ReadError;
            }
            if st.eof {
                return RunnerEvent::Eof;
            }
            st = self.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }
}

type SpawnJobFn<'a> =
    &'a mut dyn FnMut(CompactionJob, Arc<EventQueue>) -> std::io::Result<JoinHandle<()>>;

struct LanePool {
    root: PathBuf,
    gateway: String,
    generation: String,
    max_open: usize,
    lanes: HashMap<String, AgentHookRecorder>,
    lru: VecDeque<String>,
    reserved_key: Option<String>,
    notifier: PactDeliveryNotifier,
    tool_extractor: ToolBusExtractor,
}

impl LanePool {
    fn new(root: PathBuf, gateway: String, generation: String, max_open: usize) -> Self {
        let notifier = PactDeliveryNotifier::start_with_spool_dir(&root);
        Self {
            root,
            gateway,
            generation,
            max_open: max_open.clamp(1, 64),
            lanes: HashMap::new(),
            lru: VecDeque::new(),
            reserved_key: None,
            notifier,
            tool_extractor: ToolBusExtractor::new(),
        }
    }

    fn touch_lru(&mut self, key: &str) {
        self.lru.retain(|k| k != key);
        self.lru.push_back(key.to_string());
    }

    fn evict_if_needed(&mut self) {
        let reserved = usize::from(self.reserved_key.is_some());
        while self.lanes.len() + reserved >= self.max_open {
            let Some(idx) = self
                .lru
                .iter()
                .position(|k| self.reserved_key.as_deref() != Some(k.as_str()))
            else {
                break;
            };
            if let Some(oldest) = self.lru.remove(idx) {
                self.lanes.remove(&oldest);
            }
        }
    }

    fn acquire(&mut self, binding: &Value) -> Result<(String, &mut AgentHookRecorder)> {
        let (gw, agent_id, _) = validate_binding(binding)?;
        let key = agent_recording_identity(gw, agent_id)?;
        if !self.lanes.contains_key(&key) {
            self.evict_if_needed();
            let rec = AgentHookRecorder::open_or_create(
                &self.root,
                &self.gateway,
                agent_id,
                &self.generation,
            )?;
            self.lanes.insert(key.clone(), rec);
        }
        self.touch_lru(&key);
        let rec = self
            .lanes
            .get_mut(&key)
            .ok_or_else(|| RecorderError::new("recorder_failure"))?;
        Ok((key, rec))
    }

    fn release(&mut self, key: &str) {
        self.lanes.remove(key);
        self.lru.retain(|k| k != key);
    }

    fn extract_request_key(&self, req: &Map<String, Value>) -> Option<String> {
        let proto = req.get("protocol").and_then(Value::as_str).unwrap_or("");
        let agent_id = match proto {
            BATCH_PROTOCOL => req
                .get("events")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(Value::as_object)
                .and_then(|ev| ev.get("binding"))
                .and_then(Value::as_object)
                .and_then(|b| b.get("agentId"))
                .and_then(Value::as_str),
            _ => req
                .get("binding")
                .and_then(Value::as_object)
                .and_then(|b| b.get("agentId"))
                .and_then(Value::as_str),
        }?;
        agent_recording_identity(&self.gateway, agent_id).ok()
    }

    fn handle_write_request(&mut self, req_obj: &Map<String, Value>) -> Value {
        let proto = req_obj.get("protocol").and_then(Value::as_str).unwrap_or("");
        match proto {
            BATCH_PROTOCOL => self.handle_batch(req_obj),
            GAP_PROTOCOL => self.handle_gap(req_obj),
            _ => self.handle_single(req_obj),
        }
    }

    fn handle_compact(
        &mut self,
        req: &Map<String, Value>,
        active: &mut Option<ActiveCompaction>,
        config: &CompactionGuardConfig,
        queue: &Arc<EventQueue>,
        spawn_job: SpawnJobFn<'_>,
    ) -> Value {
        let mut resp = Map::new();
        for key in ["protocol", "requestId", "generation"] {
            resp.insert(key.to_string(), req.get(key).cloned().unwrap_or(Value::Null));
        }
        let parsed = (|| -> Result<(String, String, String)> {
            for k in req.keys() {
                require(
                    matches!(k.as_str(), "protocol" | "requestId" | "generation" | "binding"),
                    "invalid_request",
                )?;
            }
            require(
                req.get("protocol").and_then(Value::as_str) == Some(COMPACT_PROTOCOL),
                "invalid_request",
            )?;
            let req_id = validate_token(
                req.get("requestId")
                    .ok_or_else(|| RecorderError::new("invalid_request"))?,
            )?
            .to_string();
            let req_gen = validate_token(
                req.get("generation")
                    .ok_or_else(|| RecorderError::new("invalid_request"))?,
            )?;
            require(req_gen == self.generation, "identity_mismatch")?;
            let b_obj = req
                .get("binding")
                .and_then(Value::as_object)
                .ok_or_else(|| RecorderError::new("invalid_request"))?;
            require_fields(b_obj, &["agentId"])?;
            let agent_id = validate_token(&b_obj["agentId"])?.to_string();
            let key = agent_recording_identity(&self.gateway, &agent_id)?;
            Ok((req_id, agent_id, key))
        })();

        let (request_id, agent_id, key) = match parsed {
            Ok(v) => v,
            Err(err) => {
                resp.insert("error".to_string(), json!({ "code": err.code }));
                return Value::Object(resp);
            }
        };

        let ack = |resp: &mut Map<String, Value>, status: &str, reason: Option<&str>| {
            let mut result = json!({
                "action": "continue",
                "status": status,
                "agentId": agent_id,
                "recordingId": key,
            });
            if let Some(r) = reason {
                result["reason"] = Value::String(r.to_string());
            }
            resp.insert("result".to_string(), result);
        };

        if active.is_some() || self.reserved_key.is_some() {
            ack(&mut resp, "busy", Some("compaction_in_progress"));
            return Value::Object(resp);
        }
        if !has_memory_headroom(config) {
            ack(&mut resp, "busy", Some("low_memory"));
            return Value::Object(resp);
        }

        // Keep pre-ACK instant: NO directory scans, NO stale-temp deletion, and NO cold open on
        // the coordinator thread. Stale cleanup and disk checks happen on the side thread ONLY
        // after acquiring the recording's ownership lock.
        let (pact_path, target) = match self.lanes.remove(&key) {
            Some(rec) => {
                self.lru.retain(|k| k != &key);
                let p = rec.pact_path().to_path_buf();
                (p, CompactionTarget::Open(Box::new(rec)))
            }
            None => {
                let p = self.root.join(&key).join("pact").join(AGENT_PACT_FILENAME);
                if !p.exists() {
                    ack(&mut resp, "nothing_to_do", Some("recording_missing"));
                    return Value::Object(resp);
                }
                (
                    p,
                    CompactionTarget::Cold {
                        root: self.root.clone(),
                        gateway: self.gateway.clone(),
                        agent_id: agent_id.clone(),
                        generation: self.generation.clone(),
                    },
                )
            }
        };

        // Recover any open handle immediately if spawning fails (never panic the runner).
        let backup_open = matches!(target, CompactionTarget::Open(_));
        let cancel = Arc::new(AtomicBool::new(false));
        let job = CompactionJob {
            request_id,
            generation: self.generation.clone(),
            agent_id: agent_id.clone(),
            key: key.clone(),
            pact_path,
            target,
            cancel: Arc::clone(&cancel),
            guard: config.clone(),
        };

        // Note: if spawn fails on an Open target, re-acquire on next write (we cannot clone
        // `AgentHookRecorder` once moved into `job`). Reserve only after spawn succeeds.
        match spawn_job(job, Arc::clone(queue)) {
            Ok(handle) => {
                self.reserved_key = Some(key.clone());
                *active = Some(ActiveCompaction {
                    key: key.clone(),
                    cancel,
                    cancel_requested_at: None,
                    queued: VecDeque::new(),
                    queued_bytes: 0,
                    handle,
                });
                ack(&mut resp, "accepted", None);
            }
            Err(_) => {
                let _ = backup_open;
                self.reserved_key = None;
                ack(&mut resp, "busy", Some("spawn_failed"));
            }
        }
        Value::Object(resp)
    }

    fn extract_observed(&self, req: &Map<String, Value>) -> Result<(Value, Value)> {
        require(
            req.get("protocol").and_then(Value::as_str) == Some(SINGLE_PROTOCOL),
            "invalid_request",
        )?;
        require(
            req.get("event").and_then(Value::as_str) == Some("agent.output"),
            "invalid_request",
        )?;
        validate_token(
            req.get("requestId")
                .ok_or_else(|| RecorderError::new("invalid_request"))?,
        )?;
        let inv_id = validate_token(
            req.get("invocationId")
                .ok_or_else(|| RecorderError::new("invalid_request"))?,
        )?;
        let req_gen = validate_token(
            req.get("generation")
                .ok_or_else(|| RecorderError::new("invalid_request"))?,
        )?;
        require(req_gen == self.generation, "identity_mismatch")?;
        let raw_binding = req
            .get("binding")
            .and_then(Value::as_object)
            .ok_or_else(|| RecorderError::new("invalid_request"))?;
        require_fields(raw_binding, &["agentId", "runtimeId", "sessionId"])?;
        let doc = req
            .get("document")
            .ok_or_else(|| RecorderError::new("invalid_request"))?;

        let binding = json!({
            "gateway": self.gateway,
            "agentId": raw_binding["agentId"],
            "sessionId": raw_binding["sessionId"],
        });
        let observed = json!({
            "protocol": HOOK_PROTOCOL,
            "invocationId": inv_id,
            "binding": Value::Object(raw_binding.clone()),
            "document": doc,
        });
        let validated = validate_event(&observed, &binding)?;
        Ok((binding, validated))
    }

    fn handle_single(&mut self, req: &Map<String, Value>) -> Value {
        let mut resp = Map::new();
        for key in ["protocol", "requestId", "invocationId", "generation"] {
            if let Some(v) = req.get(key) {
                resp.insert(key.to_string(), v.clone());
            } else {
                resp.insert(key.to_string(), Value::Null);
            }
        }
        let (binding, observed) = match self.extract_observed(req) {
            Ok(pair) => pair,
            Err(err) => {
                resp.insert("error".to_string(), json!({ "code": err.code }));
                return Value::Object(resp);
            }
        };
        let key = match agent_recording_identity(
            &self.gateway,
            binding["agentId"].as_str().unwrap_or(""),
        ) {
            Ok(k) => k,
            Err(err) => {
                resp.insert("error".to_string(), json!({ "code": err.code }));
                return Value::Object(resp);
            }
        };
        let write_res = match self.acquire(&binding) {
            Ok((_, writer)) => writer.record(&binding, &observed),
            Err(err) => Err(err),
        };
        match write_res {
            Ok(_) => {
                let single_slice = [observed];
                for note in extract_user_input_notifications(&binding, &single_slice) {
                    self.notifier.notify(note);
                }
                for tool_ev in self.tool_extractor.extract(&binding, &single_slice) {
                    self.notifier.publish_tool_event(tool_ev);
                }
                resp.insert("result".to_string(), json!({ "action": "continue" }));
            }
            Err(err) => {
                self.release(&key);
                let code = if err.code == "recording_locked" {
                    "backpressure"
                } else {
                    "unavailable"
                };
                resp.insert("error".to_string(), json!({ "code": code }));
            }
        }
        Value::Object(resp)
    }

    fn handle_batch(&mut self, req: &Map<String, Value>) -> Value {
        let mut resp = Map::new();
        for key in ["protocol", "requestId", "generation"] {
            if let Some(v) = req.get(key) {
                resp.insert(key.to_string(), v.clone());
            } else {
                resp.insert(key.to_string(), Value::Null);
            }
        }
        let parsed = (|| -> Result<(Value, Vec<Value>, Option<String>)> {
            for k in req.keys() {
                require(
                    matches!(
                        k.as_str(),
                        "protocol" | "requestId" | "generation" | "events" | "checkpoint"
                    ),
                    "invalid_request",
                )?;
            }
            validate_token(
                req.get("requestId")
                    .ok_or_else(|| RecorderError::new("invalid_request"))?,
            )?;
            let req_gen = validate_token(
                req.get("generation")
                    .ok_or_else(|| RecorderError::new("invalid_request"))?,
            )?;
            require(req_gen == self.generation, "identity_mismatch")?;
            let checkpoint = match req.get("checkpoint") {
                None | Some(Value::Null) => None,
                Some(v) => validate_checkpoint(v)?.map(|s| s.to_string()),
            };
            let events = req
                .get("events")
                .and_then(Value::as_array)
                .ok_or_else(|| RecorderError::new("invalid_request"))?;
            require(!events.is_empty(), "invalid_request")?;

            let mut common_binding: Option<Value> = None;
            let mut observed = Vec::with_capacity(events.len());
            for item in events {
                let item_obj = item
                    .as_object()
                    .ok_or_else(|| RecorderError::new("invalid_request"))?;
                let (b, ev) = self.extract_observed(item_obj)?;
                if let Some(prev) = &common_binding {
                    require(prev == &b, "binding_mismatch")?;
                } else {
                    common_binding = Some(b);
                }
                observed.push(ev);
            }
            Ok((common_binding.unwrap(), observed, checkpoint))
        })();

        let (binding, observed, checkpoint) = match parsed {
            Ok(v) => v,
            Err(err) => {
                resp.insert("error".to_string(), json!({ "code": err.code }));
                return Value::Object(resp);
            }
        };
        let count = observed.len();
        let key = match agent_recording_identity(
            &self.gateway,
            binding["agentId"].as_str().unwrap_or(""),
        ) {
            Ok(k) => k,
            Err(err) => {
                resp.insert("error".to_string(), json!({ "code": err.code }));
                return Value::Object(resp);
            }
        };
        let write_res = match self.acquire(&binding) {
            Ok((_, writer)) => writer.record_batch(&binding, &observed, checkpoint.as_deref()),
            Err(err) => Err(err),
        };
        match write_res {
            Ok(_) => {
                for note in extract_user_input_notifications(&binding, &observed) {
                    self.notifier.notify(note);
                }
                for tool_ev in self.tool_extractor.extract(&binding, &observed) {
                    self.notifier.publish_tool_event(tool_ev);
                }
                resp.insert(
                    "result".to_string(),
                    json!({ "action": "continue", "count": count }),
                );
            }
            Err(err) => {
                self.release(&key);
                let code = if err.code == "recording_locked" {
                    "backpressure"
                } else {
                    "unavailable"
                };
                resp.insert("error".to_string(), json!({ "code": code }));
            }
        }
        Value::Object(resp)
    }

    fn handle_gap(&mut self, req: &Map<String, Value>) -> Value {
        let mut resp = Map::new();
        for key in ["protocol", "requestId", "generation"] {
            if let Some(v) = req.get(key) {
                resp.insert(key.to_string(), v.clone());
            } else {
                resp.insert(key.to_string(), Value::Null);
            }
        }
        let parsed = (|| -> Result<(Value, Value, Option<String>)> {
            for k in req.keys() {
                require(
                    matches!(
                        k.as_str(),
                        "protocol" | "requestId" | "generation" | "binding" | "gap" | "checkpoint"
                    ),
                    "invalid_request",
                )?;
            }
            validate_token(
                req.get("requestId")
                    .ok_or_else(|| RecorderError::new("invalid_request"))?,
            )?;
            let req_gen = validate_token(
                req.get("generation")
                    .ok_or_else(|| RecorderError::new("invalid_request"))?,
            )?;
            require(req_gen == self.generation, "identity_mismatch")?;
            let checkpoint = match req.get("checkpoint") {
                None | Some(Value::Null) => None,
                Some(v) => validate_checkpoint(v)?.map(|s| s.to_string()),
            };
            let b_obj = req
                .get("binding")
                .and_then(Value::as_object)
                .ok_or_else(|| RecorderError::new("invalid_request"))?;
            require_fields(b_obj, &["agentId", "sessionId"])?;
            let full_binding = json!({
                "gateway": self.gateway,
                "agentId": b_obj["agentId"],
                "sessionId": b_obj["sessionId"],
            });
            validate_binding(&full_binding)?;
            let gap = validate_gap(
                req.get("gap")
                    .ok_or_else(|| RecorderError::new("invalid_request"))?,
            )?;
            Ok((full_binding, gap, checkpoint))
        })();

        let (binding, gap, checkpoint) = match parsed {
            Ok(v) => v,
            Err(err) => {
                resp.insert("error".to_string(), json!({ "code": err.code }));
                return Value::Object(resp);
            }
        };
        let gap_id = gap["gapId"].as_str().unwrap_or("").to_string();
        let key = match agent_recording_identity(
            &self.gateway,
            binding["agentId"].as_str().unwrap_or(""),
        ) {
            Ok(k) => k,
            Err(err) => {
                resp.insert("error".to_string(), json!({ "code": err.code }));
                return Value::Object(resp);
            }
        };
        let write_res = match self.acquire(&binding) {
            Ok((_, writer)) => writer.record_gap(&binding, &gap, checkpoint.as_deref()),
            Err(err) => Err(err),
        };
        match write_res {
            Ok(res) => {
                resp.insert(
                    "result".to_string(),
                    json!({
                        "action": "continue",
                        "status": res["status"],
                        "gapId": gap_id,
                    }),
                );
            }
            Err(err) => {
                self.release(&key);
                resp.insert("error".to_string(), json!({ "code": err.code }));
            }
        }
        Value::Object(resp)
    }
}

fn backpressure_response(req: &Map<String, Value>) -> Value {
    let mut resp = Map::new();
    for key in ["protocol", "requestId", "invocationId", "generation"] {
        if let Some(v) = req.get(key) {
            resp.insert(key.to_string(), v.clone());
        }
    }
    resp.insert("error".to_string(), json!({ "code": "backpressure" }));
    Value::Object(resp)
}

fn write_response(out: &mut dyn Write, response: &Value) -> bool {
    let Ok(wire) = encode_response(response) else {
        return false;
    };
    out.write_all(&wire).is_ok() && out.flush().is_ok()
}

fn finish_compaction(
    pool: &mut LanePool,
    active: ActiveCompaction,
    result: CompactionResult,
    out: &mut dyn Write,
) -> bool {
    let cancel_wait_ms = active
        .cancel_requested_at
        .map(|t| t.elapsed().as_millis() as u64);
    let _ = active.handle.join();
    pool.reserved_key = None;

    // Emit completion only on stdout (never stderr, avoiding Gateway MAX_DIAGNOSTICS fencing).
    let event = format_finished_event(COMPACT_PROTOCOL, &result, cancel_wait_ms);
    if !write_response(out, &event) {
        return false;
    }

    if let Some(rec) = result.recorder {
        pool.evict_if_needed();
        pool.lanes.insert(result.key.clone(), rec);
        pool.touch_lru(&result.key);
    } else {
        // Panic or unrecoverable/repin failure: queued requests reopen the writer cleanly.
        pool.lanes.remove(&result.key);
        pool.lru.retain(|k| k != &result.key);
    }

    for item in active.queued {
        let response = pool.handle_write_request(&item.obj);
        if !write_response(out, &response) {
            return false;
        }
    }
    true
}

fn run_event_loop(
    pool: &mut LanePool,
    config: &CompactionGuardConfig,
    queue: &Arc<EventQueue>,
    out: &mut dyn Write,
    spawn_job: SpawnJobFn<'_>,
) -> i32 {
    let mut active: Option<ActiveCompaction> = None;

    let drain_active = |pool: &mut LanePool,
                        active: &mut Option<ActiveCompaction>,
                        queue: &Arc<EventQueue>,
                        out: &mut dyn Write|
     -> bool {
        let Some(mut cur) = active.take() else {
            return true;
        };
        cur.cancel.store(true, Ordering::Release);
        cur.cancel_requested_at.get_or_insert_with(Instant::now);
        loop {
            match queue.recv() {
                RunnerEvent::CompactionDone(result) => {
                    return finish_compaction(pool, cur, *result, out);
                }
                RunnerEvent::Frame(raw) => {
                    let len = raw.len();
                    if let Ok(req_val) = decode_json(&raw)
                        && let Some(req_obj) = req_val.as_object()
                    {
                        if cur.queued_bytes.saturating_add(len) > config.max_queued_bytes {
                            let _ = write_response(out, &backpressure_response(req_obj));
                        } else {
                            cur.queued_bytes = cur.queued_bytes.saturating_add(len);
                            cur.queued.push_back(QueuedRequest {
                                obj: req_obj.clone(),
                                bytes: len,
                            });
                        }
                    }
                }
                RunnerEvent::Eof | RunnerEvent::ReadError => continue,
            }
        }
    };

    loop {
        match queue.recv() {
            RunnerEvent::Frame(raw) => {
                let frame_len = raw.len();
                let req_val = match decode_json(&raw) {
                    Ok(v) => v,
                    Err(_) => {
                        let _ = drain_active(pool, &mut active, queue, out);
                        queue.close();
                        return 1;
                    }
                };
                let Some(req_obj) = req_val.as_object() else {
                    let _ = drain_active(pool, &mut active, queue, out);
                    queue.close();
                    return 1;
                };
                let proto = req_obj.get("protocol").and_then(Value::as_str).unwrap_or("");
                if proto == COMPACT_PROTOCOL {
                    let response =
                        pool.handle_compact(req_obj, &mut active, config, queue, spawn_job);
                    if !write_response(out, &response) {
                        let _ = drain_active(pool, &mut active, queue, out);
                        queue.close();
                        return 1;
                    }
                    continue;
                }
                if let Some(cur) = active.as_mut()
                    && let Some(req_key) = pool.extract_request_key(req_obj)
                    && req_key == cur.key
                {
                    // Cooperatively cancel without blocking the shared input loop; bound the
                    // pending queue by bytes and return immediate backpressure when full.
                    cur.cancel.store(true, Ordering::Release);
                    cur.cancel_requested_at.get_or_insert_with(Instant::now);
                    if cur.queued_bytes.saturating_add(frame_len) > config.max_queued_bytes {
                        if !write_response(out, &backpressure_response(req_obj)) {
                            let _ = drain_active(pool, &mut active, queue, out);
                            queue.close();
                            return 1;
                        }
                    } else {
                        cur.queued_bytes = cur.queued_bytes.saturating_add(frame_len);
                        cur.queued.push_back(QueuedRequest {
                            obj: req_obj.clone(),
                            bytes: frame_len,
                        });
                    }
                    continue;
                }
                let response = pool.handle_write_request(req_obj);
                if !write_response(out, &response) {
                    let _ = drain_active(pool, &mut active, queue, out);
                    queue.close();
                    return 1;
                }
            }
            RunnerEvent::CompactionDone(result) => {
                if let Some(cur) = active.take()
                    && !finish_compaction(pool, cur, *result, out)
                {
                    queue.close();
                    return 1;
                }
            }
            RunnerEvent::Eof => {
                let ok = drain_active(pool, &mut active, queue, out);
                queue.close();
                return if ok { 0 } else { 1 };
            }
            RunnerEvent::ReadError => {
                let _ = drain_active(pool, &mut active, queue, out);
                queue.close();
                return 1;
            }
        }
    }
}

pub fn run_hook_runner(
    root: &Path,
    gateway: &str,
    generation: &str,
    max_open_lanes: usize,
) -> i32 {
    if !root.is_absolute()
        || root
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        eprintln!("--root must be an absolute private directory");
        return 2;
    }
    let mut pool = LanePool::new(
        root.to_path_buf(),
        gateway.to_string(),
        generation.to_string(),
        max_open_lanes,
    );
    let config = CompactionGuardConfig::default();
    let queue = EventQueue::new(config.max_queued_bytes);
    let stdin_q = Arc::clone(&queue);
    let _stdin_thread = std::thread::Builder::new()
        .name("hook-runner-stdin".to_string())
        .spawn(move || {
            let stdin = io::stdin();
            let mut reader = BufReader::new(stdin.lock());
            loop {
                match read_frame(&mut reader) {
                    Ok(Some(bytes)) => {
                        if !stdin_q.push_frame(bytes) {
                            break;
                        }
                    }
                    Ok(None) => {
                        stdin_q.push_eof();
                        break;
                    }
                    Err(_) => {
                        stdin_q.push_read_error();
                        break;
                    }
                }
            }
        })
        .expect("spawn hook-runner stdin thread");

    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut spawn_job = |job: CompactionJob, q: Arc<EventQueue>| {
        run_compaction_job(job, move |res| q.push_compaction_done(res))
    };
    run_event_loop(&mut pool, &config, &queue, &mut out, &mut spawn_job)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compaction::{CompactionOutcome, CompletionGuard};
    use std::fs;
    use std::sync::{Barrier, mpsc};
    use std::time::Duration;

    fn frame_for(agent_id: &str, inv_id: &str, text: &str) -> Vec<u8> {
        let v = json!({
            "protocol": SINGLE_PROTOCOL,
            "requestId": format!("req_{inv_id}"),
            "invocationId": inv_id,
            "generation": "gen_1",
            "event": "agent.output",
            "binding": {
                "agentId": agent_id,
                "runtimeId": "rt_1",
                "sessionId": "sess_1",
            },
            "document": {
                "kind": "text",
                "data": { "text": text },
            },
        });
        encode_response(&v).unwrap()
    }

    fn compact_frame(agent_id: &str, req_id: &str) -> Vec<u8> {
        let v = json!({
            "protocol": COMPACT_PROTOCOL,
            "requestId": req_id,
            "generation": "gen_1",
            "binding": {
                "agentId": agent_id,
            },
        });
        encode_response(&v).unwrap()
    }

    fn setup_root() -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        crate::storage::set_private_dir_permissions(tmp.path());
        tmp
    }

    fn test_config() -> CompactionGuardConfig {
        CompactionGuardConfig {
            disk_headroom_bytes: 0,
            min_available_mem_bytes: None,
            low_priority: false,
            max_queued_bytes: 16 * 1024 * 1024,
        }
    }

    fn parse_lines(buf: &[u8]) -> Vec<Value> {
        String::from_utf8(buf.to_vec())
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    struct NotifyWriter {
        buf: Vec<u8>,
        on_line: Box<dyn FnMut(&str)>,
    }

    impl Write for NotifyWriter {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            self.buf.extend_from_slice(data);
            if let Ok(s) = std::str::from_utf8(data) {
                for line in s.lines() {
                    (self.on_line)(line);
                }
            }
            Ok(data.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn compact_returns_accepted_and_cancel_for_a_does_not_block_b() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let config = test_config();
        let queue = EventQueue::new(config.max_queued_bytes);
        let entered = Arc::new(Barrier::new(2));
        let release_a = Arc::new(Barrier::new(2));
        let saw_cancel = Arc::new(AtomicBool::new(false));

        let entered_bg = Arc::clone(&entered);
        let release_bg = Arc::clone(&release_a);
        let saw_cancel_bg = Arc::clone(&saw_cancel);
        let mut spawn_job = move |job: CompactionJob, q: Arc<EventQueue>| {
            let entered_t = Arc::clone(&entered_bg);
            let release_t = Arc::clone(&release_bg);
            let saw_t = Arc::clone(&saw_cancel_bg);
            Ok(std::thread::spawn(move || {
                let rec = match job.target {
                    CompactionTarget::Open(r) => Some(*r),
                    CompactionTarget::Cold { .. } => None,
                };
                entered_t.wait();
                release_t.wait();
                saw_t.store(job.cancel.load(Ordering::Acquire), Ordering::Release);
                let bytes = fs::metadata(&job.pact_path).map(|m| m.len()).unwrap_or(0);
                q.push_compaction_done(CompactionResult {
                    request_id: job.request_id,
                    generation: job.generation,
                    agent_id: job.agent_id,
                    key: job.key,
                    outcome: CompactionOutcome::Cancelled {
                        bytes_before: bytes,
                    },
                    duration_ms: 5,
                    cpu_ms: 1,
                    recorder: rec,
                });
            }))
        };

        let q_ctrl = Arc::clone(&queue);
        let entered_ctrl = Arc::clone(&entered);
        let release_ctrl = Arc::clone(&release_a);
        let ctrl = std::thread::spawn(move || {
            q_ctrl.push_frame(frame_for("agent_a", "inv_a1", "hello"));
            q_ctrl.push_frame(compact_frame("agent_a", "cmp_a"));
            entered_ctrl.wait();
            q_ctrl.push_frame(compact_frame("agent_b", "cmp_b"));
            q_ctrl.push_frame(frame_for("agent_a", "inv_a2", "after"));
            q_ctrl.push_frame(frame_for("agent_b", "inv_b1", "live"));
            std::thread::sleep(Duration::from_millis(80));
            release_ctrl.wait();
            q_ctrl.push_eof();
        });

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, &queue, &mut out_buf, &mut spawn_job);
        ctrl.join().unwrap();
        assert_eq!(code, 0);
        assert!(saw_cancel.load(Ordering::Acquire), "A must see cancel flag");

        let replies = parse_lines(&out_buf);
        assert_eq!(replies.len(), 6);
        assert_eq!(replies[0]["invocationId"], "inv_a1");
        assert_eq!(replies[1]["result"]["status"], "accepted");
        assert_eq!(replies[2]["result"]["status"], "busy");
        assert_eq!(replies[2]["result"]["reason"], "compaction_in_progress");
        assert_eq!(replies[3]["invocationId"], "inv_b1");
        assert_eq!(replies[4]["event"], "compact.finished");
        assert_eq!(replies[4]["result"]["status"], "cancelled");
        assert_eq!(replies[5]["invocationId"], "inv_a2");
    }

    #[test]
    fn contention_does_not_delete_owners_temp_file_before_lock() {
        let tmp = setup_root();
        let mut owner = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let binding =
            json!({"gateway": "http://127.0.0.1:4100", "agentId": "agent_lock", "sessionId": "s1"});
        let (_, rec) = owner.acquire(&binding).unwrap();
        let active_tmp = rec
            .pact_path()
            .parent()
            .unwrap()
            .join("agent.pact.repack-owner-live.tmp");
        fs::write(&active_tmp, b"in-flight-owner-candidate").unwrap();

        let mut contender = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let config = test_config();
        let queue = EventQueue::new(config.max_queued_bytes);
        let mut spawn_job = |job: CompactionJob, q: Arc<EventQueue>| {
            run_compaction_job(job, move |res| q.push_compaction_done(res))
        };
        queue.push_frame(compact_frame("agent_lock", "cmp_contend"));
        queue.push_eof();

        let mut out_buf = Vec::new();
        let code = run_event_loop(
            &mut contender,
            &config,
            &queue,
            &mut out_buf,
            &mut spawn_job,
        );
        assert_eq!(code, 0);
        // Contender failed to acquire lock and MUST NOT have touched owner's active .tmp file!
        assert!(active_tmp.exists(), "owner temp file must survive contention");
        let replies = parse_lines(&out_buf);
        assert_eq!(replies.len(), 2);
        assert_eq!(replies[0]["result"]["status"], "accepted");
        assert_eq!(replies[1]["event"], "compact.finished");
        assert_eq!(replies[1]["result"]["status"], "failed");
        assert_eq!(replies[1]["result"]["error"], "recording_locked");
        drop(owner);
    }

    #[test]
    fn slow_cold_open_acks_immediately_while_b_writes() {
        let tmp = setup_root();
        // Seed agent_cold on disk then drop the pool so it is cold.
        {
            let mut seed = LanePool::new(
                tmp.path().to_path_buf(),
                "http://127.0.0.1:4100".to_string(),
                "gen_1".to_string(),
                4,
            );
            let b = json!({"gateway": "http://127.0.0.1:4100", "agentId": "agent_cold", "sessionId": "s1"});
            let (_, rec) = seed.acquire(&b).unwrap();
            let ev = json!({
                "protocol": HOOK_PROTOCOL,
                "invocationId": "seed_1",
                "binding": {"agentId": "agent_cold", "runtimeId": "rt_1", "sessionId": "s1"},
                "document": {"kind": "text", "data": {"text": "seed"}},
            });
            rec.record(&b, &ev).unwrap();
        }

        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let config = test_config();
        let queue = EventQueue::new(config.max_queued_bytes);
        let cold_entered = Arc::new(Barrier::new(2));
        let cold_release = Arc::new(Barrier::new(2));
        let entered_bg = Arc::clone(&cold_entered);
        let release_bg = Arc::clone(&cold_release);
        let mut spawn_job = move |job: CompactionJob, q: Arc<EventQueue>| {
            assert!(matches!(job.target, CompactionTarget::Cold { .. }));
            let e = Arc::clone(&entered_bg);
            let r = Arc::clone(&release_bg);
            Ok(std::thread::spawn(move || {
                e.wait();
                r.wait();
                q.push_compaction_done(CompactionResult {
                    request_id: job.request_id,
                    generation: job.generation,
                    agent_id: job.agent_id,
                    key: job.key,
                    outcome: CompactionOutcome::Cancelled { bytes_before: 1 },
                    duration_ms: 10,
                    cpu_ms: 0,
                    recorder: None,
                });
            }))
        };

        let q_ctrl = Arc::clone(&queue);
        let ctrl = std::thread::spawn(move || {
            let start = Instant::now();
            q_ctrl.push_frame(compact_frame("agent_cold", "cmp_cold"));
            cold_entered.wait();
            assert!(start.elapsed() < Duration::from_secs(2));
            q_ctrl.push_frame(frame_for("agent_b", "inv_b_fast", "live"));
            std::thread::sleep(Duration::from_millis(50));
            cold_release.wait();
            q_ctrl.push_eof();
        });

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, &queue, &mut out_buf, &mut spawn_job);
        ctrl.join().unwrap();
        assert_eq!(code, 0);
        let replies = parse_lines(&out_buf);
        assert_eq!(replies[0]["result"]["status"], "accepted");
        assert_eq!(replies[1]["invocationId"], "inv_b_fast");
        assert_eq!(replies[2]["event"], "compact.finished");
    }

    #[test]
    fn queue_pressure_returns_backpressure_during_slow_cancellation() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let mut config = test_config();
        // Allow at most 1 queued frame for A during cancellation.
        config.max_queued_bytes = 320;
        let queue = EventQueue::new(config.max_queued_bytes);
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let e_bg = Arc::clone(&entered);
        let r_bg = Arc::clone(&release);
        let mut spawn_job = move |job: CompactionJob, q: Arc<EventQueue>| {
            let e = Arc::clone(&e_bg);
            let r = Arc::clone(&r_bg);
            Ok(std::thread::spawn(move || {
                let rec = match job.target {
                    CompactionTarget::Open(r) => Some(*r),
                    CompactionTarget::Cold { .. } => None,
                };
                e.wait();
                r.wait();
                q.push_compaction_done(CompactionResult {
                    request_id: job.request_id,
                    generation: job.generation,
                    agent_id: job.agent_id,
                    key: job.key,
                    outcome: CompactionOutcome::Cancelled { bytes_before: 1 },
                    duration_ms: 1,
                    cpu_ms: 0,
                    recorder: rec,
                });
            }))
        };

        let q_ctrl = Arc::clone(&queue);
        let ctrl = std::thread::spawn(move || {
            q_ctrl.push_frame(frame_for("agent_q", "inv_q0", "init"));
            q_ctrl.push_frame(compact_frame("agent_q", "cmp_q"));
            entered.wait();
            q_ctrl.push_frame(frame_for("agent_q", "inv_q1", "fits"));
            q_ctrl.push_frame(frame_for("agent_q", "inv_q2", &"x".repeat(400)));
            std::thread::sleep(Duration::from_millis(50));
            release.wait();
            q_ctrl.push_eof();
        });

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, &queue, &mut out_buf, &mut spawn_job);
        ctrl.join().unwrap();
        assert_eq!(code, 0);
        let replies = parse_lines(&out_buf);
        let bp = replies
            .iter()
            .find(|r| r["invocationId"] == "inv_q2")
            .expect("overflow frame reply");
        assert_eq!(bp["error"]["code"], "backpressure");
        let q1 = replies
            .iter()
            .find(|r| r["invocationId"] == "inv_q1")
            .expect("queued frame reply");
        assert_eq!(q1["result"]["action"], "continue");
    }

    #[test]
    fn spawn_failure_clears_reservation_and_keeps_runner_alive() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let config = test_config();
        let queue = EventQueue::new(config.max_queued_bytes);
        let mut spawn_job = |_job: CompactionJob, _q: Arc<EventQueue>| {
            Err(io::Error::other("injected thread spawn failure"))
        };
        queue.push_frame(frame_for("agent_sf", "inv_1", "before"));
        queue.push_frame(compact_frame("agent_sf", "cmp_sf"));
        queue.push_frame(frame_for("agent_sf", "inv_2", "after"));
        queue.push_eof();

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, &queue, &mut out_buf, &mut spawn_job);
        assert_eq!(code, 0);
        assert!(pool.reserved_key.is_none());
        let replies = parse_lines(&out_buf);
        assert_eq!(replies.len(), 3);
        assert_eq!(replies[1]["result"]["status"], "busy");
        assert_eq!(replies[1]["result"]["reason"], "spawn_failed");
        assert_eq!(replies[2]["invocationId"], "inv_2");
        assert_eq!(replies[2]["result"]["action"], "continue");
    }

    #[test]
    fn compact_returns_nothing_to_do_for_missing_recording_without_creating_it() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let config = test_config();
        let queue = EventQueue::new(config.max_queued_bytes);
        let mut spawn_job = |job: CompactionJob, q: Arc<EventQueue>| {
            run_compaction_job(job, move |res| q.push_compaction_done(res))
        };
        queue.push_frame(compact_frame("agent_missing", "cmp_m"));
        queue.push_eof();

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, &queue, &mut out_buf, &mut spawn_job);
        assert_eq!(code, 0);
        let replies = parse_lines(&out_buf);
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0]["result"]["status"], "nothing_to_do");
        assert_eq!(replies[0]["result"]["reason"], "recording_missing");
        assert!(
            fs::read_dir(tmp.path()).unwrap().next().is_none(),
            "must not create empty recording dir"
        );
    }

    #[test]
    fn low_disk_skips_after_locking_and_cleans_only_owned_stale_temps() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let mut config = test_config();
        config.disk_headroom_bytes = u64::MAX / 2;

        let binding =
            json!({"gateway": "http://127.0.0.1:4100", "agentId": "agent_disk", "sessionId": "s1"});
        let (_, rec) = pool.acquire(&binding).unwrap();
        let stale = rec
            .pact_path()
            .parent()
            .unwrap()
            .join("agent.pact.repack-999-dead.tmp");
        fs::write(&stale, b"leftover").unwrap();
        assert!(stale.exists());

        let queue = EventQueue::new(config.max_queued_bytes);
        let mut spawn_job = |job: CompactionJob, q: Arc<EventQueue>| {
            run_compaction_job(job, move |res| q.push_compaction_done(res))
        };
        queue.push_frame(compact_frame("agent_disk", "cmp_d"));
        queue.push_eof();

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, &queue, &mut out_buf, &mut spawn_job);
        assert_eq!(code, 0);
        assert!(!stale.exists(), "owned stale .repack-*.tmp must be cleaned");
        let replies = parse_lines(&out_buf);
        assert_eq!(replies.len(), 2);
        assert_eq!(replies[0]["result"]["status"], "accepted");
        assert_eq!(replies[1]["event"], "compact.finished");
        assert_eq!(replies[1]["result"]["status"], "nothing_to_do");
        assert_eq!(replies[1]["result"]["reason"], "low_disk_space");
    }

    #[test]
    fn lru_eviction_skips_reserved_compacting_lane_and_respects_max_open() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            2,
        );
        let b_a =
            json!({"gateway": "http://127.0.0.1:4100", "agentId": "agent_a", "sessionId": "s1"});
        let b_b =
            json!({"gateway": "http://127.0.0.1:4100", "agentId": "agent_b", "sessionId": "s1"});
        let b_c =
            json!({"gateway": "http://127.0.0.1:4100", "agentId": "agent_c", "sessionId": "s1"});
        let (k_a, _) = pool.acquire(&b_a).unwrap();
        let (k_b, _) = pool.acquire(&b_b).unwrap();
        let rec_a = pool.lanes.remove(&k_a).unwrap();
        pool.lru.retain(|k| k != &k_a);
        pool.reserved_key = Some(k_a.clone());

        let (k_c, _) = pool.acquire(&b_c).unwrap();
        assert!(!pool.lanes.contains_key(&k_b), "B should be evicted");
        assert!(pool.lanes.contains_key(&k_c));
        assert_eq!(pool.lanes.len() + 1, 2);

        pool.reserved_key = None;
        pool.evict_if_needed();
        pool.lanes.insert(k_a.clone(), rec_a);
        pool.touch_lru(&k_a);
        assert_eq!(pool.lanes.len(), 2);
    }

    #[test]
    fn side_thread_panic_emits_panicked_and_reopens_writer_for_queued_request() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let config = test_config();
        let queue = EventQueue::new(config.max_queued_bytes);
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let entered_bg = Arc::clone(&entered);
        let release_bg = Arc::clone(&release);
        let mut spawn_job = move |job: CompactionJob, q: Arc<EventQueue>| {
            let e = Arc::clone(&entered_bg);
            let r = Arc::clone(&release_bg);
            Ok(std::thread::spawn(move || {
                let guard = CompletionGuard::new(
                    job.request_id,
                    job.generation,
                    job.agent_id,
                    job.key,
                    0,
                    Instant::now(),
                    0,
                    move |res| q.push_compaction_done(res),
                );
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    e.wait();
                    r.wait();
                    panic!("simulated compaction panic");
                }));
                drop(guard);
            }))
        };

        let q_ctrl = Arc::clone(&queue);
        let ctrl = std::thread::spawn(move || {
            q_ctrl.push_frame(frame_for("agent_p", "inv_p1", "one"));
            q_ctrl.push_frame(compact_frame("agent_p", "cmp_p"));
            entered.wait();
            q_ctrl.push_frame(frame_for("agent_p", "inv_p2", "two"));
            release.wait();
            q_ctrl.push_eof();
        });

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, &queue, &mut out_buf, &mut spawn_job);
        ctrl.join().unwrap();
        assert_eq!(code, 0);
        assert!(pool.reserved_key.is_none());

        let replies = parse_lines(&out_buf);
        assert_eq!(replies.len(), 4);
        assert_eq!(replies[1]["result"]["status"], "accepted");
        assert_eq!(replies[2]["event"], "compact.finished");
        assert_eq!(replies[2]["result"]["status"], "panicked");
        assert_eq!(replies[3]["invocationId"], "inv_p2");
        assert_eq!(replies[3]["result"]["action"], "continue");
    }

    #[test]
    fn real_pactree_compact_signal_repacks_and_continues_recording() {
        let tmp = setup_root();
        let mut pool = LanePool::new(
            tmp.path().to_path_buf(),
            "http://127.0.0.1:4100".to_string(),
            "gen_1".to_string(),
            4,
        );
        let config = test_config();
        let queue = EventQueue::new(config.max_queued_bytes);
        let mut spawn_job = |job: CompactionJob, q: Arc<EventQueue>| {
            run_compaction_job(job, move |res| q.push_compaction_done(res))
        };

        let (done_tx, done_rx) = mpsc::channel();
        let mut out = NotifyWriter {
            buf: Vec::new(),
            on_line: Box::new(move |line| {
                if line.contains("\"compact.finished\"") {
                    let _ = done_tx.send(());
                }
            }),
        };

        let q_ctrl = Arc::clone(&queue);
        let ctrl = std::thread::spawn(move || {
            for i in 0..22 {
                q_ctrl.push_frame(frame_for(
                    "agent_real",
                    &format!("inv_r{i}"),
                    &format!("msg {i}"),
                ));
            }
            q_ctrl.push_frame(compact_frame("agent_real", "cmp_real"));
            // Wait deterministically for compact.finished (no sleep race against prior writes).
            done_rx
                .recv_timeout(Duration::from_secs(10))
                .expect("timed out waiting for compact.finished");
            q_ctrl.push_frame(frame_for("agent_real", "inv_after", "after compaction"));
            q_ctrl.push_eof();
        });

        let code = run_event_loop(&mut pool, &config, &queue, &mut out, &mut spawn_job);
        ctrl.join().unwrap();
        assert_eq!(code, 0);
        let replies = parse_lines(&out.buf);
        assert_eq!(replies.len(), 25);
        assert_eq!(replies[22]["requestId"], "cmp_real");
        assert_eq!(replies[22]["result"]["status"], "accepted");
        assert_eq!(replies[23]["event"], "compact.finished");
        assert_eq!(replies[23]["requestId"], "cmp_real");
        assert_eq!(replies[23]["result"]["status"], "repacked");
        assert_eq!(replies[24]["invocationId"], "inv_after");
        assert_eq!(replies[24]["result"]["action"], "continue");
    }
}

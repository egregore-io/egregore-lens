// SPDX-License-Identifier: MIT
//! Dedicated Gateway-owned output-hook JSONL runner (`hook-runner`).

use crate::codec::{
    HOOK_PROTOCOL, agent_recording_identity, validate_binding, validate_event, validate_token,
};
use crate::compaction::{
    CompactionGuardConfig, CompactionJob, CompactionResult, format_finished_event,
    has_disk_space_for_repack, has_memory_headroom, remove_stale_repack_temps, run_compaction_job,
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
use std::fs;
use std::io::{self, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;
use std::time::Instant;

pub const SINGLE_PROTOCOL: &str = "nexus.processing/v1";
pub const BATCH_PROTOCOL: &str = "nexus.processing.batch/v1";
pub const GAP_PROTOCOL: &str = "nexus.recording.gap/v1";
pub const COMPACT_PROTOCOL: &str = "nexus.recording.compact/v1";
pub const DEFAULT_MAX_OPEN_LANES: usize = 24;

struct ActiveCompaction {
    key: String,
    cancel: Arc<AtomicBool>,
    cancel_requested_at: Option<Instant>,
    queued: VecDeque<Map<String, Value>>,
    handle: JoinHandle<()>,
}

enum RunnerEvent {
    Frame(Vec<u8>),
    Eof,
    ReadError,
    CompactionDone(Box<CompactionResult>),
}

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
        compaction_tx: &Sender<RunnerEvent>,
        spawn_job: &mut dyn FnMut(CompactionJob, Sender<RunnerEvent>) -> JoinHandle<()>,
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

        let pact_path = match self.lanes.get(&key) {
            Some(rec) => rec.pact_path().to_path_buf(),
            None => self.root.join(&key).join("pact").join(AGENT_PACT_FILENAME),
        };
        if !pact_path.exists() {
            ack(&mut resp, "nothing_to_do", Some("recording_missing"));
            return Value::Object(resp);
        }
        // Remove stale candidates from earlier crashes before checking disk headroom and starting.
        let _ = remove_stale_repack_temps(&pact_path);
        let file_bytes = match fs::metadata(&pact_path) {
            Ok(meta) => meta.len(),
            Err(_) => {
                ack(&mut resp, "nothing_to_do", Some("recording_missing"));
                return Value::Object(resp);
            }
        };
        if file_bytes == 0 {
            ack(&mut resp, "nothing_to_do", Some("empty"));
            return Value::Object(resp);
        }
        if !has_disk_space_for_repack(&pact_path, file_bytes, config) {
            ack(&mut resp, "nothing_to_do", Some("low_disk_space"));
            return Value::Object(resp);
        }

        let recorder = match self.lanes.remove(&key) {
            Some(rec) => {
                self.lru.retain(|k| k != &key);
                rec
            }
            None => {
                self.evict_if_needed();
                match AgentHookRecorder::open_or_create(
                    &self.root,
                    &self.gateway,
                    &agent_id,
                    &self.generation,
                ) {
                    Ok(rec) => rec,
                    Err(err) => {
                        let code = if err.code == "recording_locked" {
                            "backpressure"
                        } else {
                            "unavailable"
                        };
                        resp.insert("error".to_string(), json!({ "code": code }));
                        return Value::Object(resp);
                    }
                }
            }
        };

        self.reserved_key = Some(key.clone());
        let cancel = Arc::new(AtomicBool::new(false));
        let job = CompactionJob {
            request_id,
            generation: self.generation.clone(),
            agent_id: agent_id.clone(),
            key: key.clone(),
            pact_path,
            recorder,
            cancel: Arc::clone(&cancel),
            low_priority: config.low_priority,
        };
        let handle = spawn_job(job, compaction_tx.clone());
        *active = Some(ActiveCompaction {
            key: key.clone(),
            cancel,
            cancel_requested_at: None,
            queued: VecDeque::new(),
            handle,
        });
        ack(&mut resp, "accepted", None);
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

    for req_obj in active.queued {
        let response = pool.handle_write_request(&req_obj);
        if !write_response(out, &response) {
            return false;
        }
    }
    true
}

fn run_event_loop(
    pool: &mut LanePool,
    config: &CompactionGuardConfig,
    rx: Receiver<RunnerEvent>,
    compaction_tx: Sender<RunnerEvent>,
    out: &mut dyn Write,
    spawn_job: &mut dyn FnMut(CompactionJob, Sender<RunnerEvent>) -> JoinHandle<()>,
) -> i32 {
    let mut active: Option<ActiveCompaction> = None;

    let drain_active = |pool: &mut LanePool,
                        active: &mut Option<ActiveCompaction>,
                        rx: &Receiver<RunnerEvent>,
                        out: &mut dyn Write|
     -> bool {
        let Some(mut cur) = active.take() else {
            return true;
        };
        cur.cancel.store(true, Ordering::Release);
        cur.cancel_requested_at.get_or_insert_with(Instant::now);
        loop {
            match rx.recv() {
                Ok(RunnerEvent::CompactionDone(result)) => {
                    return finish_compaction(pool, cur, *result, out);
                }
                Ok(RunnerEvent::Frame(raw)) => {
                    if let Ok(req_val) = decode_json(&raw)
                        && let Some(req_obj) = req_val.as_object()
                    {
                        cur.queued.push_back(req_obj.clone());
                    }
                }
                Ok(RunnerEvent::Eof) | Ok(RunnerEvent::ReadError) => continue,
                Err(_) => {
                    let _ = cur.handle.join();
                    pool.reserved_key = None;
                    return false;
                }
            }
        }
    };

    loop {
        match rx.recv() {
            Ok(RunnerEvent::Frame(raw)) => {
                let req_val = match decode_json(&raw) {
                    Ok(v) => v,
                    Err(_) => {
                        let _ = drain_active(pool, &mut active, &rx, out);
                        return 1;
                    }
                };
                let Some(req_obj) = req_val.as_object() else {
                    let _ = drain_active(pool, &mut active, &rx, out);
                    return 1;
                };
                let proto = req_obj.get("protocol").and_then(Value::as_str).unwrap_or("");
                if proto == COMPACT_PROTOCOL {
                    let response =
                        pool.handle_compact(req_obj, &mut active, config, &compaction_tx, spawn_job);
                    if !write_response(out, &response) {
                        let _ = drain_active(pool, &mut active, &rx, out);
                        return 1;
                    }
                    continue;
                }
                if let Some(cur) = active.as_mut()
                    && let Some(req_key) = pool.extract_request_key(req_obj)
                    && req_key == cur.key
                {
                    // Cooperatively cancel without blocking the shared input loop; other agents
                    // keep writing immediately while this agent's writer returns.
                    cur.cancel.store(true, Ordering::Release);
                    cur.cancel_requested_at.get_or_insert_with(Instant::now);
                    cur.queued.push_back(req_obj.clone());
                    continue;
                }
                let response = pool.handle_write_request(req_obj);
                if !write_response(out, &response) {
                    let _ = drain_active(pool, &mut active, &rx, out);
                    return 1;
                }
            }
            Ok(RunnerEvent::CompactionDone(result)) => {
                if let Some(cur) = active.take()
                    && !finish_compaction(pool, cur, *result, out)
                {
                    return 1;
                }
            }
            Ok(RunnerEvent::Eof) => {
                let ok = drain_active(pool, &mut active, &rx, out);
                return if ok { 0 } else { 1 };
            }
            Ok(RunnerEvent::ReadError) => {
                let _ = drain_active(pool, &mut active, &rx, out);
                return 1;
            }
            Err(_) => {
                let _ = drain_active(pool, &mut active, &rx, out);
                return 0;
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
    let (tx, rx) = mpsc::channel::<RunnerEvent>();
    let stdin_tx = tx.clone();
    let _stdin_thread = std::thread::Builder::new()
        .name("hook-runner-stdin".to_string())
        .spawn(move || {
            let stdin = io::stdin();
            let mut reader = BufReader::new(stdin.lock());
            loop {
                match read_frame(&mut reader) {
                    Ok(Some(bytes)) => {
                        if stdin_tx.send(RunnerEvent::Frame(bytes)).is_err() {
                            break;
                        }
                    }
                    Ok(None) => {
                        let _ = stdin_tx.send(RunnerEvent::Eof);
                        break;
                    }
                    Err(_) => {
                        let _ = stdin_tx.send(RunnerEvent::ReadError);
                        break;
                    }
                }
            }
        })
        .expect("spawn hook-runner stdin thread");

    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut spawn_job = |job: CompactionJob, tx: Sender<RunnerEvent>| {
        run_compaction_job(job, tx, |res| RunnerEvent::CompactionDone(Box::new(res)))
    };
    run_event_loop(&mut pool, &config, rx, tx, &mut out, &mut spawn_job)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compaction::{CompactionOutcome, CompletionGuard};
    use std::sync::Barrier;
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
        }
    }

    fn parse_lines(buf: &[u8]) -> Vec<Value> {
        String::from_utf8(buf.to_vec())
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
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
        let (tx, rx) = mpsc::channel();
        let entered = Arc::new(Barrier::new(2));
        let release_a = Arc::new(Barrier::new(2));
        let saw_cancel = Arc::new(AtomicBool::new(false));

        let entered_bg = Arc::clone(&entered);
        let release_bg = Arc::clone(&release_a);
        let saw_cancel_bg = Arc::clone(&saw_cancel);
        let mut spawn_job = move |job: CompactionJob, jtx: Sender<RunnerEvent>| {
            let entered_t = Arc::clone(&entered_bg);
            let release_t = Arc::clone(&release_bg);
            let saw_t = Arc::clone(&saw_cancel_bg);
            std::thread::spawn(move || {
                entered_t.wait();
                release_t.wait();
                saw_t.store(job.cancel.load(Ordering::Acquire), Ordering::Release);
                let bytes = fs::metadata(&job.pact_path).map(|m| m.len()).unwrap_or(0);
                let _ = jtx.send(RunnerEvent::CompactionDone(Box::new(CompactionResult {
                    request_id: job.request_id,
                    generation: job.generation,
                    agent_id: job.agent_id,
                    key: job.key,
                    outcome: CompactionOutcome::Cancelled {
                        bytes_before: bytes,
                    },
                    duration_ms: 5,
                    cpu_ms: 1,
                    recorder: Some(job.recorder),
                })));
            })
        };

        let tx_ctrl = tx.clone();
        let entered_ctrl = Arc::clone(&entered);
        let release_ctrl = Arc::clone(&release_a);
        let ctrl = std::thread::spawn(move || {
            tx_ctrl
                .send(RunnerEvent::Frame(frame_for("agent_a", "inv_a1", "hello")))
                .unwrap();
            tx_ctrl
                .send(RunnerEvent::Frame(compact_frame("agent_a", "cmp_a")))
                .unwrap();
            entered_ctrl.wait();
            // Second compact signal while A is active must immediately return busy.
            tx_ctrl
                .send(RunnerEvent::Frame(compact_frame("agent_b", "cmp_b")))
                .unwrap();
            // Record for A queues + flips cancel without blocking B.
            tx_ctrl
                .send(RunnerEvent::Frame(frame_for("agent_a", "inv_a2", "after")))
                .unwrap();
            tx_ctrl
                .send(RunnerEvent::Frame(frame_for("agent_b", "inv_b1", "live")))
                .unwrap();
            std::thread::sleep(Duration::from_millis(80));
            release_ctrl.wait();
            tx_ctrl.send(RunnerEvent::Eof).unwrap();
        });

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, rx, tx, &mut out_buf, &mut spawn_job);
        ctrl.join().unwrap();
        assert_eq!(code, 0);
        assert!(saw_cancel.load(Ordering::Acquire), "A must see cancel flag");

        let replies = parse_lines(&out_buf);
        assert_eq!(replies.len(), 6);
        assert_eq!(replies[0]["invocationId"], "inv_a1");
        assert_eq!(replies[1]["requestId"], "cmp_a");
        assert_eq!(replies[1]["result"]["status"], "accepted");
        assert_eq!(replies[2]["requestId"], "cmp_b");
        assert_eq!(replies[2]["result"]["status"], "busy");
        assert_eq!(replies[2]["result"]["reason"], "compaction_in_progress");
        // B finishes BEFORE compact.finished and queued inv_a2!
        assert_eq!(replies[3]["invocationId"], "inv_b1");
        assert_eq!(replies[3]["result"]["action"], "continue");
        assert_eq!(replies[4]["event"], "compact.finished");
        assert_eq!(replies[4]["requestId"], "cmp_a");
        assert_eq!(replies[4]["result"]["status"], "cancelled");
        assert_eq!(replies[4]["result"]["aborted"], true);
        assert_eq!(replies[5]["invocationId"], "inv_a2");
        assert_eq!(replies[5]["result"]["action"], "continue");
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
        let (tx, rx) = mpsc::channel();
        let mut spawn_job = |job: CompactionJob, jtx: Sender<RunnerEvent>| {
            run_compaction_job(job, jtx, |res| RunnerEvent::CompactionDone(Box::new(res)))
        };
        tx.send(RunnerEvent::Frame(compact_frame("agent_missing", "cmp_m")))
            .unwrap();
        tx.send(RunnerEvent::Eof).unwrap();

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, rx, tx, &mut out_buf, &mut spawn_job);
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
    fn compact_returns_nothing_to_do_on_low_disk_and_cleans_stale_temps() {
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

        let (tx, rx) = mpsc::channel();
        let spawned = Arc::new(AtomicBool::new(false));
        let spawned_bg = Arc::clone(&spawned);
        let mut spawn_job = move |job: CompactionJob, jtx: Sender<RunnerEvent>| {
            spawned_bg.store(true, Ordering::Release);
            run_compaction_job(job, jtx, |res| RunnerEvent::CompactionDone(Box::new(res)))
        };
        tx.send(RunnerEvent::Frame(compact_frame("agent_disk", "cmp_d")))
            .unwrap();
        tx.send(RunnerEvent::Eof).unwrap();

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, rx, tx, &mut out_buf, &mut spawn_job);
        assert_eq!(code, 0);
        assert!(!stale.exists(), "stale .repack-*.tmp must be cleaned first");
        assert!(!spawned.load(Ordering::Acquire));
        let replies = parse_lines(&out_buf);
        assert_eq!(replies[0]["result"]["status"], "nothing_to_do");
        assert_eq!(replies[0]["result"]["reason"], "low_disk_space");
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
        let (tx, rx) = mpsc::channel();
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let entered_bg = Arc::clone(&entered);
        let release_bg = Arc::clone(&release);
        let mut spawn_job = move |job: CompactionJob, jtx: Sender<RunnerEvent>| {
            let e = Arc::clone(&entered_bg);
            let r = Arc::clone(&release_bg);
            std::thread::spawn(move || {
                let guard = CompletionGuard::new(
                    job.request_id,
                    job.generation,
                    job.agent_id,
                    job.key,
                    0,
                    Instant::now(),
                    0,
                    move |res| {
                        let _ = jtx.send(RunnerEvent::CompactionDone(Box::new(res)));
                    },
                );
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    e.wait();
                    r.wait();
                    panic!("simulated compaction panic");
                }));
                drop(guard);
            })
        };

        let tx_ctrl = tx.clone();
        let ctrl = std::thread::spawn(move || {
            tx_ctrl
                .send(RunnerEvent::Frame(frame_for("agent_p", "inv_p1", "one")))
                .unwrap();
            tx_ctrl
                .send(RunnerEvent::Frame(compact_frame("agent_p", "cmp_p")))
                .unwrap();
            entered.wait();
            tx_ctrl
                .send(RunnerEvent::Frame(frame_for("agent_p", "inv_p2", "two")))
                .unwrap();
            release.wait();
            tx_ctrl.send(RunnerEvent::Eof).unwrap();
        });

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, rx, tx, &mut out_buf, &mut spawn_job);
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
        let (tx, rx) = mpsc::channel();
        let mut spawn_job = |job: CompactionJob, jtx: Sender<RunnerEvent>| {
            run_compaction_job(job, jtx, |res| RunnerEvent::CompactionDone(Box::new(res)))
        };

        let tx_ctrl = tx.clone();
        let ctrl = std::thread::spawn(move || {
            for i in 0..22 {
                tx_ctrl
                    .send(RunnerEvent::Frame(frame_for(
                        "agent_real",
                        &format!("inv_r{i}"),
                        &format!("msg {i}"),
                    )))
                    .unwrap();
            }
            tx_ctrl
                .send(RunnerEvent::Frame(compact_frame("agent_real", "cmp_real")))
                .unwrap();
            // Let the real side-thread repack complete before sending the next record and Eof.
            std::thread::sleep(Duration::from_millis(300));
            tx_ctrl
                .send(RunnerEvent::Frame(frame_for(
                    "agent_real",
                    "inv_after",
                    "after compaction",
                )))
                .unwrap();
            tx_ctrl.send(RunnerEvent::Eof).unwrap();
        });

        let mut out_buf = Vec::new();
        let code = run_event_loop(&mut pool, &config, rx, tx, &mut out_buf, &mut spawn_job);
        ctrl.join().unwrap();
        assert_eq!(code, 0);
        let replies = parse_lines(&out_buf);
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

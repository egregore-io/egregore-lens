// SPDX-License-Identifier: MIT
//! Dedicated Gateway-owned output-hook JSONL runner (`hook-runner`).

use crate::codec::{
    HOOK_PROTOCOL, agent_recording_identity, validate_binding, validate_event, validate_token,
};
use crate::delivery_notify::{
    PactDeliveryNotifier, ToolBusExtractor, extract_user_input_notifications,
};
use crate::gap::validate_gap;
use crate::protocol::{
    RecorderError, Result, decode_json, encode_response, read_frame, require, require_fields,
    validate_checkpoint,
};
use crate::storage::AgentHookRecorder;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{self, BufReader, Write};
use std::path::{Path, PathBuf};

pub const SINGLE_PROTOCOL: &str = "nexus.processing/v1";
pub const BATCH_PROTOCOL: &str = "nexus.processing.batch/v1";
pub const GAP_PROTOCOL: &str = "nexus.recording.gap/v1";
pub const READ_AUTH_PROTOCOL: &str = "nexus.recording.read_auth/v1";
pub const DEFAULT_MAX_OPEN_LANES: usize = 24;

struct LanePool {
    root: PathBuf,
    gateway: String,
    generation: String,
    max_open: usize,
    lanes: HashMap<String, AgentHookRecorder>,
    lru: VecDeque<String>,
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
            notifier,
            tool_extractor: ToolBusExtractor::new(),
        }
    }

    fn touch_lru(&mut self, key: &str) {
        self.lru.retain(|k| k != key);
        self.lru.push_back(key.to_string());
    }

    fn evict_if_needed(&mut self) {
        while self.lanes.len() >= self.max_open {
            if let Some(oldest) = self.lru.pop_front() {
                self.lanes.remove(&oldest);
            } else {
                break;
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
                if err.code != "idempotency_conflict" {
                    self.release(&key);
                }
                let code = match err.code.as_str() {
                    "recording_locked" => "backpressure",
                    "idempotency_conflict" => "idempotency_conflict",
                    _ => "unavailable",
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
                if err.code != "idempotency_conflict" {
                    self.release(&key);
                }
                let code = match err.code.as_str() {
                    "recording_locked" => "backpressure",
                    "idempotency_conflict" => "idempotency_conflict",
                    _ => "unavailable",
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
                if err.code != "idempotency_conflict" {
                    self.release(&key);
                }
                resp.insert("error".to_string(), json!({ "code": err.code }));
            }
        }
        Value::Object(resp)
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
    // Keep the persistent read server closed until the parent daemon privately delivers an
    // off-disk HMAC read-grant secret over the inherited stdin pipe (`READ_AUTH_PROTOCOL`).
    let mut read_server: Option<crate::read_server::ReadServerGuard> = None;
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut out = stdout.lock();

    loop {
        let raw = match read_frame(&mut reader) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return 0,
            Err(_) => return 1,
        };
        let req_val = match decode_json(&raw) {
            Ok(v) => v,
            Err(_) => return 1,
        };
        let Some(req_obj) = req_val.as_object() else {
            return 1;
        };
        let proto = req_obj.get("protocol").and_then(Value::as_str).unwrap_or("");
        let response = match proto {
            READ_AUTH_PROTOCOL => handle_read_auth_init(root, generation, req_obj, &mut read_server),
            BATCH_PROTOCOL => pool.handle_batch(req_obj),
            GAP_PROTOCOL => pool.handle_gap(req_obj),
            _ => pool.handle_single(req_obj),
        };
        let wire = match encode_response(&response) {
            Ok(b) => b,
            Err(_) => return 1,
        };
        if out.write_all(&wire).is_err() || out.flush().is_err() {
            return 1;
        }
    }
}

fn handle_read_auth_init(
    root: &Path,
    generation: &str,
    req: &Map<String, Value>,
    read_server: &mut Option<crate::read_server::ReadServerGuard>,
) -> Value {
    let mut resp = Map::new();
    resp.insert(
        "protocol".to_string(),
        Value::String(READ_AUTH_PROTOCOL.to_string()),
    );
    if let Some(req_id) = req.get("requestId").and_then(Value::as_str) {
        resp.insert("requestId".to_string(), Value::String(req_id.to_string()));
    }
    resp.insert(
        "generation".to_string(),
        Value::String(generation.to_string()),
    );
    if read_server.is_some() {
        resp.insert(
            "error".to_string(),
            json!({ "code": "already_initialized" }),
        );
        return Value::Object(resp);
    }
    let parsed = (|| -> Result<[u8; 32]> {
        validate_token(
            req.get("requestId")
                .ok_or_else(|| RecorderError::new("invalid_request"))?,
        )?;
        let req_gen = validate_token(
            req.get("generation")
                .ok_or_else(|| RecorderError::new("invalid_request"))?,
        )?;
        require(req_gen == generation, "identity_mismatch")?;
        let secret_hex = req
            .get("secretHex")
            .and_then(Value::as_str)
            .ok_or_else(|| RecorderError::new("invalid_request"))?;
        require(secret_hex.len() == 64, "invalid_request")?;
        let bytes = hex::decode(secret_hex).map_err(|_| RecorderError::new("invalid_request"))?;
        let secret: [u8; 32] = bytes
            .try_into()
            .map_err(|_| RecorderError::new("invalid_request"))?;
        Ok(secret)
    })();
    match parsed {
        Ok(secret) => match crate::read_server::ReadServerGuard::start_with_secret(
            root, generation, secret,
        ) {
            Some(guard) => {
                *read_server = Some(guard);
                resp.insert("result".to_string(), json!({ "ok": true }));
            }
            None => {
                resp.insert("error".to_string(), json!({ "code": "read_server_failed" }));
            }
        },
        Err(err) => {
            resp.insert("error".to_string(), json!({ "code": err.code }));
        }
    }
    Value::Object(resp)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn single_req(req_id: &str, inv_id: &str, generation: &str, rt: &str, text: &str) -> Map<String, Value> {
        json!({
            "protocol": SINGLE_PROTOCOL,
            "event": "agent.output",
            "requestId": req_id,
            "invocationId": inv_id,
            "generation": generation,
            "binding": {
                "agentId": "agent-1",
                "runtimeId": rt,
                "sessionId": "session-1",
            },
            "document": {
                "kind": "text",
                "data": { "text": text },
            },
        })
        .as_object()
        .unwrap()
        .clone()
    }

    #[test]
    fn handle_single_and_batch_preserve_idempotent_continue_and_surface_conflict() {
        let tmp = tempfile::tempdir().expect("tempdir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700));
        }
        let gw = "http://127.0.0.1:4100";
        let mut pool = LanePool::new(tmp.path().to_path_buf(), gw.to_string(), "gen-1".to_string(), 4);

        // First single write succeeds.
        let first_resp = pool.handle_single(&single_req("q1", "inv-1", "gen-1", "rt-1", "hi"));
        assert_eq!(first_resp["result"]["action"], "continue");

        // Same invocationId with different content surfaces idempotency_conflict (not unavailable).
        let r_bad = pool.handle_single(&single_req("q2", "inv-1", "gen-1", "rt-1", "DIFFERENT"));
        assert_eq!(r_bad["error"]["code"], "idempotency_conflict");

        // Writer stays open and healthy after conflict: replay with different runtimeId succeeds.
        let r_dup = pool.handle_single(&single_req("q3", "inv-1", "gen-1", "rt-2", "hi"));
        assert_eq!(r_dup["result"]["action"], "continue");

        // Batch with [existing, new] returns continue + count: 2.
        let batch_mix = json!({
            "protocol": BATCH_PROTOCOL,
            "requestId": "qb1",
            "generation": "gen-1",
            "events": [
                single_req("q4", "inv-1", "gen-1", "rt-3", "hi"),
                single_req("q5", "inv-2", "gen-1", "rt-3", "second"),
            ],
        })
        .as_object()
        .unwrap()
        .clone();
        let rb_mix = pool.handle_batch(&batch_mix);
        assert_eq!(rb_mix["result"]["action"], "continue");
        assert_eq!(rb_mix["result"]["count"], 2);

        // Batch conflict surfaces idempotency_conflict directly.
        let batch_bad = json!({
            "protocol": BATCH_PROTOCOL,
            "requestId": "qb2",
            "generation": "gen-1",
            "events": [
                single_req("q6", "inv-1", "gen-1", "rt-3", "CONFLICT"),
                single_req("q7", "inv-3", "gen-1", "rt-3", "never written"),
            ],
        })
        .as_object()
        .unwrap()
        .clone();
        let rb_bad = pool.handle_batch(&batch_bad);
        assert_eq!(rb_bad["error"]["code"], "idempotency_conflict");
    }

    fn gap_req(req_id: &str, generation: &str, gap_id: &str, missed: u64) -> Map<String, Value> {
        json!({
            "protocol": GAP_PROTOCOL,
            "requestId": req_id,
            "generation": generation,
            "binding": {
                "agentId": "agent-1",
                "sessionId": "session-1",
            },
            "gap": {
                "gapId": gap_id,
                "fromSeq": 1,
                "toSeq": 3,
                "missedCount": missed,
                "fromMs": 1000,
                "toMs": 2000,
                "reason": "rolled_off",
            },
        })
        .as_object()
        .unwrap()
        .clone()
    }

    #[test]
    fn handle_gap_replays_across_generations_and_retains_open_lane_on_conflict() {
        let tmp = tempfile::tempdir().expect("tempdir");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700));
        }
        let gw = "http://127.0.0.1:4100";
        let lane_key = agent_recording_identity(gw, "agent-1").unwrap();

        let mut pool_first =
            LanePool::new(tmp.path().to_path_buf(), gw.to_string(), "gen-1".to_string(), 4);
        let initial_gap = pool_first.handle_gap(&gap_req("gq1", "gen-1", "gap-1", 3));
        assert_eq!(initial_gap["result"]["action"], "continue");
        assert_eq!(initial_gap["result"]["status"], "committed");
        assert!(pool_first.lanes.contains_key(&lane_key));
        drop(pool_first);

        // Reopen with a new generation: identical gap replays without writing a new revision.
        let mut pool_second =
            LanePool::new(tmp.path().to_path_buf(), gw.to_string(), "gen-2".to_string(), 4);
        let replay_gap = pool_second.handle_gap(&gap_req("gq2", "gen-2", "gap-1", 3));
        assert_eq!(replay_gap["result"]["action"], "continue");
        assert_eq!(replay_gap["result"]["status"], "already_committed");
        assert!(pool_second.lanes.contains_key(&lane_key));
        let lane_before = pool_second.lanes.get(&lane_key).unwrap() as *const AgentHookRecorder;

        // Same gapId with changed content returns idempotency_conflict and retains the same open lane.
        let conflict_gap = pool_second.handle_gap(&gap_req("gq3", "gen-2", "gap-1", 9));
        assert_eq!(conflict_gap["error"]["code"], "idempotency_conflict");
        assert!(pool_second.lanes.contains_key(&lane_key));
        let lane_after = pool_second.lanes.get(&lane_key).unwrap() as *const AgentHookRecorder;
        assert_eq!(lane_before, lane_after);

        // Subsequent good append succeeds on the retained open lane.
        let good_follow_up = pool_second.handle_single(&single_req("gq4", "inv-after-gap", "gen-2", "rt-2", "ok"));
        assert_eq!(good_follow_up["result"]["action"], "continue");
    }
}

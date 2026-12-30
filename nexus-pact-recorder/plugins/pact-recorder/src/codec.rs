// SPDX-License-Identifier: MIT
//! Canonical hook/pipeline codecs matching `nexus_pact_recorder.{hook_codec,pipeline_codec}` byte-for-byte.

use crate::protocol::{
    MAX_FRAME_BYTES, RecorderError, Result, decode_json, encode_canonical_json_bytes,
    encode_response, require, require_fields,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub const HOOK_PROTOCOL: &str = "nexus.agent-hook/v1";
pub const HOOK_KIND: &str = "nexus.recording.hook.v1";
pub const HOOK_CHUNK_KIND: &str = "nexus.recording.hook.chunk.v1";

pub const CHUNK_BYTES: usize = 256 * 1024;
pub const SMALL_RECORD_BYTES: usize = 512 * 1024;
pub const MAX_RECORD_BYTES: usize = 1024 * 1024;
pub const MAX_JSON_DEPTH: usize = 66;
pub const MAX_EVENT_DEPTH: usize = 64;

const MAX_SAFE_INT: i64 = (1i64 << 53) - 1;

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn validate_token(value: &Value) -> Result<&str> {
    let s = value
        .as_str()
        .ok_or_else(|| RecorderError::new("invalid_request"))?;
    validate_token_str(s)?;
    Ok(s)
}

pub fn validate_token_str(s: &str) -> Result<()> {
    require(!s.trim().is_empty(), "invalid_request")?;
    require(s.len() <= 4096, "invalid_request")?;
    for ch in s.chars() {
        let ord = ch as u32;
        require(ord >= 32 && !(127..=159).contains(&ord), "invalid_request")?;
    }
    Ok(())
}

pub fn validate_gateway_origin(gw: &str) -> Result<()> {
    validate_token_str(gw)?;
    for ch in gw.chars() {
        let ord = ch as u32;
        require(
            ord > 32 && ch != '\\' && ch != '?' && ch != '#',
            "invalid_request",
        )?;
    }
    require(!gw.ends_with('/'), "invalid_request")?;
    let rest = if let Some(r) = gw.strip_prefix("http://") {
        r
    } else if let Some(r) = gw.strip_prefix("https://") {
        r
    } else {
        return Err(RecorderError::new("invalid_request"));
    };
    let authority = rest.split('/').next().unwrap_or("");
    require(!authority.is_empty() && !authority.contains('@'), "invalid_request")?;
    // Handle IPv6 bracketed host or host[:port].
    if let Some(after_bracket) = authority.strip_prefix('[') {
        let close = after_bracket
            .find(']')
            .ok_or_else(|| RecorderError::new("invalid_request"))?;
        let host = &after_bracket[..close];
        require(!host.is_empty(), "invalid_request")?;
        let tail = &after_bracket[close + 1..];
        if !tail.is_empty() {
            let port_str = tail
                .strip_prefix(':')
                .ok_or_else(|| RecorderError::new("invalid_request"))?;
            let _port: u16 = port_str
                .parse()
                .map_err(|_| RecorderError::new("invalid_request"))?;
        }
    } else if let Some((host, port_str)) = authority.rsplit_once(':') {
        require(!host.is_empty(), "invalid_request")?;
        let _port: u16 = port_str
            .parse()
            .map_err(|_| RecorderError::new("invalid_request"))?;
    }
    Ok(())
}

pub fn validate_binding(binding: &Value) -> Result<(&str, &str, &str)> {
    let obj = binding
        .as_object()
        .ok_or_else(|| RecorderError::new("invalid_request"))?;
    require_fields(obj, &["gateway", "agentId", "sessionId"])?;
    let gw = validate_token(&obj["gateway"])?;
    let agent = validate_token(&obj["agentId"])?;
    let session = validate_token(&obj["sessionId"])?;
    validate_gateway_origin(gw)?;
    Ok((gw, agent, session))
}

pub fn validate_portable(value: &Value, depth: usize) -> Result<()> {
    require(depth <= MAX_JSON_DEPTH, "invalid_request")?;
    match value {
        Value::Null | Value::Bool(_) => Ok(()),
        Value::String(s) => {
            require(s.len() <= MAX_FRAME_BYTES, "frame_too_large")?;
            Ok(())
        }
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                require(i.abs() <= MAX_SAFE_INT, "invalid_request")?;
                Ok(())
            } else if let Some(u) = n.as_u64() {
                require(u <= MAX_SAFE_INT as u64, "invalid_request")?;
                Ok(())
            } else if let Some(f) = n.as_f64() {
                require(
                    f.is_finite()
                        && f.abs() <= MAX_SAFE_INT as f64
                        && !(f == 0.0 && f.is_sign_negative()),
                    "invalid_request",
                )?;
                Ok(())
            } else {
                Err(RecorderError::new("invalid_request"))
            }
        }
        Value::Array(arr) => {
            require(arr.len() <= MAX_FRAME_BYTES, "frame_too_large")?;
            for entry in arr {
                validate_portable(entry, depth + 1)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            require(map.len() <= MAX_FRAME_BYTES, "frame_too_large")?;
            for (k, v) in map {
                require(k.len() <= MAX_FRAME_BYTES, "frame_too_large")?;
                validate_portable(v, depth + 1)?;
            }
            Ok(())
        }
    }
}

pub fn json_depth(value: &Value) -> usize {
    match value {
        Value::Array(arr) => 1 + arr.iter().map(json_depth).max().unwrap_or(0),
        Value::Object(map) => 1 + map.values().map(json_depth).max().unwrap_or(0),
        _ => 0,
    }
}

pub fn canonical_same(left: &Value, right: &Value) -> Result<bool> {
    Ok(encode_response(left)? == encode_response(right)?)
}

/// Remove volatile per-reconnect `binding.runtimeId` from an event value for content equality.
/// Stored records keep `binding.runtimeId` intact as informational metadata.
pub fn event_equality_value(event: &Value) -> Value {
    let mut cloned = event.clone();
    if let Some(ev_binding) = cloned
        .as_object_mut()
        .and_then(|o| o.get_mut("binding"))
        .and_then(Value::as_object_mut)
    {
        ev_binding.remove("runtimeId");
    }
    cloned
}

/// Remove write-time timestamps, per-process `generation`, and volatile `event.binding.runtimeId`
/// from a record value for content equality so old files compare cleanly across restarts.
pub fn record_equality_value(record: &Value) -> Value {
    let mut cloned = record.clone();
    if let Some(obj) = cloned.as_object_mut() {
        for key in [
            "created_at_ns",
            "created_at_ms",
            "recorded_at_ns",
            "recorded_at_ms",
        ] {
            obj.remove(key);
        }
        if let Some(payload) = obj.get_mut("payload").and_then(Value::as_object_mut) {
            payload.remove("generation");
            if let Some(ev_binding) = payload
                .get_mut("event")
                .and_then(Value::as_object_mut)
                .and_then(|ev| ev.get_mut("binding"))
                .and_then(Value::as_object_mut)
            {
                ev_binding.remove("runtimeId");
            }
        }
    }
    cloned
}

pub fn record_chunk_ids(record: &Value) -> Option<Vec<String>> {
    let arr = record
        .get("payload")
        .and_then(Value::as_object)
        .and_then(|p| p.get("chunkIds"))
        .and_then(Value::as_array)?;
    arr.iter()
        .map(|v| v.as_str().map(str::to_string))
        .collect()
}

pub fn reassemble_chunked_event(manifest: &Value, chunks: &[Value]) -> Result<Value> {
    let payload = manifest
        .get("payload")
        .and_then(Value::as_object)
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    require(
        payload.get("encoding").and_then(Value::as_str) == Some("json-text"),
        "corrupt_evidence",
    )?;
    let byte_len = payload
        .get("byteLength")
        .and_then(Value::as_u64)
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))? as usize;
    require(byte_len > 0 && byte_len <= MAX_FRAME_BYTES, "corrupt_evidence")?;
    let expected_sha = payload
        .get("sha256")
        .and_then(Value::as_str)
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    let chunk_ids = payload
        .get("chunkIds")
        .and_then(Value::as_array)
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    require(chunk_ids.len() == chunks.len(), "corrupt_evidence")?;

    let mut raw = Vec::with_capacity(byte_len);
    for (idx, rec) in chunks.iter().enumerate() {
        let rec_obj = rec
            .as_object()
            .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
        require(
            rec_obj.get("record_id") == Some(&chunk_ids[idx]),
            "corrupt_evidence",
        )?;
        let chunk = rec_obj
            .get("payload")
            .and_then(Value::as_object)
            .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
        require(
            chunk.get("version").and_then(Value::as_u64) == Some(1)
                && chunk.get("encoding").and_then(Value::as_str) == Some("json-text")
                && chunk.get("index").and_then(Value::as_u64) == Some(idx as u64),
            "corrupt_evidence",
        )?;
        let data = chunk
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
        raw.extend_from_slice(data.as_bytes());
    }
    require(
        raw.len() == byte_len && sha256_hex(&raw) == expected_sha,
        "corrupt_evidence",
    )?;
    decode_json(&raw).map_err(|_| RecorderError::new("corrupt_evidence"))
}

pub fn validate_document(document: &Value, event: &str) -> Result<()> {
    let obj = document
        .as_object()
        .ok_or_else(|| RecorderError::new("invalid_request"))?;
    if event == "agent.input" {
        require_fields(obj, &["kind", "data", "purpose"])?;
    } else {
        require_fields(obj, &["kind", "data"])?;
    }
    let kind = obj["kind"]
        .as_str()
        .ok_or_else(|| RecorderError::new("invalid_request"))?;
    let data = obj["data"]
        .as_object()
        .ok_or_else(|| RecorderError::new("invalid_request"))?;

    if event == "agent.input" {
        require(kind == "text", "invalid_request")?;
        let purpose = obj["purpose"]
            .as_str()
            .ok_or_else(|| RecorderError::new("invalid_request"))?;
        require(
            matches!(purpose, "prompt" | "bus_delivery" | "initial_prompt"),
            "invalid_request",
        )?;
    }

    match kind {
        "text" | "thinking" | "user_input" => {
            require(data.get("text").and_then(Value::as_str).is_some(), "invalid_request")?;
        }
        "tool_call" => {
            let id = data.get("id").and_then(Value::as_str);
            let tool = data.get("tool").and_then(Value::as_str);
            require(id.is_some() || tool.is_some(), "invalid_request")?;
            if let Some(s) = id {
                validate_token_str(s)?;
            }
            if let Some(s) = tool {
                validate_token_str(s)?;
            }
        }
        "plan" => {
            let has_text = data.get("text").and_then(Value::as_str).is_some();
            let has_entries = data.get("entries").and_then(Value::as_array).is_some();
            require(has_text || has_entries, "invalid_request")?;
        }
        "commands" => {
            require(
                data.get("commands").and_then(Value::as_array).is_some(),
                "invalid_request",
            )?;
        }
        "compaction" => {
            if let Some(op_id) = data.get("operationId") {
                validate_token(op_id)?;
            }
            if let Some(phase) = data.get("phase") {
                validate_token(phase)?;
            }
        }
        "turn_end" | "delivery_status" => {
            // readonly_freeform: any portable object
        }
        _ => return Err(RecorderError::new("invalid_request")),
    }
    Ok(())
}

pub fn validate_event(value: &Value, binding: &Value) -> Result<Value> {
    let (_, b_agent, b_session) = validate_binding(binding)?;
    validate_portable(value, 0)?;
    require(json_depth(value) <= MAX_EVENT_DEPTH, "invalid_request")?;
    let canonical = decode_json(&encode_response(value)?)?;
    let obj = canonical
        .as_object()
        .ok_or_else(|| RecorderError::new("invalid_request"))?;
    require_fields(obj, &["protocol", "invocationId", "binding", "document"])?;
    require(
        obj["protocol"].as_str() == Some(HOOK_PROTOCOL),
        "invalid_request",
    )?;
    validate_token(&obj["invocationId"])?;
    let ev_binding = obj["binding"]
        .as_object()
        .ok_or_else(|| RecorderError::new("invalid_request"))?;
    require_fields(ev_binding, &["agentId", "runtimeId", "sessionId"])?;
    for v in ev_binding.values() {
        validate_token(v)?;
    }
    require(
        ev_binding["agentId"].as_str() == Some(b_agent)
            && ev_binding["sessionId"].as_str() == Some(b_session),
        "binding_mismatch",
    )?;
    validate_document(&obj["document"], "agent.output")?;
    Ok(canonical)
}

pub fn source_identity(binding: &Value) -> Result<String> {
    validate_binding(binding)?;
    Ok(format!("nexus-hook:{}", sha256_hex(&encode_response(binding)?)))
}

pub fn recording_identity(binding: &Value) -> Result<String> {
    let src = source_identity(binding)?;
    let hex_part = src.split_once(':').map(|(_, h)| h).unwrap_or("");
    Ok(format!("nexus_hook_{hex_part}"))
}

pub fn agent_recording_identity(gateway: &str, agent_id: &str) -> Result<String> {
    let probe = json!({
        "gateway": gateway,
        "agentId": agent_id,
        "sessionId": "configuration",
    });
    validate_binding(&probe)?;
    let key = json!({ "gateway": gateway, "agentId": agent_id });
    Ok(format!("nexus_agent_{}", sha256_hex(&encode_response(&key)?)))
}

pub fn batch_identity(binding: &Value, event: &Value) -> Result<String> {
    let src = source_identity(binding)?;
    let inv_id = event
        .get("invocationId")
        .and_then(Value::as_str)
        .ok_or_else(|| RecorderError::new("invalid_request"))?;
    let pair = json!([src, inv_id]);
    Ok(format!("hook_{}", sha256_hex(&encode_response(&pair)?)))
}

pub fn multi_batch_identity(binding: &Value, events: &[Value]) -> Result<String> {
    require(!events.is_empty(), "invalid_request")?;
    if events.len() == 1 {
        return batch_identity(binding, &events[0]);
    }
    let src = source_identity(binding)?;
    let mut ids = Vec::with_capacity(events.len());
    for ev in events {
        let inv_id = ev
            .get("invocationId")
            .and_then(Value::as_str)
            .ok_or_else(|| RecorderError::new("invalid_request"))?;
        ids.push(Value::String(inv_id.to_string()));
    }
    let pair = json!([src, ids]);
    Ok(format!("hookb_{}", sha256_hex(&encode_response(&pair)?)))
}

pub fn encode_records(binding: &Value, event: &Value, generation: &str) -> Result<Vec<Value>> {
    let event = validate_event(event, binding)?;
    validate_token_str(generation)?;
    let source = source_identity(binding)?;
    let identity = batch_identity(binding, &event)?;

    let make_record = |kind: &str, record_id: String, payload: Value, indexes: Vec<String>| -> Value {
        json!({
            "schema": kind,
            "kind": kind,
            "record_id": record_id,
            "payload": payload,
            "content_refs": [],
            "external_refs": [],
            "index_keys": indexes,
        })
    };

    let small = make_record(
        HOOK_KIND,
        identity.clone(),
        json!({
            "version": 1,
            "binding": binding,
            "generation": generation,
            "event": event,
        }),
        vec![source.clone()],
    );
    if encode_response(&small)?.len() <= SMALL_RECORD_BYTES && json_depth(&small) <= MAX_EVENT_DEPTH
    {
        return Ok(vec![small]);
    }

    let raw = encode_response(&event)?;
    let mut chunks = Vec::new();
    let mut chunk_ids = Vec::new();
    for (index, chunk) in raw.chunks(CHUNK_BYTES).enumerate() {
        let data = std::str::from_utf8(chunk)
            .map_err(|_| RecorderError::new("invalid_request"))?
            .to_string();
        let rec_id = format!("{identity}_{index}");
        chunk_ids.push(Value::String(rec_id.clone()));
        let rec = make_record(
            HOOK_CHUNK_KIND,
            rec_id,
            json!({
                "version": 1,
                "encoding": "json-text",
                "index": index,
                "data": data,
            }),
            Vec::new(),
        );
        encode_canonical_json_bytes(&rec, MAX_RECORD_BYTES)?;
        chunks.push(rec);
    }

    let manifest = make_record(
        HOOK_KIND,
        identity,
        json!({
            "version": 1,
            "binding": binding,
            "generation": generation,
            "encoding": "json-text",
            "byteLength": raw.len(),
            "sha256": sha256_hex(&raw),
            "chunkIds": chunk_ids,
        }),
        vec![source],
    );
    encode_canonical_json_bytes(&manifest, MAX_RECORD_BYTES)?;
    chunks.push(manifest);
    encode_response(&Value::Array(chunks.clone()))?;
    Ok(chunks)
}

pub fn encode_batch_groups(
    binding: &Value,
    events: &[Value],
    generation: &str,
) -> Result<Vec<(Value, Vec<Value>)>> {
    require(!events.is_empty(), "invalid_request")?;
    validate_token_str(generation)?;
    let mut groups = Vec::new();
    let mut seen: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for raw in events {
        let event = validate_event(raw, binding)?;
        let inv_id = event["invocationId"]
            .as_str()
            .ok_or_else(|| RecorderError::new("invalid_request"))?
            .to_string();
        if let Some(prior) = seen.get(&inv_id) {
            require(
                canonical_same(&event_equality_value(prior), &event_equality_value(&event))?,
                "idempotency_conflict",
            )?;
            continue;
        }
        seen.insert(inv_id, event.clone());
        let source_ts_ns = extract_event_created_at_ns(&event);
        let mut ev_records = encode_records(binding, &event, generation)?;
        if let Some(ts_ns) = source_ts_ns {
            for rec in &mut ev_records {
                if let Some(obj) = rec.as_object_mut() {
                    obj.insert("created_at_ns".to_string(), Value::Number(ts_ns.into()));
                }
            }
        }
        groups.push((event, ev_records));
    }
    Ok(groups)
}

pub fn encode_batch_records(
    binding: &Value,
    events: &[Value],
    generation: &str,
) -> Result<(Vec<Value>, Vec<Value>)> {
    let groups = encode_batch_groups(binding, events, generation)?;
    let mut normalized = Vec::with_capacity(groups.len());
    let mut records = Vec::new();
    for (event, ev_records) in groups {
        records.extend(ev_records);
        normalized.push(event);
    }
    Ok((normalized, records))
}

/// Extract the source event's creation timestamp (Unix nanoseconds) from `event.document.data`,
/// honoring `createdAt` / `created_at` (transcript or forwarder-normalized hook `at`), raw hook
/// `at`, `timestampMs` / `timestamp_ms`, `timestamp`, `ts`, `when`, and `nativePosition.tsMs`.
/// Returns `None` when no valid positive timestamp is present (caller falls back to PACT write time).
pub fn extract_event_created_at_ns(event: &Value) -> Option<u64> {
    let data = event
        .get("document")
        .and_then(Value::as_object)
        .and_then(|doc| doc.get("data"))
        .and_then(Value::as_object)?;
    for key in [
        "createdAt",
        "created_at",
        "at",
        "timestampMs",
        "timestamp_ms",
        "timestamp",
        "ts",
        "when",
    ] {
        if let Some(raw) = data.get(key) {
            if let Some(ts_ns) = parse_source_timestamp_ns(raw) {
                return Some(ts_ns);
            }
        }
    }
    if let Some(native_pos) = data.get("nativePosition").and_then(Value::as_object) {
        if let Some(raw) = native_pos.get("tsMs") {
            if let Some(ts_ns) = parse_source_timestamp_ns(raw) {
                return Some(ts_ns);
            }
        }
    }
    None
}

fn epoch_integer_to_ns(v: u64) -> Option<u64> {
    if v == 0 {
        return None;
    }
    if (1_000_000_000..100_000_000_000).contains(&v) {
        v.checked_mul(1_000_000_000)
    } else {
        v.checked_mul(1_000_000)
    }
}

fn parse_source_timestamp_ns(raw: &Value) -> Option<u64> {
    match raw {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if i <= 0 {
                    return None;
                }
                epoch_integer_to_ns(i as u64)
            } else if let Some(u) = n.as_u64() {
                epoch_integer_to_ns(u)
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() || f <= 0.0 {
                    return None;
                }
                if (1_000_000_000.0..100_000_000_000.0).contains(&f) {
                    let ns = (f * 1_000_000_000.0).round();
                    if ns.is_finite() && ns > 0.0 && ns < (u64::MAX as f64) {
                        Some(ns as u64)
                    } else {
                        None
                    }
                } else {
                    let ns = (f * 1_000_000.0).round();
                    if ns.is_finite() && ns > 0.0 && ns < (u64::MAX as f64) {
                        Some(ns as u64)
                    } else {
                        None
                    }
                }
            } else {
                None
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.bytes().all(|b| b.is_ascii_digit()) {
                let parsed = trimmed.parse::<u64>().ok()?;
                if parsed == 0 {
                    return None;
                }
                if parsed >= 1_000_000_000_000_000_000 {
                    Some(parsed)
                } else if parsed >= 1_000_000_000_000_000 {
                    parsed.checked_mul(1_000)
                } else {
                    epoch_integer_to_ns(parsed)
                }
            } else {
                parse_rfc3339_ns(trimmed)
            }
        }
        _ => None,
    }
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn parse_rfc3339_ns(input: &str) -> Option<u64> {
    let bytes = input.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't' | b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = std::str::from_utf8(&bytes[0..4]).ok()?.parse().ok()?;
    let month: u32 = std::str::from_utf8(&bytes[5..7]).ok()?.parse().ok()?;
    let day: u32 = std::str::from_utf8(&bytes[8..10]).ok()?.parse().ok()?;
    let hour: u32 = std::str::from_utf8(&bytes[11..13]).ok()?.parse().ok()?;
    let minute: u32 = std::str::from_utf8(&bytes[14..16]).ok()?.parse().ok()?;
    let second: u32 = std::str::from_utf8(&bytes[17..19]).ok()?.parse().ok()?;
    if !(1970..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || day == 0
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }

    let mut pos = 19;
    let mut nanos: u64 = 0;
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        let mut scale: u64 = 100_000_000;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            if scale > 0 {
                nanos += ((bytes[pos] - b'0') as u64) * scale;
                scale /= 10;
            }
            pos += 1;
        }
        if pos == frac_start {
            return None;
        }
    }

    let tz = &bytes[pos..];
    let offset_secs: i64 = match tz {
        [b'Z'] | [b'z'] => 0,
        [sign @ (b'+' | b'-'), h0, h1, b':', m0, m1]
        | [sign @ (b'+' | b'-'), h0, h1, m0, m1] => {
            if !h0.is_ascii_digit()
                || !h1.is_ascii_digit()
                || !m0.is_ascii_digit()
                || !m1.is_ascii_digit()
            {
                return None;
            }
            let tz_h = ((h0 - b'0') as i64) * 10 + ((h1 - b'0') as i64);
            let tz_m = ((m0 - b'0') as i64) * 10 + ((m1 - b'0') as i64);
            if tz_h > 23 || tz_m > 59 {
                return None;
            }
            let mag = tz_h * 3_600 + tz_m * 60;
            if *sign == b'-' { -mag } else { mag }
        }
        _ => return None,
    };

    let days = days_from_civil(year, month, day);
    let utc_secs = days
        .checked_mul(86_400)?
        .checked_add((hour as i64) * 3_600 + (minute as i64) * 60 + (second as i64))?
        .checked_sub(offset_secs)?;
    if utc_secs < 0 || (utc_secs == 0 && nanos == 0) {
        return None;
    }
    (utc_secs as u64)
        .checked_mul(1_000_000_000)?
        .checked_add(nanos)
}

pub fn strip_record_timestamp(record: &Value) -> Result<Value> {
    let obj = record
        .as_object()
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    let has_created = obj.contains_key("created_at_ns");
    let has_recorded = obj.contains_key("recorded_at_ns");
    if !has_created && !has_recorded {
        return Ok(record.clone());
    }
    for key in ["created_at_ns", "recorded_at_ns"] {
        if let Some(ts) = obj.get(key) {
            if !ts.is_null() {
                require(ts.as_u64().is_some(), "corrupt_evidence")?;
            }
        }
    }
    let mut out = Map::new();
    for (k, v) in obj {
        if k != "created_at_ns" && k != "recorded_at_ns" {
            out.insert(k.clone(), v.clone());
        }
    }
    Ok(Value::Object(out))
}

pub fn strip_record_timestamps(records: &[Value]) -> Result<Vec<Value>> {
    records.iter().map(strip_record_timestamp).collect()
}

pub fn decode_records(records: &[Value], binding: &Value) -> Result<Value> {
    require(
        !records.is_empty() && records.len() <= MAX_FRAME_BYTES / CHUNK_BYTES + 1,
        "corrupt_evidence",
    )?;
    let canonical = strip_record_timestamps(records)?;
    let canonical_val = Value::Array(canonical.clone());
    validate_portable(&canonical_val, 0).map_err(|_| RecorderError::new("corrupt_evidence"))?;
    encode_response(&canonical_val).map_err(|_| RecorderError::new("corrupt_evidence"))?;

    let last = canonical
        .last()
        .and_then(Value::as_object)
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    let payload = last
        .get("payload")
        .and_then(Value::as_object)
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    require(
        payload.get("version").and_then(Value::as_u64) == Some(1),
        "corrupt_evidence",
    )?;
    let p_binding = payload
        .get("binding")
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    require(canonical_same(p_binding, binding)?, "corrupt_evidence")?;
    let generation = payload
        .get("generation")
        .and_then(Value::as_str)
        .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
    validate_token_str(generation).map_err(|_| RecorderError::new("corrupt_evidence"))?;

    let event = if payload.contains_key("event") {
        require_fields(payload, &["version", "binding", "generation", "event"])
            .map_err(|_| RecorderError::new("corrupt_evidence"))?;
        require(canonical.len() == 1, "corrupt_evidence")?;
        payload["event"].clone()
    } else {
        require_fields(
            payload,
            &[
                "version",
                "binding",
                "generation",
                "encoding",
                "byteLength",
                "sha256",
                "chunkIds",
            ],
        )
        .map_err(|_| RecorderError::new("corrupt_evidence"))?;
        require(
            payload["encoding"].as_str() == Some("json-text"),
            "corrupt_evidence",
        )?;
        let byte_len = payload["byteLength"]
            .as_u64()
            .ok_or_else(|| RecorderError::new("corrupt_evidence"))? as usize;
        require(
            byte_len > 0 && byte_len <= MAX_FRAME_BYTES,
            "corrupt_evidence",
        )?;
        let expected_sha = payload["sha256"]
            .as_str()
            .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
        let chunk_ids = payload["chunkIds"]
            .as_array()
            .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
        require(chunk_ids.len() == canonical.len() - 1, "corrupt_evidence")?;

        let mut raw = Vec::with_capacity(byte_len);
        for (idx, rec) in canonical[..canonical.len() - 1].iter().enumerate() {
            let rec_obj = rec
                .as_object()
                .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
            let chunk = rec_obj
                .get("payload")
                .and_then(Value::as_object)
                .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
            require_fields(chunk, &["version", "encoding", "index", "data"])
                .map_err(|_| RecorderError::new("corrupt_evidence"))?;
            require(
                chunk["version"].as_u64() == Some(1)
                    && chunk["encoding"].as_str() == Some("json-text")
                    && chunk["index"].as_u64() == Some(idx as u64),
                "corrupt_evidence",
            )?;
            let data = chunk["data"]
                .as_str()
                .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
            require(
                !data.is_empty() && data.len() <= CHUNK_BYTES && data.is_ascii(),
                "corrupt_evidence",
            )?;
            require(
                rec_obj.get("record_id") == Some(&chunk_ids[idx]),
                "corrupt_evidence",
            )?;
            raw.extend_from_slice(data.as_bytes());
        }
        require(
            raw.len() == byte_len && sha256_hex(&raw) == expected_sha,
            "corrupt_evidence",
        )?;
        decode_json(&raw).map_err(|_| RecorderError::new("corrupt_evidence"))?
    };

    let validated = validate_event(&event, binding)?;
    let reencoded = Value::Array(encode_records(binding, &validated, generation)?);
    require(
        canonical_same(&reencoded, &canonical_val)?,
        "corrupt_evidence",
    )?;
    Ok(validated)
}

pub fn normalize_wire_row(mut row: Value) -> Result<Value> {
    normalize_timestamp_fields(&mut row)?;
    if let Some(record) = row.get_mut("record") {
        if record.is_object() {
            normalize_timestamp_fields(record)?;
        }
    }
    Ok(row)
}

pub fn attach_recorded_at_fields(row: &mut Value, recorded_at_ns: u64) {
    let ns_val = Value::String(recorded_at_ns.to_string());
    let ms_val = Value::Number((recorded_at_ns / 1_000_000).into());
    if let Some(obj) = row.as_object_mut() {
        obj.insert("recorded_at_ns".to_string(), ns_val.clone());
        obj.insert("recorded_at_ms".to_string(), ms_val.clone());
        if let Some(rec) = obj.get_mut("record").and_then(Value::as_object_mut) {
            rec.insert("recorded_at_ns".to_string(), ns_val);
            rec.insert("recorded_at_ms".to_string(), ms_val);
        }
    }
}

fn normalize_timestamp_pair(
    obj: &mut Map<String, Value>,
    ns_key: &str,
    ms_key: &str,
) -> Result<()> {
    if !obj.contains_key(ns_key) {
        return Ok(());
    }
    match obj.get(ns_key) {
        Some(Value::Null) => {
            obj.insert(ns_key.to_string(), Value::Null);
            obj.remove(ms_key);
        }
        Some(v) => {
            let ts_ns = v
                .as_u64()
                .ok_or_else(|| RecorderError::new("corrupt_evidence"))?;
            obj.insert(ns_key.to_string(), Value::String(ts_ns.to_string()));
            obj.insert(ms_key.to_string(), Value::Number((ts_ns / 1_000_000).into()));
        }
        None => {}
    }
    Ok(())
}

fn normalize_timestamp_fields(target: &mut Value) -> Result<()> {
    let Some(obj) = target.as_object_mut() else {
        return Ok(());
    };
    normalize_timestamp_pair(obj, "created_at_ns", "created_at_ms")?;
    normalize_timestamp_pair(obj, "recorded_at_ns", "recorded_at_ms")?;
    Ok(())
}

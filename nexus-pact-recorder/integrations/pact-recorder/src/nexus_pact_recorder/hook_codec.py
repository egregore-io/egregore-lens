# SPDX-License-Identifier: MIT
"""Lossless evidence for an observed output hook, not a Core storage disposition."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import math
import re
from typing import Any

from .pipeline_codec import (CHUNK_BYTES, MAX_RECORD_BYTES, SMALL_RECORD_BYTES,
                             _depth, _document, _portable, _same, _token,
                             strip_record_timestamps, validate_binding)
from .protocol import MAX_FRAME_BYTES, decode_json, encode_response, fields, require

PROTOCOL = "nexus.agent-hook/v1"
KIND = "nexus.recording.hook.v1"
CHUNK_KIND = "nexus.recording.hook.chunk.v1"


def validate_event(value: dict, binding: dict) -> dict:
    validate_binding(binding)
    _portable(value)
    require(_depth(value) <= 64)
    value = decode_json(encode_response(value))
    fields(value, {"protocol", "invocationId", "binding", "document"})
    require(value["protocol"] == PROTOCOL)
    _token(value["invocationId"])
    fields(value["binding"], {"agentId", "runtimeId", "sessionId"})
    for identity in value["binding"].values():
        _token(identity)
    require(all(value["binding"][key] == binding[key] for key in ("agentId", "sessionId")), "binding_mismatch")
    _document(value["document"], "agent.output")
    return value


def source_identity(binding: dict) -> str:
    validate_binding(binding)
    return "nexus-hook:" + hashlib.sha256(encode_response(binding)).hexdigest()


def recording_identity(binding: dict) -> str:
    return "nexus_hook_" + source_identity(binding).split(":", 1)[1]


def agent_recording_identity(gateway: str, agent_id: str) -> str:
    validate_binding({"gateway": gateway, "agentId": agent_id, "sessionId": "configuration"})
    digest = hashlib.sha256(encode_response({"gateway": gateway, "agentId": agent_id})).hexdigest()
    return "nexus_agent_" + digest


def batch_identity(binding: dict, event: dict) -> str:
    return "hook_" + hashlib.sha256(encode_response([source_identity(binding), event["invocationId"]])).hexdigest()


def multi_batch_identity(binding: dict, events: list[dict]) -> str:
    require(type(events) is list and len(events) > 0)
    if len(events) == 1:
        return batch_identity(binding, events[0])
    ids = [event["invocationId"] for event in events]
    return "hookb_" + hashlib.sha256(encode_response([source_identity(binding), ids])).hexdigest()


_U64_MAX = (1 << 64) - 1
_RFC3339_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$"
)


def _epoch_integer_to_ns(value: int) -> int | None:
    if value <= 0:
        return None
    ns = value * 1_000_000_000 if 1_000_000_000 <= value < 100_000_000_000 else value * 1_000_000
    return ns if 0 < ns <= _U64_MAX else None


def _parse_rfc3339_ns(text: str) -> int | None:
    match = _RFC3339_RE.match(text)
    if not match:
        return None
    year, month, day, hour, minute, second = (int(match.group(i)) for i in range(1, 7))
    if not (1970 <= year <= 9999):
        return None
    try:
        base = datetime(year, month, day, hour, minute, second, tzinfo=timezone.utc)
    except ValueError:
        return None
    frac = match.group(7)
    nanos = int((frac[:9]).ljust(9, "0")) if frac else 0
    offset_secs = 0
    if not match.group(8):
        tz_h, tz_m = int(match.group(10)), int(match.group(11))
        if tz_h > 23 or tz_m > 59:
            return None
        mag = tz_h * 3600 + tz_m * 60
        offset_secs = -mag if match.group(9) == "-" else mag
    utc_secs = int(base.timestamp()) - offset_secs
    if utc_secs < 0 or (utc_secs == 0 and nanos == 0):
        return None
    total = utc_secs * 1_000_000_000 + nanos
    return total if 0 < total <= _U64_MAX else None


def _parse_source_timestamp_ns(raw: Any) -> int | None:
    kind = type(raw)
    if kind is bool or raw is None:
        return None
    if kind is int:
        return _epoch_integer_to_ns(raw)
    if kind is float:
        if not math.isfinite(raw) or raw <= 0:
            return None
        ns = round(raw * 1_000_000_000) if 1_000_000_000 <= raw < 100_000_000_000 else round(raw * 1_000_000)
        return ns if 0 < ns <= _U64_MAX else None
    if kind is str:
        trimmed = raw.strip()
        if not trimmed:
            return None
        if trimmed.isascii() and trimmed.isdigit():
            parsed = int(trimmed)
            if parsed <= 0:
                return None
            if parsed >= 1_000_000_000_000_000_000:
                return parsed if parsed <= _U64_MAX else None
            if parsed >= 1_000_000_000_000_000:
                ns = parsed * 1_000
                return ns if ns <= _U64_MAX else None
            return _epoch_integer_to_ns(parsed)
        return _parse_rfc3339_ns(trimmed)
    return None


def extract_event_created_at_ns(event: dict) -> int | None:
    """Extract source event creation timestamp (Unix ns) from event.document.data."""
    doc = event.get("document") if type(event) is dict else None
    data = doc.get("data") if type(doc) is dict else None
    if type(data) is not dict:
        return None
    for key in ("createdAt", "created_at", "at", "timestampMs", "timestamp_ms", "timestamp", "ts", "when"):
        if key in data:
            ts_ns = _parse_source_timestamp_ns(data[key])
            if ts_ns is not None:
                return ts_ns
    native_pos = data.get("nativePosition")
    if type(native_pos) is dict and "tsMs" in native_pos:
        ts_ns = _parse_source_timestamp_ns(native_pos["tsMs"])
        if ts_ns is not None:
            return ts_ns
    return None


def encode_batch_records(binding: dict, events: list[dict], generation: str) -> tuple[list[dict], list[dict]]:
    """Encode 1..N same-lane events into a single native transaction's flat record list."""
    require(type(events) is list and len(events) > 0)
    _token(generation)
    normalized: list[dict] = []
    seen: dict[str, dict] = {}
    records: list[dict] = []
    for raw in events:
        event = validate_event(raw, binding)
        inv_id = event["invocationId"]
        prior = seen.get(inv_id)
        if prior is not None:
            require(_same(prior, event), "idempotency_conflict")
            continue
        seen[inv_id] = event
        normalized.append(event)
        source_ts_ns = extract_event_created_at_ns(event)
        ev_records = encode_records(binding, event, generation)
        if source_ts_ns is not None:
            for rec in ev_records:
                rec["created_at_ns"] = source_ts_ns
        records.extend(ev_records)
    return normalized, records


def encode_records(binding: dict, event: dict, generation: str) -> list[dict]:
    """One native transaction; only its manifest is indexed or presented."""
    event = validate_event(event, binding)
    _token(generation)
    source, identity = source_identity(binding), batch_identity(binding, event)

    def record(kind: str, record_id: str, payload: dict, indexes: list[str]) -> dict:
        return {"schema": kind, "kind": kind, "record_id": record_id, "payload": payload,
                "content_refs": [], "external_refs": [], "index_keys": indexes}

    small = record(KIND, identity, {"version": 1, "binding": binding, "generation": generation,
                                    "event": event}, [source])
    if len(encode_response(small)) <= SMALL_RECORD_BYTES and _depth(small) <= 64:
        return [small]
    raw = encode_response(event)
    chunks = [record(CHUNK_KIND, identity + "_" + str(index),
                     {"version": 1, "encoding": "json-text", "index": index,
                      "data": raw[start:start + CHUNK_BYTES].decode("ascii")}, [])
              for index, start in enumerate(range(0, len(raw), CHUNK_BYTES))]
    chunks.append(record(KIND, identity, {"version": 1, "binding": binding, "generation": generation,
        "encoding": "json-text", "byteLength": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
        "chunkIds": [row["record_id"] for row in chunks]}, [source]))
    for row in chunks:
        encode_response(row, limit=MAX_RECORD_BYTES)
    encode_response(chunks)
    return chunks


def decode_records(records: list[dict], binding: dict) -> dict:
    require(type(records) is list and 0 < len(records) <= MAX_FRAME_BYTES // CHUNK_BYTES + 1,
            "corrupt_evidence")
    canonical = strip_record_timestamps(records)
    _portable(canonical)
    encode_response(canonical)
    require(type(canonical[-1]) is dict and type(canonical[-1].get("payload")) is dict, "corrupt_evidence")
    payload = canonical[-1]["payload"]
    require(type(payload.get("version")) is int and payload["version"] == 1
            and _same(payload.get("binding"), binding), "corrupt_evidence")
    _token(payload.get("generation"))
    common = {"version", "binding", "generation"}
    if "event" in payload:
        fields(payload, common | {"event"})
        require(len(canonical) == 1, "corrupt_evidence")
        event = payload["event"]
    else:
        fields(payload, common | {"encoding", "byteLength", "sha256", "chunkIds"})
        require(payload["encoding"] == "json-text" and type(payload["byteLength"]) is int
                and 0 < payload["byteLength"] <= MAX_FRAME_BYTES and type(payload["sha256"]) is str
                and type(payload["chunkIds"]) is list and len(payload["chunkIds"]) == len(canonical) - 1,
                "corrupt_evidence")
        fragments = []
        for index, record in enumerate(canonical[:-1]):
            require(type(record) is dict and type(record.get("payload")) is dict, "corrupt_evidence")
            chunk = record["payload"]
            fields(chunk, {"version", "encoding", "index", "data"})
            require(type(chunk["version"]) is int and chunk["version"] == 1 and chunk["encoding"] == "json-text"
                    and type(chunk["index"]) is int and chunk["index"] == index
                    and type(chunk["data"]) is str and 0 < len(chunk["data"]) <= CHUNK_BYTES
                    and chunk["data"].isascii() and record.get("record_id") == payload["chunkIds"][index],
                    "corrupt_evidence")
            fragments.append(chunk["data"])
        raw = "".join(fragments).encode("ascii")
        require(len(raw) == payload["byteLength"] and hashlib.sha256(raw).hexdigest() == payload["sha256"],
                "corrupt_evidence")
        event = decode_json(raw)
    event = validate_event(event, binding)
    require(_same(encode_records(binding, event, payload["generation"]), canonical), "corrupt_evidence")
    return event

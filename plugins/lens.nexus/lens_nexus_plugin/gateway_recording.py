"""Read-only Gateway evidence presentation. No native or local storage imports.

The optional generic SDK owns HTTP/binding verification. Lens preserves every
committed neutral record, not a guessed conversation assembled from deltas.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
from pathlib import Path
import re
from typing import Any

import httpx

_EVENT_KINDS_CONTRACT = json.loads(
    Path(__file__).with_name("recording_event_kinds.json").read_text(encoding="utf-8")
)
_KIND_SPECS = _EVENT_KINDS_CONTRACT["kinds"]
RECORDING_EVENT_KINDS = frozenset(_KIND_SPECS.keys())
_EDITABLE_FIELDS = {
    kind: tuple(spec["editableFields"])
    for kind, spec in _KIND_SPECS.items()
}


class RecordingReadAuthError(RuntimeError):
    """The authoritative history endpoint rejected this captured read token."""


class RecordingPageTooLargeError(RuntimeError):
    """The Gateway saved-history page exceeded wire/recorder size bounds (e.g. frame_too_large / HTTP 413)."""

    def __init__(self, message: str, *, status_code: int | None = None, code: str | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code


_MAX_ERROR_PEEK_BYTES = 4096

_NON_SIZE_HTTP_STATUSES = frozenset({401, 403, 404, 429})

_PAGE_SIZE_ERROR_CODES = frozenset({
    "frame_too_large",
    "page_too_large",
    "payload_too_large",
    "response_too_large",
    "message_too_large",
    "buffer_limit_exceeded",
})

_PAGE_SIZE_JSON_KV_RE = re.compile(
    r'"(?:code|error|reason)"\s*:\s*"('
    + "|".join(sorted(_PAGE_SIZE_ERROR_CODES))
    + r')"',
    re.IGNORECASE,
)


def _extract_size_error_code(status_code: int, raw_body: bytes) -> str | None:
    if status_code == 413:
        return "payload_too_large"
    if status_code in _NON_SIZE_HTTP_STATUSES:
        return None
    snippet = raw_body[:_MAX_ERROR_PEEK_BYTES].decode("utf-8", errors="ignore").strip()
    if not snippet:
        return None
    try:
        parsed = json.loads(snippet)
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        candidates = [
            parsed.get("code"),
            parsed.get("error"),
            parsed.get("reason"),
        ]
        nested = parsed.get("error")
        if isinstance(nested, dict):
            candidates.extend((nested.get("code"), nested.get("reason")))
        for candidate in candidates:
            if not isinstance(candidate, str):
                continue
            lower = candidate.strip().lower()
            if lower in _PAGE_SIZE_ERROR_CODES:
                return lower
        return None
    match = _PAGE_SIZE_JSON_KV_RE.search(snippet)
    if match:
        return match.group(1).lower()
    return None


_SAFE_ERROR_CODE_RE = re.compile(r"^[a-z0-9_.-]{1,64}$")


def _extract_gateway_error_code(raw: bytes) -> str | None:
    if not raw:
        return None
    snippet = raw[:_MAX_ERROR_PEEK_BYTES].decode("utf-8", errors="ignore")
    try:
        parsed = json.loads(snippet)
    except ValueError:
        return None
    if not isinstance(parsed, dict):
        return None
    candidates: list[object] = [parsed.get("code"), parsed.get("reason")]
    nested = parsed.get("error")
    if isinstance(nested, dict):
        candidates.extend((nested.get("code"), nested.get("reason")))
    elif isinstance(nested, str):
        candidates.append(nested)
    for candidate in candidates:
        if not isinstance(candidate, str):
            continue
        lower = candidate.strip().lower()
        if _SAFE_ERROR_CODE_RE.match(lower):
            return lower
    return None


def _format_gateway_history_error(
    error: BaseException,
    captured_http_error: list[tuple[int, str | None]] | None = None,
) -> str:
    status = getattr(error, "status_code", None)
    if isinstance(status, int):
        code: str | None = None
        if captured_http_error:
            cap_status, cap_code = captured_http_error[-1]
            if cap_status == status and cap_code:
                code = cap_code
        if code is None:
            direct = getattr(error, "code", None)
            if isinstance(direct, str):
                lower = direct.strip().lower()
                if _SAFE_ERROR_CODE_RE.match(lower):
                    code = lower
        suffix = f": {code}" if code else ""
        return f"Gateway saved history unavailable: {type(error).__name__} (HTTP {status}{suffix})"
    return "Gateway saved history unavailable: " + type(error).__name__


def _safe_label(value: Any) -> str:
    """Format an untrusted scalar token safely for diagnostic error messages (T-1679)."""
    if value is None:
        return "null"
    text = str(value)
    cleaned = "".join(ch if 32 <= ord(ch) < 127 else "?" for ch in text).strip()
    if not cleaned:
        return "<empty>"
    return cleaned[:64] + ("..." if len(cleaned) > 64 else "")


def _require(condition: bool, reason: str = "invalid structure") -> None:
    if not condition:
        raise ValueError(f"Gateway recording evidence rejected: {reason}")


def _object(
    value,
    required: tuple[str, ...],
    optional: tuple[str, ...] = (),
    *,
    label: str = "object",
) -> dict:
    _require(type(value) is dict, f"{label} must be a JSON object")
    keys = value.keys()
    missing = set(required) - keys
    _require(not missing, f"{label} missing required field(s): {', '.join(sorted(missing))}")
    extra = keys - set(required + optional)
    _require(not extra, f"{label} has unexpected field(s): {', '.join(sorted(extra))}")
    return value


def _token(value, *, label: str = "token") -> None:
    _require(
        type(value) is str
        and bool(value.strip())
        and len(value.encode("utf-8")) <= 4096
        and not any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value),
        f"invalid {label}",
    )


def _digest(value, *, label: str = "digest") -> None:
    _require(
        type(value) is str
        and len(value) == 64
        and all(char in "0123456789abcdef" for char in value),
        f"invalid {label} sha256 digest",
    )


def _json_value(value, depth: int = 0) -> None:
    # A handoff adds one level to the prepared document's 65-level JSON bound.
    _require(depth <= 66, "JSON nesting depth exceeded")
    if value is None or type(value) is bool:
        return
    if type(value) is str:
        value.encode("utf-8")  # Reject unpaired surrogates, never normalize source text.
    elif type(value) in (int, float):
        _require(
            abs(value) <= 2**53 - 1
            and (
                type(value) is int
                or math.isfinite(value)
                and not (value == 0 and math.copysign(1, value) < 0)
            ),
            "invalid numeric JSON value",
        )
    elif type(value) is list:
        for child in value:
            _json_value(child, depth + 1)
    elif type(value) is dict:
        for key, child in value.items():
            _require(type(key) is str, "non-string JSON object key")
            _json_value(key, depth)
            _json_value(child, depth + 1)
    else:
        _require(False, f"unsupported JSON value type '{type(value).__name__}'")


def _same_json(left, right) -> bool:
    # Python's True == 1 must not hide changed source metadata or expansion bytes.
    if type(left) is not type(right):
        return type(left) in (int, float) and type(right) in (int, float) and left == right
    if type(left) is dict:
        return left.keys() == right.keys() and all(_same_json(value, right[key]) for key, value in left.items())
    if type(left) is list:
        return len(left) == len(right) and all(_same_json(a, b) for a, b in zip(left, right))
    return left == right


def _document(value, event: str, *, hook_observation: bool = False) -> dict:
    del hook_observation
    document = _object(value, ("kind", "data"), ("purpose",), label="document")
    kind, data = document["kind"], document["data"]
    _require(type(kind) is str and type(data) is dict, "document must have string kind and object data")
    spec = _KIND_SPECS.get(kind)
    _require(spec is not None, f"unknown record kind '{_safe_label(kind)}'")
    if event == "agent.input":
        _require(
            bool(spec["allowedInInput"]),
            f"record kind '{_safe_label(kind)}' is not allowed on agent.input",
        )
        _require(
            document.get("purpose") in ("prompt", "bus_delivery", "initial_prompt"),
            f"invalid agent.input purpose '{_safe_label(document.get('purpose'))}'",
        )
    else:
        _require(event == "agent.output", f"unsupported event type '{_safe_label(event)}'")
        _require("purpose" not in document, f"unexpected 'purpose' field on agent.output '{_safe_label(kind)}'")
    shape = spec["shape"]
    if shape == "text":
        _require(type(data.get("text")) is str, f"'{_safe_label(kind)}' document missing string 'text'")
    elif shape == "tool_call":
        # Provider strings are source content, not Nexus authority tokens.
        _require(type(data.get("id")) is str, "tool_call document missing string 'id'")
        _require("tool" not in data or type(data["tool"]) is str, "tool_call 'tool' must be a string")
    elif shape == "plan":
        _require("text" in data or "entries" in data, "plan document requires 'text' or 'entries'")
        _require("text" not in data or type(data["text"]) is str, "plan 'text' must be a string")
        _require("entries" not in data or type(data["entries"]) is list, "plan 'entries' must be a list")
    elif shape == "commands":
        _require(type(data.get("commands")) is list, "commands document requires list 'commands'")
    elif shape == "compaction":
        _require(
            type(data.get("operationId")) is str and bool(data["operationId"]),
            "compaction document missing non-empty 'operationId'",
        )
        _require(
            data.get("phase") in ("started", "ended", "cleared"),
            f"invalid compaction phase '{_safe_label(data.get('phase'))}'",
        )
    else:
        _require(shape == "readonly_freeform", f"unsupported contract shape '{_safe_label(shape)}'")
    return document


def _handoff(value, page_binding: dict) -> dict:
    handoff = _object(
        value,
        (
            "protocol",
            "handoffId",
            "invocationId",
            "generation",
            "event",
            "binding",
            "preparedDigest",
            "prepared",
            "core",
            "destination",
        ),
        label="handoff",
    )
    _json_value(handoff)
    _require(
        handoff["protocol"] == "nexus.processing.handoff/v1",
        f"unsupported handoff protocol '{_safe_label(handoff.get('protocol'))}'",
    )
    for field in ("handoffId", "invocationId", "generation"):
        _token(handoff[field], label=f"handoff.{field}")
    lane = _object(handoff["binding"], ("agentId", "runtimeId", "sessionId"), label="handoff.binding")
    for field_name, identity in lane.items():
        _token(identity, label=f"handoff.binding.{field_name}")
    _require(
        lane["agentId"] == page_binding["agentId"] and lane["sessionId"] == page_binding["sessionId"],
        "binding mismatch (handoff agentId/sessionId does not match requested session)",
    )
    _digest(handoff["preparedDigest"], label="handoff.preparedDigest")
    prepared = _object(
        handoff["prepared"],
        (
            "protocol",
            "invocationId",
            "generation",
            "event",
            "binding",
            "originalDocument",
            "resolution",
            "handlerApplied",
            "preparedDigest",
        ),
        label="handoff.prepared",
    )
    _require(
        prepared["protocol"] == "nexus.processing/v1",
        f"unsupported prepared protocol '{_safe_label(prepared.get('protocol'))}'",
    )
    _require(type(prepared["handlerApplied"]) is bool, "prepared.handlerApplied must be boolean")
    for field in ("invocationId", "generation", "event", "binding", "preparedDigest"):
        _require(_same_json(prepared[field], handoff[field]), f"prepared.{field} does not match handoff.{field}")
    original = _document(prepared["originalDocument"], handoff["event"])
    resolution = _object(prepared["resolution"], ("action", "document"), ("rejectionReason",), label="resolution")
    resolved = _document(resolution["document"], handoff["event"])
    _require(
        original["kind"] == resolved["kind"] and original.get("purpose") == resolved.get("purpose"),
        "resolved document changed kind or purpose",
    )
    if resolution["action"] == "reject_input":
        _require(
            handoff["event"] == "agent.input" and prepared["handlerApplied"],
            "reject_input resolution requires agent.input with handlerApplied=true",
        )
        _token(resolution.get("rejectionReason"), label="resolution.rejectionReason")
        _require(
            len(resolution["rejectionReason"].encode("utf-8")) <= 256,
            "resolution.rejectionReason exceeds 256 bytes",
        )
        _require(_same_json(original, resolved), "reject_input resolution must not alter original document")
        disposition = "rejected"
    else:
        _require(
            resolution["action"] == "continue" and "rejectionReason" not in resolution,
            f"invalid resolution action '{_safe_label(resolution.get('action'))}' or unexpected rejectionReason",
        )
        disposition = "stored" if handoff["event"] == "agent.output" else "native_accepted"
        if not prepared["handlerApplied"]:
            _require(_same_json(original, resolved), "unhandled resolution mutated document")
        else:
            editable = _EDITABLE_FIELDS.get(original["kind"], ())
            before, after = original["data"], resolved["data"]
            _require(
                all((key in before) == (key in after) for key in editable),
                f"handler added or removed editable field on '{_safe_label(original['kind'])}'",
            )
            _require(
                _same_json(
                    {k: v for k, v in before.items() if k not in editable},
                    {k: v for k, v in after.items() if k not in editable},
                ),
                f"handler mutated non-editable field on '{_safe_label(original['kind'])}'",
            )
    core = _object(handoff["core"], ("kind", "receipt"), label="handoff.core")
    _require(
        core["kind"] == disposition and type(core["receipt"]) is dict and bool(core["receipt"]),
        f"handoff.core disposition '{_safe_label(core.get('kind'))}' does not match '{disposition}' or receipt is empty",
    )
    destination = _object(handoff["destination"], ("identity", "generation"), label="handoff.destination")
    for field_name, identity in destination.items():
        _token(identity, label=f"handoff.destination.{field_name}")
    # Gateway verifies native chunks and the JS-canonical prepared digest. Lens
    # checks the read contract, never re-encodes that digest or opens native data.
    return handoff


def _processing_entry(entry: dict, payload: dict, binding: dict) -> dict:
    _object(
        payload,
        ("version", "binding", "handoff")
        if "handoff" in payload
        else ("version", "binding", "encoding", "byteLength", "sha256", "chunkIds"),
        label="processing payload",
    )
    _object(payload["binding"], ("gateway", "agentId", "sessionId"), label="processing payload.binding")
    for field_name, identity in payload["binding"].items():
        _token(identity, label=f"processing.binding.{field_name}")
    if "handoff" in payload:
        handoff = _handoff(payload["handoff"], binding)
        if "processing" in entry:
            _require(
                _same_json(_handoff(entry["processing"], binding), handoff),
                "expanded processing entry does not match inline handoff",
            )
    else:
        _require(
            payload["encoding"] == "json-text"
            and type(payload["byteLength"]) is int
            and 0 < payload["byteLength"] < 2**53,
            "invalid chunked processing payload encoding or byteLength",
        )
        _digest(payload["sha256"], label="processing.sha256")
        chunks = payload["chunkIds"]
        _require(type(chunks) is list and bool(chunks), "chunked processing payload missing chunkIds")
        for identity in chunks:
            _token(identity, label="processing.chunkId")
        _require(len(set(chunks)) == len(chunks), "duplicate chunkIds in processing payload")
        handoff = _handoff(entry.get("processing"), binding)
    return handoff


def _hook_event(value, page_binding: dict) -> dict:
    event = _object(value, ("protocol", "invocationId", "binding", "document"), label="hook event")
    # The live hook event has a 64-level bound, not the larger handoff envelope.
    _json_value(event, depth=2)
    _require(
        event["protocol"] == "nexus.agent-hook/v1",
        f"unsupported hook protocol '{_safe_label(event.get('protocol'))}'",
    )
    _token(event["invocationId"], label="hook.invocationId")
    lane = _object(event["binding"], ("agentId", "runtimeId", "sessionId"), label="hook.binding")
    for field_name, identity in lane.items():
        _token(identity, label=f"hook.binding.{field_name}")
    _require(
        lane["agentId"] == page_binding["agentId"] and lane["sessionId"] == page_binding["sessionId"],
        "binding mismatch (hook event agentId/sessionId does not match requested session)",
    )
    _document(event["document"], "agent.output", hook_observation=True)
    return event


def _hook_entry(entry: dict, payload: dict, binding: dict) -> dict:
    common = ("version", "binding", "generation")
    _object(
        payload,
        common + (("event",) if "event" in payload else ("encoding", "byteLength", "sha256", "chunkIds")),
        label="hook payload",
    )
    _object(payload["binding"], ("gateway", "agentId", "sessionId"), label="hook payload.binding")
    for field_name, identity in payload["binding"].items():
        _token(identity, label=f"hook.binding.{field_name}")
    _token(payload["generation"], label="hook.generation")
    if "event" in payload:
        event = _hook_event(payload["event"], binding)
        if "hook" in entry:
            _require(
                _same_json(_hook_event(entry["hook"], binding), event),
                "expanded hook entry does not match inline event",
            )
    else:
        _require(
            payload["encoding"] == "json-text"
            and type(payload["byteLength"]) is int
            and 0 < payload["byteLength"] <= 8 * 1024 * 1024,
            "invalid chunked hook payload encoding or byteLength",
        )
        _digest(payload["sha256"], label="hook.sha256")
        chunks = payload["chunkIds"]
        _require(type(chunks) is list and 0 < len(chunks) <= 64, "invalid chunked hook chunkIds count")
        for identity in chunks:
            _token(identity, label="hook.chunkId")
        _require(len(set(chunks)) == len(chunks), "duplicate chunkIds in hook payload")
        event = _hook_event(entry.get("hook"), binding)
    # Gateway owns native fragment/digest verification. This is an observation
    # made before the volatile append, never a manufactured Core stored receipt.
    return event


def _ns_to_ms(value: object) -> int | None:
    if type(value) is int and value > 0:
        return max(1, value // 1_000_000)
    if type(value) is str and value.isascii() and value.isdigit():
        parsed = int(value)
        if parsed > 0:
            return max(1, parsed // 1_000_000)
    return None


def _safe_ms(value: object) -> int | None:
    if type(value) is int and 0 < value <= 2**53 - 1:
        return value
    return None


def _coerce_epoch_ms(value: object) -> int | None:
    if type(value) is int and value > 0:
        # Treat Unix-seconds values (< 1e11) as seconds, >= 1e11 as epoch ms.
        return value * 1000 if value < 100_000_000_000 else value
    if type(value) is float and math.isfinite(value) and value > 0:
        return int(value * 1000) if value < 100_000_000_000 else int(value)
    return None


def _document_data(event: dict) -> dict | None:
    document = event.get("document")
    if type(document) is dict and type(document.get("data")) is dict:
        return document["data"]
    prepared = event.get("prepared")
    if type(prepared) is dict:
        original = prepared.get("originalDocument")
        if type(original) is dict and type(original.get("data")) is dict:
            return original["data"]
    data = event.get("data")
    if type(data) is dict:
        return data
    return None


def _extract_legacy_data_ts_ms(data: dict | None) -> int | None:
    if type(data) is not dict:
        return None
    native_pos = data.get("nativePosition")
    if type(native_pos) is dict:
        ts_ms = _coerce_epoch_ms(native_pos.get("tsMs"))
        if ts_ms is not None:
            return ts_ms
    for key in ("ts", "timestampMs", "timestamp_ms", "when"):
        ts_ms = _coerce_epoch_ms(data.get(key))
        if ts_ms is not None:
            return ts_ms
    return None


def _collect_legacy_delivery_timestamps(records: list[dict]) -> dict[str, int]:
    """Correlate delivery_status ts/nativePosition.tsMs by clientMessageId for legacy records without created_at_ns."""
    by_client_id: dict[str, int] = {}
    for entry in records:
        if type(entry) is not dict:
            continue
        record = entry.get("record")
        if type(record) is not dict:
            continue
        payload = record.get("payload")
        if type(payload) is not dict:
            continue
        ev = payload.get("event") if type(payload.get("event")) is dict else entry.get("hook")
        if type(ev) is not dict:
            continue
        doc = ev.get("document")
        if type(doc) is not dict or doc.get("kind") != "delivery_status":
            continue
        data = doc.get("data")
        if type(data) is not dict:
            continue
        client_id = data.get("clientMessageId")
        if type(client_id) is not str or not client_id:
            continue
        ts_ms = _extract_legacy_data_ts_ms(data)
        if ts_ms is not None and client_id not in by_client_id:
            by_client_id[client_id] = ts_ms
    return by_client_id


def _record_when_ms(entry: dict, record: dict, event: dict, legacy_delivery_ts: dict[str, int]) -> int | None:
    # 1. Authoritative PACT timestamp: prefer wire-safe created_at_ms (int) or
    #    exact created_at_ns (decimal string from 8.3.53.1+ recorder, or legacy int).
    for candidate in (
        _safe_ms(entry.get("created_at_ms")),
        _safe_ms(record.get("created_at_ms")),
        _ns_to_ms(entry.get("created_at_ns")),
        _ns_to_ms(record.get("created_at_ns")),
    ):
        if candidate is not None:
            return candidate
    # 2. Legacy pre-created_at_ns records only: fall back to delivery_status ts / nativePosition.tsMs.
    data = _document_data(event)
    data_ms = _extract_legacy_data_ts_ms(data)
    if data_ms is not None:
        return data_ms
    if type(data) is dict:
        client_id = data.get("clientMessageId")
        if type(client_id) is str and client_id in legacy_delivery_ts:
            return legacy_delivery_ts[client_id]
    return None


def project_history(page: dict, binding: dict) -> dict:
    _require(type(page) is dict, "history page must be a JSON object")
    _require(
        type(page.get("version")) is int and page["version"] == 1,
        f"unsupported history page version '{_safe_label(page.get('version'))}'",
    )
    _require(
        page.get("binding") == binding,
        "binding mismatch (page binding does not match requested session)",
    )
    records, native = page.get("records"), page.get("nativeVersion")
    _require(type(records) is list and len(records) <= 200, "invalid records list or page limit (>200) exceeded")
    _require(type(page.get("recordingId")) is str, "history page missing string recordingId")
    _require(
        native is None
        and not records
        or type(native) is dict
        and type(native.get("fileIdentity")) is str
        and native.get("branchId") == "main"
        and type(native.get("revision")) is int
        and 0 <= native["revision"] < 2**53,
        "invalid nativeVersion metadata",
    )
    for key in ("before", "after"):
        _require(
            page.get(key) is None or type(page[key]) is str and 0 < len(page[key]) <= 4096,
            f"invalid '{key}' pagination cursor",
        )
    for key in ("has_before", "has_after"):
        _require(type(page.get(key)) is bool, f"invalid '{key}' pagination flag")
    legacy_delivery_ts = _collect_legacy_delivery_timestamps(records)
    events, identities, previous = [], set(), None
    for entry in records:
        _require(type(entry) is dict and entry.get("branch_id") == "main", "entry missing branch_id='main'")
        revision, ordinal = entry.get("revision"), entry.get("ordinal")
        _require(
            type(revision) is int
            and 0 < revision <= native["revision"]
            and type(ordinal) is int
            and 0 <= ordinal < 16384,
            "entry revision or ordinal out of bounds",
        )
        order = (revision, ordinal)
        _require(previous is None or previous < order, "history records out of (revision, ordinal) order")
        previous = order
        record = entry.get("record")
        _require(type(record) is dict, "entry missing record object")
        schema = record.get("schema")
        _require(
            schema in ("nexus.recording.evidence.v1", "nexus.recording.processing.v1", "nexus.recording.hook.v1"),
            f"unsupported record schema '{_safe_label(schema)}'",
        )
        _require(
            record.get("kind") == schema,
            f"record kind '{_safe_label(record.get('kind'))}' does not match schema '{_safe_label(schema)}'",
        )
        identity, payload = record.get("record_id"), record.get("payload")
        _require(
            type(identity) is str and bool(identity) and identity not in identities,
            "missing or duplicate record_id",
        )
        identities.add(identity)
        _require(type(payload) is dict, "record payload must be a JSON object")
        _require(
            payload.get("binding") == binding,
            "binding mismatch (record payload binding does not match requested session)",
        )
        _require(
            type(payload.get("version")) is int and payload["version"] == 1,
            f"unsupported record payload version '{_safe_label(payload.get('version'))}'",
        )
        if schema == "nexus.recording.hook.v1":
            event = _hook_entry(entry, payload, binding)
            kind = event["document"]["kind"]
            label, namespace = "agent hook observation; Core storage and outcome not inferred", "nexus-hook:v1:"
        elif schema == "nexus.recording.processing.v1":
            event = _processing_entry(entry, payload, binding)
            kind = event["prepared"]["originalDocument"]["kind"]
            label, namespace = "processing observation; outcome not inferred", "nexus-processing:v1:"
        else:
            _require(
                type(payload.get("ordinal")) is int and payload["ordinal"] == revision,
                "evidence payload ordinal does not match revision",
            )
            envelope = payload.get("envelope")
            _require(
                type(envelope) is dict and type(envelope.get("event")) is dict,
                "evidence payload missing envelope.event object",
            )
            event = envelope["event"]
            if payload.get("type") == "gap":
                _require(event.get("type") == "resync", "evidence gap event must have type='resync'")
                kind, label = "gap", "source gap; history incomplete"
            else:
                _require(
                    payload.get("type") == "occurrence" and type(payload.get("source")) is dict,
                    f"unsupported evidence payload type '{_safe_label(payload.get('type'))}' or missing source",
                )
                _require(
                    event.get("type") == "agent.update",
                    f"unsupported evidence event type '{_safe_label(event.get('type'))}'",
                )
                _require(
                    event.get("sessionId") == binding["sessionId"],
                    "binding mismatch (evidence event sessionId does not match requested session)",
                )
                ev_kind = event.get("kind")
                _require(type(ev_kind) is str, "evidence event missing string kind")
                _require(
                    ev_kind in RECORDING_EVENT_KINDS,
                    f"unknown record kind '{_safe_label(ev_kind)}'",
                )
                _require(type(event.get("data")) is dict, "evidence event missing object data")
                _require(
                    type(envelope.get("epoch")) is str and type(envelope.get("cursor")) is str,
                    "evidence envelope missing string epoch or cursor",
                )
                kind = ev_kind
                label = "source chunk; assembly unknown" if kind in ("text", "thinking") else "source observation; outcome not inferred"
            namespace = "nexus-evidence:v1:"
        # Distinct namespace from live aggregate occurrences; the file identity
        # also prevents a replaced history file from aliasing an older viewport.
        digest = hashlib.sha256(json.dumps([binding, native["fileIdentity"], identity],
                                            sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        row_id = namespace + digest
        when_ms = _record_when_ms(entry, record, event, legacy_delivery_ts)
        events.append({"id": row_id, "occurrenceId": row_id, "messageId": None,
                       "role": "evidence", "when": when_ms, "source": "pact", "tool": None,
                       "text": f"Saved evidence · {kind} · {label}\n" + json.dumps(event, ensure_ascii=False),
                       "evidence": {"binding": binding, "recordingId": page["recordingId"],
                                    "nativeVersion": native, "entry": entry, "kind": kind, "label": label}})
    return {"events": events, "has_before": page["has_before"], "has_after": page["has_after"],
            "cursors": {key: {"row_id": page[key]} if page[key] is not None else None for key in ("before", "after")},
            "head": {"root_id": native["fileIdentity"], "revision": native["revision"]} if native else None,
            "recording_mode": "gateway"}


def _recording_warning(status: dict, binding: dict) -> str | None:
    if status.get("mode") in ("direct", "hook"):
        _object(
            status,
            ("version", "mode", "binding", "state", "error")
            + (("destination",) if status["mode"] == "direct" else ()),
            label="recording status",
        )
        _require(type(status["version"]) is int and status["version"] == 1, "unsupported recording status version")
        _require(status["binding"] == binding, "recording status binding mismatch")
        if status["mode"] == "direct":
            destination = _object(status["destination"], ("identity", "generation"), label="recording status.destination")
            for field_name, value in destination.items():
                _token(value, label=f"status.destination.{field_name}")
        else:
            for field_name, value in _object(
                status["binding"], ("gateway", "agentId", "sessionId"), label="recording status.binding"
            ).items():
                _token(value, label=f"status.binding.{field_name}")
        state, error = status["state"], status["error"]
        _require(type(state) is str, "recording status state must be a string")
        if state in ("configured", "waiting", "active", "stopped"):
            _require(error is None, f"recording status state '{_safe_label(state)}' must not carry error")
            # Service-owned readiness is not native commit proof. An idle hook
            # is not a paused subscriber; committed evidence is in history.
            return None if state != "stopped" else "Gateway recording stopped"
        _require(
            state in ("retryable", "terminal", "unavailable")
            and type(error) is str
            and 1 <= len(error) <= 80
            and all("a" <= char <= "z" or char == "_" for char in error),
            f"invalid recording status state '{_safe_label(state)}' or error code",
        )
        return f"Gateway recording {state}: {error}"
    state, error = status.get("state"), status.get("error")
    return None if state == "recording" and error is None else f"Gateway recording {state or 'unavailable'}" + (f": {error}" if error else "")


async def read_history(binding: dict, bearer: str, *, cursor: str | None, direction: str,
                       limit: int, with_status: bool = True) -> dict:
    try:
        from egregore_nexus import BufferLimitError, Client, GatewayError
    except ImportError as error:
        raise RuntimeError("Gateway recording unavailable: optional egregore_nexus SDK is not installed") from error
    captured_size_error: list[tuple[int, str]] = []
    captured_http_error: list[tuple[int, str | None]] = []

    async def _capture_history_error(response: httpx.Response) -> None:
        status = response.status_code
        if status == 200:
            return
        req_path = str(response.request.url.path).rstrip("/")
        if not req_path.endswith("/history"):
            return
        if status == 413:
            captured_size_error.append((413, "payload_too_large"))
            captured_http_error.append((413, "payload_too_large"))
            return
        chunks = bytearray()
        try:
            async for chunk in response.aiter_bytes():
                if not chunk:
                    continue
                remaining = _MAX_ERROR_PEEK_BYTES - len(chunks)
                chunks.extend(chunk[:remaining])
                if status not in _NON_SIZE_HTTP_STATUSES:
                    code = _extract_size_error_code(status, bytes(chunks))
                    if code is not None:
                        captured_size_error.append((status, code))
                        captured_http_error.append((status, code))
                        return
                if len(chunks) >= _MAX_ERROR_PEEK_BYTES:
                    break
        except Exception:
            pass
        raw_bytes = bytes(chunks)
        if status not in _NON_SIZE_HTTP_STATUSES:
            code = _extract_size_error_code(status, raw_bytes)
            if code is not None:
                captured_size_error.append((status, code))
                captured_http_error.append((status, code))
                return
        captured_http_error.append((status, _extract_gateway_error_code(raw_bytes)))

    node_param = binding.get("node")

    async def _attach_remote_node(request: httpx.Request) -> None:
        if isinstance(node_param, str) and node_param.strip() and "node" not in request.url.params:
            request.url = request.url.copy_add_param("node", node_param.strip())

    async def _attach_trace_id(request: httpx.Request) -> None:
        try:
            from lens.trace_context import current_trace_id

            trace_id = current_trace_id()
            if trace_id and "x-nexus-trace-id" not in request.headers:
                request.headers["X-Nexus-Trace-Id"] = trace_id
        except Exception:
            pass

    request_hooks = [_attach_trace_id]
    if isinstance(node_param, str) and node_param.strip():
        request_hooks.append(_attach_remote_node)
    async with httpx.AsyncClient(
        trust_env=False,
        follow_redirects=False,
        timeout=40.0,
        event_hooks={"request": request_hooks, "response": [_capture_history_error]},
    ) as http:
        async with Client(binding["gateway"], bearer, http_client=http) as client:
            session = client.sessions.bind(binding["agentId"], binding["sessionId"])
            reads = [session.history.page(cursor=cursor, direction=direction, limit=limit)]
            if with_status:
                reads.append(session.recording.status())
            history, *health = await asyncio.gather(*reads, return_exceptions=True)
    # Recording health is independent of the ability to read committed data.
    if isinstance(history, BaseException):
        if isinstance(history, RecordingReadAuthError) or (
            isinstance(history, GatewayError) and history.status_code == 401
        ):
            raise RecordingReadAuthError("Gateway saved history authentication unavailable: HTTP 401") from history
        if isinstance(history, RecordingPageTooLargeError):
            raise history
        if captured_size_error:
            status_code, code = captured_size_error[-1]
            raise RecordingPageTooLargeError(
                f"Gateway saved history page too large (HTTP {status_code}: {code})",
                status_code=status_code,
                code=code,
            ) from history
        if isinstance(history, BufferLimitError) or (
            type(history).__name__ == "ProtocolError"
            and "exceeds byte limit" in str(history).lower()
        ):
            raise RecordingPageTooLargeError(
                "Gateway saved history page exceeded SDK buffer limit",
                code="buffer_limit_exceeded",
            ) from history
        if isinstance(history, GatewayError) and history.status_code == 413:
            raise RecordingPageTooLargeError(
                "Gateway saved history page too large (HTTP 413)",
                status_code=413,
                code="payload_too_large",
            ) from history
        # Stubbed SDK errors may attach a typed size code directly without HTTP hooks.
        direct_code = getattr(history, "code", None)
        if isinstance(direct_code, str) and direct_code.strip().lower() in _PAGE_SIZE_ERROR_CODES:
            raise RecordingPageTooLargeError(
                f"Gateway saved history page too large ({direct_code.strip().lower()})",
                status_code=getattr(history, "status_code", None),
                code=direct_code.strip().lower(),
            ) from history
        raise RuntimeError(_format_gateway_history_error(history, captured_http_error)) from history
    wire_binding = {
        "gateway": binding["gateway"],
        "agentId": binding["agentId"],
        "sessionId": binding["sessionId"],
    }
    result = project_history(history, wire_binding)
    if not health:
        return result
    status = health[0]
    if isinstance(status, BaseException):
        warning = "Gateway recording status unavailable: " + type(status).__name__
        status = None
    else:
        try:
            warning = _recording_warning(status, wire_binding)
        except ValueError:
            warning, status = "Gateway recording status invalid", None
    return {**result, "recording_warning": warning, "recording_status": status}


def extract_saved_user_input(event_row: dict) -> tuple[str | None, str] | None:
    """Return ``(clientMessageId, text)`` from a validated saved ``user_input`` row."""
    evidence = event_row.get("evidence")
    if not isinstance(evidence, dict):
        return None
    entry = evidence.get("entry")
    binding = evidence.get("binding")
    if not isinstance(entry, dict) or not isinstance(binding, dict):
        return None
    record = entry.get("record")
    if not isinstance(record, dict):
        return None
    schema = record.get("schema")
    payload = record.get("payload")
    if not isinstance(payload, dict):
        return None
    if schema == "nexus.recording.hook.v1":
        event = payload.get("event") if "event" in payload else entry.get("hook")
        doc = event.get("document") if isinstance(event, dict) else None
        if isinstance(doc, dict) and doc.get("kind") == "user_input":
            data = doc.get("data")
            if isinstance(data, dict) and isinstance(data.get("text"), str):
                cid = data.get("clientMessageId")
                return (cid if isinstance(cid, str) and cid else None, data["text"])
        return None
    if schema == "nexus.recording.evidence.v1":
        if payload.get("type") == "occurrence":
            envelope = payload.get("envelope")
            ev = envelope.get("event") if isinstance(envelope, dict) else None
            if (
                isinstance(ev, dict)
                and ev.get("type") == "agent.update"
                and ev.get("sessionId") == binding.get("sessionId")
                and ev.get("kind") == "user_input"
            ):
                data = ev.get("data")
                if isinstance(data, dict) and isinstance(data.get("text"), str):
                    cid = data.get("clientMessageId")
                    return (cid if isinstance(cid, str) and cid else None, data["text"])
        return None
    if schema == "nexus.recording.processing.v1":
        handoff = payload.get("handoff") if "handoff" in payload else entry.get("processing")
        if (
            isinstance(handoff, dict)
            and handoff.get("event") == "agent.output"
            and isinstance(handoff.get("binding"), dict)
            and handoff["binding"].get("sessionId") == binding.get("sessionId")
        ):
            prepared = handoff.get("prepared")
            resolution = prepared.get("resolution") if isinstance(prepared, dict) else None
            doc = (
                resolution.get("document")
                if isinstance(resolution, dict) and resolution.get("action") == "continue"
                else None
            )
            if isinstance(doc, dict) and doc.get("kind") == "user_input":
                data = doc.get("data")
                if isinstance(data, dict) and isinstance(data.get("text"), str):
                    cid = data.get("clientMessageId")
                    return (cid if isinstance(cid, str) and cid else None, data["text"])
    return None


async def find_delivered_user_inputs(
    binding: dict,
    bearer: str,
    targets: list[dict],
    *,
    is_current,
    max_pages: int = 50,
    page_limit: int = 200,
) -> tuple[list[dict], bool]:
    """Walk committed Gateway history backward to match exact delivered ``user_input`` rows.

    Returns ``(matched_targets, complete)`` where ``complete`` is True when either all
    targets were matched or the walk reached the start of the session's saved history.
    """
    if not targets:
        return [], True
    try:
        from egregore_nexus import Client, GatewayError
    except ImportError as error:
        raise RuntimeError(
            "Gateway recording unavailable: optional egregore_nexus SDK is not installed"
        ) from error

    remaining: dict[tuple[str, str], list[dict]] = {}
    for target in targets:
        key = (target["clientMessageId"], target["text"])
        remaining.setdefault(key, []).append(target)

    matched: list[dict] = []
    reached_start = False
    cursor: str | None = None
    seen_cursors: set[str] = set()

    node_param = binding.get("node")

    async def _attach_remote_node(request: httpx.Request) -> None:
        if isinstance(node_param, str) and node_param.strip() and "node" not in request.url.params:
            request.url = request.url.copy_add_param("node", node_param.strip())

    event_hooks = {"request": [_attach_remote_node]} if isinstance(node_param, str) and node_param.strip() else None
    async with httpx.AsyncClient(
        trust_env=False, follow_redirects=False, timeout=40.0, event_hooks=event_hooks
    ) as http:
        async with Client(binding["gateway"], bearer, http_client=http) as client:
            session = client.sessions.bind(binding["agentId"], binding["sessionId"])
            for _ in range(max_pages):
                if not remaining:
                    break
                if not await is_current():
                    raise RuntimeError("Gateway history scope changed; discard stale read")
                try:
                    raw_page = await session.history.page(
                        cursor=cursor, direction="before", limit=page_limit
                    )
                except GatewayError as error:
                    if error.status_code == 401:
                        raise RecordingReadAuthError(
                            "Gateway saved history authentication unavailable: HTTP 401"
                        ) from error
                    raise RuntimeError(_format_gateway_history_error(error)) from error
                except Exception as error:
                    raise RuntimeError(
                        "Gateway saved history unavailable: " + type(error).__name__
                    ) from error
                if not await is_current():
                    raise RuntimeError("Gateway history scope changed; discard stale read")
                projected = project_history(raw_page, binding)
                for row in projected["events"]:
                    if not remaining:
                        break
                    extracted = extract_saved_user_input(row)
                    if extracted is None or not extracted[0]:
                        continue
                    found = remaining.pop(extracted, None)
                    if found:
                        matched.extend(found)
                if not remaining:
                    break
                before = projected["cursors"]["before"]
                next_cursor = before["row_id"] if isinstance(before, dict) else None
                if not projected["has_before"] or not next_cursor or next_cursor in seen_cursors:
                    reached_start = True
                    break
                seen_cursors.add(next_cursor)
                cursor = next_cursor

    return matched, (not remaining or reached_start)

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


def _require(condition: bool) -> None:
    if not condition:
        raise ValueError("Gateway recording evidence is invalid or has a different binding")


def _object(value, required: tuple[str, ...], optional: tuple[str, ...] = ()) -> dict:
    _require(type(value) is dict and set(required) <= value.keys()
             and value.keys() <= set(required + optional))
    return value


def _token(value) -> None:
    _require(type(value) is str and bool(value.strip()) and len(value.encode("utf-8")) <= 4096
             and not any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in value))


def _digest(value) -> None:
    _require(type(value) is str and len(value) == 64 and all(char in "0123456789abcdef" for char in value))


def _json_value(value, depth: int = 0) -> None:
    # A handoff adds one level to the prepared document's 65-level JSON bound.
    _require(depth <= 66)
    if value is None or type(value) is bool:
        return
    if type(value) is str:
        value.encode("utf-8")  # Reject unpaired surrogates, never normalize source text.
    elif type(value) in (int, float):
        _require(abs(value) <= 2**53 - 1 and (type(value) is int or math.isfinite(value)
                 and not (value == 0 and math.copysign(1, value) < 0)))
    elif type(value) is list:
        for child in value:
            _json_value(child, depth + 1)
    elif type(value) is dict:
        for key, child in value.items():
            _require(type(key) is str)
            _json_value(key, depth)
            _json_value(child, depth + 1)
    else:
        _require(False)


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
    document = _object(value, ("kind", "data"), ("purpose",))
    kind, data = document["kind"], document["data"]
    _require(type(data) is dict and type(kind) is str)
    spec = _KIND_SPECS.get(kind)
    _require(spec is not None)
    if event == "agent.input":
        _require(bool(spec["allowedInInput"]) and document.get("purpose") in ("prompt", "bus_delivery", "initial_prompt"))
    else:
        _require(event == "agent.output" and "purpose" not in document)
    shape = spec["shape"]
    if shape == "text":
        _require(type(data.get("text")) is str)
    elif shape == "tool_call":
        # Provider strings are source content, not Nexus authority tokens.
        _require(type(data.get("id")) is str)
        _require("tool" not in data or type(data["tool"]) is str)
    elif shape == "plan":
        _require("text" in data or "entries" in data)
        _require("text" not in data or type(data["text"]) is str)
        _require("entries" not in data or type(data["entries"]) is list)
    elif shape == "commands":
        _require(type(data.get("commands")) is list)
    elif shape == "compaction":
        _require(type(data.get("operationId")) is str and bool(data["operationId"])
                 and data.get("phase") in ("started", "ended", "cleared"))
    else:
        _require(shape == "readonly_freeform")
    return document


def _handoff(value, page_binding: dict) -> dict:
    handoff = _object(value, ("protocol", "handoffId", "invocationId", "generation", "event", "binding",
                              "preparedDigest", "prepared", "core", "destination"))
    _json_value(handoff)
    _require(handoff["protocol"] == "nexus.processing.handoff/v1")
    for field in ("handoffId", "invocationId", "generation"):
        _token(handoff[field])
    lane = _object(handoff["binding"], ("agentId", "runtimeId", "sessionId"))
    for identity in lane.values():
        _token(identity)
    _require(lane["agentId"] == page_binding["agentId"] and lane["sessionId"] == page_binding["sessionId"])
    _digest(handoff["preparedDigest"])
    prepared = _object(handoff["prepared"], ("protocol", "invocationId", "generation", "event", "binding",
                       "originalDocument", "resolution", "handlerApplied", "preparedDigest"))
    _require(prepared["protocol"] == "nexus.processing/v1" and type(prepared["handlerApplied"]) is bool)
    for field in ("invocationId", "generation", "event", "binding", "preparedDigest"):
        _require(_same_json(prepared[field], handoff[field]))
    original = _document(prepared["originalDocument"], handoff["event"])
    resolution = _object(prepared["resolution"], ("action", "document"), ("rejectionReason",))
    resolved = _document(resolution["document"], handoff["event"])
    _require(original["kind"] == resolved["kind"] and original.get("purpose") == resolved.get("purpose"))
    if resolution["action"] == "reject_input":
        _require(handoff["event"] == "agent.input" and prepared["handlerApplied"])
        _token(resolution.get("rejectionReason"))
        _require(len(resolution["rejectionReason"].encode("utf-8")) <= 256 and _same_json(original, resolved))
        disposition = "rejected"
    else:
        _require(resolution["action"] == "continue" and "rejectionReason" not in resolution)
        disposition = "stored" if handoff["event"] == "agent.output" else "native_accepted"
        if not prepared["handlerApplied"]:
            _require(_same_json(original, resolved))
        else:
            editable = _EDITABLE_FIELDS.get(original["kind"], ())
            before, after = original["data"], resolved["data"]
            _require(all((key in before) == (key in after) for key in editable))
            _require(_same_json({k: v for k, v in before.items() if k not in editable},
                                {k: v for k, v in after.items() if k not in editable}))
    core = _object(handoff["core"], ("kind", "receipt"))
    _require(core["kind"] == disposition and type(core["receipt"]) is dict and bool(core["receipt"]))
    destination = _object(handoff["destination"], ("identity", "generation"))
    for identity in destination.values():
        _token(identity)
    # Gateway verifies native chunks and the JS-canonical prepared digest. Lens
    # checks the read contract, never re-encodes that digest or opens native data.
    return handoff


def _processing_entry(entry: dict, payload: dict, binding: dict) -> dict:
    _object(payload, ("version", "binding", "handoff") if "handoff" in payload else
            ("version", "binding", "encoding", "byteLength", "sha256", "chunkIds"))
    _object(payload["binding"], ("gateway", "agentId", "sessionId"))
    for identity in payload["binding"].values():
        _token(identity)
    if "handoff" in payload:
        handoff = _handoff(payload["handoff"], binding)
        if "processing" in entry:
            _require(_same_json(_handoff(entry["processing"], binding), handoff))
    else:
        _require(payload["encoding"] == "json-text" and type(payload["byteLength"]) is int
                 and 0 < payload["byteLength"] < 2**53)
        _digest(payload["sha256"])
        chunks = payload["chunkIds"]
        _require(type(chunks) is list and bool(chunks))
        for identity in chunks:
            _token(identity)
        _require(len(set(chunks)) == len(chunks))
        handoff = _handoff(entry.get("processing"), binding)
    return handoff


def _hook_event(value, page_binding: dict) -> dict:
    event = _object(value, ("protocol", "invocationId", "binding", "document"))
    # The live hook event has a 64-level bound, not the larger handoff envelope.
    _json_value(event, depth=2)
    _require(event["protocol"] == "nexus.agent-hook/v1")
    _token(event["invocationId"])
    lane = _object(event["binding"], ("agentId", "runtimeId", "sessionId"))
    for identity in lane.values():
        _token(identity)
    _require(lane["agentId"] == page_binding["agentId"] and lane["sessionId"] == page_binding["sessionId"])
    _document(event["document"], "agent.output", hook_observation=True)
    return event


def _hook_entry(entry: dict, payload: dict, binding: dict) -> dict:
    common = ("version", "binding", "generation")
    _object(payload, common + (("event",) if "event" in payload else
                              ("encoding", "byteLength", "sha256", "chunkIds")))
    _object(payload["binding"], ("gateway", "agentId", "sessionId"))
    for identity in payload["binding"].values():
        _token(identity)
    _token(payload["generation"])
    if "event" in payload:
        event = _hook_event(payload["event"], binding)
        if "hook" in entry:
            _require(_same_json(_hook_event(entry["hook"], binding), event))
    else:
        _require(payload["encoding"] == "json-text" and type(payload["byteLength"]) is int
                 and 0 < payload["byteLength"] <= 8 * 1024 * 1024)
        _digest(payload["sha256"])
        chunks = payload["chunkIds"]
        _require(type(chunks) is list and 0 < len(chunks) <= 64)
        for identity in chunks:
            _token(identity)
        _require(len(set(chunks)) == len(chunks))
        event = _hook_event(entry.get("hook"), binding)
    # Gateway owns native fragment/digest verification. This is an observation
    # made before the volatile append, never a manufactured Core stored receipt.
    return event


def project_history(page: dict, binding: dict) -> dict:
    _require(type(page) is dict and type(page.get("version")) is int
             and page["version"] == 1 and page.get("binding") == binding)
    records, native = page.get("records"), page.get("nativeVersion")
    _require(type(records) is list and len(records) <= 200)
    _require(type(page.get("recordingId")) is str)
    _require(native is None and not records or type(native) is dict
             and type(native.get("fileIdentity")) is str and native.get("branchId") == "main"
             and type(native.get("revision")) is int and 0 <= native["revision"] < 2**53)
    for key in ("before", "after"):
        _require(page.get(key) is None or type(page[key]) is str and 0 < len(page[key]) <= 4096)
    for key in ("has_before", "has_after"):
        _require(type(page.get(key)) is bool)
    events, identities, previous = [], set(), None
    for entry in records:
        _require(type(entry) is dict and entry.get("branch_id") == "main")
        revision, ordinal = entry.get("revision"), entry.get("ordinal")
        _require(type(revision) is int and 0 < revision <= native["revision"]
                 and type(ordinal) is int and 0 <= ordinal < 16384)
        order = (revision, ordinal)
        _require(previous is None or previous < order)
        previous = order
        record = entry.get("record")
        _require(type(record) is dict and record.get("schema") in (
                     "nexus.recording.evidence.v1", "nexus.recording.processing.v1", "nexus.recording.hook.v1")
                 and record.get("kind") == record["schema"])
        identity, payload = record.get("record_id"), record.get("payload")
        _require(type(identity) is str and bool(identity) and identity not in identities)
        identities.add(identity)
        _require(type(payload) is dict and payload.get("binding") == binding
                 and type(payload.get("version")) is int and payload["version"] == 1)
        if record["schema"] == "nexus.recording.hook.v1":
            event = _hook_entry(entry, payload, binding)
            kind = event["document"]["kind"]
            label, namespace = "agent hook observation; Core storage and outcome not inferred", "nexus-hook:v1:"
        elif record["schema"] == "nexus.recording.processing.v1":
            event = _processing_entry(entry, payload, binding)
            kind = event["prepared"]["originalDocument"]["kind"]
            label, namespace = "processing observation; outcome not inferred", "nexus-processing:v1:"
        else:
            _require(type(payload.get("ordinal")) is int and payload["ordinal"] == revision)
            envelope = payload.get("envelope")
            _require(type(envelope) is dict and type(envelope.get("event")) is dict)
            event = envelope["event"]
            if payload.get("type") == "gap":
                _require(event.get("type") == "resync")
                kind, label = "gap", "source gap; history incomplete"
            else:
                _require(payload.get("type") == "occurrence" and type(payload.get("source")) is dict
                         and event.get("type") == "agent.update" and event.get("sessionId") == binding["sessionId"]
                         and type(event.get("kind")) is str and event.get("kind") in RECORDING_EVENT_KINDS
                         and type(event.get("data")) is dict
                         and type(envelope.get("epoch")) is str and type(envelope.get("cursor")) is str)
                kind = event["kind"]
                label = "source chunk; assembly unknown" if kind in ("text", "thinking") else "source observation; outcome not inferred"
            namespace = "nexus-evidence:v1:"
        # Distinct namespace from live aggregate occurrences; the file identity
        # also prevents a replaced history file from aliasing an older viewport.
        digest = hashlib.sha256(json.dumps([binding, native["fileIdentity"], identity],
                                            sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        row_id = namespace + digest
        events.append({"id": row_id, "occurrenceId": row_id, "messageId": None,
                       "role": "evidence", "when": 0, "tool": None,
                       "text": f"Saved evidence · {kind} · {label}\n" + json.dumps(event, ensure_ascii=False),
                       "evidence": {"binding": binding, "recordingId": page["recordingId"],
                                    "nativeVersion": native, "entry": entry, "kind": kind, "label": label}})
    return {"events": events, "has_before": page["has_before"], "has_after": page["has_after"],
            "cursors": {key: {"row_id": page[key]} if page[key] is not None else None for key in ("before", "after")},
            "head": {"root_id": native["fileIdentity"], "revision": native["revision"]} if native else None,
            "recording_mode": "gateway"}


def _recording_warning(status: dict, binding: dict) -> str | None:
    if status.get("mode") in ("direct", "hook"):
        _object(status, ("version", "mode", "binding", "state", "error")
                + (("destination",) if status["mode"] == "direct" else ()))
        _require(type(status["version"]) is int and status["version"] == 1 and status["binding"] == binding)
        if status["mode"] == "direct":
            destination = _object(status["destination"], ("identity", "generation"))
            for value in destination.values():
                _token(value)
        else:
            for value in _object(status["binding"], ("gateway", "agentId", "sessionId")).values():
                _token(value)
        state, error = status["state"], status["error"]
        _require(type(state) is str)
        if state in ("configured", "waiting", "active", "stopped"):
            _require(error is None)
            # Service-owned readiness is not native commit proof. An idle hook
            # is not a paused subscriber; committed evidence is in history.
            return None if state != "stopped" else "Gateway recording stopped"
        _require(state in ("retryable", "terminal", "unavailable") and type(error) is str
                 and 1 <= len(error) <= 80 and all("a" <= char <= "z" or char == "_" for char in error))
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

    request_hooks = [_attach_remote_node] if isinstance(node_param, str) and node_param.strip() else []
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

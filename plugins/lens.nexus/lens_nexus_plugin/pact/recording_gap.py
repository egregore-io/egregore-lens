"""Bounded, immutable evidence of an explicitly unknown recording interval."""
from __future__ import annotations

import base64
from copy import deepcopy
import hashlib
import json
import re

_HEX = re.compile(r"[0-9a-f]{64}\Z")
_RECEIPT_KEYS = {"source", "batch_id", "transaction_id", "version", "checkpoint",
                 "request_digest", "row_ids_sha256", "row_count"}


def _require(condition, detail):
    if not condition:
        raise ValueError(f"invalid recording gap: {detail}")


def _string(value, limit=4096):
    return isinstance(value, str) and bool(value.strip()) and len(value.encode("utf-8")) <= limit


def cursor_identity(value):
    _require(_string(value), "cursor")
    try:
        raw = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
        cursor = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise ValueError("invalid recording gap: cursor") from error
    _require(isinstance(cursor, dict) and type(cursor.get("v")) is int and cursor["v"] == 1
             and _string(cursor.get("daemonBootId"), 256)
             and type(cursor.get("id")) is int and 0 <= cursor["id"] <= 2**53 - 1, "cursor identity")
    return cursor["daemonBootId"], cursor["id"]


def _validate_identity(value):
    _require(isinstance(value, dict) and set(value) == _RECEIPT_KEYS, "receipt fields")
    for key in ("source", "batch_id", "transaction_id"):
        _require(_string(value[key]), f"receipt {key}")
    for key in ("request_digest", "row_ids_sha256"):
        _require(isinstance(value[key], str) and _HEX.fullmatch(value[key]), key)
    _require(type(value["row_count"]) is int and 1 <= value["row_count"] <= 500, "row count")
    version = value["version"]
    _require(isinstance(version, dict) and set(version) == {
        "file_identity", "branch_id", "generation", "revision"}, "version fields")
    _require(isinstance(version["file_identity"], str) and _HEX.fullmatch(version["file_identity"])
             and version["branch_id"] == "main", "file/branch identity")
    for key in ("generation", "revision"):
        _require(type(version[key]) is int and 0 <= version[key] <= 2**64 - 1, key)
    cursor_identity(value["checkpoint"])
    return value


def receipt_identity(receipt):
    """Preserve every public receipt identity field with bounded ordered-ID proof."""
    _require(isinstance(receipt, dict), "native receipt")
    ids = receipt.get("row_ids")
    _require(isinstance(ids, list) and 1 <= len(ids) <= 500
             and all(_string(item) for item in ids) and len(set(ids)) == len(ids), "native row ids")
    value = {key: deepcopy(receipt.get(key)) for key in _RECEIPT_KEYS - {"row_ids_sha256", "row_count"}}
    value["row_count"] = len(ids)
    value["row_ids_sha256"] = hashlib.sha256(json.dumps(ids, separators=(",", ":"),
                                                      ensure_ascii=True).encode()).hexdigest()
    return _validate_identity(value)


def validate_recording_gap(value):
    """Return a detached validated marker; malformed facts are never truncated."""
    _require(isinstance(value, dict) and set(value) == {
        "schema", "reason", "previous_boot", "new_boot", "previous_receipt", "first_observed_cursor"}, "fields")
    _require(value["schema"] == "lens.recording.gap.v1" and value["reason"] == "boot_mismatch", "schema/reason")
    _require(_string(value["previous_boot"], 256) and _string(value["new_boot"], 256)
             and value["previous_boot"] != value["new_boot"], "boots")
    predecessor = _validate_identity(value["previous_receipt"])
    _require(cursor_identity(predecessor["checkpoint"])[0] == value["previous_boot"], "predecessor boot")
    _require(cursor_identity(value["first_observed_cursor"])[0] == value["new_boot"], "first observed boot")
    _require(len(json.dumps(value, ensure_ascii=True).encode()) <= 16384, "size")
    return deepcopy(value)


def batch_recording_gap(messages, checkpoint):
    """Only the first real native message may carry one transition fact."""
    marker = None
    for index, message in enumerate(messages):
        aux = message.get("aux", {})
        if "recording_gap" not in aux:
            continue
        _require(index == 0 and marker is None, "marker placement")
        marker = validate_recording_gap(aux["recording_gap"])
    if marker is not None:
        boot, sequence = cursor_identity(checkpoint)
        anchor_boot, anchor = cursor_identity(marker["first_observed_cursor"])
        _require(boot == anchor_boot and sequence >= anchor, "terminal cursor")
    return marker

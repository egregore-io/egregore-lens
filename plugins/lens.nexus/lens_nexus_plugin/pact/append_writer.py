"""Fail-closed, whole-batch adapter for the native bounded append capability.

Only native exact resubmission proves the request digest. A failed request stays
frozen until it settles; neither an updated predecessor nor a row subset is a
valid retry. Indexed receipt reads never acquire a writer or create a file.
"""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import re
from typing import Any

from .recording_gap import batch_recording_gap, receipt_identity

_CAPABILITY = "pact.append.v1"
_RECEIPT_KIND = "pactree.append.receipt.v1"
_PAGE_SIZE = 80
_MAX_ATTEMPTS = 3
_HEX = re.compile(r"[0-9a-f]{64}\Z")


class RecordingUnavailable(RuntimeError):
    """The durable append proof cannot safely be established."""


def _engine(engine=None):
    if engine is None:
        import pactree
        engine = pactree
    return engine


def _require(condition, reason):
    if not condition:
        raise RecordingUnavailable(reason)


def _version(value):
    _require(isinstance(value, dict), "invalid native version")
    _require(isinstance(value.get("file_identity"), str)
             and _HEX.fullmatch(value["file_identity"]), "invalid native file identity")
    _require(value.get("branch_id") == "main", "native branch identity changed")
    for key in ("generation", "revision"):
        _require(type(value.get(key)) is int and value[key] >= 0,
                 f"invalid native version {key}")
    return value


def _receipt(value, identity, source):
    _require(isinstance(value, dict), "invalid native receipt")
    version = _version(value.get("version"))
    _require(version["file_identity"] == identity, "receipt file identity changed")
    _require(value.get("source") == source, "receipt source mismatch")
    for key in ("batch_id", "transaction_id"):
        _require(isinstance(value.get(key), str) and value[key], f"invalid receipt {key}")
    _require(isinstance(value.get("request_digest"), str)
             and _HEX.fullmatch(value["request_digest"]), "invalid native request digest")
    _require("checkpoint" in value and (value["checkpoint"] is None
             or isinstance(value["checkpoint"], str)), "invalid receipt checkpoint")
    ids = value.get("row_ids")
    _require(isinstance(ids, list) and bool(ids)
             and all(isinstance(row, str) and row for row in ids)
             and len(set(ids)) == len(ids), "invalid receipt ordered row ids")
    return deepcopy(value)


def _scan_receipt(path, engine, source, batch_id=None):
    """Return (public receipt, original predecessor), or None after exhaustion."""
    handle = engine.open_handle(str(path), branch_id="main")
    try:
        info = handle.info()
        _require(isinstance(info, dict) and info.get("branch_id") == "main",
                 "invalid read-handle branch identity")
        identity = info.get("source_file_identity")
        _require(isinstance(identity, str) and _HEX.fullmatch(identity),
                 "invalid read-handle file identity")
        revision = info.get("revision")
        _require(type(revision) is int and revision >= 0, "invalid read snapshot revision")
        cursor = None
        while True:
            page = handle.extensions(kind=_RECEIPT_KIND, cursor=cursor,
                                     direction="before", limit=_PAGE_SIZE,
                                     at_revision=revision)
            _require(isinstance(page, dict)
                     and page.get("schema") == "pact.extension.page.v1"
                     and page.get("branch_id") == "main", "invalid native receipt page")
            rows = page.get("rows")
            _require(isinstance(rows, list) and len(rows) <= _PAGE_SIZE,
                     "invalid native receipt page rows")
            # Native before-pages are oldest-to-newest within each page.
            for row in reversed(rows):
                _require(isinstance(row, dict), "invalid native receipt fact")
                record = row.get("record")
                _require(isinstance(record, dict)
                         and record.get("kind") == _RECEIPT_KIND,
                         "invalid native receipt record")
                payload = record.get("payload")
                _require(isinstance(payload, dict)
                         and payload.get("schema") == _RECEIPT_KIND,
                         "invalid native receipt payload")
                _require(isinstance(payload.get("source"), str), "invalid receipt source")
                if payload["source"] != source:
                    continue
                if batch_id is not None and payload.get("batch_id") != batch_id:
                    continue
                version = {key: payload.get(key) for key in
                           ("file_identity", "generation", "branch_id", "revision")}
                receipt = {key: payload.get(key) for key in
                           ("transaction_id", "source", "batch_id", "request_digest",
                            "checkpoint", "row_ids")}
                receipt["version"] = version
                _require(row.get("branch_id") == "main"
                         and row.get("revision") == version["revision"]
                         and row.get("transaction_id") == receipt["transaction_id"]
                         and type(version["revision"]) is int
                         and version["revision"] <= revision,
                         "receipt fact does not match pinned snapshot")
                _require("previous_checkpoint" in payload
                         and (payload["previous_checkpoint"] is None
                              or isinstance(payload["previous_checkpoint"], str)),
                         "receipt has no original predecessor")
                _require("checkpoint" in payload, "receipt has no checkpoint")
                return _receipt(receipt, identity, source), payload["previous_checkpoint"]
            _require(type(page.get("has_before")) is bool, "unproven receipt exhaustion")
            if not page["has_before"]:
                return None
            next_cursor = page.get("before_cursor")
            _require(rows and isinstance(next_cursor, dict) and next_cursor != cursor,
                     "native receipt pagination made no progress")
            if cursor is not None:
                old_position = (cursor.get("revision"), cursor.get("ordinal"))
                new_position = (next_cursor.get("revision"), next_cursor.get("ordinal"))
                _require(all(type(item) is int for item in old_position + new_position)
                         and new_position < old_position, "native receipt cursor did not move backward")
            cursor = next_cursor
    finally:
        close = getattr(handle, "close", None)
        if callable(close):
            close()


def native_cursor(path, *, engine=None, source="lens"):
    """Read the latest full source receipt; committed-null is not absence.

    Missing files return None. Existing-file corruption, missing read capability,
    or incomplete pagination raises; none of these authorize a sidecar fallback.
    """
    path = Path(path)
    try:
        path.stat()
    except FileNotFoundError:
        return None
    result = _scan_receipt(path, _engine(engine), source)
    return None if result is None else result[0]


class AppendWriter:
    def __init__(self, path, engine=None, *, source="lens"):
        _require(isinstance(source, str) and bool(source), "invalid recorder source")
        self.path = Path(path)
        self.source = source
        self._engine = engine
        self._writer = None
        self._identity = None
        self._pending = None
        self._predecessor_receipt = None
        self._prepared = False

    def _open(self):
        if self._writer is not None:
            return self._writer
        engine = _engine(self._engine)
        _require(getattr(engine, "PACT_APPEND_CAPABILITY", None) == _CAPABILITY
                 and callable(getattr(engine, "open_append_writer", None)),
                 "recording unavailable: native pact.append.v1 capability required")
        writer = engine.open_append_writer(str(self.path), branch_id="main", derived_depth=True)
        try:
            _require(getattr(writer, "capability", None) == _CAPABILITY
                     and all(callable(getattr(writer, key, None)) for key in
                             ("latest_receipt", "lookup", "version", "append_batch", "close")),
                     "recording unavailable: native latest_receipt capability required")
            version = _version(writer.version())
            if self._identity is not None:
                _require(version["file_identity"] == self._identity,
                         "native file identity changed on reopen")
            self._identity = version["file_identity"]
            self._engine = engine
            self._writer = writer
            return writer
        except BaseException:
            writer.close()
            raise

    def latest_receipt(self):
        writer = self._open()
        value = writer.latest_receipt(self.source)
        return None if value is None else _receipt(value, self._identity, self.source)

    def checkpoint(self):
        value = self.latest_receipt()
        return None if value is None else value["checkpoint"]

    def close(self):
        writer, self._writer = self._writer, None
        if writer is not None:
            writer.close()

    def _lookup(self, batch_id):
        value = self._open().lookup(self.source, batch_id)
        if value is None:
            return None
        receipt = _receipt(value, self._identity, self.source)
        _require(receipt["batch_id"] == batch_id, "lookup receipt batch mismatch")
        return receipt

    def _validate_batch_receipt(self, receipt):
        receipt = _receipt(receipt, self._identity, self.source)
        batch = self._pending
        _require(receipt["batch_id"] == batch["batch_id"], "receipt batch mismatch")
        _require(receipt["checkpoint"] == batch["checkpoint"], "receipt checkpoint mismatch")
        _require(receipt["row_ids"] == [row["row_id"] for row in batch["messages"]],
                 "receipt ordered row ids mismatch")
        return receipt

    def append(self, batch_id, messages, checkpoint):
        supplied = {"batch_id": batch_id, "messages": deepcopy(messages), "checkpoint": checkpoint}
        if self._pending is not None:
            frozen = {key: self._pending[key] for key in supplied}
            _require(json.dumps(supplied, sort_keys=True) == json.dumps(frozen, sort_keys=True),
                     "unresolved pending predecessor must settle unchanged before another batch")
        else:
            self._pending = {**supplied, "source": self.source}
        if not self._prepared:
            writer = self._open()
            if "expected" not in self._pending:
                predecessor = self.latest_receipt()
                self._predecessor_receipt = deepcopy(predecessor)
                self._pending.update({"expected": deepcopy(writer.version()),
                    "previous_checkpoint": None if predecessor is None else predecessor["checkpoint"]})
            existing = self._lookup(batch_id)
            marker = batch_recording_gap(self._pending["messages"], checkpoint)
            if existing is not None:
                # Public lookup omits previous_checkpoint. The indexed fact is
                # authoritative; using the latest checkpoint would change digest.
                fact = _scan_receipt(self.path, self._engine, self.source, batch_id)
                _require(fact is not None and fact[0] == existing,
                         "original native receipt predecessor unavailable")
                self._pending["previous_checkpoint"] = fact[1]
            elif marker is not None:
                _require(self._predecessor_receipt is not None
                         and receipt_identity(self._predecessor_receipt) == marker["previous_receipt"],
                         "recording gap predecessor receipt changed")
                _require(marker["previous_receipt"]["source"] == self.source,
                         "recording gap predecessor source mismatch")
            self._prepared = True

        for attempt in range(_MAX_ATTEMPTS):
            try:
                outcome = self._open().append_batch(deepcopy(self._pending))
            except Exception as error:
                category = getattr(error, "category", None)
                if category not in {"conflict", "outcome_unknown"} or attempt + 1 >= _MAX_ATTEMPTS:
                    raise
                self.close()
                writer = self._open()  # Identity and branch must survive reopen.
                existing = self._lookup(batch_id)
                if existing is not None:
                    self._validate_batch_receipt(existing)
                else:
                    _require(self.latest_receipt() == self._predecessor_receipt,
                             "native predecessor receipt changed; pending batch cannot be rebased")
                self._pending["expected"] = deepcopy(writer.version())
                continue
            _require(isinstance(outcome, dict)
                     and outcome.get("status") in {"committed", "already_committed"},
                     "invalid native append status")
            receipt = self._validate_batch_receipt(outcome.get("receipt"))
            # Native exact resubmission supplies digest proof, and lookup verifies
            # the returned proof is the durable fact rather than a response cache.
            _require(self._lookup(batch_id) == receipt, "native durable receipt mismatch")
            self._pending = None
            self._predecessor_receipt = None
            self._prepared = False
            return receipt
        raise RecordingUnavailable("native append retry budget exhausted")

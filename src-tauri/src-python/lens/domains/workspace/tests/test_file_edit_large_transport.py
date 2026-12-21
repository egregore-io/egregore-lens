"""a large file edited in Files must save whole, never as the bridge's preview.

Reviewer's audit: a 676,908-byte linked-workspace file opened for Edit arrived in the
renderer as 500,000 characters plus the Electron bridge's truncation note, while
the grant held the hash of the full file. The save then replaced the file with
that 500,103-byte buffer and lost the tail.

Every message here crosses the real Electron bridge encoder (``_invoke_response``
then ``write_line``, decoded as the renderer would), against real files on disk.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
from pathlib import Path

import pytest

from lens import electron_bridge
from lens.domains.workspace import file_edit
from lens.domains.workspace.files import _WORKSPACE_FILE_PREVIEW_MAX_BYTES
from lens.domains.workspace.service import WorkspaceService
from lens.json_safety import count_transport_truncation_markers, transport_truncation_marker

VISIT = "visit-t517"
END_MARKER = "// END-OF-FILE-MARKER-T517\n"


def _large_source() -> bytes:
    """Reviewer's fixture shape: 16,000 lines of about 42 ASCII characters and an end marker."""
    lines = [f"export const value{index:05d} = {index * 7:08d}; // filler\n" for index in range(16000)]
    data = ("".join(lines) + END_MARKER).encode("utf-8")
    assert electron_bridge.MAX_BRIDGE_STRING_CHARS < len(data) <= file_edit.MAX_EDIT_BYTES
    return data


def _through_bridge(command: str, args: dict) -> dict:
    """One invoke as Electron sees it: dispatched, encoded on one line, decoded."""
    response = asyncio.run(
        electron_bridge._invoke_response({"type": "invoke", "id": 7, "command": command, "args": args}, object())
    )
    output = io.StringIO()
    stdout = electron_bridge.sys.stdout
    electron_bridge.sys.stdout = output
    try:
        electron_bridge.write_line(response)
    finally:
        electron_bridge.sys.stdout = stdout
    lines = output.getvalue().splitlines()
    assert len(lines) == 1
    assert "__lens_transport__" not in lines[0]
    return json.loads(lines[0])


def _read(path: Path) -> dict:
    return _through_bridge("workspace.read_workspace_file", {"path": str(path), "visit_id": VISIT})


def _begin(path: Path) -> dict:
    _read(path)  # Files reads the selected path in this visit before Edit
    return _through_bridge("workspace.begin_file_edit", {"path": str(path), "visit_id": VISIT})


def _save(grant_id: str, path: Path, content: str, action_id: str) -> dict:
    return _through_bridge("workspace.save_file_edit", {
        "grant_id": grant_id, "path": str(path), "content": content,
        "action_id": action_id, "confirmed": True, "visit_id": VISIT,
    })


@pytest.fixture(autouse=True)
def _door(monkeypatch, tmp_path):
    WorkspaceService()
    file_edit.reset_for_tests()
    monkeypatch.setattr(file_edit, "linked_workspace_roots", lambda: [(os.path.realpath(tmp_path), "ask")])
    yield
    file_edit.reset_for_tests()


def test_the_whole_text_ceiling_covers_the_preview_and_edit_ceilings() -> None:
    assert electron_bridge.MAX_BRIDGE_WHOLE_TEXT_CHARS >= file_edit.MAX_EDIT_BYTES
    assert electron_bridge.MAX_BRIDGE_WHOLE_TEXT_CHARS >= _WORKSPACE_FILE_PREVIEW_MAX_BYTES


def test_a_file_above_the_preview_cap_round_trips_every_byte(tmp_path) -> None:
    large = tmp_path / "large.ts"
    original = _large_source()
    large.write_bytes(original)

    read = _read(large)
    assert read["ok"] is True
    assert read["result"]["truncated"] is False
    assert read["result"]["contents"] == original.decode("utf-8")
    assert read["result"]["content_hash"] == "sha256:" + hashlib.sha256(original).hexdigest()

    opened = _begin(large)
    assert opened["ok"] is True
    result = opened["result"]
    assert result["editable"] is True
    assert result["text"] == original.decode("utf-8")
    assert count_transport_truncation_markers(result["text"]) == 0
    assert result["size_bytes"] == len(original)
    assert hashlib.sha256(result["text"].encode("utf-8")).hexdigest() == result["sha256"]

    edited = result["text"] + "// new large tail marker\n"
    saved = _save(result["grant_id"], large, edited, "action-large")
    assert saved["ok"] is True
    assert saved["result"]["status"] == "saved"
    on_disk = large.read_bytes()
    assert on_disk == original + b"// new large tail marker\n"
    assert END_MARKER.encode("utf-8") in on_disk
    assert len(on_disk) == len(original) + len(b"// new large tail marker\n")


def test_an_edit_baseline_that_cannot_cross_whole_is_refused_not_shortened(tmp_path, monkeypatch) -> None:
    large = tmp_path / "large.ts"
    original = _large_source()
    large.write_bytes(original)
    monkeypatch.setattr(electron_bridge, "MAX_BRIDGE_WHOLE_TEXT_CHARS", 100_000)

    opened = _begin(large)
    assert opened["ok"] is False
    assert "whole file" in opened["error"]
    assert "result" not in opened
    assert large.read_bytes() == original


def test_a_read_that_cannot_cross_whole_says_it_is_truncated(tmp_path, monkeypatch) -> None:
    large = tmp_path / "large.ts"
    original = _large_source()
    large.write_bytes(original)
    monkeypatch.setattr(electron_bridge, "MAX_BRIDGE_WHOLE_TEXT_CHARS", 100_000)

    read = _read(large)
    assert read["ok"] is True
    result = read["result"]
    assert len(result["contents"]) < len(original)
    assert count_transport_truncation_markers(result["contents"]) == 1
    assert result["truncated"] is True  # Files shows its read-only hint and disables Edit
    assert result["content_hash"] is None  # a shortened text never names the file's revision


def test_compaction_leaves_undeclared_flags_alone() -> None:
    # Only results that declare ``lens_transport`` are marked; another payload's
    # ``truncated`` may mean a tree's depth or a list's rows (Reviewer, c21db3c3).
    payload = {"contents": "x" * 30, "truncated": False, "content_hash": "sha256:abc"}
    compacted = electron_bridge.compact_for_bridge(payload, max_string_chars=10)
    assert compacted["truncated"] is False
    assert compacted["content_hash"] == "sha256:abc"
    assert compacted["contents"] == "x" * 10 + transport_truncation_marker(20)


def test_save_refuses_a_buffer_carrying_the_truncation_note(tmp_path) -> None:
    large = tmp_path / "large.ts"
    original = _large_source()
    large.write_bytes(original)
    opened = _begin(large)["result"]
    assert opened["editable"] is True

    # What the renderer held before the fix: the bridge's preview plus its note.
    text = opened["text"]
    shortened = electron_bridge.compact_for_bridge(text) + "// new large tail marker"
    assert count_transport_truncation_markers(shortened) == 1

    saved = _save(opened["grant_id"], large, shortened, "action-shortened")
    assert saved["ok"] is True
    assert saved["result"]["status"] == "refused"
    assert saved["result"]["refusal"] == "incomplete"
    assert saved["result"]["written"] is False
    assert "unchanged" in saved["result"]["message"]
    assert large.read_bytes() == original


def test_a_file_that_already_carries_the_note_still_saves(tmp_path) -> None:
    # A saved Lens log can legitimately contain the note; only a new one refuses.
    log = tmp_path / "bridge.log"
    original = ("head" + transport_truncation_marker(12) + "\ntail\n").encode("utf-8")
    log.write_bytes(original)
    opened = _begin(log)["result"]
    assert opened["editable"] is True

    edited = opened["text"] + "more\n"
    saved = _save(opened["grant_id"], log, edited, "action-log")
    assert saved["result"]["status"] == "saved"
    assert log.read_bytes() == original + b"more\n"

    again = _begin(log)["result"]
    added = again["text"] + transport_truncation_marker(5)
    refused = _save(again["grant_id"], log, added, "action-log-2")
    assert refused["result"]["refusal"] == "incomplete"
    assert log.read_bytes() == original + b"more\n"

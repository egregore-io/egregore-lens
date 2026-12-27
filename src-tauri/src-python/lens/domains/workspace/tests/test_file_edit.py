"""The session-independent workspace file edit door (C30 file editor, workspace route).

Every save here goes through the real command registry (`dispatch`), the same
entry the Electron bridge uses, against real files on disk.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
from pathlib import Path

import pytest

from lens.domains.workspace import file_edit
from lens.domains.workspace.service import WorkspaceService
from lens.runtime.command import dispatch

BOM = b"\xef\xbb\xbf"


def _run(coro):
    return asyncio.run(coro)


VISIT = "visit-1"


def _open_in_files(path: Path) -> None:
    """What the Files pane does before Edit: read the selected path in this visit."""
    try:
        _run(dispatch("workspace.read_workspace_file", {"path": str(path), "visit_id": VISIT}, object()))
    except OSError:
        pass  # a missing path or a directory cannot be read; begin must still decline it


def _begin(path: Path) -> dict:
    _open_in_files(path)
    result = _run(dispatch("workspace.begin_file_edit", {"path": str(path), "visit_id": VISIT}, object()))
    return result.model_dump()


def _save(grant_id: str | None, path: Path, content: str, action_id: str, *, confirmed: bool = True) -> dict:
    result = _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": grant_id,
                "path": str(path),
                "content": content,
                "action_id": action_id,
                "confirmed": confirmed,
                "visit_id": VISIT,
            },
            object(),
        )
    )
    return result.model_dump()


@pytest.fixture(autouse=True)
def _door(monkeypatch, tmp_path):
    """Register the workspace commands, reset the door's memory, count writes,
    treat tmp_path as a folder linked to a project, and make any native session
    or scaffold use fail the test."""
    WorkspaceService()
    file_edit.reset_for_tests()
    monkeypatch.setattr(file_edit, "linked_workspace_roots", lambda: [(os.path.realpath(tmp_path), "ask")])
    writes: list[int] = []
    real_write_all = file_edit._write_all

    def counting_write_all(fd: int, data: bytes) -> None:
        writes.append(len(data))
        real_write_all(fd, data)

    monkeypatch.setattr(file_edit, "_write_all", counting_write_all)

    from lens.domains.sessions import agent_boot
    from lens.runtime.egregore_adapter import runtime_registry

    def no_native_session(*_args, **_kwargs):
        raise AssertionError("the workspace edit door touched a native session")

    monkeypatch.setattr(runtime_registry, "agent_for", no_native_session)
    monkeypatch.setattr(runtime_registry, "bind_agent", no_native_session)
    monkeypatch.setattr(agent_boot, "ensure_session_agent", no_native_session)
    monkeypatch.setattr(agent_boot, "build_session_agent", no_native_session)
    monkeypatch.setattr(agent_boot, "resume_session_agent", no_native_session)
    yield writes
    file_edit.reset_for_tests()


def _sessions_on_disk() -> list[str]:
    from lens.appspace import SESSIONS_ROOT

    return sorted(p.name for p in SESSIONS_ROOT.iterdir()) if SESSIONS_ROOT.exists() else []


def test_saves_through_the_real_door_once_with_no_native_session(tmp_path, _door):
    writes = _door
    notes = tmp_path / "notes.md"
    original = b"# Editor test file\n\nLast line of the file.\n"
    notes.write_bytes(original)
    sessions_before = _sessions_on_disk()
    assert sessions_before == []  # an empty native session store, as in Operator's data home

    opened = _begin(notes)
    assert opened["editable"] is True
    assert opened["reason"] is None
    assert opened["path"] == str(notes.resolve())
    assert opened["text"] == original.decode("utf-8")
    assert opened["sha256"] == hashlib.sha256(original).hexdigest()
    assert opened["grant_id"]

    edited = opened["text"].replace("Last line", "    # test here\n\nLast line")
    saved = _save(opened["grant_id"], notes, edited, "action-1")
    assert saved["status"] == "saved"
    assert saved["written"] is True
    assert saved["replayed"] is False
    assert notes.read_bytes() == edited.encode("utf-8")
    assert writes == [len(edited.encode("utf-8"))]

    # The same action id again (double confirmation, transport replay) returns the
    # original receipt and writes nothing.
    replay = _save(opened["grant_id"], notes, edited, "action-1")
    assert replay["status"] == "saved"
    assert replay["replayed"] is True
    assert replay["written"] is True  # the original receipt's outcome
    assert len(writes) == 1

    assert _sessions_on_disk() == sessions_before


def test_a_lost_reply_retry_does_not_write_twice(tmp_path, _door):
    writes = _door
    target = tmp_path / "notes.md"
    target.write_bytes(b"one\n")
    opened = _begin(target)

    first = _save(opened["grant_id"], target, "two\n", "attempt-1")
    assert first["written"] is True
    # The reply was lost; the user retries: a new attempt, a new action id, the same edit.
    retry = _save(opened["grant_id"], target, "two\n", "attempt-2")
    assert retry["status"] == "saved"
    assert retry["written"] is False
    assert target.read_bytes() == b"two\n"
    assert len(writes) == 1

    # A different draft on the same opened version is now stale: nothing written.
    later = _save(opened["grant_id"], target, "three\n", "attempt-3")
    assert later["status"] == "refused"
    assert later["refusal"] == "stale"
    assert target.read_bytes() == b"two\n"
    assert len(writes) == 1


def test_stale_bytes_are_refused_and_the_file_is_untouched(tmp_path, _door):
    writes = _door
    target = tmp_path / "notes.md"
    target.write_bytes(b"opened\n")
    opened = _begin(target)
    target.write_bytes(b"changed by someone else\n")

    saved = _save(opened["grant_id"], target, "my draft\n", "action-stale")
    assert saved["status"] == "refused"
    assert saved["refusal"] == "stale"
    assert "changed on disk" in saved["message"]
    assert target.read_bytes() == b"changed by someone else\n"
    assert writes == []


def test_a_replaced_target_is_refused(tmp_path, _door):
    writes = _door
    target = tmp_path / "notes.md"
    target.write_bytes(b"same bytes\n")
    opened = _begin(target)
    replacement = tmp_path / "notes.md.new"
    replacement.write_bytes(b"same bytes\n")
    os.replace(replacement, target)  # same content, new file

    saved = _save(opened["grant_id"], target, "draft\n", "action-replaced")
    assert saved["status"] == "refused"
    assert saved["refusal"] == "replaced"
    assert target.read_bytes() == b"same bytes\n"
    assert writes == []


def test_a_retired_or_foreign_binding_is_refused(tmp_path, _door, monkeypatch):
    writes = _door
    target = tmp_path / "notes.md"
    target.write_bytes(b"text\n")

    unknown = _save("no-such-grant", target, "draft\n", "action-unknown")
    assert unknown["status"] == "refused"
    assert unknown["refusal"] == "retired"

    opened = _begin(target)
    other = tmp_path / "other.md"
    other.write_bytes(b"text\n")
    wrong_target = _save(opened["grant_id"], other, "draft\n", "action-other-file")
    assert wrong_target["refusal"] == "target_changed"

    monkeypatch.setattr(file_edit, "current_host_id", lambda: "another-host")
    other_host = _save(opened["grant_id"], target, "draft\n", "action-other-host")
    assert other_host["refusal"] == "other_host"

    assert target.read_bytes() == b"text\n"
    assert other.read_bytes() == b"text\n"
    assert writes == []


def test_save_requires_explicit_confirmation(tmp_path, _door):
    writes = _door
    target = tmp_path / "notes.md"
    target.write_bytes(b"text\n")
    opened = _begin(target)
    with pytest.raises(ValueError):
        _save(opened["grant_id"], target, "draft\n", "action-unconfirmed", confirmed=False)
    assert target.read_bytes() == b"text\n"
    assert writes == []


def test_bytes_outside_the_edit_are_preserved(tmp_path, _door):
    target = tmp_path / "windows.txt"
    target.write_bytes(BOM + b"alpha\r\nbeta\r\n")
    opened = _begin(target)
    assert opened["editable"] is True
    assert opened["bom"] is True
    assert opened["line_ending"] == "crlf"
    assert opened["text"] == "alpha\r\nbeta\r\n"

    saved = _save(opened["grant_id"], target, "alpha\r\nBETA\r\n", "action-crlf")
    assert saved["written"] is True
    assert target.read_bytes() == BOM + b"alpha\r\nBETA\r\n"


@pytest.mark.parametrize(
    ("name", "payload", "reason_fragment"),
    [
        ("binary.bin", b"abc\x00def", "binary"),
        ("latin1.txt", "café\n".encode("latin-1"), "UTF-8"),
        ("mixed.txt", b"one\r\ntwo\n", "line endings"),
    ],
)
def test_edit_is_declined_with_a_reason_when_bytes_could_not_be_kept(tmp_path, _door, name, payload, reason_fragment):
    target = tmp_path / name
    target.write_bytes(payload)
    opened = _begin(target)
    assert opened["editable"] is False
    assert reason_fragment in opened["reason"]
    assert opened["grant_id"] is None
    assert opened["text"] is None


def test_only_existing_regular_files_open_for_edit(tmp_path, _door):
    real = tmp_path / "real.md"
    real.write_bytes(b"text\n")
    link = tmp_path / "link.md"
    link.symlink_to(real)

    for path in (link, tmp_path, tmp_path / "missing.md"):
        opened = _begin(path)
        assert opened["editable"] is False, path
        assert opened["grant_id"] is None
        assert opened["reason"]


@pytest.mark.skipif(os.name == "nt", reason="Windows preserves permissions through ReplaceFileW")
def test_no_file_grants_when_ownership_cannot_be_preserved(tmp_path, monkeypatch):
    path = tmp_path / "note.txt"
    path.write_bytes(b"original")
    monkeypatch.delattr(os, "geteuid", raising=False)
    monkeypatch.delattr(os, "fchmod", raising=False)
    for begin in (file_edit.begin_file_edit, file_edit.begin_binary_file_edit, file_edit.begin_uploaded_binary_file_edit):
        result = begin(str(path), admitted=True)
        assert not result.editable and "permissions" in result.reason
    copy = file_edit.save_binary_file_copy(source_path=str(path), action_id="copy", confirmed=True)
    assert copy.status == "refused" and "permissions" in copy.message
    assert list(tmp_path.iterdir()) == [path]
    assert path.read_bytes() == b"original"

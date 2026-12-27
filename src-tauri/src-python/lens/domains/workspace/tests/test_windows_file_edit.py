"""C30 publication against real Windows handles, attributes and file identities."""

from __future__ import annotations

import base64
import ctypes
import hashlib
import os
import stat
from ctypes import wintypes
from pathlib import Path

import pytest

from lens.domains.workspace import file_edit

pytestmark = pytest.mark.skipif(os.name != "nt", reason="requires Win32 file sharing and attributes")


@pytest.fixture(autouse=True)
def _fresh_door():
    file_edit.reset_for_tests()
    yield
    file_edit.reset_for_tests()


def _open(path: Path):
    grant = file_edit.begin_file_edit(str(path))
    assert grant.editable and grant.grant_id, grant.reason
    return grant


def _save(path: Path, grant, text: str, action: str = "edit"):
    return file_edit.save_file_edit(
        raw_path=str(path), grant_id=grant.grant_id, content=text, action_id=action, confirmed=True,
    )


def test_markdown_round_trip_preserves_bom_and_crlf(tmp_path):
    path = tmp_path / "Notes rêvées.md"
    text = "# Notes\r\n\r\n- [ ] 行\r\n"
    path.write_bytes(text.encode("utf-8-sig"))
    grant = _open(path)
    assert grant.bom and grant.line_ending == "crlf" and grant.text == text
    assert grant.sha256 == hashlib.sha256(path.read_bytes()).hexdigest()
    edited = text.replace("[ ]", "[x]")
    saved = _save(path, grant, edited)
    assert saved.status == "saved" and saved.written, saved
    assert path.read_bytes() == edited.encode("utf-8-sig")
    assert _save(path, grant, edited).replayed
    assert list(tmp_path.iterdir()) == [path]


def test_read_only_attribute_blocks_begin_and_existing_grant(tmp_path):
    path = tmp_path / "notes.md"
    path.write_bytes(b"original")
    grant = _open(path)
    path.chmod(stat.S_IREAD)
    try:
        declined = file_edit.begin_file_edit(str(path))
        assert not declined.editable and not declined.grant_id and declined.reason
        assert "read-only" in declined.reason.lower()
        result = _save(path, grant, "draft")
        assert result.status == "refused" and not result.written, result
        assert path.stat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY
        assert path.read_bytes() == b"original"
    finally:
        path.chmod(stat.S_IWRITE)


def test_open_handle_without_delete_sharing_blocks_publish_then_retry_succeeds(tmp_path):
    path = tmp_path / "locked.md"
    path.write_bytes(b"original")
    grant = _open(path)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    # GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING.
    handle = create(str(path), 0x80000000, 3, None, 3, 0, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        result = _save(path, grant, "draft")
        assert result.status in {"failed", "refused"} and not result.written and result.message, result
        assert "locked" in result.message.lower()
        assert path.read_bytes() == b"original"
        assert list(tmp_path.iterdir()) == [path]
    finally:
        if not close(handle):
            raise ctypes.WinError(ctypes.get_last_error())
    retry = _save(path, grant, "draft", "retry")
    assert retry.status == "saved" and path.read_bytes() == b"draft", retry


def test_preserves_windows_attributes(tmp_path):
    path = tmp_path / "private.md"
    path.write_bytes(b"original")
    attributes = stat.FILE_ATTRIBUTE_HIDDEN | stat.FILE_ATTRIBUTE_NOT_CONTENT_INDEXED
    set_attributes = ctypes.WinDLL("kernel32", use_last_error=True).SetFileAttributesW
    set_attributes.argtypes = [wintypes.LPCWSTR, wintypes.DWORD]
    set_attributes.restype = wintypes.BOOL
    if not set_attributes(str(path), attributes):
        raise ctypes.WinError(ctypes.get_last_error())
    assert path.stat().st_file_attributes & attributes == attributes
    result = _save(path, _open(path), "draft")
    assert result.status == "saved" and path.read_bytes() == b"draft", result
    assert path.stat().st_file_attributes & attributes == attributes


@pytest.mark.parametrize("replace", [False, True])
def test_external_edit_or_same_bytes_replacement_wins_after_staging(tmp_path, monkeypatch, replace):
    path = tmp_path / "notes.md"
    path.write_bytes(b"original")
    grant = _open(path)

    def intervene(_grant):
        if replace:
            other = tmp_path / "other.md"
            other.write_bytes(b"original")
            other.replace(path)
        else:
            path.write_bytes(b"external")

    monkeypatch.setattr(file_edit, "_after_staging", intervene)
    saved = _save(path, grant, "draft")
    assert saved.status == "refused" and not saved.written, saved
    assert saved.refusal == ("replaced" if replace else "stale")
    assert path.read_bytes() == (b"original" if replace else b"external")
    assert list(tmp_path.iterdir()) == [path]


def test_uploaded_binary_save_and_no_overwrite_copy(tmp_path):
    path = tmp_path / "notes.pdf"
    path.write_bytes(b"%PDF\x00\x1a\xff\r\n")
    grant = file_edit.begin_uploaded_binary_file_edit(str(path))
    assert grant.editable and grant.grant_id, grant.reason
    edited = b"%PDF\x00\x1a\xff\r\nnew\n"
    saved = file_edit.save_uploaded_binary_file_edit(
        raw_path=str(path), grant_id=grant.grant_id, action_id="pdf", confirmed=True,
        content_base64=base64.b64encode(edited).decode("ascii"),
        expected_sha256=hashlib.sha256(edited).hexdigest(),
    )
    assert saved.status == "saved" and path.read_bytes() == edited, saved
    dest = tmp_path / "copy.pdf"
    payload = edited + b"copy\x00"
    request = dict(source_path=str(path), copy_path=str(dest), confirmed=True)
    copied = file_edit.save_binary_file_copy(
        **request, action_id="copy", content_base64=base64.b64encode(payload).decode("ascii"),
    )
    assert copied.status == "saved" and dest.read_bytes() == payload, copied
    collision = file_edit.save_binary_file_copy(
        **request, action_id="collision", content_base64=base64.b64encode(edited).decode("ascii"),
    )
    assert collision.status == "refused" and collision.refusal == "target_changed", collision
    assert dest.read_bytes() == payload and path.read_bytes() == edited
    assert set(tmp_path.iterdir()) == {path, dest}


def test_plain_text_and_hard_link(tmp_path):
    path = tmp_path / "notes.txt"
    path.write_bytes(b"first\r\n")
    result = _save(path, _open(path), "second\r\n")
    assert result.status == "saved" and path.read_bytes() == b"second\r\n"
    grant = _open(path)
    os.link(path, tmp_path / "alias.txt")
    assert not file_edit.begin_file_edit(str(path)).editable
    assert _save(path, grant, "third", "again").status == "refused"
    assert path.read_bytes() == b"second\r\n"


def test_local_binary_stage_keeps_exact_bytes(tmp_path, monkeypatch):
    monkeypatch.setattr(file_edit, "resolve_lens_data_home", lambda: tmp_path / "data")
    path = tmp_path / "slides.pptx"
    path.write_bytes(b"PK\x00\x1a\r\n")
    grant = file_edit.begin_binary_file_edit(str(path))
    assert grant.editable and grant.grant_id and grant.staged_path, grant
    stage = Path(grant.staged_path)
    assert stage.read_bytes() == path.read_bytes()
    stage.write_bytes(b"PK\xff\x1a\r\nupdated")
    result = file_edit.save_binary_file_edit(
        raw_path=str(path), grant_id=grant.grant_id, staged_path=str(stage), confirmed=True, action_id="slides",
    )
    assert result.status == "saved" and not stage.exists(), result
    assert path.read_bytes() == b"PK\xff\x1a\r\nupdated"


@pytest.mark.parametrize("hard_link", [False, True])
def test_swapped_or_linked_source_cannot_supply_staging_permissions(tmp_path, hard_link):
    source = tmp_path / "source.md"
    source.write_bytes(b"original")
    expected = source.stat()
    other = tmp_path / "other.md"
    if hard_link:
        os.link(source, other)
    else:
        other.write_bytes(b"replacement")
        other.replace(source)
    with pytest.raises(OSError, match="original file changed"):
        file_edit.windows_file_edit.sibling(str(source), ".stage-", expected)
    assert not list(tmp_path.glob(".stage-*"))


@pytest.mark.parametrize("role", ["source", "stage"])
@pytest.mark.parametrize("hard_link", [False, True])
def test_copy_rechecks_source_and_stage_at_publication(tmp_path, monkeypatch, role, hard_link):
    source = tmp_path / "source.pdf"
    source.write_bytes(b"original")
    dest = tmp_path / "copy.pdf"
    other = tmp_path / "other.pdf"
    native = file_edit.windows_file_edit
    publish = native.publish_copy
    target = None

    def intervene(staged, dest, identity, selected, expected):
        nonlocal target
        target = Path(selected if role == "source" else staged)
        if hard_link:
            os.link(target, other)
        else:
            other.write_bytes(b"replacement")
            other.replace(target)
        publish(staged, dest, identity, selected, expected)

    monkeypatch.setattr(native, "publish_copy", intervene)
    result = file_edit.save_binary_file_copy(
        source_path=str(source), copy_path=str(dest), confirmed=True, action_id="copy",
        content_base64=base64.b64encode(b"draft").decode("ascii"),
    )
    assert target is not None and result.status == "failed", result
    assert not dest.exists()
    if hard_link:
        assert other.read_bytes() == (b"original" if role == "source" else b"draft")
    else:
        assert target.read_bytes() == b"replacement"
    if role == "stage":
        assert source.read_bytes() == b"original"

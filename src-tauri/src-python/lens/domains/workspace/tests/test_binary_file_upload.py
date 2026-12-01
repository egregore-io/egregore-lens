"""Tests for C30 binary workspace file edit & copy (T-584 / T-519)."""

from __future__ import annotations

import base64
import hashlib
import os
from pathlib import Path

import pytest

from lens.domains.workspace import file_edit


@pytest.fixture(autouse=True)
def _clean_file_edit_state():
    file_edit.reset_for_tests()
    yield
    file_edit.reset_for_tests()


def _sample_pdf(tag: str) -> bytes:
    return f"%PDF-1.4\n% {tag}\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n".encode("ascii")


def test_binary_begin_save_roundtrip_and_idempotency(tmp_path: Path):
    pdf = tmp_path / "contract.pdf"
    orig = _sample_pdf("v1")
    pdf.write_bytes(orig)

    opened = file_edit.begin_uploaded_binary_file_edit(str(pdf), visit_id="v-1", admitted=False)
    assert opened.editable is True
    assert opened.grant_id is not None
    assert opened.size_bytes == len(orig)
    assert opened.sha256 == hashlib.sha256(orig).hexdigest()
    assert opened.max_bytes == file_edit.MAX_BINARY_EDIT_BYTES

    updated = _sample_pdf("v2-edited-annotations")
    expected_sha = hashlib.sha256(updated).hexdigest()
    saved = file_edit.save_uploaded_binary_file_edit(
        grant_id=opened.grant_id,
        raw_path=str(pdf),
        action_id="act-bin-1",
        confirmed=True,
        visit_id="v-1",
        content_base64=base64.b64encode(updated).decode("ascii"),
        expected_sha256=expected_sha,
    )
    assert saved.status == "saved"
    assert saved.written is True
    assert saved.size_bytes == len(updated)
    assert pdf.read_bytes() == updated

    # Idempotent replay returns cached receipt
    replayed = file_edit.save_uploaded_binary_file_edit(
        grant_id=opened.grant_id,
        raw_path=str(pdf),
        action_id="act-bin-1",
        confirmed=True,
        visit_id="v-1",
        content_base64=base64.b64encode(updated).decode("ascii"),
        expected_sha256=expected_sha,
    )
    assert replayed.status == "saved"
    assert replayed.replayed is True


def test_binary_chunked_read_and_staged_save(tmp_path: Path):
    pdf = tmp_path / "large-sample.pdf"
    orig = _sample_pdf("orig") + (b"A" * 5000)
    pdf.write_bytes(orig)

    # Read in 2048-byte chunks
    chunks: list[bytes] = []
    offset = 0
    while True:
        res = file_edit.read_binary_file_chunk(str(pdf), offset=offset, length=2048)
        chunks.append(base64.b64decode(res.data_base64))
        offset += res.size_bytes
        if res.eof:
            break
    assert b"".join(chunks) == orig

    opened = file_edit.begin_uploaded_binary_file_edit(str(pdf), visit_id="v-2", admitted=False)
    assert opened.editable and opened.grant_id

    updated = _sample_pdf("chunked-save") + (b"B" * 6000)
    mid = len(updated) // 2
    s1 = file_edit.stage_binary_edit_chunk(
        grant_id=opened.grant_id,
        upload_id=None,
        offset=0,
        data_base64=base64.b64encode(updated[:mid]).decode("ascii"),
        total_bytes=len(updated),
        visit_id="v-2",
    )
    s2 = file_edit.stage_binary_edit_chunk(
        grant_id=opened.grant_id,
        upload_id=s1.upload_id,
        offset=mid,
        data_base64=base64.b64encode(updated[mid:]).decode("ascii"),
        total_bytes=len(updated),
        visit_id="v-2",
    )
    assert s2.received_bytes == len(updated)

    saved = file_edit.save_uploaded_binary_file_edit(
        grant_id=opened.grant_id,
        raw_path=str(pdf),
        action_id="act-chunked-1",
        confirmed=True,
        visit_id="v-2",
        upload_id=s1.upload_id,
        expected_sha256=hashlib.sha256(updated).hexdigest(),
    )
    assert saved.status == "saved"
    assert pdf.read_bytes() == updated


def test_binary_refuses_checksum_mismatch_stale_and_text_grant_mix(tmp_path: Path):
    pdf = tmp_path / "guarded.pdf"
    orig = _sample_pdf("initial")
    pdf.write_bytes(orig)

    opened = file_edit.begin_uploaded_binary_file_edit(str(pdf), visit_id="v-3", admitted=False)
    assert opened.editable and opened.grant_id

    # Bad checksum refused before touching disk
    bad = file_edit.save_uploaded_binary_file_edit(
        grant_id=opened.grant_id,
        raw_path=str(pdf),
        action_id="act-bad-sha",
        confirmed=True,
        visit_id="v-3",
        content_base64=base64.b64encode(_sample_pdf("new")).decode("ascii"),
        expected_sha256="0" * 64,
    )
    assert bad.status == "refused"
    assert bad.refusal == "incomplete"
    assert pdf.read_bytes() == orig

    # Binary grant refused on text save endpoint
    mixed = file_edit.save_file_edit(
        grant_id=opened.grant_id,
        raw_path=str(pdf),
        content="not allowed",
        action_id="act-mix",
        confirmed=True,
        visit_id="v-3",
    )
    assert mixed.status == "refused"
    assert mixed.refusal == "retired"

    # External disk change causes stale refusal
    disk_change = _sample_pdf("changed-externally")
    pdf.write_bytes(disk_change)
    stale = file_edit.save_uploaded_binary_file_edit(
        grant_id=opened.grant_id,
        raw_path=str(pdf),
        action_id="act-stale",
        confirmed=True,
        visit_id="v-3",
        content_base64=base64.b64encode(_sample_pdf("mine")).decode("ascii"),
    )
    assert stale.status == "refused"
    assert stale.refusal == "stale"
    assert pdf.read_bytes() == disk_change


def test_binary_save_copy_leaves_signed_original_untouched(tmp_path: Path):
    signed = tmp_path / "signed-lease-v5.pdf"
    orig = _sample_pdf("x509-signed-original")
    signed.write_bytes(orig)

    copy_bytes = _sample_pdf("editable-copy")
    res = file_edit.save_binary_file_copy(
        source_path=str(signed),
        action_id="act-copy-1",
        confirmed=True,
        visit_id="v-copy",
        content_base64=base64.b64encode(copy_bytes).decode("ascii"),
        expected_sha256=hashlib.sha256(copy_bytes).hexdigest(),
    )
    assert res.status == "saved"
    assert Path(res.path).name == "signed-lease-v5-copy.pdf"
    assert Path(res.path).read_bytes() == copy_bytes
    assert signed.read_bytes() == orig

    # Second copy auto-increments without overwriting first copy
    res2 = file_edit.save_binary_file_copy(
        source_path=str(signed),
        action_id="act-copy-2",
        confirmed=True,
        visit_id="v-copy",
        content_base64=base64.b64encode(copy_bytes).decode("ascii"),
    )
    assert res2.status == "saved"
    assert Path(res2.path).name == "signed-lease-v5-copy-2.pdf"
    assert signed.read_bytes() == orig


def test_binary_declines_symlink_and_oversize(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    real = tmp_path / "real.pdf"
    real.write_bytes(_sample_pdf("real"))
    link = tmp_path / "link.pdf"
    os.symlink(real, link)

    res_link = file_edit.begin_uploaded_binary_file_edit(str(link), visit_id="v-4", admitted=False)
    assert res_link.editable is False
    assert "link" in (res_link.reason or "").lower()

    monkeypatch.setattr(file_edit, "MAX_BINARY_EDIT_BYTES", 32)
    res_big = file_edit.begin_uploaded_binary_file_edit(str(real), visit_id="v-4", admitted=False)
    assert res_big.editable is False
    assert "50 MiB" in (res_big.reason or "")


def test_copy_keeps_private_permissions_and_never_widens(tmp_path: Path):
    source_600 = tmp_path / "private.pdf"
    original = _sample_pdf("private")
    source_600.write_bytes(original)
    source_600.chmod(0o600)

    source_640 = tmp_path / "group-read.pdf"
    source_640.write_bytes(original)
    source_640.chmod(0o640)

    old_umask = os.umask(0o022)
    try:
        res_600 = file_edit.save_binary_file_copy(
            source_path=str(source_600),
            action_id="private-copy-600",
            confirmed=True,
            content_base64=base64.b64encode(original).decode("ascii"),
        )
        assert res_600.status == "saved"
        assert Path(res_600.path).read_bytes() == original
        assert source_600.read_bytes() == original
        assert Path(res_600.path).stat().st_mode & 0o077 == 0

        res_640 = file_edit.save_binary_file_copy(
            source_path=str(source_640),
            action_id="private-copy-640",
            confirmed=True,
            content_base64=base64.b64encode(original).decode("ascii"),
        )
        assert res_640.status == "saved"
        assert Path(res_640.path).stat().st_mode & 0o007 == 0
        assert (Path(res_640.path).stat().st_mode & 0o777) == 0o640
    finally:
        os.umask(old_umask)


def test_staged_binary_save_replays_committed_receipt_and_rejects_conflicts(tmp_path: Path):
    source = tmp_path / "staged.pdf"
    source.write_bytes(_sample_pdf("before"))
    opened = file_edit.begin_uploaded_binary_file_edit(str(source), visit_id="visit-a", admitted=False)
    assert opened.grant_id

    payload = _sample_pdf("after")
    staged = file_edit.stage_binary_edit_chunk(
        grant_id=opened.grant_id,
        upload_id=None,
        offset=0,
        data_base64=base64.b64encode(payload).decode("ascii"),
        total_bytes=len(payload),
        visit_id="visit-a",
    )
    request = dict(
        grant_id=opened.grant_id,
        raw_path=str(source),
        confirmed=True,
        action_id="operation-1",
        visit_id="visit-a",
        upload_id=staged.upload_id,
        expected_sha256=hashlib.sha256(payload).hexdigest(),
    )
    first = file_edit.save_uploaded_binary_file_edit(**request)
    assert first.status == "saved"
    assert first.replayed is False

    # Identical replay returns committed receipt even though staged upload was already consumed
    second = file_edit.save_uploaded_binary_file_edit(**request)
    assert second.status == "saved", second
    assert second.replayed is True
    assert source.read_bytes() == payload

    # Different owner reusing the same action_id is refused
    wrong_owner = file_edit.save_uploaded_binary_file_edit(**{**request, "visit_id": "visit-b"})
    assert (wrong_owner.status, wrong_owner.refusal) == ("refused", "action_reused")

    # Different payload / new upload reusing the same action_id is refused WITHOUT consuming the new upload
    other_payload = _sample_pdf("other-edit")
    other_staged = file_edit.stage_binary_edit_chunk(
        grant_id=opened.grant_id,
        upload_id=None,
        offset=0,
        data_base64=base64.b64encode(other_payload).decode("ascii"),
        total_bytes=len(other_payload),
        visit_id="visit-a",
    )
    conflict = file_edit.save_uploaded_binary_file_edit(
        grant_id=opened.grant_id,
        raw_path=str(source),
        confirmed=True,
        action_id="operation-1",
        visit_id="visit-a",
        upload_id=other_staged.upload_id,
        expected_sha256=hashlib.sha256(other_payload).hexdigest(),
    )
    assert (conflict.status, conflict.refusal) == ("refused", "action_reused")
    assert source.read_bytes() == payload
    # The unrelated upload was NOT consumed by the refused conflict
    assert other_staged.upload_id in file_edit._state.uploads


def test_copy_replay_is_idempotent_and_rejects_conflicts(tmp_path: Path):
    source = tmp_path / "original.pdf"
    payload = _sample_pdf("source")
    source.write_bytes(payload)
    request = dict(
        source_path=str(source),
        action_id="one-copy",
        confirmed=True,
        visit_id="visit-copy-1",
        content_base64=base64.b64encode(payload).decode("ascii"),
    )
    first = file_edit.save_binary_file_copy(**request)
    assert first.status == "saved"
    assert first.replayed is False

    second = file_edit.save_binary_file_copy(**request)
    assert second.status == "saved"
    assert second.replayed is True
    assert first.path == second.path
    assert len(list(tmp_path.glob("*.pdf"))) == 2

    # Different payload reusing the same action_id is refused without creating a second file
    diff_payload = _sample_pdf("different")
    conflict_payload = file_edit.save_binary_file_copy(
        source_path=str(source),
        action_id="one-copy",
        confirmed=True,
        visit_id="visit-copy-1",
        content_base64=base64.b64encode(diff_payload).decode("ascii"),
    )
    assert (conflict_payload.status, conflict_payload.refusal) == ("refused", "action_reused")
    assert len(list(tmp_path.glob("*.pdf"))) == 2

    # Different owner reusing the same action_id is refused without creating a second file
    conflict_owner = file_edit.save_binary_file_copy(**{**request, "visit_id": "visit-copy-2"})
    assert (conflict_owner.status, conflict_owner.refusal) == ("refused", "action_reused")
    assert len(list(tmp_path.glob("*.pdf"))) == 2


@pytest.mark.parametrize("winner", ["upload", "staged"])
def test_staged_and_uploaded_grants_share_publication_authority(tmp_path: Path, winner: str):
    target = tmp_path / "document.pdf"
    target.write_bytes(_sample_pdf("original"))
    path = str(target)
    uploaded = file_edit.begin_uploaded_binary_file_edit(path)
    staged = file_edit.begin_binary_file_edit(path)
    assert uploaded.grant_id and staged.grant_id and staged.staged_path
    upload_bytes = _sample_pdf("uploaded")
    staged_bytes = _sample_pdf("staged")
    Path(staged.staged_path).write_bytes(staged_bytes)

    def save_uploaded(action_id: str):
        return file_edit.save_uploaded_binary_file_edit(
            grant_id=uploaded.grant_id,
            raw_path=path,
            confirmed=True,
            action_id=action_id,
            content_base64=base64.b64encode(upload_bytes).decode("ascii"),
        )

    def save_staged(action_id: str):
        return file_edit.save_binary_file_edit(
            grant_id=staged.grant_id,
            raw_path=path,
            staged_path=staged.staged_path,
            confirmed=True,
            action_id=action_id,
        )

    first, second = (save_uploaded, save_staged) if winner == "upload" else (save_staged, save_uploaded)
    assert first("shared-action").status == "saved"
    assert second("shared-action").refusal == "action_reused"
    assert second("other-action").status == "refused"
    assert target.read_bytes() == (upload_bytes if winner == "upload" else staged_bytes)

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

    opened = file_edit.begin_binary_file_edit(str(pdf), visit_id="v-1", admitted=False)
    assert opened.editable is True
    assert opened.grant_id is not None
    assert opened.size_bytes == len(orig)
    assert opened.sha256 == hashlib.sha256(orig).hexdigest()
    assert opened.max_bytes == file_edit.MAX_BINARY_EDIT_BYTES

    updated = _sample_pdf("v2-edited-annotations")
    expected_sha = hashlib.sha256(updated).hexdigest()
    saved = file_edit.save_binary_file_edit(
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
    replayed = file_edit.save_binary_file_edit(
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

    opened = file_edit.begin_binary_file_edit(str(pdf), visit_id="v-2", admitted=False)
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

    saved = file_edit.save_binary_file_edit(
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

    opened = file_edit.begin_binary_file_edit(str(pdf), visit_id="v-3", admitted=False)
    assert opened.editable and opened.grant_id

    # Bad checksum refused before touching disk
    bad = file_edit.save_binary_file_edit(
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
    stale = file_edit.save_binary_file_edit(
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

    res_link = file_edit.begin_binary_file_edit(str(link), visit_id="v-4", admitted=False)
    assert res_link.editable is False
    assert "link" in (res_link.reason or "").lower()

    monkeypatch.setattr(file_edit, "MAX_BINARY_EDIT_BYTES", 32)
    res_big = file_edit.begin_binary_file_edit(str(real), visit_id="v-4", admitted=False)
    assert res_big.editable is False
    assert "50 MiB" in (res_big.reason or "")

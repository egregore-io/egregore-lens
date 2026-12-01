"""Tests for the C30 binary-safe workspace file edit door (50 MiB cap).

Exercises the real command registry (`dispatch`) against real files on disk:
- binary file read returns `binary=True` + exact `size_bytes` and records visit admission
- `workspace.begin_binary_file_edit` enforces visit admission, C44 read-only links,
  symlinks, hard links, 50 MiB cap, and writable/metadata invariants without UTF-8 decode
- private host-owned staging copy (`0o600` in `0o700` dir) isolates edits so the
  original file stays byte-identical until confirmed save
- `workspace.save_binary_file_edit` rejects unconfirmed calls, forged/symlinked
  `staged_path`, external modifications (stale/replaced), >50 MiB staged payloads,
  and re-checks C44 read-only links under lock; preserves permissions, atomically
  replaces, supports idempotent `action_id` replay, and removes the staging dir
- `workspace.discard_binary_file_edit` deterministically deletes staging dir and
  revokes the grant
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import stat
from pathlib import Path

import pytest

from lens.domains.workspace import file_edit
from lens.domains.workspace.service import WorkspaceService
from lens.runtime.command import dispatch


VISIT = "visit-binary-1"


def _run(coro):
    return asyncio.run(coro)


def _open_in_files(path: Path, visit_id: str = VISIT) -> dict:
    result = _run(
        dispatch(
            "workspace.read_workspace_file",
            {"path": str(path), "visit_id": visit_id},
            object(),
        )
    )
    return result.model_dump()


def _begin_binary(path: Path, visit_id: str = VISIT) -> dict:
    result = _run(
        dispatch(
            "workspace.begin_binary_file_edit",
            {"path": str(path), "visit_id": visit_id},
            object(),
        )
    )
    return result.model_dump()


def _save_binary(
    grant_id: str,
    path: Path,
    staged_path: str,
    action_id: str,
    *,
    confirmed: bool = True,
    visit_id: str = VISIT,
) -> dict:
    result = _run(
        dispatch(
            "workspace.save_binary_file_edit",
            {
                "grant_id": grant_id,
                "path": str(path),
                "staged_path": staged_path,
                "action_id": action_id,
                "confirmed": confirmed,
                "visit_id": visit_id,
            },
            object(),
        )
    )
    return result.model_dump()


def _discard_binary(grant_id: str, visit_id: str | None = VISIT) -> dict:
    result = _run(
        dispatch(
            "workspace.discard_binary_file_edit",
            {"grant_id": grant_id, "visit_id": visit_id},
            object(),
        )
    )
    return result.model_dump()


@pytest.fixture(autouse=True)
def _door(monkeypatch, tmp_path):
    WorkspaceService()
    file_edit.reset_for_tests()
    monkeypatch.setattr(
        file_edit,
        "linked_workspace_roots",
        lambda: [(os.path.realpath(tmp_path), "ask")],
    )
    yield
    file_edit.reset_for_tests()


def test_read_workspace_file_handles_binary_pptx_over_2mib_and_admits_visit(tmp_path):
    deck = tmp_path / "large.pptx"
    payload = b"PK\x03\x04\x14\x00\x06\x00" + (b"\x00\xfe\xff" * 900_000)
    assert len(payload) > 2 * 1024 * 1024
    deck.write_bytes(payload)

    read = _open_in_files(deck)
    assert read["binary"] is True
    assert read["size_bytes"] == len(payload)
    assert read["contents"] == ""
    assert read["content_hash"] is None
    assert file_edit.has_visit_read(VISIT, str(deck)) is True

    opened = _begin_binary(deck)
    assert opened["editable"] is True
    assert opened["size_bytes"] == len(payload)
    assert opened["sha256"] == hashlib.sha256(payload).hexdigest()
    assert opened["staged_path"]
    staged = Path(opened["staged_path"])
    assert staged.is_file()
    assert staged.suffix == ".pptx"
    assert stat.S_IMODE(staged.stat().st_mode) == 0o600
    assert stat.S_IMODE(staged.parent.stat().st_mode) == 0o700
    assert staged.read_bytes() == payload


def test_begin_binary_requires_visit_admission_and_respects_c44_readonly(tmp_path, monkeypatch):
    deck = tmp_path / "deck.pptx"
    deck.write_bytes(b"PK\x03\x04\x00\x00demo")

    # Without reading in Files first -> declined.
    unopened = _begin_binary(deck)
    assert unopened["editable"] is False
    assert "Open it in Files" in (unopened["reason"] or "")

    # After reading in Files, a read-only C44 link blocks editing.
    _open_in_files(deck)
    monkeypatch.setattr(
        file_edit,
        "linked_workspace_roots",
        lambda: [(os.path.realpath(tmp_path), "read-only")],
    )
    readonly = _begin_binary(deck)
    assert readonly["editable"] is False
    assert "read-only" in (readonly["reason"] or "").lower()


def test_begin_binary_rejects_symlinks_hardlinks_and_oversize_50mib(tmp_path, monkeypatch):
    real = tmp_path / "real.pptx"
    real.write_bytes(b"PK\x03\x04\x00\x00abc")

    # Symlink rejected
    sym = tmp_path / "link.pptx"
    sym.symlink_to(real)
    _open_in_files(sym)
    sym_res = _begin_binary(sym)
    assert sym_res["editable"] is False
    assert "link" in (sym_res["reason"] or "").lower()

    # Hardlink rejected
    hard = tmp_path / "hard.pptx"
    os.link(real, hard)
    _open_in_files(real)
    hard_res = _begin_binary(real)
    assert hard_res["editable"] is False
    assert "hard link" in (hard_res["reason"] or "").lower()
    hard.unlink()

    # Oversize (> MAX_BINARY_EDIT_BYTES) rejected cleanly without reading whole blob
    monkeypatch.setattr(file_edit, "MAX_BINARY_EDIT_BYTES", 1024)
    big = tmp_path / "big.pptx"
    big.write_bytes(b"PK\x03\x04\x00\x00" + b"x" * 2048)
    _open_in_files(big)
    big_res = _begin_binary(big)
    assert big_res["editable"] is False
    assert big_res["size_bytes"] == 2054
    assert "too large" in (big_res["reason"] or "").lower()


def test_binary_edit_roundtrip_keeps_original_untouched_preserves_mode_and_cleans_stage(tmp_path):
    deck = tmp_path / "presentation.pptx"
    original = b"PK\x03\x04\x00\x00original-bytes"
    updated = b"PK\x03\x04\x00\x00updated-presentation-bytes"
    deck.write_bytes(original)
    os.chmod(deck, 0o640)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    assert opened["editable"] is True
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staging_dir = staged_path.parent

    # Verify helper accepts authentic staged path and rejects forged paths.
    assert file_edit.verify_binary_staged_path(grant_id, str(staged_path)) == staged_path
    with pytest.raises(PermissionError):
        file_edit.verify_binary_staged_path(grant_id, str(deck))
    with pytest.raises(PermissionError):
        file_edit.verify_binary_staged_path("wrong-grant", str(staged_path))

    # Mutate staged copy; original must remain byte-identical!
    staged_path.write_bytes(updated)
    assert deck.read_bytes() == original

    # Unconfirmed save raises ValueError and leaves original untouched.
    with pytest.raises(ValueError, match="confirmation"):
        _save_binary(grant_id, deck, str(staged_path), "act-unconfirmed", confirmed=False)
    assert deck.read_bytes() == original
    assert staged_path.exists()

    # Confirmed save publishes atomically, preserves mode, returns sha256, cleans staging dir.
    saved = _save_binary(grant_id, deck, str(staged_path), "act-1")
    assert saved["status"] == "saved"
    assert saved["written"] is True
    assert saved["replayed"] is False
    assert saved["size_bytes"] == len(updated)
    assert saved["sha256"] == hashlib.sha256(updated).hexdigest()
    assert deck.read_bytes() == updated
    assert stat.S_IMODE(deck.stat().st_mode) == 0o640
    assert not staged_path.exists()
    assert not staging_dir.exists()

    # Idempotent replay of the same action_id returns cached receipt.
    replay = _save_binary(grant_id, deck, str(staged_path), "act-1")
    assert replay["status"] == "saved"
    assert replay["replayed"] is True
    assert replay["sha256"] == hashlib.sha256(updated).hexdigest()

    # Reusing the same action_id for a different request is refused.
    reused = _save_binary(grant_id, deck, str(tmp_path / "other.pptx"), "act-1")
    assert reused["status"] == "refused"
    assert reused["refusal"] == "action_reused"


def test_save_binary_rejects_forged_staged_path_and_external_modification(tmp_path, monkeypatch):
    deck = tmp_path / "conflict.pptx"
    original = b"PK\x03\x04\x00\x00v1"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])

    # Forged staged_path (arbitrary file on disk) refused before any write.
    forged = tmp_path / "evil.pptx"
    forged.write_bytes(b"EVIL")
    refused_forged = _save_binary(grant_id, deck, str(forged), "act-forged")
    assert refused_forged["status"] == "refused"
    assert refused_forged["refusal"] == "stage_invalid"
    assert deck.read_bytes() == original

    # Symlink swap of staged_path refused.
    staged_path.write_bytes(b"PK\x03\x04\x00\x00v2")
    sym_stage = tmp_path / "sym-stage.pptx"
    sym_stage.symlink_to(staged_path)
    refused_sym = _save_binary(grant_id, deck, str(sym_stage), "act-sym")
    assert refused_sym["status"] == "refused"
    assert refused_sym["refusal"] == "stage_invalid"

    # C44 link turning read-only between Begin and Save refuses publication!
    monkeypatch.setattr(
        file_edit,
        "linked_workspace_roots",
        lambda: [(os.path.realpath(tmp_path), "read-only")],
    )
    refused_ro = _save_binary(grant_id, deck, str(staged_path), "act-ro")
    assert refused_ro["status"] == "refused"
    assert refused_ro["refusal"] == "not_admitted"
    assert deck.read_bytes() == original

    # Restore writable C44 link, then simulate external disk modification -> stale refusal.
    monkeypatch.setattr(
        file_edit,
        "linked_workspace_roots",
        lambda: [(os.path.realpath(tmp_path), "ask")],
    )
    deck.write_bytes(b"PK\x03\x04\x00\x00external-change")
    refused_stale = _save_binary(grant_id, deck, str(staged_path), "act-stale")
    assert refused_stale["status"] == "refused"
    assert refused_stale["refusal"] == "stale"
    assert deck.read_bytes() == b"PK\x03\x04\x00\x00external-change"


def test_discard_binary_deletes_staging_dir_and_revokes_grant(tmp_path):
    deck = tmp_path / "discard.pptx"
    original = b"PK\x03\x04\x00\x00keep-me"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staging_dir = staged_path.parent
    assert staging_dir.is_dir()

    # Wrong visit id cannot discard another visit's grant.
    wrong = _discard_binary(grant_id, visit_id="other-visit")
    assert wrong["discarded"] is False
    assert staged_path.exists()

    # Valid discard removes staging dir and revokes grant.
    discarded = _discard_binary(grant_id, visit_id=VISIT)
    assert discarded["discarded"] is True
    assert not staged_path.exists()
    assert not staging_dir.exists()

    with pytest.raises(PermissionError):
        file_edit.verify_binary_staged_path(grant_id, str(staged_path))

    # Subsequent save with revoked grant is refused as retired.
    retired = _save_binary(grant_id, deck, str(staged_path), "act-after-discard")
    assert retired["status"] == "refused"
    assert retired["refusal"] == "retired"
    assert deck.read_bytes() == original


def test_taint_binary_edit_grant_refuses_save_and_allows_discard(tmp_path):
    deck = tmp_path / "tainted.pptx"
    original = b"PK\x03\x04\x00\x00clean"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staged_path.write_bytes(b"PK\x03\x04\x00\x00unknown-stage")

    assert file_edit.get_binary_edit_grant_taint(grant_id) is None
    file_edit.taint_binary_edit_grant(grant_id, "Staged presentation is in an unknown state.")
    assert (
        file_edit.get_binary_edit_grant_taint(grant_id)
        == "Staged presentation is in an unknown state."
    )

    refused = _save_binary(grant_id, deck, str(staged_path), "act-tainted")
    assert refused["status"] == "refused"
    assert refused["refusal"] == "stage_invalid"
    assert "unknown state" in (refused["message"] or "").lower()
    assert deck.read_bytes() == original

    discarded = _discard_binary(grant_id, visit_id=VISIT)
    assert discarded["discarded"] is True
    assert not staged_path.exists()
    assert file_edit.get_binary_edit_grant_taint(grant_id) is None


def test_hold_binary_stage_lock_blocks_concurrent_save_and_defers_discard(tmp_path):
    deck = tmp_path / "locked.pptx"
    original = b"PK\x03\x04\x00\x00original"
    updated = b"PK\x03\x04\x00\x00updated"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staging_dir = staged_path.parent

    with file_edit.hold_binary_stage_lock(grant_id, str(staged_path)) as held:
        assert held == staged_path
        # Concurrent save while stage_lock is held must refuse immediately without blocking.
        refused = _save_binary(grant_id, deck, str(staged_path), "act-while-held")
        assert refused["status"] == "refused"
        assert refused["refusal"] == "stage_invalid"
        assert "in progress" in (refused["message"] or "").lower()
        assert deck.read_bytes() == original

        # Atomic replacement works while stage_lock is held.
        file_edit.atomic_replace_binary_staged_file(grant_id, str(staged_path), updated)
        assert staged_path.read_bytes() == updated

    # Once stage_lock is released, save succeeds cleanly.
    saved = _save_binary(grant_id, deck, str(staged_path), "act-after-release")
    assert saved["status"] == "saved"
    assert deck.read_bytes() == updated
    assert not staging_dir.exists()

    # Now test discard while hold_binary_stage_lock is held: deferred cleanup until lock exit.
    _open_in_files(deck)
    opened2 = _begin_binary(deck)
    grant_id2 = opened2["grant_id"]
    staged_path2 = Path(opened2["staged_path"])
    staging_dir2 = staged_path2.parent

    with file_edit.hold_binary_stage_lock(grant_id2, str(staged_path2)):
        discarded = _discard_binary(grant_id2, visit_id=VISIT)
        assert discarded["discarded"] is True
        # Staging dir stays intact while the in-flight op still holds stage_lock.
        assert staging_dir2.is_dir()
        # Any subsequent save sees the revoked grant as retired.
        retired = _save_binary(grant_id2, deck, str(staged_path2), "act-after-deferred-discard")
        assert retired["status"] == "refused"
        assert retired["refusal"] == "retired"

    # As soon as hold_binary_stage_lock exits, finally cleans up staging_dir2.
    assert not staged_path2.exists()
    assert not staging_dir2.exists()


def test_atomic_replace_binary_staged_file_keeps_staged_intact_on_short_write(tmp_path, monkeypatch):
    deck = tmp_path / "atomic-stage.pptx"
    original = b"PK\x03\x04\x00\x00initial-stage-bytes"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])

    monkeypatch.setattr(file_edit.os, "write", lambda _fd, _buf: 0)
    with pytest.raises(OSError, match="Short write"):
        file_edit.atomic_replace_binary_staged_file(
            grant_id, str(staged_path), b"PK\x03\x04\x00\x00replacement"
        )
    # Must never truncate staged_path in place on write failure.
    assert staged_path.read_bytes() == original

"""Tests for the C30 binary-safe workspace file edit door (50 MiB cap).

Exercises the real command registry (`dispatch`) against real files on disk:
- binary file read returns `binary=True` + exact `size_bytes` and records visit admission
- `workspace.begin_staged_binary_file_edit` enforces visit admission, C44 read-only links,
  symlinks, hard links, 50 MiB cap, and writable/metadata invariants without UTF-8 decode
- private host-owned staging copy (`0o600` in `0o700` dir) isolates edits so the
  original file stays byte-identical until confirmed save
- `workspace.save_staged_binary_file_edit` rejects unconfirmed calls, forged/symlinked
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
import threading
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
            "workspace.begin_staged_binary_file_edit",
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
            "workspace.save_staged_binary_file_edit",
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


def test_discard_owner_handoff_window_never_leaks_staging_dir(tmp_path):
    """Reviewer's P2 control: Discard arriving after stage_owner_active=False but before
    stage_lock.release() waits for stage_lock and deletes staging_dir + undo files."""
    deck = tmp_path / "handoff.pptx"
    original = b"PK\x03\x04\x00\x00original-handoff-bytes"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    assert opened["editable"] is True
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staging_dir = staged_path.parent
    history_dir = staging_dir / "history"
    history_dir.mkdir()
    snap = history_dir / "snap-1.pptx"
    last_good = history_dir / "last_good.pptx"
    snap.write_bytes(b"undo-snapshot")
    last_good.write_bytes(b"last-good-snapshot")

    with file_edit._lock:
        grant = file_edit._state.binary_grants[grant_id]
        assert grant.stage_owner_active is False

    # Simulate the exact handoff window in _release_binary_stage_lock:
    # owner already cleared stage_owner_active = False under _lock,
    # and still holds grant.stage_lock right before calling release().
    assert grant.stage_lock.acquire(blocking=False)

    discard_results: list[dict] = []
    discard_done = threading.Event()

    def run_discard() -> None:
        try:
            discard_results.append(_discard_binary(grant_id, visit_id=VISIT))
        finally:
            discard_done.set()

    t = threading.Thread(target=run_discard, daemon=True)
    t.start()

    # Discard must wait on stage_lock (must not unlink while owner holds stage_lock)
    # and must NOT hold file_edit._lock while waiting.
    assert not discard_done.wait(timeout=0.05)
    assert staging_dir.is_dir()
    assert staged_path.is_file()
    assert snap.is_file()
    assert last_good.is_file()
    with file_edit._lock:
        assert grant_id not in file_edit._state.binary_grants
        assert grant.discard_requested is True

    # Now owner finishes stage_lock.release(); Discard completes cleanup.
    grant.stage_lock.release()
    assert discard_done.wait(timeout=5)
    t.join(timeout=5)
    assert not t.is_alive()

    assert len(discard_results) == 1
    assert discard_results[0]["discarded"] is True
    assert not staging_dir.exists()
    assert not staged_path.exists()
    assert not snap.exists()
    assert not last_good.exists()
    assert deck.read_bytes() == original

    retired = _save_binary(grant_id, deck, str(staged_path), "act-after-handoff-discard")
    assert retired["status"] == "refused"
    assert retired["refusal"] == "retired"


def test_concurrent_discard_during_active_save_defers_cleanup_to_save_finalizer(
    tmp_path, monkeypatch
):
    """Concurrent Discard during active save_binary_file_edit returns immediately without
    unlinking mid-I/O, and Save's _release_binary_stage_lock deletes staging_dir on exit."""
    deck = tmp_path / "save-discard-race.pptx"
    original = b"PK\x03\x04\x00\x00original-save-race"
    updated = b"PK\x03\x04\x00\x00updated-save-race"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    assert opened["editable"] is True
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staging_dir = staged_path.parent
    staged_path.write_bytes(updated)
    history_dir = staging_dir / "history"
    history_dir.mkdir()
    (history_dir / "last_good.pptx").write_bytes(updated)

    entered = threading.Event()
    resume = threading.Event()
    save_results: list[dict] = []
    save_errors: list[BaseException] = []

    def paused_failing_after_staging(grant) -> None:
        assert isinstance(grant, file_edit._BinaryGrant)
        with file_edit._lock:
            assert grant.stage_owner_active is True
        assert grant.stage_lock.locked()
        entered.set()
        assert resume.wait(timeout=5)
        raise OSError("injected failure after staging")

    monkeypatch.setattr(file_edit, "_after_staging", paused_failing_after_staging)

    def run_save() -> None:
        try:
            save_results.append(
                _save_binary(grant_id, deck, str(staged_path), "act-save-during-discard")
            )
        except BaseException as exc:  # noqa: BLE001
            save_errors.append(exc)

    t = threading.Thread(target=run_save, daemon=True)
    t.start()
    assert entered.wait(timeout=5)

    # Discard runs concurrently while Save holds stage_lock with stage_owner_active=True.
    discard_res = _discard_binary(grant_id, visit_id=VISIT)
    assert discard_res["discarded"] is True
    # Must NOT unlink staging_dir while Save still holds stage_lock.
    assert staging_dir.is_dir()
    assert staged_path.is_file()

    # Let Save resume and exit via its failure path.
    resume.set()
    t.join(timeout=5)
    assert not t.is_alive()

    assert not save_errors
    assert len(save_results) == 1
    assert save_results[0]["status"] == "failed"

    # Save's _release_binary_stage_lock must have cleaned up staging_dir and released lock.
    assert not staging_dir.exists()
    assert not staged_path.exists()
    assert deck.read_bytes() == original
    with file_edit._lock:
        assert grant_id not in file_edit._state.binary_grants
    retired = _save_binary(grant_id, deck, str(staged_path), "act-after-failed-save-discard")
    assert retired["status"] == "refused"
    assert retired["refusal"] == "retired"


def test_discard_before_save_rename_never_allows_overwrite(tmp_path, monkeypatch):
    """P1 control 1: Discard before Save enters commit lock refuses Save as retired;
    conversely, once Save enters commit lock and reaches os.replace, Discard cannot win."""
    from concurrent.futures import ThreadPoolExecutor, TimeoutError

    deck = tmp_path / "discard-vs-save.pptx"
    original = b"PK\x03\x04\x00\x00original-bytes"
    updated = b"PK\x03\x04\x00\x00updated-bytes"
    deck.write_bytes(original)

    # Part A: Pause Save inside _after_staging (just before commit with _lock / rename).
    _open_in_files(deck)
    opened = _begin_binary(deck)
    assert opened["editable"] is True
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staging_dir = staged_path.parent
    staged_path.write_bytes(updated)

    at_after_staging = threading.Event()
    resume_save = threading.Event()

    def paused_after_staging(grant) -> None:
        assert isinstance(grant, file_edit._BinaryGrant)
        at_after_staging.set()
        assert resume_save.wait(timeout=5)

    monkeypatch.setattr(file_edit, "_after_staging", paused_after_staging)

    with ThreadPoolExecutor(max_workers=2) as pool:
        saving = pool.submit(_save_binary, grant_id, deck, str(staged_path), "act-discard-first")
        assert at_after_staging.wait(timeout=5)

        discarded = _discard_binary(grant_id, visit_id=VISIT)
        assert discarded["discarded"] is True
        assert deck.read_bytes() == original

        resume_save.set()
        saved = saving.result(timeout=5)

    assert saved["status"] == "refused"
    assert saved["refusal"] == "retired"
    assert deck.read_bytes() == original
    assert not staging_dir.exists()
    assert not list(tmp_path.glob(".lens-save-*"))

    # Part B: Reverse ordering — Save enters commit lock and reaches os.replace first;
    # Discard arriving concurrently must wait on _lock and return discarded=False.
    monkeypatch.setattr(file_edit, "_after_staging", lambda _grant: None)
    _open_in_files(deck)
    opened2 = _begin_binary(deck)
    assert opened2["editable"] is True
    grant_id2 = opened2["grant_id"]
    staged_path2 = Path(opened2["staged_path"])
    staging_dir2 = staged_path2.parent
    staged_path2.write_bytes(updated)

    at_replace = threading.Event()
    resume_replace = threading.Event()
    real_replace = file_edit.os.replace

    def paused_replace(src, dst, *args, **kwargs):
        if Path(dst) == deck:
            at_replace.set()
            assert resume_replace.wait(timeout=5)
        return real_replace(src, dst, *args, **kwargs)

    monkeypatch.setattr(file_edit.os, "replace", paused_replace)

    with ThreadPoolExecutor(max_workers=2) as pool:
        saving2 = pool.submit(_save_binary, grant_id2, deck, str(staged_path2), "act-save-first")
        assert at_replace.wait(timeout=5)
        discarding2 = pool.submit(_discard_binary, grant_id2, VISIT)
        with pytest.raises(TimeoutError):
            discarding2.result(timeout=0.1)
        resume_replace.set()
        saved2 = saving2.result(timeout=5)
        discarded2 = discarding2.result(timeout=5)

    assert saved2["status"] == "saved"
    assert discarded2["discarded"] is False
    assert deck.read_bytes() == updated
    assert not staging_dir2.exists()


def test_two_grants_same_file_second_save_refused_stale(tmp_path, monkeypatch):
    """P1 control 2: Two grants A and B opened from the same baseline cannot both
    publish; once B saves, paused A is refused as stale and never overwrites B."""
    from concurrent.futures import ThreadPoolExecutor, TimeoutError

    deck = tmp_path / "two-grants.pptx"
    original = b"PK\x03\x04\x00\x00baseline"
    edit_a = b"PK\x03\x04\x00\x00edit-from-a"
    edit_b = b"PK\x03\x04\x00\x00edit-from-b"
    deck.write_bytes(original)

    _open_in_files(deck, "visit-a")
    grant_a = _begin_binary(deck, "visit-a")
    _open_in_files(deck, "visit-b")
    grant_b = _begin_binary(deck, "visit-b")
    assert grant_a["editable"] is True
    assert grant_b["editable"] is True

    Path(grant_a["staged_path"]).write_bytes(edit_a)
    Path(grant_b["staged_path"]).write_bytes(edit_b)

    at_after_staging_a = threading.Event()
    resume_a = threading.Event()

    def pause_a_only(grant) -> None:
        if grant.grant_id == grant_a["grant_id"]:
            at_after_staging_a.set()
            assert resume_a.wait(timeout=5)

    monkeypatch.setattr(file_edit, "_after_staging", pause_a_only)

    with ThreadPoolExecutor(max_workers=2) as pool:
        future_a = pool.submit(
            _save_binary,
            grant_a["grant_id"],
            deck,
            grant_a["staged_path"],
            "act-a",
            visit_id="visit-a",
        )
        assert at_after_staging_a.wait(timeout=5)

        res_b = _save_binary(
            grant_b["grant_id"],
            deck,
            grant_b["staged_path"],
            "act-b",
            visit_id="visit-b",
        )
        assert res_b["status"] == "saved"
        assert deck.read_bytes() == edit_b

        resume_a.set()
        res_a = future_a.result(timeout=5)

    assert res_a["status"] == "refused"
    assert res_a["refusal"] == "stale"
    assert deck.read_bytes() == edit_b
    assert not list(tmp_path.glob(".lens-save-*"))

    # Also verify two concurrent saves racing at os.replace serialize under _lock.
    monkeypatch.setattr(file_edit, "_after_staging", lambda _grant: None)
    deck.write_bytes(original)
    _open_in_files(deck, "visit-c")
    grant_c = _begin_binary(deck, "visit-c")
    _open_in_files(deck, "visit-d")
    grant_d = _begin_binary(deck, "visit-d")
    edit_c = b"PK\x03\x04\x00\x00edit-from-c"
    edit_d = b"PK\x03\x04\x00\x00edit-from-d"
    Path(grant_c["staged_path"]).write_bytes(edit_c)
    Path(grant_d["staged_path"]).write_bytes(edit_d)

    at_replace = threading.Event()
    resume_replace = threading.Event()
    real_replace = file_edit.os.replace

    def pause_first_replace(src, dst, *args, **kwargs):
        if Path(dst) == deck and not at_replace.is_set():
            at_replace.set()
            assert resume_replace.wait(timeout=5)
        return real_replace(src, dst, *args, **kwargs)

    monkeypatch.setattr(file_edit.os, "replace", pause_first_replace)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(
            _save_binary,
            grant_c["grant_id"],
            deck,
            grant_c["staged_path"],
            "act-c",
            visit_id="visit-c",
        )
        assert at_replace.wait(timeout=5)
        second = pool.submit(
            _save_binary,
            grant_d["grant_id"],
            deck,
            grant_d["staged_path"],
            "act-d",
            visit_id="visit-d",
        )
        with pytest.raises(TimeoutError):
            second.result(timeout=0.1)
        resume_replace.set()
        out_c = first.result(timeout=5)
        out_d = second.result(timeout=5)

    outcomes = [out_c, out_d]
    assert [o["status"] for o in outcomes].count("saved") == 1, outcomes
    assert [o["refusal"] for o in outcomes if o["status"] == "refused"] == ["stale"]
    expected = edit_c if out_c["status"] == "saved" else edit_d
    assert deck.read_bytes() == expected


def test_save_binary_idempotency_receipt_atomic_during_directory_sync(tmp_path, monkeypatch):
    """Control 3: Grant retirement and _record_binary are atomic with os.replace and
    _sync_directory under _lock; a replay during sync returns replayed=True, never retired."""
    from concurrent.futures import ThreadPoolExecutor, TimeoutError

    deck = tmp_path / "sync-atomic.pptx"
    original = b"PK\x03\x04\x00\x00orig"
    updated = b"PK\x03\x04\x00\x00synced"
    deck.write_bytes(original)

    _open_in_files(deck)
    opened = _begin_binary(deck)
    grant_id = opened["grant_id"]
    staged_path = Path(opened["staged_path"])
    staged_path.write_bytes(updated)

    in_sync = threading.Event()
    resume_sync = threading.Event()
    real_sync = file_edit._sync_directory

    def paused_sync(folder: str) -> None:
        real_sync(folder)
        if Path(folder) == tmp_path and not in_sync.is_set():
            in_sync.set()
            assert resume_sync.wait(timeout=5)

    monkeypatch.setattr(file_edit, "_sync_directory", paused_sync)

    with ThreadPoolExecutor(max_workers=3) as pool:
        first = pool.submit(_save_binary, grant_id, deck, str(staged_path), "act-sync-1")
        assert in_sync.wait(timeout=5)

        replay_during_sync = pool.submit(
            _save_binary, grant_id, deck, str(staged_path), "act-sync-1"
        )
        discard_during_sync = pool.submit(_discard_binary, grant_id, VISIT)
        with pytest.raises(TimeoutError):
            replay_during_sync.result(timeout=0.1)
        with pytest.raises(TimeoutError):
            discard_during_sync.result(timeout=0.1)

        resume_sync.set()
        res_first = first.result(timeout=5)
        res_replay = replay_during_sync.result(timeout=5)
        res_discard = discard_during_sync.result(timeout=5)

    assert res_first["status"] == "saved"
    assert res_first["written"] is True
    assert res_first["replayed"] is False
    assert res_replay["status"] == "saved"
    assert res_replay["replayed"] is True
    assert res_replay["sha256"] == hashlib.sha256(updated).hexdigest()
    assert res_discard["discarded"] is False
    assert deck.read_bytes() == updated

    # Verify uncertain durability sync failure still retires grant atomically with receipt.
    _open_in_files(deck)
    opened2 = _begin_binary(deck)
    grant_id2 = opened2["grant_id"]
    staged_path2 = Path(opened2["staged_path"])
    updated2 = b"PK\x03\x04\x00\x00uncertain-sync"
    staged_path2.write_bytes(updated2)

    def failing_sync(_folder: str) -> None:
        raise OSError("simulated dir sync failure")

    monkeypatch.setattr(file_edit, "_sync_directory", failing_sync)
    res_uncertain = _save_binary(grant_id2, deck, str(staged_path2), "act-sync-fail")
    assert res_uncertain["status"] == "uncertain"
    assert res_uncertain["written"] is True
    assert deck.read_bytes() == updated2
    with file_edit._lock:
        assert grant_id2 not in file_edit._state.binary_grants

    res_uncertain_replay = _save_binary(grant_id2, deck, str(staged_path2), "act-sync-fail")
    assert res_uncertain_replay["status"] == "uncertain"
    assert res_uncertain_replay["replayed"] is True
    assert res_uncertain_replay["sha256"] == hashlib.sha256(updated2).hexdigest()


def test_discarding_second_view_does_not_invalidate_first_views_grant(tmp_path):
    """Worker catch 1: View B discarding must NEVER bump file generation or invalidate View A."""
    deck = tmp_path / "two-views-discard.pptx"
    original = b"PK\x03\x04\x00\x00original"
    edit_a = b"PK\x03\x04\x00\x00edit-a"
    deck.write_bytes(original)
    canonical = os.path.realpath(deck)

    _open_in_files(deck, "visit-a")
    grant_a = _begin_binary(deck, "visit-a")
    _open_in_files(deck, "visit-b")
    grant_b = _begin_binary(deck, "visit-b")
    assert grant_a["editable"] is True
    assert grant_b["editable"] is True

    Path(grant_a["staged_path"]).write_bytes(edit_a)

    discarded_b = _discard_binary(grant_b["grant_id"], visit_id="visit-b")
    assert discarded_b["discarded"] is True
    assert not Path(grant_b["staged_path"]).parent.exists()
    with file_edit._lock:
        assert file_edit._state.file_generations.get(canonical, 0) == 0

    saved_a = _save_binary(
        grant_a["grant_id"],
        deck,
        grant_a["staged_path"],
        "act-a-after-b-discard",
        visit_id="visit-a",
    )
    assert saved_a["status"] == "saved"
    assert deck.read_bytes() == edit_a
    with file_edit._lock:
        assert file_edit._state.file_generations.get(canonical, 0) == 1


def test_mid_begin_concurrent_save_bumps_generation_and_declines_begin(tmp_path, monkeypatch):
    """Worker catch 2: A committed save mid-begin bumps generation so begin declines and cleans staging_dir."""
    from concurrent.futures import ThreadPoolExecutor

    deck = tmp_path / "mid-begin-race.pptx"
    original = b"PK\x03\x04\x00\x00original-begin"
    edit_a = b"PK\x03\x04\x00\x00edit-a-during-begin"
    deck.write_bytes(original)

    _open_in_files(deck, "visit-a")
    grant_a = _begin_binary(deck, "visit-a")
    assert grant_a["editable"] is True
    Path(grant_a["staged_path"]).write_bytes(edit_a)

    _open_in_files(deck, "visit-b")

    staging_root = tmp_path / "private-staging-root"
    staging_root.mkdir()
    monkeypatch.setattr(file_edit, "_binary_staging_root", lambda: staging_root)

    in_begin_staging = threading.Event()
    resume_begin = threading.Event()
    real_safe_suffix = file_edit._safe_staging_suffix

    def paused_safe_suffix(path: str) -> str:
        if not in_begin_staging.is_set():
            in_begin_staging.set()
            assert resume_begin.wait(timeout=5)
        return real_safe_suffix(path)

    monkeypatch.setattr(file_edit, "_safe_staging_suffix", paused_safe_suffix)

    with ThreadPoolExecutor(max_workers=2) as pool:
        beginning_b = pool.submit(_begin_binary, deck, "visit-b")
        assert in_begin_staging.wait(timeout=5)
        assert list(staging_root.iterdir())  # staging_dir was already created for B

        saved_a = _save_binary(
            grant_a["grant_id"],
            deck,
            grant_a["staged_path"],
            "act-save-during-begin",
            visit_id="visit-a",
        )
        assert saved_a["status"] == "saved"
        assert deck.read_bytes() == edit_a

        resume_begin.set()
        res_b = beginning_b.result(timeout=5)

    assert res_b["editable"] is False
    assert "changed while opening" in (res_b["reason"] or "").lower()
    assert res_b["grant_id"] is None
    assert list(staging_root.iterdir()) == []
    with file_edit._lock:
        assert file_edit._state.binary_grants == {}


def test_save_binary_already_in_place_atomic_and_generation_checked(tmp_path, monkeypatch):
    """Worker catch 3: state=='already' checks generation CAS, retires atomically with receipt,
    and cleans staging_dir even when _confirm_durable returns False (uncertain)."""
    deck = tmp_path / "already-in-place.pptx"
    original = b"PK\x03\x04\x00\x00same-bytes"
    deck.write_bytes(original)

    # Case 1: Two views open baseline; View B writes identical bytes via normal save
    # (bumping generation to 1); View A with identical staged bytes must refuse stale!
    _open_in_files(deck, "visit-a")
    grant_a = _begin_binary(deck, "visit-a")
    _open_in_files(deck, "visit-b")
    grant_b = _begin_binary(deck, "visit-b")
    same_updated = b"PK\x03\x04\x00\x00identical-edit"
    Path(grant_a["staged_path"]).write_bytes(same_updated)
    Path(grant_b["staged_path"]).write_bytes(same_updated)

    res_b = _save_binary(
        grant_b["grant_id"], deck, grant_b["staged_path"], "act-b-same", visit_id="visit-b"
    )
    assert res_b["status"] == "saved"

    res_a = _save_binary(
        grant_a["grant_id"], deck, grant_a["staged_path"], "act-a-same", visit_id="visit-a"
    )
    assert res_a["status"] == "refused"
    assert res_a["refusal"] == "stale"

    # Case 2: Unchanged generation with matching bytes written in-place (preserving inode)
    # and _confirm_durable=False hits state=='already', retires grant atomically with
    # uncertain receipt, and cleans staging_dir.
    _open_in_files(deck, "visit-c")
    grant_c = _begin_binary(deck, "visit-c")
    staging_dir_c = Path(grant_c["staged_path"]).parent
    already_bytes = b"PK\x03\x04\x00\x00already-on-disk"
    Path(grant_c["staged_path"]).write_bytes(already_bytes)
    deck.write_bytes(already_bytes)
    monkeypatch.setattr(file_edit, "_confirm_durable", lambda _path: False)

    res_c = _save_binary(
        grant_c["grant_id"], deck, grant_c["staged_path"], "act-already-uncertain", visit_id="visit-c"
    )
    assert res_c["status"] == "uncertain"
    assert res_c["written"] is False
    assert not staging_dir_c.exists()
    with file_edit._lock:
        assert grant_c["grant_id"] not in file_edit._state.binary_grants

    replay_c = _save_binary(
        grant_c["grant_id"], deck, grant_c["staged_path"], "act-already-uncertain", visit_id="visit-c"
    )
    assert replay_c["status"] == "uncertain"
    assert replay_c["replayed"] is True

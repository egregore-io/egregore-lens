"""Failure atomicity, receipts and the promised text at the workspace edit door.

The door stages the complete bytes beside the file, keeps its metadata,
syncs, re-checks the target and version, then publishes with one rename.
A failure before publication leaves the original byte-identical and says
so; a failure after publication is reported as uncertain, never retried.
"""

from __future__ import annotations

import errno
import os
import stat
import subprocess
from pathlib import Path

import pytest

from lens.domains.workspace import file_edit

BOM = b"\xef\xbb\xbf"


@pytest.fixture(autouse=True)
def _fresh_door():
    file_edit.reset_for_tests()
    yield
    file_edit.reset_for_tests()


def _begin(path: Path):
    return file_edit.begin_file_edit(str(path))


def _save(grant, path: Path, text: str, action: str = "edit-1"):
    return file_edit.save_file_edit(
        grant_id=grant.grant_id,
        raw_path=str(path),
        content=text,
        action_id=action,
        confirmed=True,
    )


def _staging_leftovers(folder: Path) -> list[str]:
    return sorted(name for name in os.listdir(folder) if ".lens-save-" in name)


def test_a_failure_before_publication_leaves_the_original_and_says_so(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"old notes\n")
    before = os.stat(path)
    grant = _begin(path)

    def failing_fsync(fd):
        raise OSError(errno.EIO, "test device error")

    monkeypatch.setattr(file_edit.os, "fsync", failing_fsync)
    receipt = _save(grant, path, "new notes\n")

    assert receipt.status == "failed"
    assert receipt.written is False
    assert "unchanged" in receipt.message
    assert path.read_bytes() == b"old notes\n"
    assert os.stat(path).st_ino == before.st_ino
    assert _staging_leftovers(tmp_path) == []


def test_an_uncertain_outcome_after_publication_is_kept_and_never_rewritten(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"old\n")
    grant = _begin(path)
    publishes: list[tuple[str, str]] = []
    real_replace = file_edit.os.replace

    def counting_replace(src, dst):
        if os.fspath(dst) == str(path):
            publishes.append((str(src), str(dst)))
        real_replace(src, dst)

    def failing_directory_sync(_folder):
        raise OSError(errno.EIO, "test directory sync error")

    monkeypatch.setattr(file_edit.os, "replace", counting_replace)
    monkeypatch.setattr(file_edit, "_sync_directory", failing_directory_sync)

    receipt = _save(grant, path, "new\n", action="once")
    assert receipt.status == "uncertain"
    assert receipt.written is True
    assert "could not confirm" in receipt.message
    assert path.read_bytes() == b"new\n"

    replay = _save(grant, path, "new\n", action="once")
    assert replay.status == "uncertain"
    assert replay.replayed is True
    # Matching bytes prove presence, not durability: a fresh retry stays uncertain.
    retry = _save(grant, path, "new\n", action="retry")
    assert (retry.status, retry.written) == ("uncertain", False)
    assert len(publishes) == 1

    # Once a sync succeeds, the retry positively confirms durability: still no second rename.
    monkeypatch.undo()
    monkeypatch.setattr(file_edit.os, "replace", counting_replace)
    confirmed = _save(grant, path, "new\n", action="retry-after-recovery")
    assert (confirmed.status, confirmed.written) == ("saved", False)
    assert len(publishes) == 1


def test_a_successful_save_publishes_atomically_and_keeps_the_mode(tmp_path):
    path = tmp_path / "notes.md"
    path.write_bytes(b"old\n")
    os.chmod(path, 0o640)
    before = os.stat(path)
    grant = _begin(path)

    receipt = _save(grant, path, "new\n")
    after = os.stat(path)
    assert (receipt.status, receipt.written) == ("saved", True)
    assert path.read_bytes() == b"new\n"
    assert stat.S_IMODE(after.st_mode) == 0o640
    assert after.st_ino != before.st_ino  # a new file replaced the old one in one step
    assert _staging_leftovers(tmp_path) == []


def test_user_extended_attributes_are_kept(tmp_path):
    path = tmp_path / "notes.md"
    path.write_bytes(b"old\n")
    try:
        os.setxattr(path, "user.lens_test", b"kept")
    except OSError:
        pytest.skip("this filesystem has no user extended attributes")
    grant = _begin(path)
    assert grant.editable is True
    assert _save(grant, path, "new\n").status == "saved"
    assert os.getxattr(path, "user.lens_test") == b"kept"


def test_multiply_linked_files_are_declined_and_refused(tmp_path):
    shared = tmp_path / "shared.md"
    shared.write_bytes(b"text\n")
    os.link(shared, tmp_path / "other-name.md")
    declined = _begin(shared)
    assert declined.editable is False
    assert "hard link" in declined.reason

    single = tmp_path / "single.md"
    single.write_bytes(b"text\n")
    grant = _begin(single)
    os.link(single, tmp_path / "linked-later.md")
    receipt = _save(grant, single, "draft\n")
    assert (receipt.status, receipt.refusal) == ("refused", "linked")
    assert single.read_bytes() == b"text\n"


def test_an_owner_the_door_cannot_keep_is_declined(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"text\n")
    owner = os.stat(path).st_uid
    monkeypatch.setattr(file_edit.os, "geteuid", lambda: owner + 1 if owner else 4242)
    declined = _begin(path)
    assert declined.editable is False
    assert "owner" in declined.reason


def test_a_change_between_staging_and_publication_is_refused(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"opened\n")
    grant = _begin(path)

    def external_editor_writes(_grant):
        path.write_bytes(b"written by another editor\n")

    monkeypatch.setattr(file_edit, "_after_staging", external_editor_writes)
    receipt = _save(grant, path, "draft\n")
    assert (receipt.status, receipt.refusal) == ("refused", "stale")
    assert path.read_bytes() == b"written by another editor\n"
    assert _staging_leftovers(tmp_path) == []


def test_a_true_replay_returns_the_original_receipt_and_another_request_is_refused(tmp_path):
    path = tmp_path / "notes.md"
    path.write_bytes(b"one\n")
    other = tmp_path / "other.md"
    other.write_bytes(b"one\n")
    grant = _begin(path)
    other_grant = _begin(other)

    first = _save(grant, path, "two\n", action="a-1")
    replay = _save(grant, path, "two\n", action="a-1")
    assert first.status == "saved" and first.replayed is False
    assert replay.replayed is True
    assert (replay.status, replay.path, replay.size_bytes, replay.written) == (
        first.status,
        first.path,
        first.size_bytes,
        first.written,
    )
    reused = _save(other_grant, other, "two\n", action="a-1")
    assert (reused.status, reused.refusal) == ("refused", "action_reused")
    assert other.read_bytes() == b"one\n"


def test_the_output_ceiling_counts_the_bom(tmp_path, monkeypatch):
    monkeypatch.setattr(file_edit, "MAX_EDIT_BYTES", 16)
    path = tmp_path / "bom.txt"
    path.write_bytes(BOM + b"0123456\n")  # 11 bytes
    grant = _begin(path)
    assert grant.editable is True

    over = _save(grant, path, "0123456789abc\n", action="over")  # 3 + 14 = 17 bytes
    assert (over.status, over.refusal) == ("refused", "too_large")
    fits = _save(grant, path, "0123456789ab\n", action="fits")  # 3 + 13 = 16 bytes
    assert fits.status == "saved"
    assert path.read_bytes() == BOM + b"0123456789ab\n"


def test_a_grown_file_is_never_judged_by_its_prefix(tmp_path, monkeypatch):
    monkeypatch.setattr(file_edit, "MAX_EDIT_BYTES", 16)
    path = tmp_path / "notes.md"
    path.write_bytes(b"short\n")
    grant = _begin(path)
    intended = "intended text\n"
    # Another program wrote the intended bytes plus more: the prefix matches, the file does not.
    path.write_bytes(intended.encode() + b"and a long tail beyond the bound\n")
    receipt = _save(grant, path, intended)
    assert (receipt.status, receipt.refusal) == ("refused", "stale")
    assert path.read_bytes().endswith(b"beyond the bound\n")


@pytest.mark.parametrize(
    ("original", "draft"),
    [
        (b"a\r\nb\r\n", "a\nb\n"),  # CRLF file, LF draft
        (b"a\nb\n", "a\r\nb\n"),  # mixed draft
        (BOM + b"a\n", "\ufeffa\n"),  # a second byte-order mark
        (b"a\n", "a\x00\n"),  # binary content in a text file
    ],
)
def test_the_door_holds_the_promised_text_policy(tmp_path, original, draft):
    path = tmp_path / "policy.txt"
    path.write_bytes(original)
    grant = _begin(path)
    assert grant.editable is True
    receipt = _save(grant, path, draft)
    assert (receipt.status, receipt.refusal) == ("refused", "text_policy")
    assert path.read_bytes() == original


def test_a_permission_change_while_saving_is_not_overwritten(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"opened\n")
    os.chmod(path, 0o644)
    grant = _begin(path)

    def owner_tightens_permissions(_grant):
        os.chmod(path, 0o600)

    monkeypatch.setattr(file_edit, "_after_staging", owner_tightens_permissions)
    receipt = _save(grant, path, "draft\n")
    assert receipt.status == "refused"
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert path.read_bytes() == b"opened\n"
    assert _staging_leftovers(tmp_path) == []


def test_writability_is_checked_again_at_publication(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"opened\n")
    grant = _begin(path)

    def made_read_only(_grant):
        os.chmod(path, 0o444)

    monkeypatch.setattr(file_edit, "_after_staging", made_read_only)
    receipt = _save(grant, path, "draft\n")
    assert receipt.status == "refused"
    assert path.read_bytes() == b"opened\n"
    assert _staging_leftovers(tmp_path) == []


def test_a_failed_rename_leaves_no_staging_file(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"opened\n")
    grant = _begin(path)

    def failing_replace(_src, _dst):
        raise OSError(errno.EXDEV, "test cross-device rename")

    monkeypatch.setattr(file_edit.os, "replace", failing_replace)
    receipt = _save(grant, path, "draft\n")
    assert receipt.status == "failed"
    assert "unchanged" in receipt.message
    assert path.read_bytes() == b"opened\n"
    assert _staging_leftovers(tmp_path) == []


def test_an_existing_access_acl_is_kept_exactly(tmp_path):
    path = tmp_path / "notes.md"
    path.write_bytes(b"old\n")
    subprocess.run(["setfacl", "-m", f"u:{os.getuid()}:r--", str(path)], check=True)
    acl_before = os.getxattr(path, "system.posix_acl_access")
    mode_before = stat.S_IMODE(os.stat(path).st_mode)
    grant = _begin(path)
    assert grant.editable is True, grant.reason
    assert _save(grant, path, "new\n").status == "saved"
    assert os.getxattr(path, "system.posix_acl_access") == acl_before
    assert stat.S_IMODE(os.stat(path).st_mode) == mode_before
    assert path.read_bytes() == b"new\n"


def _fail_closing_staged(monkeypatch):
    """Make closing the staging file (and only it) report a late write error."""
    staged: list[int] = []
    original_stage = file_edit._stage

    def stage(*args):
        name, fd = original_stage(*args)
        staged.append(fd)
        return name, fd

    real_close = os.close

    def close(fd):
        real_close(fd)
        if fd in staged:
            staged.remove(fd)
            raise OSError(errno.EIO, "late write-back error")

    monkeypatch.setattr(file_edit, "_stage", stage)
    monkeypatch.setattr(file_edit.os, "close", close)


def test_a_staging_close_error_stops_before_publication(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"original\n")
    before = os.stat(path)
    grant = _begin(path)
    renames: list[str] = []
    real_replace = file_edit.os.replace
    monkeypatch.setattr(file_edit.os, "replace", lambda src, dst: (renames.append(str(dst)), real_replace(src, dst)))
    _fail_closing_staged(monkeypatch)

    receipt = _save(grant, path, "draft\n")
    assert (receipt.status, receipt.written) == ("failed", False)
    assert "unchanged" in receipt.message
    assert renames == []
    assert os.stat(path).st_ino == before.st_ino
    assert path.read_bytes() == b"original\n"
    assert _staging_leftovers(tmp_path) == []


def test_cleanup_runs_when_closing_the_stage_during_a_refusal_raises(tmp_path, monkeypatch):
    path = tmp_path / "notes.md"
    path.write_bytes(b"opened\n")
    grant = _begin(path)
    _fail_closing_staged(monkeypatch)

    def external_editor_writes(_grant):
        path.write_bytes(b"written by another editor\n")

    monkeypatch.setattr(file_edit, "_after_staging", external_editor_writes)
    receipt = _save(grant, path, "draft\n")
    assert (receipt.status, receipt.refusal) == ("refused", "stale")
    assert path.read_bytes() == b"written by another editor\n"
    assert _staging_leftovers(tmp_path) == []

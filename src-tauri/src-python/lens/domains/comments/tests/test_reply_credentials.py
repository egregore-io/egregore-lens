"""Credential files: durable ordering, ownership and symlink checks, crash
points, reconciliation under the writer lock, and the data-home binding
(a cloned data home never honours another home's capability).

No credential value is ever printed: tokens are read from files inside the
test, and captured output is asserted not to contain them.
"""
from __future__ import annotations

import os
import shutil
import sqlite3
import stat
import threading
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    admit,
    db_rows,
    defaults,
    read_token,
    reply,
    scenario,
    store,
    use_data_home,
)


def _credentials_dir(home: Path) -> Path:
    return home / "comment-reply" / "credentials"


def _reconcile() -> Any:
    from lens.domains.comments.capabilities import reconcile_reply_credentials

    return reconcile_reply_credentials()


def _refused(code: str, call: Any) -> None:
    from lens.domains.comments.capabilities import ReplyRefused

    with pytest.raises(ReplyRefused) as refused:
        call()
    assert refused.value.code == code


# ---------------------------------------------------------------------------
# Files and directories
# ---------------------------------------------------------------------------

def test_credentials_are_private_files_in_private_directories(store):
    s = scenario(store)
    result = admit(store["db"], s["entry"].id, defaults(s, "paul"))
    folder = _credentials_dir(store["home"])
    for path in (folder.parent, folder):
        st = os.lstat(path)
        assert stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o700 and st.st_uid == os.geteuid()
    for row in result.recipients:
        st = os.lstat(row.credential_path)
        assert stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600
        assert len(read_token(row.credential_path)) == 32


@pytest.mark.parametrize("problem", ["symlinked_directory", "group_readable_home", "group_readable_directory"])
def test_unsafe_directories_refuse_issuance(store, problem, tmp_path):
    s = scenario(store)
    folder = _credentials_dir(store["home"])
    if problem == "symlinked_directory":
        elsewhere = tmp_path / "elsewhere"
        elsewhere.mkdir(mode=0o700)
        folder.parent.mkdir(mode=0o700)
        os.symlink(elsewhere, folder)
    elif problem == "group_readable_home":
        os.chmod(store["home"], 0o750)
    else:
        folder.mkdir(mode=0o700, parents=True)
        os.chmod(folder, 0o750)
    with pytest.raises(RuntimeError, match="credential directory|data home"):
        admit(store["db"], s["entry"].id, defaults(s, "paul"))
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    os.chmod(store["home"], 0o700)


# ---------------------------------------------------------------------------
# Crash points
# ---------------------------------------------------------------------------

def test_crash_before_any_file_leaves_nothing(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)

    def crash(*_args: Any, **_kwargs: Any) -> None:
        raise OSError("crash before the first file")

    monkeypatch.setattr(caps, "_write_credential_file", crash)
    with pytest.raises(OSError):
        admit(store["db"], s["entry"].id, defaults(s, "paul"))
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    folder = _credentials_dir(store["home"])
    assert not folder.exists() or os.listdir(folder) == []


def test_crash_after_files_before_commit_leaves_orphans_without_authority(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    monkeypatch.setattr(caps, "_discard_files_after_rollback", lambda *a, **k: None)  # the process died
    real = caps.write_credentials

    def crash_after_fsync(*args: Any, **kwargs: Any) -> Any:
        written = real(*args, **kwargs)
        raise RuntimeError("crash after the directory fsync, before commit")

    monkeypatch.setattr(caps, "write_credentials", crash_after_fsync)
    with pytest.raises(RuntimeError, match="before commit"):
        admit(store["db"], s["entry"].id, defaults(s, "paul"))
    monkeypatch.setattr(caps, "write_credentials", real)
    orphans = os.listdir(_credentials_dir(store["home"]))
    assert len(orphans) == 2 and db_rows(store["db"], "comment_reply_capabilities") == []
    token = read_token(str(_credentials_dir(store["home"]) / orphans[0]))
    _refused("invalid_capability", lambda: reply(store["db"], orphans[0], token))

    assert _reconcile().removed == 2
    assert os.listdir(_credentials_dir(store["home"])) == []


def test_crash_after_commit_before_return_is_recovered_by_an_identical_repeat(store, monkeypatch):
    s = scenario(store)
    first = admit(store["db"], s["entry"].id, defaults(s, "paul"))  # the caller "never saw" this
    again = admit(store["db"], s["entry"].id, defaults(s, "paul"))
    assert sorted(r.request_id for r in again.recipients) == sorted(r.request_id for r in first.recipients)
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == 2


@pytest.mark.parametrize("damage", ["missing", "corrupt", "loose_mode", "symlink"])
def test_a_damaged_credential_is_unavailable_never_reminted(store, damage, tmp_path):
    s = scenario(store)
    first = admit(store["db"], s["entry"].id, defaults(s, "paul", "bob"))
    target = next(r for r in first.recipients if r.recipient.target_id == "paul")
    token = read_token(target.credential_path)
    path = Path(target.credential_path)
    if damage == "missing":
        path.unlink()
    elif damage == "corrupt":
        path.write_text("lens-comment-reply-v1\nAAAA\n")
    elif damage == "loose_mode":
        os.chmod(path, 0o644)
    else:
        decoy = tmp_path / "decoy"
        decoy.write_text(path.read_text())
        path.unlink()
        os.symlink(decoy, path)
    rows = db_rows(store["db"], "comment_reply_capabilities")

    again = admit(store["db"], s["entry"].id, defaults(s, "paul", "bob"))

    status = {r.recipient.target_id: r.credential for r in again.recipients}
    assert status["paul"] == "unavailable" and status["bob"] == "present"
    assert db_rows(store["db"], "comment_reply_capabilities") == rows
    # Whoever already holds the true token may still reply.
    assert reply(store["db"], target.request_id, token).reply_entry_id


# ---------------------------------------------------------------------------
# Reconciliation shares the writer lock with issuance
# ---------------------------------------------------------------------------

def test_reconciliation_waits_for_an_issuer_and_keeps_its_committed_credential(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    paused, release = threading.Event(), threading.Event()
    real = caps.write_credentials

    def pause_after_fsync(*args: Any, **kwargs: Any) -> Any:
        written = real(*args, **kwargs)
        paused.set()
        release.wait(timeout=20)
        return written

    monkeypatch.setattr(caps, "write_credentials", pause_after_fsync)
    outcome: dict[str, Any] = {}

    def issue() -> None:
        outcome["result"] = admit(store["db"], s["entry"].id, defaults(s, "paul"))

    issuer = threading.Thread(target=issue)
    issuer.start()
    assert paused.wait(timeout=20)
    reconciled: dict[str, Any] = {}
    cleaner = threading.Thread(target=lambda: reconciled.setdefault("result", _reconcile()))
    cleaner.start()
    cleaner.join(timeout=0.5)
    assert cleaner.is_alive(), "reconciliation waits for the issuer's writer lock"
    release.set()
    issuer.join(timeout=20)
    cleaner.join(timeout=20)
    monkeypatch.setattr(caps, "write_credentials", real)

    assert reconciled["result"].removed == 0
    for row in outcome["result"].recipients:
        assert Path(row.credential_path).exists()
        assert read_token(row.credential_path)


def test_a_rolled_back_issuance_is_cleanable_after_the_lock_is_released(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    monkeypatch.setattr(caps, "_discard_files_after_rollback", lambda *a, **k: None)
    real = caps.write_credentials

    def fail(*args: Any, **kwargs: Any) -> Any:
        real(*args, **kwargs)
        raise RuntimeError("rolled back after fsync")

    monkeypatch.setattr(caps, "write_credentials", fail)
    with pytest.raises(RuntimeError):
        admit(store["db"], s["entry"].id, defaults(s, "paul"))
    assert len(os.listdir(_credentials_dir(store["home"]))) == 2
    result = _reconcile()
    assert (result.removed, result.kept) == (2, 0)


def test_reconciliation_leaves_unsafe_entries_alone(store, tmp_path):
    s = scenario(store)
    admit(store["db"], s["entry"].id, defaults(s, "paul"))
    folder = _credentials_dir(store["home"])
    stray = folder / ("f" * 32)
    stray.write_text("x")
    os.chmod(stray, 0o644)
    os.symlink(tmp_path, folder / ("e" * 32))
    result = _reconcile()
    assert stray.exists() and (folder / ("e" * 32)).is_symlink()
    assert result.skipped == 2 and result.kept == 2


# ---------------------------------------------------------------------------
# The data-home binding: a clone never honours another home's capability
# ---------------------------------------------------------------------------

def test_a_cloned_data_home_refuses_the_original_capability(store, monkeypatch, capsys, caplog):
    from lens.domains.comments import availability, capabilities

    s = scenario(store)
    result = admit(store["db"], s["entry"].id, defaults(s, "paul", "bob"))
    paul, bob, carol = (next(r for r in result.recipients if r.recipient.target_id == name)
                        for name in ("paul", "bob", "carol"))
    paul_token, bob_token, carol_token = (read_token(r.credential_path) for r in (paul, bob, carol))
    receipt = reply(store["db"], carol.request_id, carol_token, "Answered in A.")
    conn = sqlite3.connect(store["db"])
    digests = [row[0] for row in conn.execute("SELECT digest FROM comment_reply_capabilities").fetchall()]
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    conn.close()

    clone = store["tmp"] / "home-b"
    shutil.copytree(store["home"], clone)
    os.chmod(clone, 0o700)
    availability.reset_for_tests()
    capabilities.reset_for_tests()
    clone_db = use_data_home(clone, monkeypatch)

    copied = db_rows(clone_db, "comment_reply_capabilities")
    assert len(os.listdir(_credentials_dir(clone))) == 2
    _refused("invalid_capability", lambda: reply(clone_db, paul.request_id, paul_token))
    _refused("invalid_capability", lambda: reply(clone_db, carol.request_id, carol_token, "Answered in A."))
    # The admission's normalised request includes the profile binding, so the
    # clone cannot replay it (and never mints): it is frozen.
    with pytest.raises(RuntimeError, match="frozen"):
        admit(clone_db, s["entry"].id, defaults(s, "paul", "bob"))
    # The first comment operation in the clone reconciled: the copied files
    # carry no authority here and were removed; no row changed.
    assert os.listdir(_credentials_dir(clone)) == []
    assert _reconcile().removed == 0
    assert db_rows(clone_db, "comment_reply_capabilities") == copied
    raw = sqlite3.connect(clone_db)
    try:
        reported = capabilities.admission_result(raw, s["entry"].id, replayed=True)
    finally:
        raw.close()
    assert {r.credential for r in reported.recipients} == {"unavailable"}, "bound to another data home"

    availability.reset_for_tests()
    capabilities.reset_for_tests()
    use_data_home(store["home"], monkeypatch)
    assert reply(store["db"], bob.request_id, bob_token).reply_entry_id
    assert reply(store["db"], carol.request_id, carol_token, "Answered in A.") == receipt

    import base64

    out, err = capsys.readouterr()
    logs = "\n".join(record.getMessage() for record in caplog.records)
    rendered = [d for d in digests] + [d.split(":", 1)[1] for d in digests]
    for token in (paul_token, bob_token, carol_token):
        rendered += [token.hex(), base64.urlsafe_b64encode(token).decode().rstrip("="), token.decode("latin-1")]
    for value in rendered:
        assert value not in out and value not in err and value not in logs

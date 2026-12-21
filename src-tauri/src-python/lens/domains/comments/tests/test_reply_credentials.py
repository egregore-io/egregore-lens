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
    result = admit(store["db"], s["entry"].id, defaults(s, "planner"))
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
        admit(store["db"], s["entry"].id, defaults(s, "planner"))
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
        admit(store["db"], s["entry"].id, defaults(s, "planner"))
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
        admit(store["db"], s["entry"].id, defaults(s, "planner"))
    monkeypatch.setattr(caps, "write_credentials", real)
    orphans = os.listdir(_credentials_dir(store["home"]))
    assert len(orphans) == 2 and db_rows(store["db"], "comment_reply_capabilities") == []
    token = read_token(str(_credentials_dir(store["home"]) / orphans[0]))
    _refused("invalid_capability", lambda: reply(store["db"], orphans[0], token))

    assert _reconcile().removed == 2
    assert os.listdir(_credentials_dir(store["home"])) == []


def test_crash_after_commit_before_return_is_recovered_by_an_identical_repeat(store, monkeypatch):
    s = scenario(store)
    first = admit(store["db"], s["entry"].id, defaults(s, "planner"))  # the caller "never saw" this
    again = admit(store["db"], s["entry"].id, defaults(s, "planner"))
    assert sorted(r.request_id for r in again.recipients) == sorted(r.request_id for r in first.recipients)
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == 2


@pytest.mark.parametrize("damage", ["missing", "corrupt", "loose_mode", "symlink"])
def test_a_damaged_credential_is_unavailable_never_reminted(store, damage, tmp_path):
    s = scenario(store)
    first = admit(store["db"], s["entry"].id, defaults(s, "planner", "builder"))
    target = next(r for r in first.recipients if r.recipient.target_id == "planner")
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

    again = admit(store["db"], s["entry"].id, defaults(s, "planner", "builder"))

    status = {r.recipient.target_id: r.credential for r in again.recipients}
    assert status["planner"] == "unavailable" and status["builder"] == "present"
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
        outcome["result"] = admit(store["db"], s["entry"].id, defaults(s, "planner"))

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
        admit(store["db"], s["entry"].id, defaults(s, "planner"))
    assert len(os.listdir(_credentials_dir(store["home"]))) == 2
    result = _reconcile()
    assert (result.removed, result.kept) == (2, 0)


def test_reconciliation_leaves_unsafe_entries_alone(store, tmp_path):
    s = scenario(store)
    admit(store["db"], s["entry"].id, defaults(s, "planner"))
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
    result = admit(store["db"], s["entry"].id, defaults(s, "planner", "builder"))
    peer_rec, bob, carol = (next(r for r in result.recipients if r.recipient.target_id == name)
                        for name in ("planner", "builder", "carol"))
    paul_token, bob_token, carol_token = (read_token(r.credential_path) for r in (peer_rec, bob, carol))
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
    _refused("invalid_capability", lambda: reply(clone_db, peer_rec.request_id, paul_token))
    _refused("invalid_capability", lambda: reply(clone_db, carol.request_id, carol_token, "Answered in A."))
    # a Send in the clone (stale verdict: the old frozen-replay refusal) goes to the
    # same agents' rows and mints nothing.
    from lens.domains.comments.tests.test_comment_admission import address, identity

    resent = address(s["entry"].id, [(identity(s["project"].id, "planner"), "Planner")])
    assert resent.recipients[0].snapshot_id == peer_rec.snapshot_id
    # The first reply-door operation in the clone reconciled: the copied files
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


# ---------------------------------------------------------------------------
# Reconciliation failures: only a verified busy or locked store is skipped
# ---------------------------------------------------------------------------

def _db_error(cls: type, code_name: str | None) -> BaseException:
    error = cls(f"simulated {code_name or 'error without a code'}")
    if code_name is not None:
        error.sqlite_errorcode = getattr(sqlite3, code_name)
        error.sqlite_errorname = code_name
    return error


def _real_busy_error(tmp_path: Path) -> sqlite3.OperationalError:
    """A genuine SQLITE_BUSY raised by SQLite (a second writer, no timeout)."""
    path = tmp_path / "busy.sqlite3"
    holder = sqlite3.connect(path)
    holder.execute("CREATE TABLE t (x)")
    holder.commit()
    holder.execute("BEGIN IMMEDIATE")
    other = sqlite3.connect(path, timeout=0)
    try:
        other.execute("BEGIN IMMEDIATE")
    except sqlite3.OperationalError as exc:
        return exc
    finally:
        other.close()
        holder.rollback()
        holder.close()
    raise AssertionError("SQLite did not report the store as busy")


def _admit_again_entry(store: dict[str, Any], s: dict[str, Any]) -> Any:
    from lens.domains.comments.tests.test_comment_admission import append

    return append(s["thread"].id, "Second ask")


@pytest.mark.parametrize(
    "code", ["real", "SQLITE_BUSY", "SQLITE_BUSY_TIMEOUT", "SQLITE_LOCKED", "SQLITE_LOCKED_SHAREDCACHE"]
)
def test_a_busy_reconciliation_is_skipped_until_the_next_start(store, monkeypatch, caplog, tmp_path, code):
    import logging

    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    error = _real_busy_error(tmp_path) if code == "real" else _db_error(sqlite3.OperationalError, code)
    calls: list[int] = []

    def busy(**_kwargs: Any) -> Any:
        calls.append(1)
        raise error

    monkeypatch.setattr(caps, "reconcile_reply_credentials", busy)
    with caplog.at_level(logging.WARNING):
        first = admit(store["db"], s["entry"].id, defaults(s, "planner"))
    assert first.recipients and "credential reconciliation skipped: the store is busy" in caplog.text
    second = admit(store["db"], _admit_again_entry(store, s).id, defaults(s, "planner"))
    assert second.recipients
    assert calls == [1], "a busy skip waits for the next process start"


@pytest.mark.parametrize(
    ("cls", "code"),
    [
        (sqlite3.OperationalError, "SQLITE_IOERR"),
        (sqlite3.OperationalError, "SQLITE_IOERR_WRITE"),
        (sqlite3.OperationalError, "SQLITE_FULL"),
        (sqlite3.DatabaseError, "SQLITE_CORRUPT"),
        (sqlite3.OperationalError, None),
        (RuntimeError, None),
    ],
)
def test_a_failed_reconciliation_propagates_and_is_never_recorded_as_a_pass(store, monkeypatch, cls, code):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    real = caps.reconcile_reply_credentials
    calls: list[str] = []

    def fail(**_kwargs: Any) -> Any:
        calls.append("fail")
        raise _db_error(cls, code)

    monkeypatch.setattr(caps, "reconcile_reply_credentials", fail)
    with pytest.raises(cls):
        admit(store["db"], s["entry"].id, defaults(s, "planner"))
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert caps._RECONCILED == set()

    def passing(**kwargs: Any) -> Any:
        calls.append("pass")
        return real(**kwargs)

    monkeypatch.setattr(caps, "reconcile_reply_credentials", passing)
    result = admit(store["db"], s["entry"].id, defaults(s, "planner"))
    assert calls == ["fail", "pass"], "the next call reconciles again"

    # The reply door propagates the same failures before consuming anything.
    peer_rec = next(r for r in result.recipients if r.recipient.target_id == "planner")
    caps.reset_for_tests()
    monkeypatch.setattr(caps, "reconcile_reply_credentials", fail)
    with pytest.raises(cls):
        reply(store["db"], peer_rec.request_id, read_token(peer_rec.credential_path))
    states = {row[1]: row for row in db_rows(store["db"], "comment_reply_capabilities")}
    assert peer_rec.request_id in states
    conn = sqlite3.connect(store["db"])
    try:
        (state,) = conn.execute(
            "SELECT state FROM comment_reply_capabilities WHERE request_id = ?", (peer_rec.request_id,)
        ).fetchone()
    finally:
        conn.close()
    assert state == "issued"
    assert caps._RECONCILED == set()


# ---------------------------------------------------------------------------
# Durability of fresh directory entries before the issuing commit
# ---------------------------------------------------------------------------

def _record_durability(
    monkeypatch: pytest.MonkeyPatch, db: Path, *, fail_once: str | None = None
) -> list[tuple[str, ...]]:
    """Record mkdir and fsync calls, each fsync with whether any capability
    row was already committed (seen from a separate connection). With
    ``fail_once``, the first fsync of that path raises (after being recorded)."""
    events: list[tuple[str, ...]] = []
    real_fsync, real_mkdir = os.fsync, os.mkdir
    failed: list[str] = []

    def committed() -> str:
        reader = sqlite3.connect(db)
        try:
            return str(reader.execute("SELECT COUNT(*) FROM comment_reply_capabilities").fetchone()[0])
        finally:
            reader.close()

    def fsync(fd: int) -> None:
        target = os.readlink(f"/proc/self/fd/{fd}")
        events.append(("fsync", target, committed()))
        if fail_once is not None and target == fail_once and not failed:
            failed.append(target)
            raise OSError(5, "simulated directory fsync failure")
        real_fsync(fd)

    def mkdir(path: Any, mode: int = 0o777, *, dir_fd: int | None = None) -> None:
        where = str(path) if dir_fd is None else os.path.join(os.readlink(f"/proc/self/fd/{dir_fd}"), str(path))
        real_mkdir(path, mode, dir_fd=dir_fd)
        events.append(("mkdir", where))  # recorded only when an entry was created

    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(os, "mkdir", mkdir)
    return events


def test_a_first_issuance_makes_every_new_directory_entry_durable_before_commit(store, monkeypatch):
    s = scenario(store)
    home = os.path.realpath(store["home"])
    parent, folder = os.path.join(home, "comment-reply"), os.path.join(home, "comment-reply", "credentials")
    before = sum(1 for row in db_rows(store["db"], "comment_reply_capabilities"))
    events = _record_durability(monkeypatch, store["db"])

    result = admit(store["db"], s["entry"].id, defaults(s, "planner"))

    files = sorted(os.path.join(folder, r.request_id) for r in result.recipients)
    assert before == 0
    assert events[:4] == [
        ("mkdir", parent), ("fsync", home, "0"),
        ("mkdir", folder), ("fsync", parent, "0"),
    ]
    assert sorted(events[4:-1]) == [("fsync", path, "0") for path in files]
    assert events[-1] == ("fsync", folder, "0"), "the directory after its files, all before the commit"


def _levels(store: dict[str, Any]) -> tuple[str, str, str]:
    home = os.path.realpath(store["home"])
    parent = os.path.join(home, "comment-reply")
    return home, parent, os.path.join(parent, "credentials")


def test_every_issuance_syncs_the_parent_entries_before_its_files(store, monkeypatch):
    # A directory that already exists may have been created by an attempt
    # whose parent fsync failed, or before a crash: its entry is synced again.
    s = scenario(store)
    admit(store["db"], s["entry"].id, defaults(s, "planner"))
    home, parent, folder = _levels(store)
    entry = _admit_again_entry(store, s)
    events = _record_durability(monkeypatch, store["db"])

    result = admit(store["db"], entry.id, defaults(s, "planner"))

    committed = str(len(db_rows(store["db"], "comment_reply_capabilities")) - len(result.recipients))
    assert [e for e in events if e[0] == "mkdir"] == []
    assert events == [("fsync", home, committed), ("fsync", parent, committed)] + [
        ("fsync", os.path.join(folder, r.request_id), committed) for r in result.recipients] + [
        ("fsync", folder, committed)]


def test_a_missing_credentials_directory_is_synced_into_its_existing_parent(store, monkeypatch):
    s = scenario(store)
    (store["home"] / "comment-reply").mkdir(mode=0o700)
    home, parent, folder = _levels(store)
    events = _record_durability(monkeypatch, store["db"])

    admit(store["db"], s["entry"].id, defaults(s, "planner"))

    assert events[:3] == [("fsync", home, "0"), ("mkdir", folder), ("fsync", parent, "0")]
    assert events[-1] == ("fsync", folder, "0")


@pytest.mark.parametrize("restart", [False, True], ids=["same_process", "after_restart"])
@pytest.mark.parametrize("level", ["comment-reply", "credentials"])
def test_a_failed_parent_fsync_is_repeated_before_a_retry_commits(store, monkeypatch, level, restart):
    from lens.domains.comments import availability, capabilities

    s = scenario(store)
    home, parent, folder = _levels(store)
    created, failing_parent = (parent, home) if level == "comment-reply" else (folder, parent)
    with monkeypatch.context() as first_attempt:
        events = _record_durability(first_attempt, store["db"], fail_once=failing_parent)
        with pytest.raises(OSError, match="simulated directory fsync failure"):
            admit(store["db"], s["entry"].id, defaults(s, "planner"))
    assert ("mkdir", created) in events and ("fsync", failing_parent, "0") in events
    assert os.path.isdir(created), "the directory whose entry was not made durable remains"
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    if restart:  # a fresh process: no module state survives
        capabilities.reset_for_tests()
        availability.reset_for_tests()
    events = _record_durability(monkeypatch, store["db"])

    result = admit(store["db"], s["entry"].id, defaults(s, "planner"))

    files = sorted(("fsync", os.path.join(folder, r.request_id), "0") for r in result.recipients)
    syncs = [e for e in events if e[0] == "fsync"]
    assert syncs[:2] == [("fsync", home, "0"), ("fsync", parent, "0")], "both parent entries, before the commit"
    assert sorted(syncs[2:-1]) == files
    assert syncs[-1] == ("fsync", folder, "0")
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == len(result.recipients)


# ---------------------------------------------------------------------------
# The configured data home itself must not be a symlink
# ---------------------------------------------------------------------------

def _tree(root: Path) -> list[tuple[str, int, int, bytes]]:
    """Every entry outside the store's own cache directory: name, mode, inode, bytes."""
    out = []
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root)
        if relative.parts[0] == "cache":
            continue
        st = os.lstat(path)
        data = path.read_bytes() if stat.S_ISREG(st.st_mode) else b""
        out.append((str(relative), st.st_mode, st.st_ino, data))
    return out


def test_a_symlinked_data_home_is_refused_and_its_target_untouched(store, monkeypatch, tmp_path):
    import lens.appspace as appspace_mod
    from lens.domains.comments import capabilities

    s = scenario(store)
    issued = admit(store["db"], s["entry"].id, defaults(s, "planner"))
    victim = store["home"]
    alias = tmp_path / "home-alias"
    alias.symlink_to(victim, target_is_directory=True)
    entry = _admit_again_entry(store, s)
    capabilities.reset_for_tests()
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", alias)
    untouched = _tree(victim)

    with pytest.raises(RuntimeError, match="data home"):
        admit(store["db"], entry.id, defaults(s, "planner"))
    with pytest.raises(RuntimeError, match="data home"):
        _reconcile()
    with pytest.raises(RuntimeError, match="data home"):
        capabilities.credentials_dir_fd(create=True)

    assert _tree(victim) == untouched
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == len(issued.recipients)


def test_an_existing_unsafe_directory_is_neither_chmodded_nor_adopted(store):
    s = scenario(store)
    parent = store["home"] / "comment-reply"
    parent.mkdir(mode=0o700)
    os.chmod(parent, 0o755)
    with pytest.raises(RuntimeError, match="credential directory"):
        admit(store["db"], s["entry"].id, defaults(s, "planner"))
    assert stat.S_IMODE(os.lstat(parent).st_mode) == 0o755
    assert os.listdir(parent) == []
    assert db_rows(store["db"], "comment_reply_capabilities") == []

"""Deleting a project runtime link revokes the reply capabilities issued for
it, in the delete's own writer transaction (C39, C41, C35).

Order inside that transaction: find and authorise the link, prove the reply
capabilities table (absent or exact; anything else refuses with no write),
the project manager step, revoke, delete, timestamp, commit. Credential
files are tidied after commit, best effort; one ``projects_changed``.
"""
from __future__ import annotations

import base64
import logging
import os
import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.conftest import thread_changes

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    GATEWAY,
    _FakeHandle,
    admit,
    append,
    db_rows,
    defaults,
    identity,
    link,
    mention,
    open_thread,
    project,
    read_token,
    reply,
    run,
    scenario,
    store,
    task,
    thread_recipients,
)

OWNER = {"provider_id": "lens.example", "integration_id": "agents"}
OBSERVED = 1_700_000_000_000


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _links(project_id: str) -> dict[str, Any]:
    from lens.domains.projects.crud import _read_project_detail

    return {l.target_id: l for l in _read_project_detail(project_id).runtime_links}


def _remove(project_id: str, link_id: str, promotion: dict[str, Any] | None = None) -> Any:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    body = RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id, promotion=promotion)
    return run(remove_project_runtime_link_impl(body, _FakeHandle()))


def _remove_scoped(project_id: str, link_id: str, owner: dict[str, str] = OWNER) -> Any:
    from lens.domains.projects.crud import remove_scoped_project_runtime_link_impl
    from lens.schemas import RemoveScopedProjectRuntimeLinkArgs

    body = RemoveScopedProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id, owner=owner)
    return run(remove_scoped_project_runtime_link_impl(body, _FakeHandle()))


def _caps(db: Path) -> dict[str, tuple[Any, ...]]:
    """request_id -> (target_id, state, revoked_reason, link_id, project_id)."""
    conn = sqlite3.connect(db)
    try:
        return {
            str(r[0]): tuple(r[1:])
            for r in conn.execute(
                "SELECT request_id, target_id, state, revoked_reason, link_id, project_id"
                " FROM comment_reply_capabilities ORDER BY rowid"
            ).fetchall()
        }
    finally:
        conn.close()


def _project_events(store: dict[str, Any]) -> list[dict[str, Any]]:
    return [payload for name, payload in store["events"] if name == "projects_changed"]


def _comment_events(store: dict[str, Any]) -> list[dict[str, Any]]:
    """A ticket discussion's changes, queued on the board lane (B3)."""
    return [payload for _key, payload in thread_changes(store["lane"])]


def _credential_files(store: dict[str, Any]) -> list[str]:
    folder = store["home"] / "comment-reply" / "credentials"
    return sorted(os.listdir(folder)) if folder.exists() else []


def _rows(db: Path, table: str) -> list[tuple[Any, ...]]:
    conn = sqlite3.connect(db)
    try:
        return conn.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
    finally:
        conn.close()


def _snapshot(store: dict[str, Any]) -> dict[str, Any]:
    tables = ("projects", "project_runtime_links", "project_manager", "comment_reply_capabilities",
              "comment_entry_admissions", "comment_entry_recipients", "comment_thread_recipients")
    return {
        "rows": {t: _rows(store["db"], t) for t in tables},
        "files": _credential_files(store),
        "events": list(store["events"]),
    }


def _admitted(store: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """The scenario admitted to maintainer and reviewer (defaults) and carol (mention)."""
    s = scenario(store)
    result = admit(store["db"], s["entry"].id, defaults(s, "planner", "builder"))
    by = {r.recipient.target_id: r for r in result.recipients}
    return s, by, _links(s["project"].id)


def _execute(db: Path, *statements: str) -> None:
    conn = sqlite3.connect(db)
    try:
        for statement in statements:
            conn.execute(statement)
        conn.commit()
    finally:
        conn.close()


def _insert_capability_like(db: Path, template_request_id: str, *, request_id: str, link_id: str | None,
                            target_id: str = "planner") -> None:
    """A crafted issued capability copied from a real row (storage-level fixture)."""
    conn = sqlite3.connect(db)
    try:
        conn.execute(
            """
            INSERT INTO comment_reply_capabilities (id, request_id, entry_recipient_id, entry_id, thread_id,
                store_identity_id, profile_binding, authority_kind, authority_account_uid, authority_ref,
                project_id, kind, source, target_id, link_id, label, digest, issued_at_ms, expires_at_ms, state)
            SELECT ?, ?, ?, entry_id, thread_id, store_identity_id, profile_binding, authority_kind,
                authority_account_uid, authority_ref, project_id, kind, source, ?, ?, label, ?,
                issued_at_ms, expires_at_ms, 'issued'
            FROM comment_reply_capabilities WHERE request_id = ?
            """,
            ("cap-" + request_id, request_id, "snap-" + request_id, target_id, link_id,
             "sha256:crafted-" + request_id, template_request_id),
        )
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# What is revoked
# ---------------------------------------------------------------------------

def test_removing_a_link_revokes_only_its_issued_capabilities_in_the_same_transaction(store):
    s, by, links = _admitted(store)
    project_id = s["project"].id
    token = read_token(by["planner"].credential_path)
    before_events = len(store["events"])

    _remove(project_id, links["planner"].id)

    caps = _caps(store["db"])
    assert caps[by["planner"].request_id][1:3] == ("revoked", "target_deleted")
    assert caps[by["builder"].request_id][1] == "issued"
    assert caps[by["carol"].request_id][1] == "issued"
    assert not Path(by["planner"].credential_path).exists(), "tidied after commit"
    assert Path(by["builder"].credential_path).exists()
    new = store["events"][before_events:]
    assert new == [("projects_changed", {"id": project_id, "runtime_link_removed": links["planner"].id})]
    from lens.domains.comments.capabilities import ReplyRefused

    with pytest.raises(ReplyRefused, match="revoked"):
        reply(store["db"], by["planner"].request_id, token)

    _remove(project_id, links["carol"].id)
    caps = _caps(store["db"])
    assert caps[by["carol"].request_id][1:3] == ("revoked", "target_deleted"), "a mention, by its link id"
    assert caps[by["builder"].request_id][1] == "issued"
    assert _comment_events(store)[-1]["change"] == "admitted", "no comments event for a revocation"


def test_consumed_and_already_revoked_capabilities_are_untouched(store):
    from lens.domains.comments.capabilities import cancel_reply_capability

    s, by, links = _admitted(store)
    token = read_token(by["planner"].credential_path)
    receipt = reply(store["db"], by["planner"].request_id, token, "Done.")
    run(cancel_reply_capability(by["builder"].request_id, _FakeHandle()))
    before = _caps(store["db"])

    _remove(s["project"].id, links["planner"].id)
    _remove(s["project"].id, links["builder"].id)

    after = _caps(store["db"])
    assert after[by["planner"].request_id] == before[by["planner"].request_id]
    assert after[by["builder"].request_id][1:3] == ("revoked", "cancelled")
    assert reply(store["db"], by["planner"].request_id, token, "Done.") == receipt, "the receipt still recovers"


def test_other_projects_with_the_same_identity_are_untouched(store):
    s, by, links = _admitted(store)
    other = project("Other")
    link(other.id, "planner")
    thread = open_thread(task(other.id).id, [identity(other.id, "planner")])
    entry = append(thread.id, "Elsewhere?")
    (target_rec,) = thread_recipients(thread.id)
    elsewhere = admit(store["db"], entry.id, [{"thread_recipient_id": target_rec.id, "label": "Planner"}])

    _remove(s["project"].id, links["planner"].id)

    caps = _caps(store["db"])
    assert caps[elsewhere.recipients[0].request_id][1] == "issued"
    assert caps[by["planner"].request_id][1] == "revoked"


def test_the_identity_branch_needs_a_null_link_id_and_a_null_source_matches_by_id_only(store):
    s, by, links = _admitted(store)
    project_id = s["project"].id
    # A capability of maintainer's identity recorded against another link row: the
    # identity branch applies only to rows with no recorded link.
    _insert_capability_like(store["db"], by["planner"].request_id, request_id="a" * 32, link_id="some-other-link")
    # A legacy link (source NULL) of maintainer's kind and target, and a capability
    # recorded against that legacy row.
    _execute(store["db"],
             "INSERT INTO project_runtime_links (id, project_id, kind, source, target_id, role, metadata_json,"
             f" created_at, updated_at) VALUES ('legacy-planner', '{project_id}', 'nexus-agent', NULL, 'planner',"
             " 'related', '{}', 1, 1)")
    _insert_capability_like(store["db"], by["planner"].request_id, request_id="b" * 32, link_id="legacy-planner")

    _remove(project_id, "legacy-planner")

    caps = _caps(store["db"])
    assert caps["b" * 32][1] == "revoked", "the legacy link's own capability, by id"
    assert caps[by["planner"].request_id][1] == "issued", "a NULL source never matches an identity"
    assert caps["a" * 32][1] == "issued"

    _remove(project_id, links["planner"].id)
    caps = _caps(store["db"])
    assert caps[by["planner"].request_id][1] == "revoked"
    assert caps["a" * 32][1] == "issued", "a recorded link id is never matched by identity"


# ---------------------------------------------------------------------------
# The proof: absent or exact, otherwise refuse with no write
# ---------------------------------------------------------------------------

def test_a_degraded_store_with_an_exact_capabilities_table_still_revokes(store):
    from lens.domains.comments import availability
    from lens.domains.comments.availability import CommentStoreUnavailable, require_available

    s, by, links = _admitted(store)
    _execute(store["db"], "CREATE INDEX idx_stranger ON comment_entries (body)")
    availability.reset_for_tests()
    import lens.stores.scaffold_cache as sc

    conn = sc._connect_ui_cache_db()
    try:
        with pytest.raises(CommentStoreUnavailable):
            require_available(conn)
    finally:
        conn.close()

    _remove(s["project"].id, links["planner"].id)

    assert _caps(store["db"])[by["planner"].request_id][1:3] == ("revoked", "target_deleted")


@pytest.mark.parametrize(
    "damage",
    [
        ("DROP TRIGGER trg_comment_reply_capabilities_transition",),
        ("CREATE INDEX idx_stranger_caps ON comment_reply_capabilities (label)",),
        ("DROP TABLE comment_reply_capabilities",
         "CREATE VIEW comment_reply_capabilities AS SELECT 1 AS state"),
    ],
    ids=["missing_trigger", "unknown_index", "replaced_by_a_view"],
)
def test_an_unrecognised_capabilities_table_refuses_with_no_write_event_or_file_change(store, damage):
    from lens.domains.comments.availability import CommentStoreUnavailable

    s, by, links = _admitted(store)
    _execute(store["db"], *damage)
    before = _snapshot(store)

    with pytest.raises(CommentStoreUnavailable, match="^comment store unavailable: "):
        _remove(s["project"].id, links["planner"].id)

    assert _snapshot(store) == before
    assert "planner" in _links(s["project"].id)


@pytest.mark.parametrize("code", ["SQLITE_IOERR", "SQLITE_FULL", "SQLITE_CORRUPT"])
def test_database_failures_in_the_proof_propagate_unchanged(store, monkeypatch, code):
    import lens.stores.comment_threads_migration as mig

    s, by, links = _admitted(store)
    error = (sqlite3.DatabaseError if code == "SQLITE_CORRUPT" else sqlite3.OperationalError)(f"simulated {code}")
    error.sqlite_errorcode = getattr(sqlite3, code)

    def failing(conn: Any, table: str) -> str:
        raise error

    monkeypatch.setattr(mig, "table_state", failing)
    before = _snapshot(store)
    with pytest.raises(type(error)) as raised:
        _remove(s["project"].id, links["planner"].id)
    assert raised.value is error, "never relabelled as a comments-only refusal"
    assert _snapshot(store) == before


# ---------------------------------------------------------------------------
# Both remove paths, authorisation first
# ---------------------------------------------------------------------------

def _scoped_recipient(store: dict[str, Any], s: dict[str, Any]) -> tuple[Any, Any]:
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.domains.projects.crud import add_scoped_project_runtime_link_impl
    from lens.schemas import AddScopedProjectRuntimeLinkArgs, CommentRecipientAddArgs

    receipt = run(add_scoped_project_runtime_link_impl(AddScopedProjectRuntimeLinkArgs(
        project_id=s["project"].id, kind="nexus-agent", source=GATEWAY, target_id="dora", owner=OWNER,
    ), _FakeHandle()))
    dora = run(comment_recipient_add_impl(CommentRecipientAddArgs(
        thread_id=s["thread"].id, recipient=identity(s["project"].id, "dora")), _FakeHandle()))
    entry = append(s["thread"].id, "Dora?")
    result = admit(store["db"], entry.id, [{"thread_recipient_id": dora.id, "label": "Dora"}])
    return receipt, result.recipients[0]


def test_the_scoped_path_revokes_and_its_not_found_stays_indistinguishable(store):
    s = scenario(store)
    receipt, dora = _scoped_recipient(store, s)
    project_id = s["project"].id
    before = _snapshot(store)

    with pytest.raises(RuntimeError, match=f"^project runtime link not found: {receipt.id}$"):
        _remove_scoped(project_id, receipt.id, owner={"provider_id": "lens.other", "integration_id": "agents"})
    with pytest.raises(RuntimeError, match="^project runtime link not found: "):
        _remove_scoped(project_id, _links(project_id)["planner"].id)  # an unstamped row
    assert _snapshot(store) == before

    _remove_scoped(project_id, receipt.id)
    assert _caps(store["db"])[dora.request_id][1:3] == ("revoked", "target_deleted")


def test_authorisation_comes_before_the_proof(store):
    s = scenario(store)
    receipt, _dora = _scoped_recipient(store, s)
    _execute(store["db"], "DROP TRIGGER trg_comment_reply_capabilities_transition")
    before = _snapshot(store)
    with pytest.raises(RuntimeError, match="^project runtime link not found: "):
        _remove_scoped(s["project"].id, receipt.id, owner={"provider_id": "lens.other", "integration_id": "x"})
    with pytest.raises(RuntimeError, match="^project runtime link not found: "):
        _remove(s["project"].id, "0" * 32)
    assert _snapshot(store) == before


# ---------------------------------------------------------------------------
# Composition with the project manager step
# ---------------------------------------------------------------------------

def _pm_set_to(project_id: str, target: str) -> Any:
    from lens.domains.projects.project_manager import project_manager_get_impl, project_manager_set_impl
    from lens.schemas import ProjectManagerGetArgs, ProjectManagerSelectArgs

    state = run(project_manager_get_impl(ProjectManagerGetArgs(project_id=project_id), _FakeHandle()))
    chosen = _links(project_id)[target]
    result = run(project_manager_set_impl(ProjectManagerSelectArgs(
        project_id=project_id,
        expected={"designation_revision": state.revision, "link_set": list(state.link_set),
                  "eligible_kinds": ["nexus-agent"]},
        candidate=_candidate(chosen),
    ), _FakeHandle()))
    assert result.status == "committed"
    return result.state


def _candidate(chosen: Any) -> dict[str, Any]:
    return {"link_row_id": chosen.id, "kind": chosen.kind, "source": chosen.source,
            "target_id": chosen.target_id, "evidence": {"observed_at": OBSERVED, "source": chosen.source}}


def _promotion(state: Any, successor: Any) -> dict[str, Any]:
    return {"expected": {"designation_revision": state.revision, "link_set": list(state.link_set),
                         "eligible_kinds": ["nexus-agent"]},
            "candidate": _candidate(successor)}


def test_a_promoting_remove_revokes_too_and_emits_one_event_with_the_project_manager(store):
    s, by, links = _admitted(store)
    project_id = s["project"].id
    pm = _pm_set_to(project_id, "planner")
    before_events = len(store["events"])

    _remove(project_id, links["planner"].id, promotion=_promotion(pm, links["builder"]))

    new = store["events"][before_events:]
    assert len(new) == 1 and new[0][0] == "projects_changed"
    payload = new[0][1]
    assert payload["runtime_link_removed"] == links["planner"].id
    assert payload["project_manager"]["change"] == "promoted"
    assert set(payload) == {"id", "runtime_link_removed", "project_manager"}, "no count, no extra field"
    assert _caps(store["db"])[by["planner"].request_id][1] == "revoked"


def test_a_failed_delete_rolls_back_the_promotion_and_the_revocation(store):
    s, by, links = _admitted(store)
    project_id = s["project"].id
    pm = _pm_set_to(project_id, "planner")
    _execute(store["db"], "CREATE TRIGGER trg_block_link_delete BEFORE DELETE ON project_runtime_links"
                          " BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END")
    before = _snapshot(store)

    with pytest.raises(sqlite3.IntegrityError, match="injected delete failure"):
        _remove(project_id, links["planner"].id, promotion=_promotion(pm, links["builder"]))

    assert _snapshot(store) == before
    assert _caps(store["db"])[by["planner"].request_id][1] == "issued"


# ---------------------------------------------------------------------------
# No resurrection
# ---------------------------------------------------------------------------

def test_remove_and_re_add_neither_reissues_nor_un_revokes(store):
    s, by, links = _admitted(store)
    project_id = s["project"].id
    _remove(project_id, links["planner"].id)
    rows = len(db_rows(store["db"], "comment_reply_capabilities"))
    link(project_id, "planner")
    assert _links(project_id)["planner"].id != links["planner"].id

    again = admit(store["db"], s["entry"].id, defaults(s, "planner", "builder"))

    assert again.replayed is True
    states = {r.recipient.target_id: r.capability_state for r in again.recipients}
    assert states == {"planner": "revoked", "builder": "issued", "carol": "issued"}
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == rows


# ---------------------------------------------------------------------------
# After commit: tidying is best effort
# ---------------------------------------------------------------------------

def test_a_crash_after_commit_before_tidying_leaves_files_for_reconciliation(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s, by, links = _admitted(store)
    with monkeypatch.context() as crash:
        crash.setattr(caps, "tidy_credentials", lambda request_ids: None)  # the process died
        _remove(s["project"].id, links["planner"].id)
    assert Path(by["planner"].credential_path).exists()

    assert caps.reconcile_reply_credentials().removed == 1
    assert not Path(by["planner"].credential_path).exists()
    assert Path(by["builder"].credential_path).exists()


def _secrets_of(by: dict[str, Any], store: dict[str, Any]) -> list[str]:
    values = [str(store["home"]), "comment-reply", "credentials"]
    for row in by.values():
        token = read_token(row.credential_path)
        values += [row.request_id, row.credential_path, token.hex(),
                   base64.urlsafe_b64encode(token).decode().rstrip("=")]
    conn = sqlite3.connect(store["db"])
    try:
        values += [str(r[0]) for r in conn.execute("SELECT digest FROM comment_reply_capabilities")]
    finally:
        conn.close()
    return values


@pytest.mark.parametrize("failure", ["directory_os_error", "directory_unsafe", "unexpected"])
def test_a_failed_tidy_is_a_bounded_warning_and_the_remove_still_commits_with_its_event(
    store, monkeypatch, caplog, failure
):
    import lens.domains.comments.capabilities as caps

    s, by, links = _admitted(store)
    secrets = _secrets_of(by, store)
    if failure == "directory_os_error":
        monkeypatch.setattr(caps, "credentials_dir_fd", lambda create: (_ for _ in ()).throw(OSError(5, "EIO")))
    elif failure == "directory_unsafe":
        monkeypatch.setattr(caps, "credentials_dir_fd", lambda create: (_ for _ in ()).throw(
            RuntimeError("the credential directory must be a private directory owned by this user")))
    else:
        monkeypatch.setattr(caps, "tidy_credentials", lambda request_ids: (_ for _ in ()).throw(ValueError("x")))
    before_events = len(store["events"])

    with caplog.at_level(logging.WARNING):
        detail = _remove(s["project"].id, links["planner"].id)

    assert "planner" not in {l.target_id for l in detail.runtime_links}
    assert [name for name, _ in store["events"][before_events:]] == ["projects_changed"]
    assert _caps(store["db"])[by["planner"].request_id][1] == "revoked"
    records = [r for r in caplog.records if r.levelno >= logging.WARNING]
    # Count warnings from the synchronous removal, but check every thread for leaks.
    warnings = [r.getMessage() for r in records if r.thread == threading.get_ident()]
    assert len(warnings) == 1 and "could not tidy 1 " in warnings[0] and len(warnings[0]) <= 200
    for value in secrets:
        assert all(value not in record.getMessage() for record in records)
    assert Path(by["planner"].credential_path).exists(), "left for reconciliation"


# ---------------------------------------------------------------------------
# Orderings between independent connections (each operation its own)
# ---------------------------------------------------------------------------

def _pause_after(monkeypatch: pytest.MonkeyPatch, module: Any, name: str) -> tuple[threading.Event, threading.Event]:
    """Pause the FIRST call of ``module.name`` right after it returns, inside
    the caller's writer transaction, until released."""
    paused, release = threading.Event(), threading.Event()
    real = getattr(module, name)
    state = {"first": True}

    def wrapper(*args: Any, **kwargs: Any) -> Any:
        result = real(*args, **kwargs)
        if state["first"]:
            state["first"] = False
            paused.set()
            assert release.wait(timeout=20)
        return result

    monkeypatch.setattr(module, name, wrapper)
    return paused, release


def _in_thread(target: Any) -> tuple[threading.Thread, dict[str, Any]]:
    outcome: dict[str, Any] = {}

    def run_it() -> None:
        try:
            outcome["result"] = target()
        except BaseException as exc:  # reported by the test
            outcome["error"] = exc

    thread = threading.Thread(target=run_it)
    thread.start()
    return thread, outcome


def _blocked_then_released(first: threading.Thread, paused: threading.Event, release: threading.Event,
                           second_target: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    assert paused.wait(timeout=20)
    second, second_outcome = _in_thread(second_target)
    second.join(timeout=0.5)
    assert second.is_alive(), "the second writer waits for the first's transaction"
    release.set()
    first.join(timeout=20)
    second.join(timeout=20)
    return second_outcome


def test_an_admission_committed_before_the_delete_has_its_capability_revoked(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    links = _links(s["project"].id)
    paused, release = _pause_after(monkeypatch, caps, "write_credentials")
    first, admitted = _in_thread(lambda: admit(store["db"], s["entry"].id, defaults(s, "planner")))
    removed = _blocked_then_released(first, paused, release, lambda: _remove(s["project"].id, links["planner"].id))

    assert "error" not in admitted and "error" not in removed
    target_rec = next(r for r in admitted["result"].recipients if r.recipient.target_id == "planner")
    assert _caps(store["db"])[target_rec.request_id][1:3] == ("revoked", "target_deleted")


def test_a_new_admission_after_the_delete_is_refused(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    links = _links(s["project"].id)
    paused, release = _pause_after(monkeypatch, caps, "revoke_capabilities_for_runtime_link")
    first, removed = _in_thread(lambda: _remove(s["project"].id, links["carol"].id))
    admitted = _blocked_then_released(
        first, paused, release, lambda: admit(store["db"], s["entry"].id, defaults(s, "planner")))

    assert "error" not in removed
    assert isinstance(admitted.get("error"), RuntimeError)
    assert "does not match a runtime link" in str(admitted["error"])
    assert db_rows(store["db"], "comment_reply_capabilities") == []


def test_a_reply_committed_before_the_delete_keeps_its_consumed_receipt(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s, by, links = _admitted(store)
    token = read_token(by["planner"].credential_path)
    paused, release = _pause_after(monkeypatch, caps, "_read_thread")
    first, replied = _in_thread(lambda: reply(store["db"], by["planner"].request_id, token, "Done."))
    removed = _blocked_then_released(first, paused, release, lambda: _remove(s["project"].id, links["planner"].id))

    assert "error" not in replied and "error" not in removed
    assert _caps(store["db"])[by["planner"].request_id][1:3] == ("consumed", None)
    assert reply(store["db"], by["planner"].request_id, token, "Done.") == replied["result"]


def test_a_reply_after_the_delete_is_refused_as_revoked(store, monkeypatch):
    import lens.domains.comments.capabilities as caps
    from lens.domains.comments.capabilities import ReplyRefused

    s, by, links = _admitted(store)
    token = read_token(by["planner"].credential_path)
    paused, release = _pause_after(monkeypatch, caps, "revoke_capabilities_for_runtime_link")
    first, removed = _in_thread(lambda: _remove(s["project"].id, links["planner"].id))
    replied = _blocked_then_released(
        first, paused, release, lambda: reply(store["db"], by["planner"].request_id, token, "Done."))

    assert "error" not in removed
    assert isinstance(replied.get("error"), ReplyRefused) and replied["error"].code == "revoked"
    assert _caps(store["db"])[by["planner"].request_id][1:3] == ("revoked", "target_deleted")


# ---------------------------------------------------------------------------
# With defaults resolved to their links at new issuance
# ---------------------------------------------------------------------------

def test_a_new_admission_to_a_default_after_its_link_was_deleted_is_refused(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    s = scenario(store)
    links = _links(s["project"].id)
    plain = append(s["thread"].id, "No mentions")
    paused, release = _pause_after(monkeypatch, caps, "revoke_capabilities_for_runtime_link")
    first, removed = _in_thread(lambda: _remove(s["project"].id, links["planner"].id))
    admitted = _blocked_then_released(
        first, paused, release, lambda: admit(store["db"], plain.id, defaults(s, "planner", "builder")))

    assert "error" not in removed
    assert isinstance(admitted.get("error"), RuntimeError)
    assert "does not match a runtime link of the thread's project" in str(admitted["error"])
    assert db_rows(store["db"], "comment_reply_capabilities") == []


def test_an_existing_default_row_without_a_recorded_link_still_revokes_by_identity(store):
    s, by, links = _admitted(store)
    assert _caps(store["db"])[by["planner"].request_id][3] == links["planner"].id
    # A default capability minted before defaults recorded their link.
    _insert_capability_like(store["db"], by["planner"].request_id, request_id="c" * 32, link_id=None)

    _remove(s["project"].id, links["planner"].id)

    caps = _caps(store["db"])
    assert caps["c" * 32][1:3] == ("revoked", "target_deleted")
    assert caps[by["planner"].request_id][1:3] == ("revoked", "target_deleted")
    assert caps[by["builder"].request_id][1] == "issued"

"""Admission: one frozen snapshot from defaults plus mentions, reply
capabilities minted per recipient, and the full-request replay rule.

The trusted inputs (AdmissionAuthority, ReplyPeer) are built here by a test
fixture factory; production never constructs them in this slice. Helpers in
this module are shared by the other capability suites.
"""
from __future__ import annotations

import asyncio
import os
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.conftest import BOARD_LANE, start_board_lane, stop_board_lane, thread_changes

FIXED_NOW = 1_800_000_000.0


class _FakeHandle:
    pass


def run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def use_data_home(home: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Point the process at one data home (its own store file inside it)."""
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(home, 0o700)
    db = home / "cache" / "ui-cache.sqlite3"
    db.parent.mkdir(mode=0o700, exist_ok=True)
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db)
    monkeypatch.setattr(sc_mod, "CACHE_ROOT", home / "cache")
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", home)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", home / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", home)
    return db


@pytest.fixture
def store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, request: pytest.FixtureRequest) -> dict[str, Any]:
    from lens.domains.comments import availability, capabilities

    events: list[tuple[str, dict[str, Any]]] = []

    def record(_handle: Any, name: str, payload: dict[str, Any]) -> None:
        events.append((name, payload))

    for module in ("projects.crud", "projects.action_items", "projects.action_tracks",
                   "comments.threads", "comments.capabilities", "comments.lifecycle"):
        # T-1170 B3: board writers that moved to the board lane no longer emit.
        monkeypatch.setattr(f"lens.domains.{module}.emit_change", record, raising=module.startswith("comments."))
    availability.reset_for_tests()
    capabilities.reset_for_tests()
    home = tmp_path / "home-a"
    db = use_data_home(home, monkeypatch)
    # T-1170 B3: ticket and decision discussion changes ride the board lane.
    # Binding the lane opens the store, so a test that proves its code creates
    # no store asks for the fixture without it (@pytest.mark.without_board_lane).
    lane: list[Any] = []
    with_lane = request.node.get_closest_marker("without_board_lane") is None
    if with_lane:
        start_board_lane(db).subscribe("lens.core", BOARD_LANE, lane.append)
    yield {"home": home, "db": db, "events": events, "lane": lane, "tmp": tmp_path}
    if with_lane:
        stop_board_lane()
    availability.reset_for_tests()
    capabilities.reset_for_tests()


def db_rows(db: Path, table: str) -> list[tuple[Any, ...]]:
    conn = sqlite3.connect(db)
    try:
        return conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
    finally:
        conn.close()


def store_identity(db: Path) -> str:
    conn = sqlite3.connect(db)
    try:
        return conn.execute("SELECT id FROM lens_store_identity").fetchone()[0]
    finally:
        conn.close()


def trusted_authority(db: Path, **overrides: Any) -> Any:
    from lens.domains.comments.authority import _HOST, AdmissionAuthority, profile_binding

    fields = {
        "kind": "host_local_user",
        "account_uid": os.geteuid(),
        "store_identity_id": store_identity(db),
        "profile_binding": profile_binding(),
        "ref": None,
    }
    fields.update(overrides)
    return AdmissionAuthority(**fields, _token=_HOST)


def trusted_peer(db: Path, **overrides: Any) -> Any:
    from lens.domains.comments.authority import _HOST, ReplyPeer, profile_binding

    fields = {
        "uid": os.geteuid(),
        "pid": os.getpid(),
        "transport": "unix_socket",
        "store_identity_id": store_identity(db),
        "profile_binding": profile_binding(),
    }
    fields.update(overrides)
    return ReplyPeer(**fields, _token=_HOST)


def project(name: str = "Project") -> Any:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))


def link(project_id: str, target: str) -> None:
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    run(add_project_runtime_link_impl(AddProjectRuntimeLinkArgs(
        project_id=project_id, kind="nexus-agent", source=GATEWAY, target_id=target,
    ), _FakeHandle()))


def task(project_id: str = "", title: str = "Task") -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    now = int(time.time() * 1000)
    item = ActionItem(id="", title=title, egregoreProjectId=project_id, createdAt=now, updatedAt=now)
    return run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


GATEWAY = "http://127.0.0.1:8765"


def identity(project_id: str, target: str) -> dict[str, str]:
    return {"project_id": project_id, "kind": "nexus-agent", "source": GATEWAY, "target_id": target}


def open_thread(task_id: str, recipients: list[dict[str, str]] | None = None) -> Any:
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import CommentThreadOpenArgs

    body = CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": task_id}, recipients=recipients or [])
    return run(comment_thread_open_impl(body, _FakeHandle()))


def append(thread_id: str, body: str = "Please review", kind: str = "ask", metadata: Any = None) -> Any:
    from lens.domains.comments.threads import comment_entry_append_impl
    from lens.schemas import CommentEntryAppendArgs

    args = {"thread_id": thread_id, "kind": kind, "body": body}
    if metadata is not None:
        args["metadata"] = metadata
    return run(comment_entry_append_impl(CommentEntryAppendArgs(**args), _FakeHandle()))


def thread_recipients(thread_id: str, include_removed: bool = False) -> list[Any]:
    from lens.domains.comments.threads import comment_recipients_list_impl
    from lens.schemas import CommentRecipientsListArgs

    args = CommentRecipientsListArgs(thread_id=thread_id, include_removed=include_removed)
    return run(comment_recipients_list_impl(args, _FakeHandle())).recipients


def mention(project_id: str, target: str, label: str) -> dict[str, Any]:
    return {"recipient": identity(project_id, target), "label": label}


def admit(db: Path, entry_id: str, defaults: list[dict[str, Any]] | None = None,
          mentions: list[dict[str, Any]] | None = None, authority: Any = None) -> Any:
    from lens.domains.comments.threads import admit_comment_for_delivery
    from lens.schemas import CommentAdmissionArgs

    body = CommentAdmissionArgs(entry_id=entry_id, recipients=defaults or [], mentions=mentions or [])
    return run(admit_comment_for_delivery(body, authority or trusted_authority(db), _FakeHandle()))


def read_token(path: str) -> bytes:
    """Read a credential the way the future helper will (never printed)."""
    import base64

    lines = Path(path).read_text().splitlines()
    assert lines[0] == "lens-comment-reply-v1"
    return base64.urlsafe_b64decode(lines[1] + "=" * (-len(lines[1]) % 4))


def reply(db: Path, request_id: str, token: bytes, body: str = "Done.", metadata: Any = None,
          peer: Any = None) -> Any:
    from lens.domains.comments.capabilities import admit_local_reply

    return run(admit_local_reply(request_id, token, body, metadata, peer or trusted_peer(db), _FakeHandle()))


def scenario(store: dict[str, Any]) -> dict[str, Any]:
    """A project with linked agents, a task thread with two default
    recipients, and an ask that mentions a third linked agent."""
    proj = project("Nexus")
    for target in ("prism", "bravo", "carol"):
        link(proj.id, target)
    work = task(proj.id)
    thread = open_thread(work.id, [identity(proj.id, "prism"), identity(proj.id, "bravo")])
    entry = append(thread.id, "Can you check?", metadata={"v": 1, "mentions": [mention(proj.id, "carol", "Carol")]})
    planner, bob = thread_recipients(thread.id)
    return {"project": proj, "task": work, "thread": thread, "entry": entry, "prism": planner, "bravo": bravo}


def defaults(s: dict[str, Any], *names: str) -> list[dict[str, Any]]:
    labels = {"prism": "Prism", "bravo": "Bravo"}
    return [{"thread_recipient_id": s[name].id, "label": labels[name]} for name in names]


# ---------------------------------------------------------------------------
# Metadata on the human append
# ---------------------------------------------------------------------------

def test_append_stores_canonical_metadata_and_legacy_reads_empty(store):
    proj = project()
    thread = open_thread(task(proj.id).id)
    with_mentions = append(thread.id, metadata={"mentions": [mention(proj.id, "prism", " Prism ")], "v": 1})
    plain = append(thread.id, kind="note")
    assert with_mentions.metadata == {"mentions": [mention(proj.id, "prism", "Prism")], "v": 1}
    assert plain.metadata == {"mentions": [], "v": 1}
    rows = {r[0]: r for r in db_rows(store["db"], "comment_entries")}
    assert rows[plain.id][12] == '{"mentions":[],"v":1}'


def test_append_refuses_mentions_of_another_project(store):
    proj, other = project("Mine"), project("Theirs")
    thread = open_thread(task(proj.id).id)
    with pytest.raises(RuntimeError, match="mention must name the thread's project"):
        append(thread.id, metadata={"v": 1, "mentions": [mention(other.id, "prism", "Prism")]})
    with pytest.raises(RuntimeError, match="mentions are allowed only on note and ask"):
        append(thread.id, kind="system", metadata={"v": 1, "mentions": [mention(proj.id, "prism", "Prism")]})
    assert db_rows(store["db"], "comment_entries") == []


# ---------------------------------------------------------------------------
# Admission
# ---------------------------------------------------------------------------

def test_admission_freezes_one_labelled_snapshot_and_mints_capabilities(store):
    s = scenario(store)
    result = admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))

    rows = {(r.origin, r.recipient.target_id): r for r in result.recipients}
    assert set(rows) == {("thread", "prism"), ("thread", "bravo"), ("mention", "carol")}
    assert rows[("mention", "carol")].label == "Carol" and rows[("mention", "carol")].link_id
    assert rows[("thread", "prism")].label == "Prism"
    assert rows[("thread", "prism")].link_id == _link_ids(s["project"].id)["prism"], "the resolved link row"
    for row in result.recipients:
        assert row.capability_state == "issued" and row.credential == "present"
        assert len(row.request_id) == 32 and row.expires_at_ms > 0
        assert Path(row.credential_path).name == row.request_id
    snapshot = db_rows(store["db"], "comment_entry_recipients")
    assert {r[2] for r in snapshot} == {"thread", "mention"}
    assert all(r[14] == 2 and r[10] for r in snapshot), "admission_version 2 and a label"
    capability_rows = db_rows(store["db"], "comment_reply_capabilities")
    assert len(capability_rows) == 3
    dumped = repr(result.model_dump())
    for path in (r.credential_path for r in result.recipients):
        token = read_token(path)
        assert token.hex() not in dumped
        assert all(token.hex() not in repr(row) for row in capability_rows)
    assert thread_changes(store["lane"])[-1] == (
        f"thread:{s['thread'].id}",
        {"threadId": s["thread"].id, "subjectKind": "task", "subjectKey": s["task"].id,
         "change": "admitted", "entryId": s["entry"].id},
    )
    assert [p for name, p in store["events"] if name == "comment_threads_changed"] == []


def test_a_default_that_is_also_mentioned_is_one_row_with_the_default_label(store):
    proj = project()
    link(proj.id, "prism")
    thread = open_thread(task(proj.id).id, [identity(proj.id, "prism")])
    entry = append(thread.id, metadata={"v": 1, "mentions": [mention(proj.id, "prism", "Paulie")]})
    (planner,) = thread_recipients(thread.id)
    result = admit(store["db"], entry.id, [{"thread_recipient_id": planner.id, "label": "Prism"}])
    assert [(r.origin, r.label) for r in result.recipients] == [("thread", "Prism")]
    assert result.recipients[0].link_id == _link_ids(proj.id)["prism"]


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ("closed", "comment thread is closed"),
        ("removed_default", "is not an active recipient"),
        ("unlinked_mention", "does not match a runtime link of the thread's project"),
        ("no_label", "label"),
        ("empty", "at least one recipient"),
        ("system_entry", "only local note and ask comments are delivered"),
    ],
)
def test_new_issuance_checks_current_state(store, change, message):
    from lens.domains.comments.threads import comment_recipient_remove_impl, comment_thread_close_impl
    from lens.schemas import CommentRecipientRemoveArgs, CommentThreadStateArgs

    s = scenario(store)
    entry_id = s["entry"].id
    chosen = defaults(s, "prism")
    if change == "closed":
        run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    elif change == "removed_default":
        run(comment_recipient_remove_impl(CommentRecipientRemoveArgs(
            thread_id=s["thread"].id, recipient_id=s["prism"].id), _FakeHandle()))
    elif change == "unlinked_mention":
        entry_id = append(s["thread"].id, metadata={"v": 1, "mentions": [
            mention(s["project"].id, "stranger", "Stranger")]}).id
    elif change == "no_label":
        chosen = [{"thread_recipient_id": s["prism"].id, "label": "  "}]
    elif change == "empty":
        entry_id = append(s["thread"].id, "no mentions").id
        chosen = []
    elif change == "system_entry":
        entry_id = append(s["thread"].id, "closed", kind="system").id
    with pytest.raises(RuntimeError, match=message):
        admit(store["db"], entry_id, chosen)
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    assert db_rows(store["db"], "comment_entry_admissions") == []


def test_the_effective_set_is_bounded(store, monkeypatch):
    import lens.domains.comments.threads as threads_mod

    monkeypatch.setattr(threads_mod, "_ADMISSION_MAX", 2)
    s = scenario(store)
    with pytest.raises(RuntimeError, match="at most 2 recipients"):
        admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))


@pytest.mark.parametrize(
    ("override", "message"),
    [
        ({"kind": "bundled_consumer_grant"}, "unsupported authority kind"),
        ({"account_uid": 0 if os.geteuid() else 1}, "account"),
        ({"store_identity_id": "f" * 32}, "store identity"),
        ({"profile_binding": "pb1:" + "0" * 64}, "profile binding"),
        ({"ref": "grant-1"}, "authority ref"),
    ],
)
def test_untrusted_authority_values_are_refused(store, override, message):
    s = scenario(store)
    with pytest.raises(RuntimeError, match=message):
        admit(store["db"], s["entry"].id, defaults(s, "prism"), authority=trusted_authority(store["db"], **override))
    assert db_rows(store["db"], "comment_entry_admissions") == []


def test_authority_and_peer_cannot_be_built_without_the_host_token(store):
    from lens.domains.comments.authority import AdmissionAuthority, ReplyPeer

    with pytest.raises(TypeError, match="host"):
        AdmissionAuthority(kind="host_local_user", account_uid=os.geteuid(), store_identity_id="x",
                           profile_binding="y", ref=None)
    with pytest.raises(TypeError, match="host"):
        ReplyPeer(uid=os.geteuid(), pid=1, transport="unix_socket", store_identity_id="x", profile_binding="y",
                  _token=object())


# ---------------------------------------------------------------------------
# Replay equality
# ---------------------------------------------------------------------------

def test_an_identical_admission_returns_the_frozen_result_with_no_side_effects(store):
    s = scenario(store)
    first = admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))
    tables = {t: db_rows(store["db"], t) for t in (
        "comment_entry_admissions", "comment_entry_recipients", "comment_reply_capabilities")}
    files = sorted(os.listdir(Path(first.recipients[0].credential_path).parent))
    emitted = len(store["events"])

    again = admit(store["db"], s["entry"].id, defaults(s, "bravo", "prism"))

    assert again.replayed is True and first.replayed is False
    key = lambda r: (r.origin, r.recipient.target_id)  # noqa: E731
    assert sorted((key(r), r.request_id, r.expires_at_ms, r.credential_path) for r in again.recipients) == sorted(
        (key(r), r.request_id, r.expires_at_ms, r.credential_path) for r in first.recipients)
    assert {t: db_rows(store["db"], t) for t in tables} == tables
    assert sorted(os.listdir(Path(first.recipients[0].credential_path).parent)) == files
    assert len(store["events"]) == emitted


@pytest.mark.parametrize("difference", ["label", "evidence", "recipient_set", "authority_uid"])
def test_any_difference_in_the_normalised_request_is_frozen(store, difference):
    s = scenario(store)
    admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))
    chosen = defaults(s, "prism", "bravo")
    authority = None
    if difference == "label":
        chosen[0]["label"] = "Prism S."
    elif difference == "evidence":
        chosen[0]["agent_id"] = "agent-prism"
    elif difference == "recipient_set":
        chosen = defaults(s, "prism")
    elif difference == "authority_uid":
        authority = trusted_authority(store["db"], account_uid=os.geteuid() + 1)
    from lens.domains.comments.threads import CommentAdmissionRefused

    with pytest.raises(RuntimeError, match="frozen|account") as refused:
        admit(store["db"], s["entry"].id, chosen, authority=authority)
    if difference != "authority_uid":
        assert isinstance(refused.value, CommentAdmissionRefused) and refused.value.code == "frozen"


def test_replay_never_renews_or_resurrects_capabilities(store, monkeypatch):
    from lens.domains.comments.threads import comment_thread_close_impl, comment_thread_reopen_impl
    from lens.schemas import CommentThreadStateArgs

    s = scenario(store)
    first = admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))
    run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    again = admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))
    assert {r.capability_state for r in again.recipients} == {"revoked"}
    assert {r.expires_at_ms for r in again.recipients} == {r.expires_at_ms for r in first.recipients}


def test_a_legacy_snapshot_stays_historical(store):
    s = scenario(store)
    conn = sqlite3.connect(store["db"])
    try:
        conn.execute(
            "INSERT INTO comment_entry_recipients (id, entry_id, origin, thread_recipient_id, project_id,"
            " kind, source, target_id, admitted_at) VALUES ('legacy-snap', ?, 'thread', ?, ?, 'nexus-agent', ?,"
            " 'prism', 1.0)",
            (s["entry"].id, s["prism"].id, s["project"].id, GATEWAY),
        )
        conn.commit()
    finally:
        conn.close()
    from lens.domains.comments.threads import CommentAdmissionRefused

    with pytest.raises(CommentAdmissionRefused, match="historical") as refused:
        admit(store["db"], s["entry"].id, defaults(s, "prism"))
    assert refused.value.code == "historical"
    assert db_rows(store["db"], "comment_reply_capabilities") == []


# ---------------------------------------------------------------------------
# New issuance resolves every default to a current runtime link (C39)
# ---------------------------------------------------------------------------

def _link_ids(project_id: str) -> dict[str, str]:
    from lens.domains.projects.crud import _read_project_detail

    return {l.target_id: l.id for l in _read_project_detail(project_id).runtime_links}


def _remove_link(project_id: str, link_id: str) -> None:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    run(remove_project_runtime_link_impl(
        RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id), _FakeHandle()))


def _nothing_issued(store: dict[str, Any]) -> None:
    for table in ("comment_reply_capabilities", "comment_entry_admissions", "comment_entry_recipients"):
        assert db_rows(store["db"], table) == [], table
    folder = store["home"] / "comment-reply" / "credentials"
    assert not folder.exists() or os.listdir(folder) == []


def test_each_default_and_its_capability_record_the_resolved_link_row(store):
    s = scenario(store)
    result = admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))
    ids = _link_ids(s["project"].id)
    assert {r.recipient.target_id: r.link_id for r in result.recipients} == ids
    conn = sqlite3.connect(store["db"])
    try:
        recorded = dict(conn.execute("SELECT target_id, link_id FROM comment_reply_capabilities").fetchall())
    finally:
        conn.close()
    assert recorded == ids


@pytest.mark.parametrize("problem", ["link_missing", "legacy_link_without_source", "foreign_project", "no_project"])
def test_a_default_that_does_not_resolve_refuses_the_whole_admission(store, problem):
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.schemas import CommentRecipientAddArgs

    s = scenario(store)
    project_id = s["project"].id
    chosen = defaults(s, "prism", "bravo")
    entry_id = s["entry"].id
    message = "does not match a runtime link of the thread's project"
    if problem == "link_missing":
        _remove_link(project_id, _link_ids(project_id)["prism"])
    elif problem == "legacy_link_without_source":
        conn = sqlite3.connect(store["db"])
        try:
            conn.execute("UPDATE project_runtime_links SET source = NULL WHERE target_id = 'prism'")
            conn.commit()
        finally:
            conn.close()
    elif problem == "foreign_project":
        other = project("Other")
        link(other.id, "zoe")
        zoe = run(comment_recipient_add_impl(CommentRecipientAddArgs(
            thread_id=s["thread"].id, recipient=identity(other.id, "zoe")), _FakeHandle()))
        chosen = chosen + [{"thread_recipient_id": zoe.id, "label": "Zoe"}]
        message = "is not in the thread's project"
    else:
        loose = open_thread(task().id, [identity(project_id, "prism")])
        entry_id = append(loose.id, "No project here").id
        chosen = [{"thread_recipient_id": thread_recipients(loose.id)[0].id, "label": "Prism"}]
        message = "comment thread has no project"
    recipients_before = db_rows(store["db"], "comment_thread_recipients")

    with pytest.raises(RuntimeError, match=message):
        admit(store["db"], entry_id, chosen)

    _nothing_issued(store)
    assert db_rows(store["db"], "comment_thread_recipients") == recipients_before, "recipients untouched"


def test_replay_precedes_link_validation_and_never_remints(store):
    s = scenario(store)
    project_id = s["project"].id
    first = admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))
    original = _link_ids(project_id)["prism"]
    _remove_link(project_id, original)
    link(project_id, "prism")
    assert _link_ids(project_id)["prism"] != original
    rows = db_rows(store["db"], "comment_reply_capabilities")

    again = admit(store["db"], s["entry"].id, defaults(s, "prism", "bravo"))

    assert again.replayed is True, "the resolved link id is not part of the request digest"
    planner = next(r for r in again.recipients if r.recipient.target_id == "prism")
    assert (planner.capability_state, planner.link_id) == ("revoked", original)
    assert db_rows(store["db"], "comment_reply_capabilities") == rows
    assert {r.request_id for r in again.recipients} == {r.request_id for r in first.recipients}


def test_a_new_admission_may_use_a_newly_linked_target_without_resurrecting_the_old(store):
    s = scenario(store)
    project_id = s["project"].id
    first = admit(store["db"], s["entry"].id, defaults(s, "prism"))
    old = next(r for r in first.recipients if r.recipient.target_id == "prism")
    _remove_link(project_id, _link_ids(project_id)["prism"])
    link(project_id, "prism")
    later = append(s["thread"].id, "After re-linking")

    fresh = admit(store["db"], later.id, defaults(s, "prism"))

    (planner,) = fresh.recipients
    assert planner.capability_state == "issued" and planner.link_id == _link_ids(project_id)["prism"]
    assert planner.request_id != old.request_id
    conn = sqlite3.connect(store["db"])
    try:
        (state,) = conn.execute(
            "SELECT state FROM comment_reply_capabilities WHERE request_id = ?", (old.request_id,)
        ).fetchone()
    finally:
        conn.close()
    assert state == "revoked"

"""Sending a comment records one row per agent it went to and
mints nothing; the legacy capability rows an older Lens admitted are still honoured
by the local reply door.

``comments.entry_address`` replaced the admission: no freeze, replay, authority or
link refusal. ``admit`` below SEEDS a legacy capability-bearing admission exactly as
the removed writer stored it, so the reply door, credential and revocation suites keep
testing the capability code against the rows a store may already hold. Helpers in this
module are shared by the other comment suites.
"""
from __future__ import annotations

import asyncio
import os
import sqlite3
import time
import uuid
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
        # B3: board writers that moved to the board lane no longer emit.
        monkeypatch.setattr(f"lens.domains.{module}.emit_change", record, raising=module.startswith("comments."))
    availability.reset_for_tests()
    capabilities.reset_for_tests()
    home = tmp_path / "home-a"
    db = use_data_home(home, monkeypatch)
    # B3: ticket and decision discussion changes ride the board lane.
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


def admit(db: Path, entry_id: str, defaults: list[dict[str, Any]] | None = None, authority: Any = None) -> Any:
    """Seed a LEGACY capability-bearing admission (test fixture, not product code).

    removed the writer (``admit_comment_for_delivery``); the reply door still honours
    the rows a store already holds. This writes what that writer stored, under the same
    writer lock and checks: the host authority, one admission row, one recipient row per
    default (resolved to its current runtime link) and per mention of the comment, one
    minted capability each, and the ``admitted`` change. An entry already seeded returns
    its stored rows unchanged (``replayed``); nothing is reminted.
    """
    from lens.domains.comments import capabilities as caps
    from lens.domains.comments import threads
    from lens.domains.comments.authority import check_authority
    from lens.domains.comments.metadata import parse_stored

    authority = authority or trusted_authority(db)
    caps.reconcile_once()
    written: list[str] = []
    try:
        with threads._comment_write(after_move="refused") as conn:
            if conn.execute("SELECT 1 FROM comment_entry_admissions WHERE entry_id = ?", (entry_id,)).fetchone():
                return caps.admission_result(conn, entry_id, replayed=True)
            check_authority(conn, authority)
            thread_id, kind, source, metadata = conn.execute(
                "SELECT thread_id, kind, source, metadata_json FROM comment_entries WHERE id = ?", (entry_id,)
            ).fetchone()
            assert kind in ("note", "ask") and source == "local_user", "legacy admissions were local notes and asks"
            thread = threads._require_thread(conn, str(thread_id))
            if thread.state != "open":
                raise RuntimeError(f"comment thread is closed: {thread.id}")
            effective: dict[tuple[str, ...], dict[str, Any]] = {}
            for item in defaults or []:
                row = conn.execute(
                    "SELECT project_id, kind, source, target_id FROM comment_thread_recipients"
                    " WHERE id = ? AND thread_id = ? AND removed_at IS NULL",
                    (item["thread_recipient_id"], thread.id),
                ).fetchone()
                assert row is not None, "a legacy default was an active thread recipient"
                effective.setdefault(tuple(row), {
                    "origin": "thread", "thread_recipient_id": item["thread_recipient_id"], "mention_ordinal": None,
                    "label": item["label"], "agent_id": item.get("agent_id"), "session_id": item.get("session_id"),
                })
            for ordinal, item in enumerate(parse_stored(metadata)["mentions"], start=1):
                r = item["recipient"]
                effective.setdefault((r["project_id"], r["kind"], r["source"], r["target_id"]), {
                    "origin": "mention", "thread_recipient_id": None, "mention_ordinal": ordinal,
                    "label": item["label"], "agent_id": None, "session_id": None,
                })
            for identity, part in effective.items():
                part["link_id"] = threads._current_link(conn, list(identity))
                if part["link_id"] is None or identity[0] != thread.project_id:
                    raise RuntimeError("a legacy recipient does not match a runtime link of the thread's project")
            now = time.time()
            now_ms = caps._now_ms()
            conn.execute(
                """
                INSERT INTO comment_entry_admissions (entry_id, admission_version, thread_id, store_identity_id,
                    authority_kind, authority_account_uid, authority_ref, request_digest, recipient_count,
                    admitted_at_ms)
                VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (entry_id, thread.id, authority.store_identity_id, authority.kind, authority.account_uid,
                 authority.ref, "sha256:legacy-" + entry_id, len(effective), now_ms),
            )
            issued = []
            for identity, part in effective.items():
                snapshot_id = uuid.uuid4().hex
                conn.execute(
                    f"""
                    INSERT INTO comment_entry_recipients ({threads._SNAPSHOT_COLUMNS}, origin, mention_ordinal,
                        link_id, label, admission_version)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)
                    """,
                    (snapshot_id, entry_id, part["thread_recipient_id"], *identity, part["agent_id"],
                     part["session_id"], now, part["origin"], part["mention_ordinal"], part["link_id"],
                     part["label"]),
                )
                issued.append((snapshot_id, identity, part))
            caps.mint_capabilities(conn, thread.id, entry_id, authority, issued, now_ms, written)
            result = caps.admission_result(conn, entry_id, replayed=False)
            notice = threads._stage_change(conn, thread, "admitted", entryId=entry_id)
    except BaseException:
        caps._discard_files_after_rollback(written)
        raise
    threads._notify(_FakeHandle(), notice)
    return result


def address(entry_id: str, recipients: list[tuple[dict[str, str], str]]) -> Any:
    """``comments.entry_address``: the Send of a saved comment to (identity, label) pairs."""
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    return run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=entry_id, recipients=[{"recipient": r, "label": label} for r, label in recipients],
    ), _FakeHandle()))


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
    for target in ("planner", "builder", "carol"):
        link(proj.id, target)
    work = task(proj.id)
    thread = open_thread(work.id, [identity(proj.id, "planner"), identity(proj.id, "builder")])
    entry = append(thread.id, "Can you check?", metadata={"v": 1, "mentions": [mention(proj.id, "carol", "Carol")]})
    paul, bob = thread_recipients(thread.id)
    return {"project": proj, "task": work, "thread": thread, "entry": entry, "planner": paul, "builder": bob}


def defaults(s: dict[str, Any], *names: str) -> list[dict[str, Any]]:
    labels = {"planner": "Planner", "builder": "Builder"}
    return [{"thread_recipient_id": s[name].id, "label": labels[name]} for name in names]


# ---------------------------------------------------------------------------
# Metadata on the human append
# ---------------------------------------------------------------------------

def test_append_stores_canonical_metadata_and_legacy_reads_empty(store):
    proj = project()
    thread = open_thread(task(proj.id).id)
    with_mentions = append(thread.id, metadata={"mentions": [mention(proj.id, "planner", " Planner ")], "v": 1})
    plain = append(thread.id, kind="note")
    assert with_mentions.metadata == {"mentions": [mention(proj.id, "planner", "Planner")], "v": 1}
    assert plain.metadata == {"mentions": [], "v": 1}
    rows = {r[0]: r for r in db_rows(store["db"], "comment_entries")}
    assert rows[plain.id][12] == '{"mentions":[],"v":1}'


def test_append_refuses_mentions_of_another_project(store):
    proj, other = project("Mine"), project("Theirs")
    thread = open_thread(task(proj.id).id)
    with pytest.raises(RuntimeError, match="mention must name the thread's project"):
        append(thread.id, metadata={"v": 1, "mentions": [mention(other.id, "planner", "Planner")]})
    with pytest.raises(RuntimeError, match="mentions are allowed only on note and ask"):
        append(thread.id, kind="system", metadata={"v": 1, "mentions": [mention(proj.id, "planner", "Planner")]})
    assert db_rows(store["db"], "comment_entries") == []


# ---------------------------------------------------------------------------
# Sending: one row per agent, nothing minted, nothing frozen
# ---------------------------------------------------------------------------

def _sent(store: dict[str, Any], s: dict[str, Any], entry_id: str | None = None,
          names: tuple[str, ...] = ("planner", "builder", "carol")) -> Any:
    labels = {"planner": "Planner", "builder": "Builder", "carol": "Carol"}
    pid = s["project"].id
    return address(entry_id or s["entry"].id, [(identity(pid, name), labels[name]) for name in names])


def test_a_send_records_one_labelled_row_per_recipient_and_mints_no_capability(store):
    """Replaces the admission freeze + mint test: the Send records rows, mints nothing."""
    s = scenario(store)
    result = _sent(store, s)

    assert [(r.recipient.target_id, r.label) for r in result.recipients] == [
        ("planner", "Planner"), ("builder", "Builder"), ("carol", "Carol")]
    links = _link_ids(s["project"].id)
    snapshot = db_rows(store["db"], "comment_entry_recipients")
    assert {r[2] for r in snapshot} == {"thread"}, "origin thread: the renderer's resolved list"
    assert all(r[14] == 2 and r[10] for r in snapshot), "admission_version 2 and a label"
    stored = {row.recipient.target_id: row.link_id for row in _entry_rows(s["entry"].id)}
    assert stored == links
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert not (store["home"] / "comment-reply" / "credentials").exists()
    assert thread_changes(store["lane"])[-1] == (
        f"thread:{s['thread'].id}",
        {"threadId": s["thread"].id, "subjectKind": "task", "subjectKey": s["task"].id,
         "change": "addressed", "entryId": s["entry"].id},
    )
    assert [p for name, p in store["events"] if name == "comment_threads_changed"] == []


def test_the_same_agent_named_twice_in_one_send_is_one_row_with_the_first_label(store):
    """Replaces 'a default that is also mentioned is one row': de-duplicated by identity."""
    proj = project()
    link(proj.id, "planner")
    thread = open_thread(task(proj.id).id)
    entry = append(thread.id, "@planner and again @Planneralt")
    result = address(entry.id, [(identity(proj.id, "planner"), "Planner"), (identity(proj.id, "planner"), "Planneralt")])
    assert [(r.recipient.target_id, r.label) for r in result.recipients] == [("planner", "Planner")]
    assert [row.link_id for row in _entry_rows(entry.id)] == [_link_ids(proj.id)["planner"]]


@pytest.mark.parametrize(
    ("change", "refused"),
    [
        ("closed", "comment thread is closed"),
        ("removed_default", None),
        ("unlinked_mention", None),
        ("system_entry", "only local note and ask comments are sent"),
    ],
)
def test_a_send_refuses_only_a_closed_thread_or_a_non_local_entry(store, change, refused):
    """Replaces 'new issuance checks current state': no membership or link check at Send."""
    from lens.domains.comments.threads import comment_recipient_remove_impl, comment_thread_close_impl
    from lens.schemas import CommentRecipientRemoveArgs, CommentThreadStateArgs

    s = scenario(store)
    entry_id = s["entry"].id
    who = [(identity(s["project"].id, "planner"), "Planner")]
    if change == "closed":
        run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    elif change == "removed_default":
        run(comment_recipient_remove_impl(CommentRecipientRemoveArgs(
            thread_id=s["thread"].id, recipient_id=s["planner"].id), _FakeHandle()))
    elif change == "unlinked_mention":
        who = [(identity(s["project"].id, "stranger"), "Stranger")]
    else:
        entry_id = append(s["thread"].id, "closed", kind="system").id
    if refused:
        with pytest.raises(RuntimeError, match=refused):
            address(entry_id, who)
        assert db_rows(store["db"], "comment_entry_recipients") == []
    else:
        (row,) = address(entry_id, who).recipients
        assert row.recipient.target_id == who[0][0]["target_id"]
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    assert db_rows(store["db"], "comment_entry_admissions") == []


def test_a_send_takes_one_to_thirty_two_labelled_recipients(store):
    """Replaces 'the effective set is bounded': the wire shape bounds a Send."""
    from pydantic import ValidationError

    from lens.schemas import CommentEntryAddressArgs

    s = scenario(store)
    one = {"recipient": identity(s["project"].id, "planner"), "label": "Planner"}
    with pytest.raises(ValidationError):
        CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=[])
    with pytest.raises(ValidationError):
        CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=[one] * 33)
    with pytest.raises(ValidationError):
        CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=[one], authority={"kind": "host_local_user"})
    with pytest.raises(RuntimeError, match="label"):
        address(s["entry"].id, [(identity(s["project"].id, "planner"), "  ")])
    assert len(CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=[one] * 32).recipients) == 32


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
    from lens.domains.comments.authority import check_authority
    from lens.domains.comments.threads import _comment_read

    scenario(store)
    with _comment_read() as conn:
        check_authority(conn, trusted_authority(store["db"]))
        with pytest.raises(RuntimeError, match=message):
            check_authority(conn, trusted_authority(store["db"], **override))


def test_authority_and_peer_cannot_be_built_without_the_host_token(store):
    from lens.domains.comments.authority import AdmissionAuthority, ReplyPeer

    with pytest.raises(TypeError, match="host"):
        AdmissionAuthority(kind="host_local_user", account_uid=os.geteuid(), store_identity_id="x",
                           profile_binding="y", ref=None)
    with pytest.raises(TypeError, match="host"):
        ReplyPeer(uid=os.geteuid(), pid=1, transport="unix_socket", store_identity_id="x", profile_binding="y",
                  _token=object())


# ---------------------------------------------------------------------------
# A later Send of the same comment: rows reused, never refused
# ---------------------------------------------------------------------------

def _entry_rows(entry_id: str) -> list[Any]:
    from lens.domains.comments.threads import _comment_read, _snapshots

    with _comment_read() as conn:
        return _snapshots(conn, [entry_id]).get(entry_id, [])


def test_sending_the_same_set_again_reuses_its_rows_and_adds_none(store):
    """Replaces 'an identical admission returns the frozen result': no replay, just the same rows."""
    s = scenario(store)
    first = _sent(store, s)
    rows = db_rows(store["db"], "comment_entry_recipients")
    again = _sent(store, s, names=("builder", "planner", "carol"))
    assert {r.snapshot_id for r in again.recipients} == {r.snapshot_id for r in first.recipients}
    assert [r.recipient.target_id for r in again.recipients] == ["builder", "planner", "carol"], "request order"
    assert db_rows(store["db"], "comment_entry_recipients") == rows
    assert [r.message for r in again.recipients] == [
        next(f.message for f in first.recipients if f.snapshot_id == r.snapshot_id) for r in again.recipients]


@pytest.mark.parametrize("difference", ["label", "evidence", "recipient_set"])
def test_a_send_with_a_different_label_evidence_or_set_is_never_refused(store, difference):
    """Replaces 'any difference in the normalised request is frozen'."""
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    s = scenario(store)
    pid = s["project"].id
    _sent(store, s, names=("planner", "builder"))
    recipients = [{"recipient": identity(pid, "planner"), "label": "Planner"}]
    if difference == "label":
        recipients[0]["label"] = "Planner S."
    elif difference == "evidence":
        recipients[0]["agent_id"] = "agent-planner"
    else:
        recipients.append({"recipient": identity(pid, "carol"), "label": "Carol"})
    result = run(comment_entry_address_impl(
        CommentEntryAddressArgs(entry_id=s["entry"].id, recipients=recipients), _FakeHandle()))
    assert [r.recipient.target_id for r in result.recipients] == [r["recipient"]["target_id"] for r in recipients]
    assert len(_entry_rows(s["entry"].id)) == (3 if difference == "recipient_set" else 2)


def test_a_send_after_close_and_reopen_mints_nothing_and_legacy_capabilities_stay_revoked(store):
    """Replaces 'replay never renews or resurrects capabilities'."""
    from lens.domains.comments.threads import comment_thread_close_impl, comment_thread_reopen_impl
    from lens.schemas import CommentThreadStateArgs

    s = scenario(store)
    legacy = admit(store["db"], s["entry"].id, defaults(s, "planner", "builder"))
    run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    capabilities_before = db_rows(store["db"], "comment_reply_capabilities")
    again = _sent(store, s)
    assert {r.snapshot_id for r in again.recipients} == {r.snapshot_id for r in legacy.recipients}
    assert db_rows(store["db"], "comment_reply_capabilities") == capabilities_before
    conn = sqlite3.connect(store["db"])
    try:
        states = {row[0] for row in conn.execute("SELECT state FROM comment_reply_capabilities")}
    finally:
        conn.close()
    assert states == {"revoked"}


def test_a_send_on_a_comment_with_a_legacy_row_reuses_that_row(store):
    """Replaces 'a legacy snapshot stays historical': an old row is the agent's row."""
    s = scenario(store)
    conn = sqlite3.connect(store["db"])
    try:
        conn.execute(
            "INSERT INTO comment_entry_recipients (id, entry_id, origin, thread_recipient_id, project_id,"
            " kind, source, target_id, admitted_at) VALUES ('legacy-snap', ?, 'thread', ?, ?, 'nexus-agent', ?,"
            " 'planner', 1.0)",
            (s["entry"].id, s["planner"].id, s["project"].id, GATEWAY),
        )
        conn.commit()
    finally:
        conn.close()
    result = _sent(store, s, names=("planner", "builder"))
    assert [r.snapshot_id for r in result.recipients][0] == "legacy-snap"
    assert result.recipients[0].label == "Planner", "a legacy row without a label shows the label sent"
    assert len(db_rows(store["db"], "comment_entry_recipients")) == 2
    assert db_rows(store["db"], "comment_reply_capabilities") == []


# ---------------------------------------------------------------------------
# Links: recorded as data at Send, never a precondition
# ---------------------------------------------------------------------------

def _link_ids(project_id: str) -> dict[str, str]:
    from lens.domains.projects.crud import _read_project_detail

    return {l.target_id: l.id for l in _read_project_detail(project_id).runtime_links}


def _remove_link(project_id: str, link_id: str) -> None:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    run(remove_project_runtime_link_impl(
        RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id), _FakeHandle()))


def test_each_linked_recipient_row_records_the_current_link_row(store):
    """Replaces 'each default and its capability record the resolved link row'."""
    s = scenario(store)
    _sent(store, s)
    assert {r.recipient.target_id: r.link_id for r in _entry_rows(s["entry"].id)} == _link_ids(s["project"].id)


@pytest.mark.parametrize("problem", ["link_missing", "legacy_link_without_source", "foreign_project", "no_project"])
def test_a_send_records_each_identity_with_its_own_current_link_or_none(store, problem):
    """Replaces 'a default that does not resolve refuses the whole admission': Nexus owns delivery."""
    s = scenario(store)
    project_id = s["project"].id
    entry_id = s["entry"].id
    who = [(identity(project_id, "planner"), "Planner"), (identity(project_id, "builder"), "Builder")]
    expected_peer_link = None
    if problem == "link_missing":
        _remove_link(project_id, _link_ids(project_id)["planner"])
    elif problem == "legacy_link_without_source":
        conn = sqlite3.connect(store["db"])
        try:
            conn.execute("UPDATE project_runtime_links SET source = NULL WHERE target_id = 'planner'")
            conn.commit()
        finally:
            conn.close()
    elif problem == "foreign_project":
        other = project("Other")
        link(other.id, "planner")
        who[0] = (identity(other.id, "planner"), "Planner")
        expected_peer_link = _link_ids(other.id)["planner"]
    else:
        # A projectless thread: the identity still names its project, so its link is recorded.
        loose = open_thread(task().id)
        entry_id = append(loose.id, "No project here").id
        expected_peer_link = _link_ids(project_id)["planner"]
    recipients_before = db_rows(store["db"], "comment_thread_recipients")

    result = address(entry_id, who)

    assert [r.recipient.target_id for r in result.recipients] == ["planner", "builder"]
    links = {r.recipient.target_id: r.link_id for r in _entry_rows(entry_id)}
    assert links["planner"] == expected_peer_link
    assert links["builder"] == _link_ids(project_id)["builder"]
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    assert db_rows(store["db"], "comment_thread_recipients") == recipients_before, "recipients untouched"


def test_a_later_send_after_relinking_reuses_the_row_and_keeps_its_recorded_link(store):
    """Replaces 'replay precedes link validation and never remints'."""
    s = scenario(store)
    project_id = s["project"].id
    first = _sent(store, s, names=("planner",))
    original = _link_ids(project_id)["planner"]
    _remove_link(project_id, original)
    link(project_id, "planner")
    assert _link_ids(project_id)["planner"] != original

    again = _sent(store, s, names=("planner",))

    assert again.recipients[0].snapshot_id == first.recipients[0].snapshot_id
    assert [r.link_id for r in _entry_rows(s["entry"].id)] == [original], "the row records the link it was sent on"
    assert db_rows(store["db"], "comment_reply_capabilities") == []


def test_a_later_comment_after_relinking_records_the_new_link_and_legacy_capabilities_stay_revoked(store):
    """Replaces 'a new admission may use a newly linked target without resurrecting the old'."""
    s = scenario(store)
    project_id = s["project"].id
    legacy = admit(store["db"], s["entry"].id, defaults(s, "planner"))
    old = next(r for r in legacy.recipients if r.recipient.target_id == "planner")
    _remove_link(project_id, _link_ids(project_id)["planner"])
    link(project_id, "planner")
    later = append(s["thread"].id, "After re-linking")

    (paul,) = _sent(store, s, later.id, names=("planner",)).recipients

    assert [r.link_id for r in _entry_rows(later.id)] == [_link_ids(project_id)["planner"]]
    assert paul.snapshot_id != old.snapshot_id
    conn = sqlite3.connect(store["db"])
    try:
        states = conn.execute("SELECT request_id, state FROM comment_reply_capabilities").fetchall()
    finally:
        conn.close()
    assert dict(states)[old.request_id] == "revoked"
    assert len(states) == len(legacy.recipients), "nothing minted for the new Send"

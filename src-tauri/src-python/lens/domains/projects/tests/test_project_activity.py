"""Project Overview Activity Feed.

Covers:
- Wire registration of ``projects.project_activity_list``
- Unified read across existing ui-cache.sqlite3 tables (no new event log table):
  - action_item_updates (manual + auto)
  - action_items (created + closed)
  - action_decisions (asked) + action_decision_events (approve/change/reopen/withdraw)
  - comment_threads (ticket-scoped & project-level, actor from first comment entry)
  - action_item_documents & action_item_links (optional tables: skipped when absent, included when present)
- Project isolation (Project B never leaks into Project A)
- Deterministic newest-first order + keyset cursor pagination across >50 rows including identical timestamps
- Server-side filter by actor and by kind across full history + distinct project actors/kinds
- Security/hygiene: limit clamping, malformed JSON safety, invalid project_id / cursor rejection
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

import pytest


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    db_path = cache_dir / "ui-cache.sqlite3"

    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", cache_dir)
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(
        "lens.domains.projects.action_items.emit_change",
        lambda _handle, _name, _payload: None,
        raising=False,  # action_items no longer imports emit_change (audit D9)
    )
    monkeypatch.setattr(
        "lens.domains.projects.action_decisions.emit_change",
        lambda _handle, _name, _payload: None,
        raising=False,
    )
    monkeypatch.setattr(
        "lens.domains.projects.crud.emit_change",
        lambda _handle, _name, _payload: None,
    )

    conn = sc_mod._connect_ui_cache_db()
    conn.close()
    return {"home": tmp_path, "db": db_path}


def _seed_project(db_path: Path, project_id: str, name: str = "Demo") -> None:
    now = time.time()
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO projects (
                id, name, description, status, default_profile_id,
                created_at, updated_at, metadata_json
            ) VALUES (?, ?, '', 'active', NULL, ?, ?, '{}')
            """,
            (project_id, name, now, now),
        )
        conn.commit()
    finally:
        conn.close()


def _seed_item(
    db_path: Path,
    *,
    item_id: str,
    project_id: str,
    ref_number: int,
    title: str,
    status: str = "todo",
    created_at: float,
    completed_at: float | None = None,
    origin_json: str = "{}",
    assignee_json: str = "{}",
) -> None:
    item_json = json.dumps({"id": item_id, "title": title, "status": status})
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO action_items (
                id, title, description, status, priority, assignee_json,
                acceptance_criteria, origin_json, parent_id, project_id, repo,
                metadata_json, item_json, created_at, updated_at, completed_at, ref_number
            ) VALUES (?, ?, '', ?, 'medium', ?, '', ?, NULL, ?, '', '{}', ?, ?, ?, ?, ?)
            """,
            (
                item_id,
                title,
                status,
                assignee_json,
                origin_json,
                project_id,
                item_json,
                created_at,
                created_at,
                completed_at,
                ref_number,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def _seed_update(
    db_path: Path,
    *,
    update_id: str,
    item_id: str,
    kind: str,
    body: str,
    author: str,
    created_at: float,
    auto: bool = False,
    source: str | None = None,
) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO action_item_updates (
                id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id
            ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL)
            """,
            (
                update_id,
                item_id,
                kind,
                body,
                author,
                source or ("auto" if auto else "ui"),
                1 if auto else 0,
                created_at,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def _seed_decision(
    db_path: Path,
    *,
    decision_id: str,
    ref_number: int,
    project_id: str,
    title: str,
    asked_by_json: str,
    created_at: float,
    state: str = "open",
    current_answer_id: str | None = None,
    decided_at: float | None = None,
) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO action_decisions (
                id, ref_number, project_id, track_id, title, context, area,
                options_json, recommended_key, recommendation, state, origin,
                origin_ref, asked_by_json, current_answer_id, revision,
                created_at, updated_at, decided_at
            ) VALUES (?, ?, ?, NULL, ?, '', '', '[]', NULL, '', ?, 'local_user', NULL, ?, ?, 1, ?, ?, ?)
            """,
            (
                decision_id,
                ref_number,
                project_id,
                title,
                state,
                asked_by_json,
                current_answer_id,
                created_at,
                created_at,
                decided_at,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def _seed_decision_event(
    db_path: Path,
    *,
    event_id: str,
    decision_id: str,
    number: int,
    action: str,
    by_json: str,
    created_at: float,
    option_key: str | None = None,
    option_label: str | None = None,
    text: str | None = None,
) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO action_decision_events (
                id, decision_id, number, action, option_key, option_label,
                text, note, by_json, source, decision_revision, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, 'local_user', ?, ?)
            """,
            (
                event_id,
                decision_id,
                number,
                action,
                option_key,
                option_label,
                text,
                by_json,
                number + 1,
                created_at,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def _seed_thread(
    db_path: Path,
    *,
    thread_id: str,
    ref_number: int,
    project_id: str,
    subject_kind: str,
    subject_key: str,
    title: str | None,
    created_at: float,
    first_author: str | None = None,
    first_body: str = "Opening question",
) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(
            """
            INSERT INTO comment_threads (
                id, ref_number, subject_kind, subject_version, subject_key,
                subject_json, project_id, title, state, created_at, closed_at
            ) VALUES (?, ?, ?, 1, ?, '{}', ?, ?, 'open', ?, NULL)
            """,
            (thread_id, ref_number, subject_kind, subject_key, project_id, title, created_at),
        )
        if first_author is not None:
            conn.execute(
                """
                INSERT INTO comment_entries (
                    id, thread_id, number, kind, author_type, author_id,
                    author_label, source, relay_provider_id, relay_message_id,
                    body, created_at
                ) VALUES (?, ?, 1, 'ask', 'user', ?, ?, 'local_user', NULL, NULL, ?, ?)
                """,
                (f"ce_{thread_id}_1", thread_id, first_author, first_author, first_body, created_at),
            )
        conn.commit()
    finally:
        conn.close()


def test_wire_registration_and_all_core_sources(env: dict[str, Any]):
    from lens.domains.projects.project_activity import project_activity_list_impl
    from lens.domains.projects.service import ProjectsService
    from lens.runtime.command import _REGISTRY
    from lens.schemas import ProjectActivityListArgs

    ProjectsService()
    assert "projects.project_activity_list" in _REGISTRY

    db = env["db"]
    _seed_project(db, "proj-a", "Alpha")

    # 1. Ticket created + closed
    _seed_item(
        db,
        item_id="item-1",
        project_id="proj-a",
        ref_number=42,
        title="Build overview activity",
        status="done",
        created_at=1000.0,
        completed_at=1070.0,
        origin_json=json.dumps({"label": "triager"}),
        assignee_json=json.dumps({"name": "reporter"}),
    )
    # 2. Ticket updates: manual + auto
    _seed_update(
        db,
        update_id="upd-1",
        item_id="item-1",
        kind="started",
        body="Started SQL union query",
        author="reporter",
        created_at=1010.0,
    )
    _seed_update(
        db,
        update_id="upd-2",
        item_id="item-1",
        kind="status_change",
        body="Status moved from todo to in_progress",
        author="reporter",
        created_at=1020.0,
        auto=True,
    )
    # 3. Decision asked + answered + reopened + withdrawn
    _seed_decision(
        db,
        decision_id="dec-1",
        ref_number=7,
        project_id="proj-a",
        title="Use keyset pagination?",
        asked_by_json=json.dumps({"type": "agent", "id": "a1", "label": "planner"}),
        created_at=1030.0,
    )
    _seed_decision_event(
        db,
        event_id="de-1",
        decision_id="dec-1",
        number=1,
        action="approve",
        option_key="a",
        option_label="Yes, keyset",
        by_json=json.dumps({"type": "user", "id": "u1", "label": "Operator"}),
        created_at=1040.0,
    )
    _seed_decision_event(
        db,
        event_id="de-2",
        decision_id="dec-1",
        number=2,
        action="reopen",
        by_json=json.dumps({"type": "user", "id": "u1", "label": "Operator"}),
        created_at=1045.0,
    )
    _seed_decision_event(
        db,
        event_id="de-3",
        decision_id="dec-1",
        number=3,
        action="withdraw",
        by_json=json.dumps({"type": "user", "id": "u1", "label": "Operator"}),
        created_at=1048.0,
    )
    # 4. Discussions: ticket-scoped & project-level
    _seed_thread(
        db,
        thread_id="th-1",
        ref_number=3,
        project_id="proj-a",
        subject_kind="task",
        subject_key="item-1",
        title="Edge case on identical timestamps",
        created_at=1050.0,
        first_author="planner",
    )
    _seed_thread(
        db,
        thread_id="th-2",
        ref_number=4,
        project_id="proj-a",
        subject_kind="project",
        subject_key="proj-a",
        title="Release readiness",
        created_at=1060.0,
        first_author="Operator",
    )

    result = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-a"), _FakeHandle()))
    assert result.has_more is False
    assert result.next_cursor is None

    kinds = [entry.kind for entry in result.items]
    assert kinds == [
        "ticket_closed",
        "discussion_opened",  # project thread TH-4
        "discussion_opened",  # ticket thread TH-3
        "decision_withdrawn",
        "decision_reopened",
        "decision_answered",
        "decision_asked",
        "status_change",
        "started",
        "ticket_created",
    ]

    # Check auto flag
    auto_entry = next(e for e in result.items if e.kind == "status_change")
    assert auto_entry.auto is True
    manual_entry = next(e for e in result.items if e.kind == "started")
    assert manual_entry.auto is False

    # Check ticket-scoped discussion resolves ticket_ref & target_kind='ticket'
    ticket_thread = next(e for e in result.items if e.id == "thread:th-1")
    assert ticket_thread.target_kind == "ticket"
    assert ticket_thread.ticket_id == "item-1"
    assert ticket_thread.ticket_ref == "T-42"
    assert ticket_thread.actor == "planner"

    # Check project-level discussion resolves target_kind='thread' & TH-4
    proj_thread = next(e for e in result.items if e.id == "thread:th-2")
    assert proj_thread.target_kind == "thread"
    assert proj_thread.target_ref == "TH-4"
    assert proj_thread.ticket_ref is None
    assert proj_thread.actor == "Operator"

    # Check decision targets
    dec_asked = next(e for e in result.items if e.kind == "decision_asked")
    assert dec_asked.target_kind == "decision"
    assert dec_asked.target_ref == "D-7"
    assert dec_asked.actor == "planner"

    # Check actors and kinds lists
    assert set(result.actors) == {"Operator", "planner", "reporter", "triager"}
    assert "started" in result.kinds
    assert "decision_answered" in result.kinds


def test_optional_documents_and_links_tables(env: dict[str, Any]):
    from lens.domains.projects.project_activity import project_activity_list_impl
    from lens.schemas import ProjectActivityListArgs

    db = env["db"]
    _seed_project(db, "proj-a", "Alpha")
    _seed_item(db, item_id="item-1", project_id="proj-a", ref_number=10, title="Primary", created_at=1000.0)
    _seed_item(db, item_id="item-2", project_id="proj-a", ref_number=11, title="Target", created_at=1001.0)

    # Without tables: succeeds cleanly
    before = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-a"), _FakeHandle()))
    assert [e.kind for e in before.items] == ["ticket_created", "ticket_created"]

    # Create tables matching candidate schema
    conn = sqlite3.connect(str(db))
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS action_item_documents (
                id TEXT PRIMARY KEY,
                item_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                target TEXT NOT NULL,
                label TEXT NOT NULL DEFAULT '',
                created_at REAL NOT NULL,
                created_by TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS action_item_links (
                id TEXT PRIMARY KEY,
                source_item_id TEXT NOT NULL,
                target_item_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                created_at REAL NOT NULL,
                created_by TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute(
            """
            INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at, created_by)
            VALUES ('doc-1', 'item-1', 'file', 'docs/spec.md', 'Activity Spec', 1020.0, 'triager')
            """
        )
        conn.execute(
            """
            INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
            VALUES ('lnk-1', 'item-1', 'item-2', 'blocks', 1030.0, 'reporter')
            """
        )
        conn.commit()
    finally:
        conn.close()

    after = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-a"), _FakeHandle()))
    assert [e.kind for e in after.items[:2]] == ["link_added", "document_added"]
    assert after.items[0].actor == "reporter"
    assert after.items[0].ticket_ref == "T-10"
    assert "T-11" in after.items[0].summary
    assert after.items[1].actor == "triager"
    assert after.items[1].ticket_ref == "T-10"
    assert "Activity Spec" in after.items[1].summary


def test_project_isolation(env: dict[str, Any]):
    from lens.domains.projects.project_activity import project_activity_list_impl
    from lens.schemas import ProjectActivityListArgs

    db = env["db"]
    _seed_project(db, "proj-a", "Alpha")
    _seed_project(db, "proj-b", "Beta")

    _seed_item(db, item_id="item-a", project_id="proj-a", ref_number=1, title="Alpha task", created_at=1000.0)
    _seed_item(db, item_id="item-b", project_id="proj-b", ref_number=2, title="Beta task", created_at=1005.0)
    _seed_update(db, update_id="upd-b", item_id="item-b", kind="note", body="Secret beta", author="beta-bot", created_at=1010.0)
    _seed_decision(
        db,
        decision_id="dec-b",
        ref_number=1,
        project_id="proj-b",
        title="Beta decision",
        asked_by_json=json.dumps({"label": "beta-bot"}),
        created_at=1015.0,
    )
    _seed_thread(
        db,
        thread_id="th-b",
        ref_number=1,
        project_id="proj-b",
        subject_kind="project",
        subject_key="proj-b",
        title="Beta thread",
        created_at=1020.0,
        first_author="beta-bot",
    )

    result = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-a"), _FakeHandle()))
    assert len(result.items) == 1
    assert result.items[0].ticket_id == "item-a"
    assert "beta-bot" not in result.actors


def test_keyset_pagination_identical_timestamps_no_duplicates_or_gaps(env: dict[str, Any]):
    from lens.domains.projects.project_activity import project_activity_list_impl
    from lens.schemas import ProjectActivityListArgs

    db = env["db"]
    _seed_project(db, "proj-p", "Paged")
    _seed_item(db, item_id="item-1", project_id="proj-p", ref_number=1, title="Base", created_at=500.0)

    # Insert 65 updates; 10 of them share the exact same timestamp 2000.0 across page boundary
    for i in range(65):
        ts = 2000.0 if 10 <= i < 20 else float(1000 + i)
        _seed_update(
            db,
            update_id=f"upd-{i:03d}",
            item_id="item-1",
            kind="note",
            body=f"Update {i}",
            author="reporter" if i % 2 == 0 else "planner",
            created_at=ts,
        )

    # Total rows = 65 updates + 1 ticket_created = 66
    page1 = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-p"), _FakeHandle()))
    assert len(page1.items) == 50
    assert page1.has_more is True
    assert page1.next_cursor is not None

    page2 = _run(
        project_activity_list_impl(
            ProjectActivityListArgs(project_id="proj-p", before_cursor=page1.next_cursor),
            _FakeHandle(),
        )
    )
    assert len(page2.items) == 16
    assert page2.has_more is False
    assert page2.next_cursor is None

    all_ids = [e.id for e in page1.items] + [e.id for e in page2.items]
    assert len(all_ids) == 66
    assert len(set(all_ids)) == 66


def test_server_side_filter_by_actor_and_kind_across_more_than_50_rows(env: dict[str, Any]):
    from lens.domains.projects.project_activity import project_activity_list_impl
    from lens.schemas import ProjectActivityListArgs

    db = env["db"]
    _seed_project(db, "proj-f", "Filtered")
    _seed_item(db, item_id="item-1", project_id="proj-f", ref_number=1, title="Base", created_at=100.0)

    # Older rare entry by 'manager' with kind 'shipped' (older than 55 newer rows)
    _seed_update(
        db,
        update_id="upd-rare",
        item_id="item-1",
        kind="shipped",
        body="Shipped v1",
        author="triager",
        created_at=200.0,
    )
    for i in range(55):
        _seed_update(
            db,
            update_id=f"upd-n-{i:03d}",
            item_id="item-1",
            kind="note",
            body=f"Noise {i}",
            author="reporter",
            created_at=300.0 + i,
        )

    # Filtering by actor finds the old entry beyond row 50
    by_actor = _run(
        project_activity_list_impl(ProjectActivityListArgs(project_id="proj-f", actor="TRIAGER"), _FakeHandle())
    )
    assert len(by_actor.items) == 1
    assert by_actor.items[0].id == "upd:upd-rare"
    assert set(by_actor.actors) >= {"reporter", "triager"}

    # Filtering by kind finds the old entry beyond row 50
    by_kind = _run(
        project_activity_list_impl(ProjectActivityListArgs(project_id="proj-f", kind="shipped"), _FakeHandle())
    )
    assert len(by_kind.items) == 1
    assert by_kind.items[0].id == "upd:upd-rare"


def test_security_hygiene_limit_clamping_and_malformed_json(env: dict[str, Any]):
    from lens.domains.projects.project_activity import project_activity_list_impl
    from lens.schemas import ProjectActivityListArgs

    db = env["db"]
    _seed_project(db, "proj-h", "Hygiene")
    _seed_item(
        db,
        item_id="item-bad",
        project_id="proj-h",
        ref_number=1,
        title="Corrupt actor JSON",
        created_at=1000.0,
        origin_json="{not valid json",
        assignee_json="also broken",
    )
    _seed_decision(
        db,
        decision_id="dec-bad",
        ref_number=1,
        project_id="proj-h",
        title="Bad asked_by",
        asked_by_json="[1, 2, 3",
        created_at=1010.0,
    )

    # Malformed JSON never crashes; falls back safely to 'user'
    res = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-h", limit=500), _FakeHandle()))
    assert len(res.items) == 2
    assert all(e.actor == "user" for e in res.items)

    # Limit <= 0 clamped to 1
    clamped = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-h", limit=0), _FakeHandle()))
    assert len(clamped.items) == 1
    assert clamped.has_more is True

    # Invalid cursor rejected cleanly
    with pytest.raises(ValueError, match="cursor"):
        _run(
            project_activity_list_impl(
                ProjectActivityListArgs(project_id="proj-h", before_cursor="not-a-valid-cursor"),
                _FakeHandle(),
            )
        )

    # Blank project_id rejected cleanly
    with pytest.raises((ValueError, RuntimeError)):
        _run(project_activity_list_impl(ProjectActivityListArgs(project_id="   "), _FakeHandle()))


def test_overview_keys_filter_before_cursor_and_read_operator_replies(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    _seed_item(db, item_id="t", project_id="p", ref_number=1, title="Compile", created_at=10)
    for key, kind, body, at in [
        ("m", "status_change", "Status: todo -> in_review", 100),
        ("d", "status_change", "Status: in_progress -> done", 99),
        ("b", "status_change", "Status: todo -> blocked", 98),
        ("v", "passed", "Checks passed", 97),
        ("o", "note", "Build ready: release 3 is packaged", 96),
        ("q", "note", "Is the build ready?", 95),
        ("not-ready", "note", "Build not ready to install", 94),
    ]:
        _seed_update(db, update_id=key, item_id="t", kind=kind, body=body, author="Builder", created_at=at, auto=kind=="status_change")
    for n in range(105):
        _seed_update(db, update_id=f"noise{n}", item_id="t", kind="started", body="Started work", author="agent", created_at=500+n)
    _seed_thread(db, thread_id="th", ref_number=2, project_id="p", subject_kind="task", subject_key="t", title="Review", created_at=20)
    with sqlite3.connect(db) as conn:
        conn.execute("INSERT INTO comment_entries (id,thread_id,number,kind,author_type,author_id,author_label,source,body,created_at,relay_provider_id,relay_message_id) VALUES ('ask','th',1,'ask','agent','agent','Agent','relay','Ready?',20,'nexus','m1')")
        conn.execute("INSERT INTO comment_entries (id,thread_id,number,kind,author_type,author_id,author_label,source,body,created_at) VALUES ('reply','th',2,'reply','user','user','User','local_user','Ship it',101)")
        conn.execute("UPDATE action_items SET priority='urgent' WHERE id='t'")
        conn.commit()
        result = query_project_activity(conn, project_id="p", overview="key")
        assert [(e.kind, e.target_ref) for e in result.items] == [
            ("your_comment", "T-1"), ("column_review", "T-1"), ("column_done", "T-1"), ("column_waiting", "T-1"),
            ("verdict", "T-1"), ("ready", "T-1"), ("urgent", "T-1"),
        ]
        assert result.items[0].summary == "Ship it"
        assert "Compile" in result.items[1].summary
        assert result.items[-1].summary == "Created: Compile (now urgent)"
        assert not result.has_more
        everything = query_project_activity(conn, project_id="p", overview="everything", limit=2)
        assert everything.has_more and everything.items[0].kind == "minor"
        resumed = query_project_activity(conn, project_id="p", overview="everything", limit=2, before_cursor=everything.next_cursor)
        assert set(e.id for e in everything.items).isdisjoint(e.id for e in resumed.items)


def test_overview_batches_similar_changes_once_and_pages_their_actual_tickets(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    _seed_project(db, "foreign", name="Foreign")
    for n in range(9):
        scope = "p" if n < 8 else "foreign"
        _seed_item(db, item_id=f"t{n}", project_id=scope, ref_number=n+1, title=f"Ticket {n}", created_at=10 + n * 400)
        _seed_update(db, update_id=f"u{n}", item_id=f"t{n}", kind="assignee_change", body="Unassigned", author="system", created_at=6000+n, auto=True)
    with sqlite3.connect(db) as conn:
        key = query_project_activity(conn, project_id="p", overview="key", limit=1)
        assert len(key.items) == 1 and not key.has_more
        row = key.items[0]
        assert (row.kind, row.summary, row.batch_size) == ("bulk", "Unassigned 8 tickets", 8)
        assert row.batch_id
        seen = []
        cursor = None
        while True:
            page = query_project_activity(conn, project_id="p", overview="everything", batch_id=row.batch_id, limit=3, before_cursor=cursor)
            seen.extend(e.target_ref for e in page.items)
            if not page.has_more:
                break
            cursor = page.next_cursor
        assert seen == [f"T-{n}" for n in range(8, 0, -1)]
        assert not query_project_activity(conn, project_id="foreign", overview="everything", batch_id=row.batch_id).items


def test_overview_reads_actual_decision_actor_and_does_not_invent_the_ticket_creator(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    for n in range(3):
        _seed_item(db, item_id=f"i{n}", project_id="p", ref_number=n+1, title="T", created_at=100+n,
                   assignee_json=json.dumps({"type": "agent", "id": "builder"}))
    _seed_decision(db, decision_id="d", project_id="p", ref_number=1, title="Ship?", created_at=20,
                   asked_by_json=json.dumps({"type": "agent", "id": "builder"}))
    _seed_decision_event(db, event_id="approve", decision_id="d", number=1, action="approve", option_key="yes", option_label="Yes",
                         by_json=json.dumps({"type": "user", "id": "user", "label": "User"}), created_at=21)
    _seed_decision_event(db, event_id="other", decision_id="d", number=2, action="change", text="Wait",
                         by_json=json.dumps({"type": "agent", "id": "builder"}), created_at=22)
    with sqlite3.connect(db) as conn:
        key = query_project_activity(conn, project_id="p", overview="key")
        assert [(e.kind, e.target_ref) for e in key.items] == [("your_decision", "D-1")]
        everything = query_project_activity(conn, project_id="p", overview="everything")
        assert [e.actor for e in everything.items if e.source_kind == "ticket_created"] == ["Unknown"] * 3


def test_overview_shows_one_recorded_completion_and_keeps_legacy_completion(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    for ref, item in enumerate(["matched", "legacy", "other"], start=1):
        _seed_item(db, item_id=item, project_id="p", ref_number=ref, title=item,
                   status="done", created_at=1, completed_at=30)
    _seed_update(db, update_id="m", item_id="matched", kind="status_change",
                 body="Status: todo -> accepted", author="system", created_at=30, auto=True)
    _seed_update(db, update_id="o", item_id="other", kind="status_change",
                 body="Status: todo -> accepted", author="system", created_at=29, auto=True)
    with sqlite3.connect(db) as conn:
        for mode in ["key", "everything"]:
            stream = query_project_activity(conn, project_id="p", overview=mode)
            completions = [row for row in stream.items if row.kind == "done"]
            assert {(row.id, row.target_ref) for row in completions} == {
                ("upd:m", "T-1"), ("item_closed:legacy", "T-2"), ("item_closed:other", "T-3"),
            }
            assert all(row.id != "item_closed:matched" for row in stream.items)
        raw = query_project_activity(conn, project_id="p")
        assert {"upd:m", "item_closed:matched"} <= {row.id for row in raw.items}


def test_overview_historical_moves_identify_current_column_kind_as_current(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    _seed_item(db, item_id="t", project_id="p", ref_number=1, title="Compile", created_at=1)
    for k, dst in enumerate(["verify", "done", "in_review"]):
        _seed_update(db, update_id=f"u{k}", item_id="t", kind="status_change",
                     body=f"Status: todo -> {dst}", author="system", created_at=10+k, auto=True)
    with sqlite3.connect(db) as conn:
        for pos, (id_, name, kind) in enumerate([("verify", "Verify", "review"), ("done", "Hold", "waiting"), ("in_review", "Ideas", "active")]):
            conn.execute("INSERT INTO action_columns(project_scope,id,name,kind,position,created_at,updated_at) VALUES ('p',?,?,?,?,1,50)", (id_, name, kind, pos))
        key = query_project_activity(conn, project_id="p", overview="key")
        assert [(row.kind, row.summary) for row in key.items] == [
            ("column_waiting", "Moved to done (now a waiting column): Compile"),
            ("column_review", "Moved to verify (now a review column): Compile"),
        ]
        everything = query_project_activity(conn, project_id="p", overview="everything")
        assert any(row.kind == "minor" and row.summary == "Status: todo -> in_review" for row in everything.items)


def test_overview_only_person_or_agent_origins_supply_a_creator(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    for n, kind in enumerate(["comment", "comment", "comment", "plan", "autopilot", "agent", "user"], start=1):
        _seed_item(db, item_id=f"t{n}", project_id="p", ref_number=n, title=f"ticket{n}", created_at=10+n,
                   origin_json=json.dumps({"type": kind, "id": "same-id"}))
    with sqlite3.connect(db) as conn:
        rows = query_project_activity(conn, project_id="p", overview="everything").items
        assert len(rows) == 7 and all(row.batch_id is None for row in rows)
        assert [row.actor for row in rows] == ["same-id", "same-id", *(["Unknown"] * 5)]


def test_overview_projects_explicit_agent_ticket_reports_in_both_modes(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    _seed_item(db, item_id="t", project_id="p", ref_number=340, title="Lists", created_at=1)
    _seed_thread(db, thread_id="ticket", ref_number=1, project_id="p", subject_kind="task", subject_key="t", title="Lists", created_at=2)
    _seed_thread(db, thread_id="project", ref_number=2, project_id="p", subject_kind="project", subject_key="p", title="Project", created_at=2)
    comments = [
        ("ticket", "agent", "PASS at 7fdec219. Independent checks passed.", "verdict"),
        ("ticket", "agent", "HOLD at 2143ab35. Missing evidence.", "held"),
        ("ticket", "agent", "READY for review at 79e212f2.", "ready"),
        ("ticket", "agent", "Ready for lens-review on fix/hover.", "minor"),
        ("ticket", "agent", "Ready for review if the fixtures arrive?", "minor"),
        ("ticket", "agent", "Waiting for a PASS before shipping.", "minor"),
        ("ticket", "agent", "PASSING CHECKS: 12", "minor"),
        ("ticket", "agent", "Hold the screenshot for me.", "minor"),
        ("project", "agent", "PASS at 7fdec219.", "minor"),
        ("ticket", "user", "HOLD at 7fdec219.", "your_comment"),
    ]
    with sqlite3.connect(db) as conn:
        for n, (thread_id, author_type, body, _) in enumerate(comments, start=1):
            agent = author_type == "agent"
            conn.execute("""
                INSERT INTO comment_entries (id,thread_id,number,kind,author_type,author_id,author_label,source,
                                             body,created_at,relay_provider_id,relay_message_id)
                VALUES (?,?,?,'reply',?,?,?,?,?,?,?,?)""",
                (f"r{n}", thread_id, n, author_type, "reviewer" if agent else "user", "reviewer" if agent else "User",
                 "relay" if agent else "local_user", body, 100+n, "nexus" if agent else None, f"m{n}" if agent else None))
        for mode in ["key", "everything"]:
            rows = {r.id: r for r in query_project_activity(conn, project_id="p", overview=mode).items}
            for n, (thread, _, body, signal) in enumerate(comments, start=1):
                row = rows.get(f"comment:r{n}")
                if signal == "minor" and mode == "key":
                    assert row is None
                else:
                    assert (row.kind, row.summary) == (signal, body)
                    if thread == "ticket":
                        assert row.target_ref == "T-340"


def test_overview_evaluates_readiness_in_the_reporting_sentence(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    _seed_item(db, item_id="t", project_id="p", ref_number=1, title="Build", created_at=1)
    reports = [
        ("r1", "Daemon build r6a is packaged and ready to install. No restart is required."),
        ("r2", "Build ready to install. When would you like the restart?"),
        ("r3", "Build ready: version 1.2.3. No model quota required."),
        ("n1", "Build ready to install if tomorrow's checks pass."),
        ("n2", "Build ready to install? Waiting for confirmation."),
        ("n3", "Build not ready to install. No restart is required."),
    ]
    for n, (uid, body) in enumerate(reports):
        _seed_update(db, update_id=uid, item_id="t", kind="note", body=body, author="inspector", created_at=100+n)
    with sqlite3.connect(db) as conn:
        actual = query_project_activity(conn, project_id="p", overview="key")
        assert {row.id for row in actual.items if row.kind == "ready"} == {"upd:r1", "upd:r2", "upd:r3"}


def test_overview_only_folds_the_same_recorded_operation(env):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    for i, kind in enumerate(["note", "started", "note"], start=1):
        _seed_item(db, item_id=f"t{i}", project_id="p", ref_number=i, title="Scope", created_at=i*600)
        _seed_update(db, update_id=f"u{i}", item_id=f"t{i}", kind=kind, body="Work recorded", author="Builder", created_at=3000+i)
    with sqlite3.connect(db) as conn:
        assert not query_project_activity(conn, project_id="p", overview="key").items
        rows = query_project_activity(conn, project_id="p", overview="everything").items
        assert {row.id for row in rows if row.source_kind == "action_item_update"} == {"upd:u1","upd:u2","upd:u3"}
    _seed_update(db, update_id="u4", item_id="t2", kind="note", body="Scope noted", author="Builder", created_at=3004)
    with sqlite3.connect(db) as conn:
        rows = query_project_activity(conn, project_id="p", overview="everything").items
        batch, = [row for row in rows if row.kind == "bulk"]
        assert batch.batch_size == 3
        assert any(row.id == "upd:u2" for row in rows)
        members = query_project_activity(conn, project_id="p", overview="everything", batch_id=batch.batch_id)
        assert {row.id for row in members.items} == {"upd:u1","upd:u3","upd:u4"}


@pytest.mark.parametrize(
    ("origins", "batch_sizes"),
    [
        ([{"type": kind, "id": "alex"} for kind in ("user", "agent", "agent")], []),
        ([{"type": "agent", "id": "alex"}] * 3, [3]),
        ([{"type": "agent", "id": "alex", "label": label} for label in ("Alex", "Builder", "A")], [3]),
        ([{"type": "agent", "id": key, "label": "Alex"} for key in ("a1", "a2", "a3")], []),
        ([{"type": "agent", "label": "Alex"}] * 3, []),
        ([{"type": "agent", "id": key} for key in ("alex", "Alex", "alex")], []),
        ([{"type": "user", "id": "user", "label": "User"}] * 3, [3]),
    ],
    ids=["typed-namespaces", "same-agent", "renamed-agent", "shared-label", "missing-id", "exact-id", "known-user"],
)
def test_overview_creation_batches_use_recorded_typed_identity(env, origins, batch_sizes):
    from lens.domains.projects.project_activity import query_project_activity

    db = env["db"]
    _seed_project(db, "p")
    for number, origin in enumerate(origins, start=1):
        _seed_item(db, item_id=f"t{number}", project_id="p", ref_number=number,
                   title=f"Ticket {number}", created_at=100 + number, origin_json=json.dumps(origin))
    with sqlite3.connect(db) as conn:
        for mode in ("key", "everything"):
            rows = query_project_activity(conn, project_id="p", overview=mode).items
            batches = [row for row in rows if row.batch_id]
            assert [row.batch_size for row in batches] == batch_sizes
            if not batch_sizes:
                assert {row.id for row in rows} == (
                    {f"item_created:t{number}" for number in range(1, 4)} if mode == "everything" else set()
                )
            else:
                members = query_project_activity(conn, project_id="p", overview="everything",
                                                 batch_id=batches[0].batch_id).items
                assert {row.target_ref for row in members} == {"T-1", "T-2", "T-3"}

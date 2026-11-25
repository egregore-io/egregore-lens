"""Project Overview Activity Feed (T-306).

Covers:
- Wire registration of ``projects.project_activity_list``
- Unified read across existing ui-cache.sqlite3 tables (no new event log table):
  - action_item_updates (manual + auto)
  - action_items (created + closed)
  - action_decisions (asked) + action_decision_events (approve/change/reopen/withdraw)
  - comment_threads (ticket-scoped & project-level, actor from first comment entry)
  - action_item_documents & action_item_links (T-269 optional tables: skipped when absent, included when present)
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
    )
    monkeypatch.setattr(
        "lens.domains.projects.action_decisions.emit_change",
        lambda _handle, _name, _payload: None,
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
        origin_json=json.dumps({"label": "triage"}),
        assignee_json=json.dumps({"name": "quartz"}),
    )
    # 2. Ticket updates: manual + auto
    _seed_update(
        db,
        update_id="upd-1",
        item_id="item-1",
        kind="started",
        body="Started SQL union query",
        author="quartz",
        created_at=1010.0,
    )
    _seed_update(
        db,
        update_id="upd-2",
        item_id="item-1",
        kind="status_change",
        body="Status moved from todo to in_progress",
        author="quartz",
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
        asked_by_json=json.dumps({"type": "agent", "id": "a1", "label": "prism"}),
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
        by_json=json.dumps({"type": "user", "id": "u1", "label": "Owner"}),
        created_at=1040.0,
    )
    _seed_decision_event(
        db,
        event_id="de-2",
        decision_id="dec-1",
        number=2,
        action="reopen",
        by_json=json.dumps({"type": "user", "id": "u1", "label": "Owner"}),
        created_at=1045.0,
    )
    _seed_decision_event(
        db,
        event_id="de-3",
        decision_id="dec-1",
        number=3,
        action="withdraw",
        by_json=json.dumps({"type": "user", "id": "u1", "label": "Owner"}),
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
        first_author="prism",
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
        first_author="Owner",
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
    assert ticket_thread.actor == "prism"

    # Check project-level discussion resolves target_kind='thread' & TH-4
    proj_thread = next(e for e in result.items if e.id == "thread:th-2")
    assert proj_thread.target_kind == "thread"
    assert proj_thread.target_ref == "TH-4"
    assert proj_thread.ticket_ref is None
    assert proj_thread.actor == "Owner"

    # Check decision targets
    dec_asked = next(e for e in result.items if e.kind == "decision_asked")
    assert dec_asked.target_kind == "decision"
    assert dec_asked.target_ref == "D-7"
    assert dec_asked.actor == "prism"

    # Check actors and kinds lists
    assert set(result.actors) == {"Owner", "prism", "quartz", "triage"}
    assert "started" in result.kinds
    assert "decision_answered" in result.kinds


def test_optional_documents_and_links_tables(env: dict[str, Any]):
    from lens.domains.projects.project_activity import project_activity_list_impl
    from lens.schemas import ProjectActivityListArgs

    db = env["db"]
    _seed_project(db, "proj-a", "Alpha")
    _seed_item(db, item_id="item-1", project_id="proj-a", ref_number=10, title="Primary", created_at=1000.0)
    _seed_item(db, item_id="item-2", project_id="proj-a", ref_number=11, title="Target", created_at=1001.0)

    # Without T-269 tables: succeeds cleanly
    before = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-a"), _FakeHandle()))
    assert [e.kind for e in before.items] == ["ticket_created", "ticket_created"]

    # Create T-269 tables matching candidate schema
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
            VALUES ('doc-1', 'item-1', 'file', 'docs/spec.md', 'Activity Spec', 1020.0, 'triage')
            """
        )
        conn.execute(
            """
            INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
            VALUES ('lnk-1', 'item-1', 'item-2', 'blocks', 1030.0, 'quartz')
            """
        )
        conn.commit()
    finally:
        conn.close()

    after = _run(project_activity_list_impl(ProjectActivityListArgs(project_id="proj-a"), _FakeHandle()))
    assert [e.kind for e in after.items[:2]] == ["link_added", "document_added"]
    assert after.items[0].actor == "quartz"
    assert after.items[0].ticket_ref == "T-10"
    assert "T-11" in after.items[0].summary
    assert after.items[1].actor == "triage"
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
            author="quartz" if i % 2 == 0 else "prism",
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

    # Older rare entry by 'triage' with kind 'shipped' (older than 55 newer rows)
    _seed_update(
        db,
        update_id="upd-rare",
        item_id="item-1",
        kind="shipped",
        body="Shipped v1",
        author="triage",
        created_at=200.0,
    )
    for i in range(55):
        _seed_update(
            db,
            update_id=f"upd-n-{i:03d}",
            item_id="item-1",
            kind="note",
            body=f"Noise {i}",
            author="quartz",
            created_at=300.0 + i,
        )

    # Filtering by actor finds the old entry beyond row 50
    by_actor = _run(
        project_activity_list_impl(ProjectActivityListArgs(project_id="proj-f", actor="TRIAGE"), _FakeHandle())
    )
    assert len(by_actor.items) == 1
    assert by_actor.items[0].id == "upd:upd-rare"
    assert set(by_actor.actors) >= {"quartz", "triage"}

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

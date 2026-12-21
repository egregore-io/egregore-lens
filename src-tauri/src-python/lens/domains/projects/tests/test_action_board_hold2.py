"""Reviewer's second board round (store), as the behaviour it requires.

Adapted from his witnesses (reviewer-witnesses-round2/test_edge_controls.py),
which pinned the faulty behaviour: a stored " done " read as done and a
title-only edit stamped completion; the concierge counted after capping its
sample, so newer subtasks hid an open story; the columns read door took
its list and its fallback from two snapshots.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects.tests.test_action_columns import (  # noqa: F401  (fixture)
    _add,
    _columns,
    _create,
    _fallback,
    _list,
    _project,
    _raw,
    _store_raw_status,
    _update,
    events,
)


@pytest.mark.parametrize("stored", [" done ", "done ", "Done", "DONE", " doing", "Doing"])
def test_status_identity_is_exact_bytes(tmp_path: Path, events: Any, stored: str) -> None:
    ticket = _create(egregoreProjectId=_project("P"))
    _store_raw_status(tmp_path, ticket.id, stored)
    served = _list()[ticket.id]
    # Not a known id or an explicit alias byte for byte: the fallback, nothing completed.
    assert (served.status, served.statusRaw, served.completedAt) == ("todo", stored, None)
    _update(ticket.id, {"title": "unrelated"})
    assert _raw(tmp_path, ticket.id) == (stored, stored, None)
    assert _list()[ticket.id].completedAt is None


def test_explicit_aliases_still_read_as_their_column(tmp_path: Path, events: Any) -> None:
    ticket = _create(egregoreProjectId=_project("P"))
    _store_raw_status(tmp_path, ticket.id, "doing")
    assert (_list()[ticket.id].status, _list()[ticket.id].statusRaw) == ("in_progress", "doing")


def test_digest_counts_every_top_level_ticket_before_bounding_examples(events: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.projects import concierge

    monkeypatch.setattr(concierge, "_read_project_sessions", lambda *_: [])
    a = _project("A")
    story = _create(egregoreProjectId=a, status="in_progress")
    for _ in range(12):
        _create(egregoreProjectId=a, parent_id=story.id, status="in_progress")
    waiting = _create(egregoreProjectId=a, parent_id=story.id, status="blocked", metadata={"waiting_on": "user"})
    for n in range(14):
        _create(f"Standalone {n}", egregoreProjectId=a, status="todo")
    digest = concierge._project_status_digest_payload(a)
    assert (digest.open_actions, digest.in_progress_actions, digest.waiting_on_user) == (15, 1, 1)
    assert waiting.id  # the waiting subtask counts in waiting_on_user although newer rows abound


def test_the_columns_read_door_is_one_snapshot(events: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.projects import action_columns

    p = _project("Project")
    _add(p, "Materialized", "active")
    real = action_columns._read_connection

    def write() -> None:
        new = _add(p, "Start here", "not_started").columns[-1].id
        _fallback(p, new)

    class WriterBetweenReads:
        def __init__(self, conn: Any) -> None:
            self.conn = conn

        def execute(self, sql: str, *args: Any) -> Any:
            if "SELECT fallback_id" in sql:
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pool.submit(write).result()
            return self.conn.execute(sql, *args)

        def rollback(self) -> None:
            self.conn.rollback()

    @contextmanager
    def interleaved() -> Any:
        with real() as conn:
            yield WriterBetweenReads(conn)

    monkeypatch.setattr(action_columns, "_read_connection", interleaved)
    result = _columns(p)
    assert result.fallback_id in [column.id for column in result.columns]

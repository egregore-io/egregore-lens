"""Tests for Projects overview backend read caching, branch pushdown,
optional facets, SQLite WAL/SHM invalidation, and live-turn overlay on status digest.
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
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    db_path = cache_dir / "ui-cache.sqlite3"
    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir(parents=True, exist_ok=True)

    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.domains.projects.concierge as concierge_mod
    import lens.domains.projects.project_activity as activity_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", cache_dir)
    monkeypatch.setattr(appspace_mod, "SESSIONS_ROOT", sessions_root)
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.action_items.emit_change", lambda *a, **k: None, raising=False)
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a, **k: None, raising=False)

    activity_mod._clear_project_activity_cache()
    concierge_mod._clear_project_digest_cache()

    conn = sc_mod._connect_ui_cache_db()
    conn.close()
    return {"home": tmp_path, "db": db_path, "sessions": sessions_root}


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


_REF_SEQ = 0


def _insert_ticket(db_path: Path, project_id: str, item_id: str, title: str, ts: float, actor: str = "validator") -> None:
    global _REF_SEQ
    _REF_SEQ += 1
    conn = sqlite3.connect(str(db_path))
    try:
        origin = json.dumps({"type": "agent", "id": actor, "label": actor})
        item_json = json.dumps({
            "id": item_id,
            "title": title,
            "status": "todo",
            "priority": "medium",
            "egregoreProjectId": project_id,
            "createdAt": int(ts * 1000),
            "updatedAt": int(ts * 1000),
        })
        conn.execute(
            """
            INSERT INTO action_items (
                id, ref_number, project_id, title, status, priority, item_json,
                origin_json, assignee_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'todo', 'medium', ?, ?, '{}', ?, ?)
            """,
            (item_id, _REF_SEQ, project_id, title, item_json, origin, ts, ts),
        )
        conn.commit()
    finally:
        conn.close()


def test_activity_include_facets_false_matches_top_item_and_caches(
    isolated_env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.projects import project_activity
    from lens.schemas import ProjectActivityListArgs

    db_path: Path = isolated_env["db"]
    _seed_project(db_path, "proj-1", "Alpha")
    _insert_ticket(db_path, "proj-1", "t-1", "Older task", 1700000100.0, actor="alice")
    _insert_ticket(db_path, "proj-1", "t-2", "Newest task", 1700000200.0, actor="builder")

    fast = _run(
        project_activity.project_activity_list_impl(
            ProjectActivityListArgs(project_id="proj-1", limit=1, include_facets=False),
            _FakeHandle(),
        )
    )
    full = _run(
        project_activity.project_activity_list_impl(
            ProjectActivityListArgs(project_id="proj-1", limit=1, include_facets=True),
            _FakeHandle(),
        )
    )

    assert len(fast.items) == 1
    assert fast.items == full.items
    assert fast.has_more is True
    assert fast.next_cursor == full.next_cursor
    assert fast.actors == []
    assert fast.kinds == []
    assert set(full.actors) == {"alice", "builder"}
    assert "ticket_created" in full.kinds

    # Second call with unchanged DB must hit the file-stamp cache without re-opening SQLite.
    real_query = project_activity.query_project_activity
    calls = 0

    def counting_query(*args: Any, **kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        return real_query(*args, **kwargs)

    monkeypatch.setattr(project_activity, "query_project_activity", counting_query)
    hit = _run(
        project_activity.project_activity_list_impl(
            ProjectActivityListArgs(project_id="proj-1", limit=1, include_facets=False),
            _FakeHandle(),
        )
    )
    assert calls == 0
    assert hit.items == fast.items

    # Mutating returned result must not corrupt the cached entry.
    hit.items.clear()
    hit_again = _run(
        project_activity.project_activity_list_impl(
            ProjectActivityListArgs(project_id="proj-1", limit=1, include_facets=False),
            _FakeHandle(),
        )
    )
    assert len(hit_again.items) == 1
    assert calls == 0

    # Writing a new ticket immediately invalidates the cache (same-tick WAL write).
    _insert_ticket(db_path, "proj-1", "t-3", "Brand new task", 1700000300.0, actor="carol")
    refreshed = _run(
        project_activity.project_activity_list_impl(
            ProjectActivityListArgs(project_id="proj-1", limit=1, include_facets=False),
            _FakeHandle(),
        )
    )
    assert calls == 1
    assert refreshed.items[0].target_id == "t-3"


def test_activity_bypasses_cache_for_in_memory_and_open_transaction() -> None:
    from lens.domains.projects import project_activity

    conn = sqlite3.connect(":memory:")
    try:
        conn.execute(
            """
            CREATE TABLE action_items (
                id TEXT PRIMARY KEY, project_id TEXT, title TEXT, ref_number INTEGER,
                origin_json TEXT, assignee_json TEXT, created_at REAL, completed_at REAL
            )
            """
        )
        conn.execute(
            "INSERT INTO action_items VALUES ('a1', 'p1', 'First', 1, '{\"label\":\"Analyst\"}', '{}', 100.0, NULL)"
        )
        first_query = project_activity.query_project_activity(conn, project_id="p1", limit=5, include_facets=False)
        assert [i.target_id for i in first_query.items] == ["a1"]

        conn.execute(
            "INSERT INTO action_items VALUES ('a2', 'p1', 'Second', 2, '{\"label\":\"Builder\"}', '{}', 200.0, NULL)"
        )
        second_query = project_activity.query_project_activity(conn, project_id="p1", limit=5, include_facets=False)
        assert [i.target_id for i in second_query.items] == ["a2", "a1"]
    finally:
        conn.close()


def test_status_digest_caches_static_reads_overlays_live_turns_and_invalidates(
    isolated_env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.projects import concierge
    from lens.domains.sessions.session_admin import _set_session_project
    from lens.schemas import ProjectStatusDigestArgs

    db_path: Path = isolated_env["db"]
    sessions_root: Path = isolated_env["sessions"]
    _seed_project(db_path, "proj-d", "DigestProj")
    _insert_ticket(db_path, "proj-d", "d-1", "Open item 1", 1700000100.0)

    sdir = sessions_root / "sess-1"
    sdir.mkdir(parents=True, exist_ok=True)
    now_ms = int(time.time() * 1000)
    (sdir / "meta.json").write_text(
        json.dumps(
            {
                "title": "Worker 1",
                "provider": "anthropic",
                "scaffolds": [],
                "created_at": now_ms,
                "updated_at": now_ms,
            }
        )
    )
    _set_session_project("sess-1", "proj-d")

    running_map: dict[str, str] = {}

    class _FakeTask:
        def __init__(self, name: str) -> None:
            self._name = name

        def get_name(self) -> str:
            return self._name

    class _FakeRegistry:
        @staticmethod
        def active_task(session_id: str | None) -> _FakeTask | None:
            name = running_map.get(str(session_id))
            return _FakeTask(name) if name else None

    import lens.runtime.egregore_adapter as adapter_mod

    monkeypatch.setattr(adapter_mod, "runtime_registry", _FakeRegistry, raising=False)

    compute_calls = 0
    real_compute = concierge._compute_digest_static_snapshot

    def counting_compute(project_id: str) -> Any:
        nonlocal compute_calls
        compute_calls += 1
        return real_compute(project_id)

    monkeypatch.setattr(concierge, "_compute_digest_static_snapshot", counting_compute)

    d1 = _run(concierge.project_status_digest_impl(ProjectStatusDigestArgs(project_id="proj-d"), _FakeHandle()))
    assert compute_calls == 1
    assert d1.open_actions == 1
    assert d1.running_sessions == 0
    assert d1.idle_sessions == 1
    assert d1.draft_plans == 0

    # Flip live turn state WITHOUT touching disk or SQLite: cache hits static snapshot
    # (compute_calls stays 1), yet running_sessions reflects live runtime immediately!
    running_map["sess-1"] = "task-live-1"
    d2 = _run(concierge.project_status_digest_impl(ProjectStatusDigestArgs(project_id="proj-d"), _FakeHandle()))
    assert compute_calls == 1
    assert d2.running_sessions == 1
    assert d2.idle_sessions == 0
    assert d2.sessions[0]["status"] == "running"

    # DB write (new action item) invalidates digest cache immediately.
    _insert_ticket(db_path, "proj-d", "d-2", "Open item 2", 1700000200.0)
    d3 = _run(concierge.project_status_digest_impl(ProjectStatusDigestArgs(project_id="proj-d"), _FakeHandle()))
    assert compute_calls == 2
    assert d3.open_actions == 2
    assert d3.running_sessions == 1

    # Adding a draft plan .md file on disk invalidates digest cache immediately.
    plans_dir = isolated_env["home"] / "projects" / "proj-d" / "plans"
    plans_dir.mkdir(parents=True, exist_ok=True)
    (plans_dir / "rollout.md").write_text("---\ntitle: Rollout\nstatus: draft\n---\n# Rollout\n")
    d4 = _run(concierge.project_status_digest_impl(ProjectStatusDigestArgs(project_id="proj-d"), _FakeHandle()))
    assert compute_calls == 3
    assert d4.draft_plans == 1


def test_status_digest_never_caches_stale_snapshot_across_concurrent_wal_update_and_checkpoint(
    isolated_env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Regression test: an in-place WAL UPDATE + checkpoint landing
    during digest computation must NOT cache the stale pre-UPDATE snapshot under
    the post-checkpoint file stamp."""
    from lens.domains.projects import concierge
    from lens.schemas import ProjectStatusDigestArgs

    db_path: Path = isolated_env["db"]
    _seed_project(db_path, "proj-wal", "WalProj")
    _insert_ticket(db_path, "proj-wal", "w-1", "Before update", 1700000100.0)

    # Open a WAL connection and write a small frame so -wal exists before digest starts.
    holder = sqlite3.connect(str(db_path), check_same_thread=False)
    holder.execute("PRAGMA journal_mode=WAL")
    holder.execute(
        "UPDATE action_items SET title = 'Stage 1' WHERE id = 'w-1'"
    )
    holder.commit()

    real_compute = concierge._compute_digest_static_snapshot
    injected = False

    def compute_with_concurrent_update_and_checkpoint(project_id: str) -> Any:
        nonlocal injected
        snap = real_compute(project_id)
        if not injected:
            injected = True
            # Concurrent in-place UPDATE (same page count) + close drains -wal via checkpoint!
            holder.execute(
                "UPDATE action_items SET status = 'done', title = 'After update', "
                "item_json = json_set(item_json, '$.status', 'done', '$.title', 'After update') "
                "WHERE id = 'w-1'"
            )
            holder.commit()
            holder.close()
        return snap

    monkeypatch.setattr(
        concierge,
        "_compute_digest_static_snapshot",
        compute_with_concurrent_update_and_checkpoint,
    )

    try:
        # First call returns the pre-update snapshot, but MUST NOT cache it under post-checkpoint stamp.
        d1 = _run(
            concierge.project_status_digest_impl(
                ProjectStatusDigestArgs(project_id="proj-wal"),
                _FakeHandle(),
            )
        )
        assert d1.open_actions == 1

        # Next call MUST see the updated DB state (0 open actions), not the stale snapshot!
        d2 = _run(
            concierge.project_status_digest_impl(
                ProjectStatusDigestArgs(project_id="proj-wal"),
                _FakeHandle(),
            )
        )
        assert d2.open_actions == 0
    finally:
        try:
            holder.close()
        except Exception:
            pass


def test_sqlite_file_stamp_preserves_wal_shm_posix_dms_lock(tmp_path: Path) -> None:
    """sqlite_file_stamp must NEVER open/close -shm directly and drop POSIX fcntl locks."""
    import os
    import subprocess
    import sys
    from lens.domains.projects._read_cache import (
        close_stamp_probes,
        sqlite_change_stamp,
        sqlite_file_stamp,
    )

    db_path = tmp_path / "ui-cache.sqlite3"
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)")
        conn.execute("INSERT INTO t (v) VALUES ('one')")
        conn.commit()

        shm_path = Path(f"{db_path}-shm")
        assert shm_path.exists()
        shm_ino = os.stat(shm_path).st_ino
        pid = os.getpid()

        def _has_dms_lock() -> bool:
            if not Path("/proc/locks").exists():
                return True
            token = f":{shm_ino} "
            pid_token = f" {pid} "
            for line in Path("/proc/locks").read_text(encoding="ascii").splitlines():
                if pid_token in line and token in line and "128 128" in line:
                    return True
            return False

        assert _has_dms_lock(), "baseline WAL connection must hold byte-128 UNIX_SHM_DMS lock"

        s1 = sqlite_file_stamp(db_path)
        assert s1 is not None
        assert _has_dms_lock(), "sqlite_file_stamp must preserve byte-128 UNIX_SHM_DMS lock on -shm"
        assert sqlite_change_stamp(conn) == s1
        assert _has_dms_lock(), "sqlite_change_stamp must preserve byte-128 UNIX_SHM_DMS lock on -shm"

        # Even after closing cached probe connections, our open WAL connection keeps its DMS lock.
        close_stamp_probes()
        assert _has_dms_lock(), "closing stamp probes must preserve other connections' byte-128 lock"

        # Re-probe, commit a same-tick WAL write, and verify immediate stamp invalidation.
        s2 = sqlite_file_stamp(db_path)
        assert s2 is not None
        conn.execute("INSERT INTO t (v) VALUES ('two')")
        conn.commit()
        s3 = sqlite_file_stamp(db_path)
        assert s3 is not None and s3 != s2
        assert _has_dms_lock()

        # Verify an external ?mode=ro reader sees byte-128 locked and cannot ftruncate(-shm, 3) / SIGBUS us.
        for _ in range(10):
            proc = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    f'import sqlite3; c=sqlite3.connect("file:{db_path}?mode=ro", uri=True); '
                    f'assert c.execute("SELECT count(*) FROM t").fetchone()[0] == 2',
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            assert proc.returncode == 0, proc.stderr
            assert conn.execute("SELECT count(*) FROM t").fetchone()[0] == 2
        assert _has_dms_lock()
    finally:
        close_stamp_probes()
        conn.close()



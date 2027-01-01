"""Regression tests for Action Board list speed, parity, watermark caching, and wire fast-path."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from lens import electron_bridge
from lens.domains.board import service as board_service
from lens.domains.board import store as board_store
from lens.domains.projects import action_items
from lens.json_safety import JsonReadyDict, to_jsonable
from lens.stores import scaffold_cache


class _FakeHandle:
    def emit(self, event: str, payload: Any) -> None:
        pass


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _setup_isolated_db(tmp_path: Path, monkeypatch: Any) -> Path:
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path))
    board_service._clear_lens_board_list_cache()
    monkeypatch.setattr(scaffold_cache, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    with scaffold_cache._connect_ui_cache_db() as conn:
        board_store.ensure_board_schema(conn)
        conn.execute(
            "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-1', 'Project', ?, ?)",
            (time.time(), time.time()),
        )
    return scaffold_cache.UI_CACHE_DB_PATH


def test_direct_lens_list_exact_parity_and_watermark_cache(tmp_path: Path, monkeypatch: Any) -> None:
    _setup_isolated_db(tmp_path, monkeypatch)
    handle = _FakeHandle()

    now_ms = int(time.time() * 1000)
    # Create two action items + updates + a board-only item + links + archived item.
    created_a = _run(
        action_items.action_item_create_impl(
            action_items.ActionItemCreateArgs(
                item={
                    "id": "item-a",
                    "title": "Optimize Kanban card rendering",
                    "reviewerId": "you",
                    "description": "Measure column mount latency across large project boards",
                    "status": "in_progress",
                    "priority": "high",
                    "egregoreProjectId": "proj-1",
                    "createdAt": now_ms - 3000,
                    "updatedAt": now_ms - 3000,
                }
            ),
            handle,
        )
    )
    created_b = _run(
        action_items.action_item_create_impl(
            action_items.ActionItemCreateArgs(
                item={
                    "id": "item-b",
                    "title": "Migrate Jira webhook signatures",
                    "description": "Rotate HMAC keys for inbound status sync callbacks",
                    "status": "done",
                    "priority": "low",
                    "egregoreProjectId": "proj-1",
                    "createdAt": now_ms - 2000,
                    "updatedAt": now_ms - 2000,
                }
            ),
            handle,
        )
    )
    created_arch = _run(
        action_items.action_item_create_impl(
            action_items.ActionItemCreateArgs(
                item={
                    "id": "item-arch",
                    "title": "Archive deprecated voice capture worker",
                    "description": "Retire legacy audio fallback after desktop streaming ships",
                    "status": "todo",
                    "egregoreProjectId": "proj-1",
                    "createdAt": now_ms - 1000,
                    "updatedAt": now_ms - 1000,
                }
            ),
            handle,
        )
    )

    with scaffold_cache._connect_ui_cache_db() as conn:
        now = time.time()
        conn.execute(
            "UPDATE action_items SET archived_at = ? WHERE id = ?",
            (int(now * 1000), created_arch.id),
        )
        conn.execute(
            """
            INSERT INTO action_item_updates (id, item_id, kind, body, author, source, auto, created_at, last_seq)
            VALUES ('upd-1', ?, 'note', 'First update', 'validator', 'ui', 0, ?, 1),
                   ('upd-2', ?, 'note', 'Second update', 'validator', 'ui', 0, ?, 2)
            """,
            (created_a.id, int(now * 1000) - 1000, created_a.id, int(now * 1000)),
        )
        conn.execute(
            """
            INSERT INTO board_items (id, type, subtype, title, description, status, priority, owner,
                required_role, project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                created_at, updated_at)
            VALUES ('board-only-1', 'ticket', '', 'Board only ticket', 'Only in board_items', 'todo', 'medium', 'maintainer',
                'eng', 'proj-1', NULL, '[]', '["perf"]', '{}', NULL, '{}', ?, NULL, 1, 1, ?, ?)
            """,
            (now, now, now),
        )
        conn.execute(
            """
            INSERT INTO board_links (id, from_id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at)
            VALUES ('lnk-1', ?, 'documented_by', 'doc', 'plans/speed.md', NULL, 'active', '{}', ?, ?)
            """,
            (created_a.id, now, now),
        )
        conn.commit()

    # 1. Exact parity against legacy Pydantic pipeline.
    legacy = board_service._project_lens_items(action_items._action_items_list_sync().items)
    board_service._clear_lens_board_list_cache()
    cold = board_service._list_lens_items_cached_sync()
    assert type(cold) is JsonReadyDict
    assert cold["items"] == legacy
    assert next(it for it in cold["items"] if it["id"] == created_a.id)["plannedReviewerId"] == "you"
    ids = {it["id"] for it in cold["items"]}
    assert created_a.id in ids
    assert created_b.id in ids
    assert "board-only-1" in ids
    assert created_arch.id not in ids

    # 2. Warm hit skips _list_lens_items_direct_conn completely and returns the cached JsonReadyDict.
    called_direct = 0
    orig_direct = board_service._list_lens_items_direct_conn

    def _counting_direct(conn: Any) -> Any:
        nonlocal called_direct
        called_direct += 1
        return orig_direct(conn)

    monkeypatch.setattr(board_service, "_list_lens_items_direct_conn", _counting_direct)
    warm = board_service._list_lens_items_cached_sync()
    assert called_direct == 0
    assert warm is cold

    # 3. Direct SQLite edit (without advancing head_seq) takes incremental delta path and matches legacy.
    with scaffold_cache._connect_ui_cache_db() as conn:
        row = conn.execute(
            "SELECT item_json, updated_at FROM action_items WHERE id = ?",
            (created_a.id,),
        ).fetchone()
        payload = json.loads(row[0])
        payload["title"] = "Updated via direct SQL"
        new_upd = float(row[1]) + 500.0
        payload["updatedAt"] = int(new_upd * 1000)
        conn.execute(
            "UPDATE action_items SET item_json = ?, updated_at = ? WHERE id = ?",
            (json.dumps(payload), new_upd, created_a.id),
        )
        conn.execute(
            "UPDATE board_items SET title = ?, updated_at = ? WHERE id = ?",
            ("Updated via direct SQL", int(new_upd * 1000), created_a.id),
        )
        conn.commit()

    after_delta = board_service._list_lens_items_cached_sync()
    assert called_direct == 0
    legacy_after = board_service._project_lens_items(action_items._action_items_list_sync().items)
    assert after_delta["items"] == legacy_after
    assert next(it for it in after_delta["items"] if it["id"] == created_a.id)["title"] == "Updated via direct SQL"

    # 4. Deleting an update row forces safe full rebuild (never serves stale latestUpdate).
    with scaffold_cache._connect_ui_cache_db() as conn:
        conn.execute("DELETE FROM action_item_updates WHERE id = 'upd-2'")
        conn.commit()

    after_upd_del = board_service._list_lens_items_cached_sync()
    assert called_direct == 1
    item_a = next(it for it in after_upd_del["items"] if it["id"] == created_a.id)
    assert item_a["updateCount"] == 1
    assert item_a["latestUpdate"]["body"] == "First update"

    # 5. Modifying board_links invalidates cache cleanly.
    with scaffold_cache._connect_ui_cache_db() as conn:
        now2 = time.time() + 10
        conn.execute(
            """
            INSERT INTO board_links (id, from_id, kind, to_type, to_ref, to_version, state, metadata_json, created_at, updated_at)
            VALUES ('lnk-2', ?, 'documented_by', 'doc', 'plans/second.md', NULL, 'active', '{}', ?, ?)
            """,
            (created_a.id, now2, now2),
        )
        conn.commit()

    after_link = board_service._list_lens_items_cached_sync()
    assert called_direct == 2
    item_a_links = next(it for it in after_link["items"] if it["id"] == created_a.id)
    assert len(item_a_links["linkedDocs"]) == 2


def test_delta_path_unblocks_dependent_ticket_when_blocker_completes(
    tmp_path: Path, monkeypatch: Any
) -> None:
    _setup_isolated_db(tmp_path, monkeypatch)
    handle = _FakeHandle()
    now_ms = int(time.time() * 1000)

    blocker = _run(
        action_items.action_item_create_impl(
            action_items.ActionItemCreateArgs(
                item={
                    "id": "item-blocker",
                    "title": "Finish SQLite connection pool refactor",
                    "description": "Unblock downstream telemetry indexing work",
                    "status": "in_progress",
                    "priority": "high",
                    "egregoreProjectId": "proj-1",
                    "createdAt": now_ms - 2000,
                    "updatedAt": now_ms - 2000,
                }
            ),
            handle,
        )
    )
    dependent = _run(
        action_items.action_item_create_impl(
            action_items.ActionItemCreateArgs(
                item={
                    "id": "item-dependent",
                    "title": "Enable streaming board index refresh",
                    "description": "Depends on connection pool refactor",
                    "status": "todo",
                    "priority": "medium",
                    "egregoreProjectId": "proj-1",
                    "createdAt": now_ms - 1000,
                    "updatedAt": now_ms - 1000,
                }
            ),
            handle,
        )
    )

    with scaffold_cache._connect_ui_cache_db() as conn:
        conn.execute(
            """
            INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
            VALUES ('blk-1', ?, ?, 'blocks', ?, 'validator')
            """,
            (blocker.id, dependent.id, time.time()),
        )
        conn.commit()

    # Cold load sees dependent blocked by blocker.
    board_service._clear_lens_board_list_cache()
    cold = board_service._list_lens_items_cached_sync()
    dep_before = next(it for it in cold["items"] if it["id"] == dependent.id)
    assert dep_before["blocked"] is True
    assert dep_before["blockedByCount"] == 1
    assert dep_before["blockedByRefs"] == [blocker.ref]

    called_direct = 0
    orig_direct = board_service._list_lens_items_direct_conn

    def _counting_direct(conn: Any) -> Any:
        nonlocal called_direct
        called_direct += 1
        return orig_direct(conn)

    monkeypatch.setattr(board_service, "_list_lens_items_direct_conn", _counting_direct)

    # Transition only the blocker to `done` (action_item_links does NOT change).
    with scaffold_cache._connect_ui_cache_db() as conn:
        row = conn.execute(
            "SELECT item_json, updated_at FROM action_items WHERE id = ?",
            (blocker.id,),
        ).fetchone()
        payload = json.loads(row[0])
        new_upd = float(row[1]) + 500.0
        payload["status"] = "done"
        payload["updatedAt"] = int(new_upd * 1000)
        conn.execute(
            "UPDATE action_items SET status = 'done', item_json = ?, updated_at = ? WHERE id = ?",
            (json.dumps(payload), new_upd, blocker.id),
        )
        conn.execute(
            "UPDATE board_items SET status = 'done', updated_at = ? WHERE id = ?",
            (int(new_upd * 1000), blocker.id),
        )
        conn.commit()

    after_delta = board_service._list_lens_items_cached_sync()
    assert called_direct == 0
    legacy_after = board_service._project_lens_items(action_items._action_items_list_sync().items)
    assert after_delta["items"] == legacy_after
    dep_after = next(it for it in after_delta["items"] if it["id"] == dependent.id)
    assert dep_after["blocked"] is False
    assert dep_after["blockedByCount"] == 0
    assert dep_after["blockedByRefs"] == []


def test_json_ready_dict_bridge_fast_path_and_mutation_invalidation(monkeypatch: Any) -> None:
    # Plain to_jsonable() returns a regular dict so subsequent mutation with non-JSON
    # values (like Path) is still converted on a follow-up to_jsonable() call.
    converted = to_jsonable({"a": 1})
    assert type(converted) is dict
    converted["p"] = Path("/tmp/demo")
    reconverted = to_jsonable(converted)
    assert json.loads(json.dumps(reconverted)) == {"a": 1, "p": "/tmp/demo"}

    payload_data = JsonReadyDict({"items": [{"id": "t1", "title": "Alpha"}], "headSeq": 7})
    assert to_jsonable(payload_data) is payload_data
    assert electron_bridge.serialize(payload_data) is payload_data

    resp1 = {"type": "response", "id": 1, "ok": True, "result": payload_data}
    line1 = electron_bridge._encode_compacted(resp1)
    assert payload_data._bridge_encoded_cache is not None
    expected1 = json.dumps(electron_bridge.compact_for_bridge(resp1), separators=(",", ":"))
    assert json.loads(line1) == json.loads(expected1)

    # Reusing the same JsonReadyDict for a different request id reuses the memoized result JSON.
    resp2 = {"type": "response", "id": 99, "ok": True, "result": payload_data}
    line2 = electron_bridge._encode_compacted(resp2)
    parsed2 = json.loads(line2)
    assert parsed2["id"] == 99
    assert parsed2["result"] == {"items": [{"id": "t1", "title": "Alpha"}], "headSeq": 7}

    # Changing MAX_BRIDGE_STRING_CHARS invalidates the memoized key automatically.
    monkeypatch.setattr(electron_bridge, "MAX_BRIDGE_STRING_CHARS", 3)
    line3 = electron_bridge._encode_compacted(resp2)
    assert "truncated" in json.loads(line3)["result"]["items"][0]["title"]

    # Mutating JsonReadyDict clears its cached wire string.
    payload_data["headSeq"] = 8
    assert payload_data._bridge_encoded_cache is None

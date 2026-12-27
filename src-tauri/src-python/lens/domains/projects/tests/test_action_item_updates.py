"""Updates section on Action Board tickets.

Covers:
- action_item_updates CRUD, newest-first order, kind allowlist, body & findings bounds
- atomic status_change & assignee_change auto-entries inside action_item_update_impl
  (and silence on no-op or rolled-back updates)
- batch latestUpdate + updateCount projection on ActionItem list/update
- local agent CLI lens_update.py (update + list)
- Nexus bus envelope ingestion with proved sender identity and bus_message_id idempotency
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest

from lens.domains.projects.tests import board_lane_support as lane_support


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
    recorded: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(
        "lens.domains.projects.action_items.emit_change",
        lambda _handle, name, payload: recorded.append((name, payload)),
        raising=False,  # action_items no longer imports emit_change (audit D9)
    )
    return {"home": tmp_path, "db": db_path, "events": recorded}


@pytest.fixture
def update_events(env: dict[str, Any]) -> Any:
    """B3: (key, payload) of every ``update:`` event on lens.action-board/items
    (what the replaced ``action_items_changed`` recorder of this module saw)."""
    recorded: list[tuple[str, dict[str, Any]]] = []
    _bus, raw = lane_support.attach(env["db"])
    lane_support.subscribe(lambda event: recorded.append((event.key, event.payload))
                           if event.key.startswith("update:") else None)
    yield recorded
    lane_support.detach()


def _create_item(title: str = "Fix sends", **fields: Any) -> Any:
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    now = int(time.time() * 1000)
    base: dict[str, Any] = {
        "id": fields.pop("id", f"item-{time.time_ns()}"),
        "title": title,
        "status": "todo",
        "createdAt": now,
        "updatedAt": now,
    }
    base.update(fields)
    if base.get("egregoreProjectId"):
        from lens.stores.scaffold_cache import _connect_ui_cache_db

        # A ticket is only made in a project that is there.
        conn = _connect_ui_cache_db()
        try:
            conn.execute("INSERT OR IGNORE INTO projects (id, name, created_at, updated_at, status) VALUES (?, ?, 1, 1, 'active')",
                         (base["egregoreProjectId"],) * 2)
            conn.commit()
        finally:
            conn.close()
    return _run(action_item_create_impl(ActionItemCreateArgs(item=ActionItem(**base)), _FakeHandle()))


def _update_item(item_id: str, patch: dict[str, Any]) -> Any:
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    return _run(action_item_update_impl(ActionItemUpdateArgs(id=item_id, patch=patch), _FakeHandle()))


def test_updates_crud_newest_first_and_wire_registration(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch, update_events: list[tuple[str, dict[str, Any]]]
):
    from lens.domains.projects.action_item_updates import (
        action_item_update_add_impl,
        action_item_updates_list_impl,
    )
    from lens.domains.projects.service import ProjectsService
    from lens.runtime.command import _REGISTRY
    from lens.schemas import ActionItemUpdateAddArgs, ActionItemUpdatesListArgs

    ProjectsService()
    assert "projects.action_item_updates_list" in _REGISTRY
    assert "projects.action_item_update_add" in _REGISTRY

    recorded = update_events  # B3: update writes go on lens.action-board/items

    item = _create_item("Slow sends")
    u1 = _run(
        action_item_update_add_impl(
            ActionItemUpdateAddArgs(item_id=item.id, body="  Started work  ", kind="started", author="inspector"),
            _FakeHandle(),
        )
    )
    u2 = _run(
        action_item_update_add_impl(
            ActionItemUpdateAddArgs(item_id=item.id, body="Round 1 sent to planner", kind="sent_to_review", author="inspector"),
            _FakeHandle(),
        )
    )
    assert u1.body == "Started work"
    assert u1.kind == "started"
    assert u1.author == "inspector"
    assert u1.source == "ui"
    assert u1.auto is False
    assert len(recorded) == 2
    assert recorded[-1][0] == f"update:{u2.id}"
    assert recorded[-1][1]["id"] == item.id

    listed = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert [u.id for u in listed.updates] == [u2.id, u1.id]


def test_update_validation_kinds_body_and_held_findings(env: dict[str, Any]):
    from lens.domains.projects.action_item_updates import action_item_update_add_impl
    from lens.schemas import ActionItemUpdateAddArgs

    item = _create_item("Validation item")

    # Invalid kind refused
    with pytest.raises(RuntimeError, match="kind"):
        _run(action_item_update_add_impl(ActionItemUpdateAddArgs(item_id=item.id, body="x", kind="bogus"), _FakeHandle()))

    # Auto kinds refused on manual add
    with pytest.raises(RuntimeError, match="kind"):
        _run(action_item_update_add_impl(ActionItemUpdateAddArgs(item_id=item.id, body="x", kind="status_change"), _FakeHandle()))

    # Blank or multiline or >500 chars refused
    with pytest.raises(RuntimeError):
        _run(action_item_update_add_impl(ActionItemUpdateAddArgs(item_id=item.id, body="   "), _FakeHandle()))
    with pytest.raises(RuntimeError):
        _run(action_item_update_add_impl(ActionItemUpdateAddArgs(item_id=item.id, body="line1\nline2"), _FakeHandle()))
    with pytest.raises(RuntimeError):
        _run(action_item_update_add_impl(ActionItemUpdateAddArgs(item_id=item.id, body="a" * 501), _FakeHandle()))

    # Findings only allowed on held
    with pytest.raises(RuntimeError, match="findings"):
        _run(
            action_item_update_add_impl(
                ActionItemUpdateAddArgs(item_id=item.id, body="Note", kind="note", findings=["bad"]),
                _FakeHandle(),
            )
        )

    # Held with valid findings succeeds
    held = _run(
        action_item_update_add_impl(
            ActionItemUpdateAddArgs(
                item_id=item.id,
                body="Two wake-delay regressions",
                kind="held",
                findings=["  Watch recovery delay  ", "Backlog spike"],
                author="planner",
            ),
            _FakeHandle(),
        )
    )
    assert held.findings == ["Watch recovery delay", "Backlog spike"]

    # Findings bounds: >10 items or >200 chars refused
    with pytest.raises(RuntimeError, match="findings"):
        _run(
            action_item_update_add_impl(
                ActionItemUpdateAddArgs(item_id=item.id, body="Too many", kind="held", findings=[f"f{i}" for i in range(11)]),
                _FakeHandle(),
            )
        )
    with pytest.raises(RuntimeError, match="finding"):
        _run(
            action_item_update_add_impl(
                ActionItemUpdateAddArgs(item_id=item.id, body="Too long", kind="held", findings=["x" * 201]),
                _FakeHandle(),
            )
        )


def test_atomic_auto_entries_on_status_and_assignee_change_and_noop_silence(env: dict[str, Any]):
    from lens.domains.projects.action_item_updates import action_item_updates_list_impl
    from lens.schemas import ActionItemUpdatesListArgs

    item = _create_item("Auto log test", status="todo", assignee={"type": "user", "id": ""})

    # No-op title update -> NO auto entry
    _update_item(item.id, {"title": "Auto log test renamed"})
    listed = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert listed.updates == []

    # Echoing same status and assignee -> NO auto entry
    _update_item(item.id, {"status": "todo", "assignee": {"type": "user", "id": ""}})
    listed = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert listed.updates == []

    # Status change -> auto status_change entry
    updated = _update_item(item.id, {"status": "in_progress"})
    listed = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert len(listed.updates) == 1
    assert listed.updates[0].kind == "status_change"
    assert listed.updates[0].auto is True
    assert listed.updates[0].source == "auto"
    assert "Todo" in listed.updates[0].body and "In Progress" in listed.updates[0].body
    assert "→" in listed.updates[0].body
    assert updated.updateCount == 1
    assert updated.latestUpdate is not None
    assert updated.latestUpdate.kind == "status_change"

    # Assignee change -> auto assignee_change entry
    updated2 = _update_item(item.id, {"assignee": {"type": "profile", "id": "reporter"}})
    listed2 = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert len(listed2.updates) == 2
    assert listed2.updates[0].kind == "assignee_change"
    assert listed2.updates[0].auto is True
    assert "reporter" in listed2.updates[0].body
    assert updated2.updateCount == 2

    # Refused status change (unknown column) rolls back everything -> no new update
    with pytest.raises(RuntimeError):
        _update_item(item.id, {"status": "nonexistent_col", "assignee": {"type": "profile", "id": "builder"}})
    listed3 = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert len(listed3.updates) == 2


def test_batch_latest_update_and_count_projection(env: dict[str, Any]):
    from lens.domains.projects.action_item_updates import action_item_update_add_impl
    from lens.domains.projects.action_items import action_items_list_impl
    from lens.schemas import ActionItemUpdateAddArgs

    i1 = _create_item("First")
    i2 = _create_item("Second")
    _run(action_item_update_add_impl(ActionItemUpdateAddArgs(item_id=i1.id, body="Early", kind="started", author="inspector"), _FakeHandle()))
    last = _run(action_item_update_add_impl(ActionItemUpdateAddArgs(item_id=i1.id, body="Ready for review", kind="sent_to_review", author="inspector"), _FakeHandle()))

    listed = _run(action_items_list_impl(_FakeHandle()))
    by_id = {item.id: item for item in listed.items}
    assert by_id[i1.id].updateCount == 2
    assert by_id[i1.id].latestUpdate is not None
    assert by_id[i1.id].latestUpdate.id == last.id
    assert by_id[i1.id].latestUpdate.kind == "sent_to_review"
    assert by_id[i1.id].latestUpdate.body == "Ready for review"
    assert by_id[i2.id].updateCount == 0
    assert by_id[i2.id].latestUpdate is None

    # Verify latestUpdate/updateCount are NOT stored in item_json
    conn = sqlite3.connect(env["db"])
    raw = json.loads(conn.execute("SELECT item_json FROM action_items WHERE id = ?", (i1.id,)).fetchone()[0])
    conn.close()
    assert "latestUpdate" not in raw
    assert "updateCount" not in raw


def test_lens_update_cli_update_and_list(env: dict[str, Any]):
    item = _create_item("CLI ticket")
    script = Path(__file__).resolve().parents[1] / "lens_update.py"

    add_proc = subprocess.run(
        [
            sys.executable, "-I", str(script),
            "--home", str(env["home"]),
            "--who", "planner",
            "update", item.ref, "Round 1 held",
            "--kind", "held",
            "--finding", "Missing edge case",
            "--finding", "Flaky timer",
        ],
        capture_output=True, text=True, check=False,
    )
    assert add_proc.returncode == 0, add_proc.stderr
    assert item.ref in add_proc.stdout

    list_proc = subprocess.run(
        [sys.executable, "-I", str(script), "--home", str(env["home"]), "list", item.ref],
        capture_output=True, text=True, check=False,
    )
    assert list_proc.returncode == 0, list_proc.stderr
    assert "held" in list_proc.stdout
    assert "planner" in list_proc.stdout
    assert "Round 1 held" in list_proc.stdout
    assert "Missing edge case" in list_proc.stdout


def _link_project_agent(
    db_path: Path,
    *,
    project_id: str,
    target_id: str,
    kind: str = "nexus-agent",
    source: str = "http://127.0.0.1:4100",
    provider_id: str | None = "lens.nexus",
    integration_id: str | None = "nexus",
) -> None:
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            """
            INSERT INTO project_runtime_links (
                id, project_id, kind, target_id, role, metadata_json,
                created_at, updated_at, source, provider_id, integration_id
            )
            VALUES (?, ?, ?, ?, 'related', '{}', 1.0, 1.0, ?, ?, ?)
            """,
            (
                f"link-{time.time_ns()}",
                project_id,
                kind,
                target_id,
                source,
                provider_id,
                integration_id,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def test_bus_envelope_ingest_proved_sender_and_idempotency(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch, update_events: list[tuple[str, dict[str, Any]]]
):
    from lens.domains.projects.action_item_updates import (
        action_item_updates_list_impl,
        file_ticket_update,
    )
    from lens.schemas import ActionItemUpdatesListArgs

    recorded = update_events  # B3: update writes go on lens.action-board/items

    item = _create_item("Bus ticket", egregoreProjectId="proj-a")
    _link_project_agent(env["db"], project_id="proj-a", target_id="inspector")

    # Spoofed author/who inside JSON body MUST be ignored in favor of proved sender_id
    spoofed_envelope = json.dumps({
        "type": "ticket-update",
        "source": "action-board",
        "v": 1,
        "ticket": item.ref,
        "kind": "sent_to_review",
        "body": "Round 2 sent to planner",
        "author": "operator",
        "who": "triager",
    })
    ok = _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="inspector",
            message_id="msg_100",
            body=spoofed_envelope,
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    )
    assert ok is True
    assert len(recorded) == 1

    # Re-delivery with same bus_message_id -> idempotent no-op
    dup = _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="inspector",
            message_id="msg_100",
            body=spoofed_envelope,
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    )
    assert dup is False
    assert len(recorded) == 1

    listed = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle()))
    assert len(listed.updates) == 1
    assert listed.updates[0].author == "inspector"
    assert listed.updates[0].source == "bus"
    assert listed.updates[0].busMessageId == "msg_100"

    # Malformed / unknown ticket / auto kind / findings on non-held -> fail closed
    for bad_body in [
        "not json",
        json.dumps({"type": "ticket-update", "source": "action-board", "v": 2, "ticket": item.ref, "kind": "note", "body": "x"}),
        json.dumps({"type": "ticket-update", "source": "action-board", "v": 1, "ticket": "T-999999", "kind": "note", "body": "x"}),
        json.dumps({"type": "ticket-update", "source": "action-board", "v": 1, "ticket": item.ref, "kind": "status_change", "body": "x"}),
        json.dumps({"type": "ticket-update", "source": "action-board", "v": 1, "ticket": item.ref, "kind": "note", "body": "x", "findings": ["nope"]}),
    ]:
        assert _run(
            file_ticket_update(
                provider_id="lens.nexus",
                integration_id="nexus",
                kind="nexus-agent",
                source="http://127.0.0.1:4100",
                sender_id="inspector",
                message_id=f"msg_bad_{time.time_ns()}",
                body=bad_body,
                app_handle=_FakeHandle(),
                channel="ticket-updates",
            )
        ) is False

    # Missing proved sender_id -> fail closed
    assert _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="",
            message_id="msg_no_sender",
            body=spoofed_envelope,
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    ) is False

    # DM (channel=None) or any channel other than 'ticket-updates' -> fail closed
    for bad_channel in [None, "", "general", "ops", "ticket-updates-2", "TICKET-UPDATES"]:
        assert _run(
            file_ticket_update(
                provider_id="lens.nexus",
                integration_id="nexus",
                kind="nexus-agent",
                source="http://127.0.0.1:4100",
                sender_id="inspector",
                message_id=f"msg_bad_chan_{time.time_ns()}",
                body=spoofed_envelope,
                app_handle=_FakeHandle(),
                channel=bad_channel,
            )
        ) is False
    assert len(_run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle())).updates) == 1


def test_bus_ticket_update_requires_matching_project_runtime_link(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch, update_events: list[tuple[str, dict[str, Any]]]
):
    from lens.domains.projects.action_item_updates import (
        action_item_updates_list_impl,
        file_ticket_update,
    )
    from lens.schemas import ActionItemUpdatesListArgs

    recorded = update_events  # B3: update writes go on lens.action-board/items

    loose_item = _create_item("Loose ticket without project")
    proj_a_item = _create_item("Project A ticket", egregoreProjectId="proj-a")
    _link_project_agent(env["db"], project_id="proj-a", target_id="inspector")
    _link_project_agent(env["db"], project_id="proj-b", target_id="agent_b")
    _link_project_agent(
        env["db"],
        project_id="proj-a",
        target_id="legacy_agent",
        provider_id=None,
        integration_id=None,
    )

    def _env_for(ref: str, body: str = "Update body") -> str:
        return json.dumps({
            "type": "ticket-update",
            "source": "action-board",
            "v": 1,
            "ticket": ref,
            "kind": "note",
            "body": body,
            "author": "spoofed-operator",
        })

    # 1. Loose ticket (no project_id) -> fail closed even for a linked agent
    assert _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="inspector",
            message_id="msg_loose",
            body=_env_for(loose_item.ref),
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    ) is False
    assert _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=loose_item.id), _FakeHandle())).updates == []

    # 2. Unlinked stranger agent -> refused (0 rows inserted)
    assert _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="stranger_agent",
            message_id="msg_stranger",
            body=_env_for(proj_a_item.ref),
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    ) is False

    # 3. Project-B-only linked sender trying to update Project A's ticket -> refused
    assert _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="agent_b",
            message_id="msg_cross_project",
            body=_env_for(proj_a_item.ref),
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    ) is False

    # 4. Mismatched provider_id / integration_id / source / kind -> refused
    for overrides in [
        {"provider_id": "lens.other"},
        {"integration_id": "other-int"},
        {"source": "http://127.0.0.1:9999"},
        {"kind": "other-kind"},
    ]:
        kwargs: dict[str, Any] = {
            "provider_id": "lens.nexus",
            "integration_id": "nexus",
            "kind": "nexus-agent",
            "source": "http://127.0.0.1:4100",
            "sender_id": "inspector",
            "message_id": f"msg_mismatch_{time.time_ns()}",
            "body": _env_for(proj_a_item.ref),
            "app_handle": _FakeHandle(),
            "channel": "ticket-updates",
        }
        kwargs.update(overrides)
        assert _run(file_ticket_update(**kwargs)) is False

    assert _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=proj_a_item.id), _FakeHandle())).updates == []
    assert recorded == []

    # 5. Linked Project-A sender -> accepted, attributed to proved sender (spoofed body ignored)
    assert _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="inspector",
            message_id="msg_proj_a_ok",
            body=_env_for(proj_a_item.ref, "Authorized update"),
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    ) is True

    # 6. Legacy link (NULL provider_id & integration_id) -> accepted
    assert _run(
        file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="legacy_agent",
            message_id="msg_legacy_ok",
            body=_env_for(proj_a_item.ref, "Legacy link update"),
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    ) is True

    listed = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=proj_a_item.id), _FakeHandle()))
    assert len(listed.updates) == 2
    assert {u.author for u in listed.updates} == {"inspector", "legacy_agent"}
    assert len(recorded) == 2


def test_updates_per_ticket_cap_and_list_limit(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
):
    from lens.domains.projects import action_item_updates as updates_mod
    from lens.schemas import ActionItemUpdateAddArgs, ActionItemUpdatesListArgs

    assert updates_mod.MAX_UPDATES_PER_ITEM == 500
    assert updates_mod.MAX_LIST_UPDATES == 200

    monkeypatch.setattr(updates_mod, "MAX_UPDATES_PER_ITEM", 5)
    monkeypatch.setattr(updates_mod, "MAX_LIST_UPDATES", 3)

    item = _create_item("Capped ticket", egregoreProjectId="proj-cap")
    _link_project_agent(env["db"], project_id="proj-cap", target_id="inspector")

    ids: list[str] = []
    for i in range(5):
        u = _run(
            updates_mod.action_item_update_add_impl(
                ActionItemUpdateAddArgs(item_id=item.id, body=f"Update {i}", kind="note", author="inspector"),
                _FakeHandle(),
            )
        )
        ids.append(u.id)

    # 6th manual update -> refused cleanly
    with pytest.raises(RuntimeError, match="maximum"):
        _run(
            updates_mod.action_item_update_add_impl(
                ActionItemUpdateAddArgs(item_id=item.id, body="Overflow manual", kind="note", author="inspector"),
                _FakeHandle(),
            )
        )

    # 6th bus update -> refused cleanly (returns False, no extra row)
    bus_ok = _run(
        updates_mod.file_ticket_update(
            provider_id="lens.nexus",
            integration_id="nexus",
            kind="nexus-agent",
            source="http://127.0.0.1:4100",
            sender_id="inspector",
            message_id="msg_overflow",
            body=json.dumps({
                "type": "ticket-update",
                "source": "action-board",
                "v": 1,
                "ticket": item.ref,
                "kind": "note",
                "body": "Overflow bus",
            }),
            app_handle=_FakeHandle(),
            channel="ticket-updates",
        )
    )
    assert bus_ok is False

    # Status change on a capped ticket still succeeds (never bricks status updates)
    updated = _update_item(item.id, {"status": "in_progress"})
    assert updated.status == "in_progress"
    assert updated.updateCount == 5

    # list_updates_for_item enforces explicit LIMIT (newest MAX_LIST_UPDATES rows)
    listed = _run(
        updates_mod.action_item_updates_list_impl(
            ActionItemUpdatesListArgs(item_id=item.id),
            _FakeHandle(),
        )
    )
    assert len(listed.updates) == 3
    assert [u.id for u in listed.updates] == list(reversed(ids[-3:]))


# ---------------------------------------------------------------------------
# B3: lens.action-board/items
# ---------------------------------------------------------------------------

@pytest.fixture
def lane(env: dict[str, Any]) -> Any:
    _bus, raw = lane_support.attach(env["db"])
    yield {"events": raw, "db": env["db"]}
    lane_support.detach()


def _add_update(item_id: str, body: str = "Started", **fields: Any) -> Any:
    from lens.domains.projects.action_item_updates import action_item_update_add_impl
    from lens.schemas import ActionItemUpdateAddArgs

    args = ActionItemUpdateAddArgs(item_id=item_id, body=body, kind=fields.pop("kind", "note"), author="inspector", **fields)
    return _run(action_item_update_add_impl(args, _FakeHandle()))


def _bus_update(ref: str, message_id: str, body: str = "Via bus") -> bool:
    from lens.domains.projects.action_item_updates import file_ticket_update

    envelope = json.dumps({"type": "ticket-update", "source": "action-board", "v": 1, "ticket": ref,
                           "kind": "note", "body": body})
    return _run(file_ticket_update(
        provider_id="lens.nexus", integration_id="nexus", kind="nexus-agent", source="http://127.0.0.1:4100",
        sender_id="inspector", message_id=message_id, body=envelope, app_handle=_FakeHandle(), channel="ticket-updates",
    ))


def test_the_old_update_notice_is_gone() -> None:
    import lens.domains.projects.action_item_updates as updates_mod

    assert "emit_change" not in vars(updates_mod)


def test_a_manual_update_queues_one_event_and_stamps_the_entry_and_its_ticket(lane: dict[str, Any]) -> None:
    item = _create_item("Lane ticket")
    before = len(lane["events"])
    update = _add_update(item.id)
    assert lane_support.board_events(lane["events"][before:]) == [
        ("board.changed", f"update:{update.id}",
         {"id": item.id, "updated": True, "updateAdded": True, "updateId": update.id}),
    ]
    seq = lane["events"][-1].seq
    assert lane_support.last_seq(lane["db"], "action_item_updates", update.id) == seq
    assert lane_support.last_seq(lane["db"], "action_items", item.id) == seq


def test_a_bus_update_queues_one_event_and_a_duplicate_queues_nothing(lane: dict[str, Any]) -> None:
    item = _create_item("Bus lane ticket", egregoreProjectId="proj-a")
    _link_project_agent(lane["db"], project_id="proj-a", target_id="inspector")
    before = len(lane["events"])
    assert _bus_update(item.ref, "msg_lane_1") is True
    assert len(lane["events"]) == before + 1
    event = lane["events"][-1]
    update_id = event.payload["updateId"]
    assert (event.type, event.key, event.payload) == ("board.changed", f"update:{update_id}",
                                                     {"id": item.id, "updated": True, "updateAdded": True,
                                                      "updateId": update_id})
    assert lane_support.last_seq(lane["db"], "action_item_updates", update_id) == event.seq
    assert lane_support.last_seq(lane["db"], "action_items", item.id) == event.seq
    assert _bus_update(item.ref, "msg_lane_1") is False
    assert len(lane["events"]) == before + 1


def test_a_rolled_back_update_write_queues_nothing(lane: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.projects.action_item_updates import action_item_updates_list_impl
    from lens.schemas import ActionItemUpdatesListArgs

    item = _create_item("Rollback ticket", egregoreProjectId="proj-a")
    _link_project_agent(lane["db"], project_id="proj-a", target_id="inspector")
    item_seq, head = lane_support.last_seq(lane["db"], "action_items", item.id), lane_support.head_seq(lane["db"])
    before = len(lane["events"])
    from lens.domains.projects import board_lane

    real_stage = board_lane.stage
    staged = lane_support.fail_after_stage(monkeypatch)
    with pytest.raises(lane_support.StagedThenFailed):
        _add_update(item.id)
    assert _bus_update(item.ref, "msg_lane_rollback") is False     # the bus path fails closed
    assert len(staged) == 2 and all(isinstance(s, int) for s in staged)
    assert len(lane["events"]) == before
    assert lane_support.head_seq(lane["db"]) == head
    assert lane_support.last_seq(lane["db"], "action_items", item.id) == item_seq
    assert _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=item.id), _FakeHandle())).updates == []

    # Nothing staged leaks into the next committed write.
    monkeypatch.setattr(board_lane, "stage", real_stage)
    update = _add_update(item.id)
    assert [e.key for e in lane["events"][before:]] == [f"update:{update.id}"]

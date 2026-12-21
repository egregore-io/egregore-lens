"""pushed Projects rail needs-badge backend tests."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any

import pytest

from lens.bus import default_bus, reset_default_bus
from lens.bus.declarations import parse_lanes
from lens.domains.projects import board_lane
from lens.domains.projects.action_columns import action_column_create_impl
from lens.domains.projects.action_decisions import (
    action_decision_answer_impl,
    action_decision_create_impl,
    action_decision_reopen_impl,
    action_decision_withdraw_impl,
)
from lens.domains.projects.action_items import (
    action_item_create_impl,
    action_item_delete_impl,
    action_item_update_impl,
)
from lens.domains.projects.crud import create_project_impl, update_project_impl
from lens.domains.projects.needs_badge import (
    NEEDS_BADGE_EVENT,
    NEEDS_BADGE_KEY,
    NEEDS_BADGE_LANE,
    install_needs_badge_publisher,
    projects_needs_badge_count_sync,
    reset_needs_badge_state_for_tests,
)
from lens.schemas import (
    ActionColumnCreateArgs,
    ActionDecisionAnswerArgs,
    ActionDecisionCreateArgs,
    ActionDecisionOptionInput,
    ActionDecisionReopenArgs,
    ActionDecisionWithdrawArgs,
    ActionItem,
    ActionItemAssignee,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemOrigin,
    ActionItemUpdateArgs,
    CreateProjectArgs,
    UpdateProjectArgs,
)


class _FakeHandle:
    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []

    def emit(self, name: str, payload: Any) -> None:
        self.events.append((name, payload))


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    os.chmod(tmp_path, 0o700)
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    import lens.appspace as appspace_mod
    import lens.domains.comments.authority as authority_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path, raising=False)
    monkeypatch.setattr(authority_mod, "UI_CACHE_DB_PATH", db_path, raising=False)

    reset_needs_badge_state_for_tests()
    reset_default_bus()
    bus = default_bus()
    bus.set_delivery("sync")

    manifest_path = Path(__file__).resolve().parents[6] / "plugins" / "lens.action-board" / "lens-plugin.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    bus.registry.register(
        board_lane.PUBLISHER,
        parse_lanes(board_lane.PUBLISHER, manifest["lanes"]),
        [],
    )
    bus.bind_store(board_lane.LANE, db_path)

    # Ensure core schema tables exist before subscribing/reading.
    with sc_mod._connect_ui_cache_db() as conn:
        conn.execute("SELECT 1")

    install_needs_badge_publisher(bus)

    pushed: list[dict[str, Any]] = []
    unsub, _ack = bus.subscribe(
        "lens.core",
        NEEDS_BADGE_LANE,
        lambda ev: pushed.append(dict(ev.payload)) if ev.type == NEEDS_BADGE_EVENT else None,
        live_only=True,
    )

    try:
        yield {"bus": bus, "db": db_path, "handle": _FakeHandle(), "pushed": pushed}
    finally:
        unsub()
        reset_needs_badge_state_for_tests()
        reset_default_bus()


def _make_ticket(
    item_id: str,
    *,
    title: str = "Verify build",
    description: str = "Now: check result.",
    status: str = "todo",
    project_id: str = "",
    assignee_id: str = "operator",
    metadata: dict[str, Any] | None = None,
    scheduled_start: str = "",
    scheduled_end: str = "",
) -> ActionItem:
    return ActionItem(
        id=item_id,
        title=title,
        description=description,
        status=status,
        priority="medium",
        egregoreProjectId=project_id,
        assignee=ActionItemAssignee(type="user", id=assignee_id),
        origin=ActionItemOrigin(type="agent", id="triager"),
        metadata=metadata or {},
        scheduledStart=scheduled_start,
        scheduledEnd=scheduled_end,
        createdAt=1_700_000_000_000,
        updatedAt=1_700_000_000_000,
    )


def test_decisions_and_tickets_push_only_on_actual_count_change(env: dict[str, Any]) -> None:
    handle = env["handle"]
    pushed = env["pushed"]

    p1 = _run(create_project_impl(CreateProjectArgs(name="Alpha"), handle))
    # Initial read primes state at 0 with revision 1.
    initial = projects_needs_badge_count_sync(env["bus"])
    assert (initial.count, initial.decisions, initial.tickets) == (0, 0, 0)
    assert initial.revision >= 1
    pushed.clear()

    # Creating an agent-assigned todo ticket must NOT push (count stays 0).
    _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=_make_ticket(
                    "t-agent",
                    title="Refactor proxy pool",
                    description="Now: refactor pool.",
                    project_id=p1.id,
                    assignee_id="engineer",
                    status="todo",
                )
            ),
            handle,
        )
    )
    assert pushed == []

    # Creating an Operator-assigned ticket pushes count=1 (tickets=1).
    _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=_make_ticket(
                    "t-operator",
                    title="Review release notes",
                    description="Now: sign off release.",
                    project_id=p1.id,
                    assignee_id="operator",
                    status="todo",
                )
            ),
            handle,
        )
    )
    assert len(pushed) == 1
    assert pushed[-1]["id"] == NEEDS_BADGE_KEY
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (1, 0, 1)
    initial_rev = pushed[-1]["revision"]

    # Updating title of that same Operator ticket does NOT change count -> ZERO pushes.
    _run(
        action_item_update_impl(
            ActionItemUpdateArgs(id="t-operator", patch={"title": "Verify build updated"}),
            handle,
        )
    )
    assert len(pushed) == 1

    # Creating an open decision pushes count=2 (decisions=1, tickets=1).
    dec = _run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(
                project_id=p1.id,
                title="Ship hotfix?",
                options=[ActionDecisionOptionInput(label="Yes"), ActionDecisionOptionInput(label="No")],
                recommended_key="a",
            ),
            handle,
        )
    )
    assert len(pushed) == 2
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (2, 1, 1)
    assert pushed[-1]["revision"] > initial_rev

    # Creating a ready ticket (even assigned to an agent) pushes count=3.
    _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=_make_ticket(
                    "t-ready",
                    title="Approve mobile layout patch",
                    description="Now: ready for check.",
                    project_id=p1.id,
                    assignee_id="tester",
                    status="ready",
                )
            ),
            handle,
        )
    )
    assert len(pushed) == 3
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (3, 1, 2)

    # Answering the decision pushes count=2 (decisions=0, tickets=2).
    ans = _run(
        action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=dec.id, expected_revision=dec.revision, via="approve"),
            handle,
        )
    )
    assert ans.status == "ok"
    assert len(pushed) == 4
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (2, 0, 2)

    # Reopening pushes count=3; withdrawing pushes count=2.
    reopen = _run(
        action_decision_reopen_impl(
            ActionDecisionReopenArgs(id=dec.id, expected_revision=ans.decision.revision),
            handle,
        )
    )
    assert reopen.status == "ok"
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (3, 1, 2)
    withdraw = _run(
        action_decision_withdraw_impl(
            ActionDecisionWithdrawArgs(id=dec.id, expected_revision=reopen.decision.revision),
            handle,
        )
    )
    assert withdraw.status == "ok"
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (2, 0, 2)

    # Moving Operator's ticket to done decrements to 1; deleting t-ready decrements to 0.
    _run(action_item_update_impl(ActionItemUpdateArgs(id="t-operator", patch={"status": "done"}), handle))
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (1, 0, 1)
    _run(action_item_delete_impl(ActionItemDeleteArgs(id="t-ready"), handle))
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (0, 0, 0)


def test_project_archive_restore_unscoped_custom_columns_and_install_window(env: dict[str, Any]) -> None:
    handle = env["handle"]
    pushed = env["pushed"]

    p1 = _run(create_project_impl(CreateProjectArgs(name="Beta"), handle))
    projects_needs_badge_count_sync(env["bus"])
    pushed.clear()

    # Unscoped ticket assigned to Operator counts even without a project.
    _run(
        action_item_create_impl(
            ActionItemCreateArgs(item=_make_ticket("t-unscoped", project_id="", assignee_id="operator")),
            handle,
        )
    )
    # Project ticket + open decision in p1.
    _run(
        action_item_create_impl(
            ActionItemCreateArgs(item=_make_ticket("t-p1", project_id=p1.id, assignee_id="operator")),
            handle,
        )
    )
    _run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(project_id=p1.id, title="Keep Beta?"),
            handle,
        )
    )
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (3, 1, 2)

    # Archiving p1 drops its decision + ticket, leaving only the unscoped ticket (1).
    _run(update_project_impl(UpdateProjectArgs(project_id=p1.id, status="archived"), handle))
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (1, 0, 1)

    # Restoring p1 brings them back (3).
    _run(update_project_impl(UpdateProjectArgs(project_id=p1.id, status="active"), handle))
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (3, 1, 2)

    # Custom done column suppresses a ticket moved into it.
    col = _run(
        action_column_create_impl(
            ActionColumnCreateArgs(project_scope=p1.id, name="Shipped", kind="done"),
            handle,
        )
    )
    shipped_id = next(c.id for c in col.columns if c.name == "Shipped")
    _run(action_item_update_impl(ActionItemUpdateArgs(id="t-p1", patch={"status": shipped_id}), handle))
    assert (pushed[-1]["count"], pushed[-1]["decisions"], pushed[-1]["tickets"]) == (2, 1, 1)

    # Install window ticket: unapproved counts, approved suppresses, active deferral suppresses.
    now_ms = 1_750_000_000_000
    _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=_make_ticket(
                    "t-install",
                    project_id=p1.id,
                    assignee_id="operator",
                    description="Now: Ready for install tonight.",
                    scheduled_start="2026-12-21T02:00",
                    scheduled_end="2026-12-21T02:30",
                    metadata={
                        "installWindowDecision": "approved",
                        "installWindowRequest": "Ready for install tonight.",
                        "installWindowStart": "2026-12-21T02:00",
                        "installWindowEnd": "2026-12-21T02:30",
                    },
                )
            ),
            handle,
        )
    )
    snap = projects_needs_badge_count_sync(env["bus"], now_ms=now_ms)
    assert (snap.count, snap.decisions, snap.tickets) == (2, 1, 1)

    _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id="t-install",
                patch={
                    "metadata": {
                        "installWindowDecision": "deferred",
                        "installWindowRequest": "Ready for install tonight.",
                        "installWindowStart": "2026-12-21T02:00",
                        "installWindowEnd": "2026-12-21T02:30",
                        "installWindowDeferredUntil": now_ms + 60_000,
                    }
                },
            ),
            handle,
        )
    )
    snap_deferred = projects_needs_badge_count_sync(env["bus"], now_ms=now_ms)
    assert (snap_deferred.count, snap_deferred.decisions, snap_deferred.tickets) == (2, 1, 1)
    snap_expired = projects_needs_badge_count_sync(env["bus"], now_ms=now_ms + 120_000)
    assert (snap_expired.count, snap_expired.decisions, snap_expired.tickets) == (3, 1, 2)


def test_jira_board_changed_events_do_not_recompute_badge(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    import lens.domains.projects.needs_badge as nb_mod

    bus = env["bus"]
    projects_needs_badge_count_sync(bus)
    recompute_calls = 0
    real_compute = nb_mod.compute_projects_needs_badge_sync

    def _counting_compute(*args: Any, **kwargs: Any) -> tuple[int, int, int]:
        nonlocal recompute_calls
        recompute_calls += 1
        return real_compute(*args, **kwargs)

    monkeypatch.setattr(nb_mod, "compute_projects_needs_badge_sync", _counting_compute)

    bus.publish(
        board_lane.PUBLISHER,
        board_lane.LANE,
        board_lane.BOARD_CHANGED,
        {"jira": True, "connectionId": "133b"},
        key="jira:133b",
    )
    bus.publish(
        board_lane.PUBLISHER,
        board_lane.LANE,
        board_lane.BOARD_CHANGED,
        {"kind": "jira", "pulled": 0},
        key="conn:133b",
    )
    assert recompute_calls == 0

    # A genuine item change still recomputes once.
    bus.publish(
        board_lane.PUBLISHER,
        board_lane.LANE,
        board_lane.BOARD_CHANGED,
        {"kind": "item", "id": "t-1"},
        key="item:t-1",
    )
    assert recompute_calls == 1

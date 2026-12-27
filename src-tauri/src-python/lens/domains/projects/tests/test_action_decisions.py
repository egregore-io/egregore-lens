"""Action Board decisions (contract C43): storage, verbs and refusals.

A decision is its own product record with a ``D-<n>`` alias, a frozen
question (title, context, options, recommendation), a state (open, decided,
withdrawn) and an append-only answer history. Creation is insert-only with
host-assigned id, alias and actor; answer, reopen and withdraw check the
expected revision, the legal state and the option against the STORED row in
one writer transaction and emit after commit. Tests run against a tmp_path
SQLite store; no live runtime, nothing is sent.
"""
from __future__ import annotations

import asyncio
import inspect
import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

import pydantic
import pytest

from lens.domains.projects.tests import board_lane_support as lane_support
from lens.runtime.command import _REGISTRY

DECISION_WIRES = {
    "projects.action_decision_get",
    "projects.action_decisions_list",
    "projects.action_decision_create",
    "projects.action_decision_answer",
    "projects.action_decision_reopen",
    "projects.action_decision_withdraw",
    "projects.action_decision_events_list",
}
USER = {"type": "user", "id": "user", "label": "User"}


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def events(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any], tuple[Any, ...]]]:
    """Wire the store to tmp_path and record the board's lane events.

    B3: decision writes go on ``lens.action-board/items`` (the old
    ``action_items_changed`` notice is gone). Each record is (key, payload,
    and, from a separate connection at delivery, the committed ``(decision
    count, event count, revision of the named decision)``), so
    delivery-after-commit is observable.
    """
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    for module in ("crud", "action_items", "action_tracks"):
        monkeypatch.setattr(f"lens.domains.projects.{module}.emit_change", lambda *a, **k: None, raising=False)
    recorded: list[tuple[str, dict[str, Any], tuple[Any, ...]]] = []

    def record(event: Any) -> None:
        payload = event.payload
        conn = sqlite3.connect(db_path)
        try:
            decisions = conn.execute("SELECT COUNT(*) FROM action_decisions").fetchone()[0]
            history = conn.execute("SELECT COUNT(*) FROM action_decision_events").fetchone()[0]
            row = conn.execute(
                "SELECT revision FROM action_decisions WHERE id = ?", (payload.get("decisionId"),)
            ).fetchone()
        finally:
            conn.close()
        recorded.append((event.key, payload, (decisions, history, None if row is None else row[0])))

    lane_support.attach(db_path)
    lane_support.subscribe(record)
    yield recorded
    lane_support.detach()


def _db(tmp_path: Path) -> sqlite3.Connection:
    return sqlite3.connect(tmp_path / "ui-cache.sqlite3")


def _rows(tmp_path: Path, table: str) -> list[tuple[Any, ...]]:
    conn = _db(tmp_path)
    try:
        return conn.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()
    finally:
        conn.close()


def _store(tmp_path: Path) -> dict[str, list[tuple[Any, ...]]]:
    return {table: _rows(tmp_path, table) for table in ("action_decisions", "action_decision_events", "ref_counters")}


def _project(name: str = "Project") -> Any:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))


def _track(project_id: str, name: str = "Track") -> Any:
    from lens.domains.projects.action_tracks import action_track_create_impl
    from lens.schemas import ActionTrackCreateArgs

    return _run(action_track_create_impl(ActionTrackCreateArgs(project_id=project_id, name=name), _FakeHandle()))


def _archive(track_id: str) -> Any:
    from lens.domains.projects.action_tracks import action_track_update_impl
    from lens.schemas import ActionTrackUpdateArgs

    return _run(action_track_update_impl(ActionTrackUpdateArgs(id=track_id, state="archived"), _FakeHandle()))


def _options(*labels: str) -> list[dict[str, str]]:
    return [{"label": label} for label in labels]


def _create(**fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decision_create_impl
    from lens.schemas import ActionDecisionCreateArgs

    fields.setdefault("title", "Pick one")
    return _run(action_decision_create_impl(ActionDecisionCreateArgs(**fields), _FakeHandle()))


def _answer(decision_id: str, expected_revision: Any, via: str, **fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decision_answer_impl
    from lens.schemas import ActionDecisionAnswerArgs

    body = ActionDecisionAnswerArgs(id=decision_id, expected_revision=expected_revision, via=via, **fields)
    return _run(action_decision_answer_impl(body, _FakeHandle()))


def _reopen(decision_id: str, expected_revision: Any, **fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decision_reopen_impl
    from lens.schemas import ActionDecisionReopenArgs

    body = ActionDecisionReopenArgs(id=decision_id, expected_revision=expected_revision, **fields)
    return _run(action_decision_reopen_impl(body, _FakeHandle()))


def _withdraw(decision_id: str, expected_revision: Any, **fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decision_withdraw_impl
    from lens.schemas import ActionDecisionWithdrawArgs

    body = ActionDecisionWithdrawArgs(id=decision_id, expected_revision=expected_revision, **fields)
    return _run(action_decision_withdraw_impl(body, _FakeHandle()))


def _list(**fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decisions_list_impl
    from lens.schemas import ActionDecisionsListArgs

    return _run(action_decisions_list_impl(ActionDecisionsListArgs(**fields), _FakeHandle()))


def _events(decision_id: str, **fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decision_events_list_impl
    from lens.schemas import ActionDecisionEventsListArgs

    body = ActionDecisionEventsListArgs(id=decision_id, **fields)
    return _run(action_decision_events_list_impl(body, _FakeHandle()))


def _dispatch(wire: str, args: dict[str, Any]) -> Any:
    from lens.domains.projects.service import ProjectsService
    from lens.runtime.command import dispatch

    ProjectsService()
    return _run(dispatch(wire, args, _FakeHandle()))


def _race(workers: int, target: Any) -> list[BaseException]:
    barrier = threading.Barrier(workers)
    errors: list[BaseException] = []

    def run(index: int) -> None:
        try:
            barrier.wait(timeout=10)
            target(index)
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(i,)) for i in range(workers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    return errors


# ---------------------------------------------------------------------------
# Registration: exact wire set, no edit, delete or import door
# ---------------------------------------------------------------------------

def test_service_registers_exactly_the_decision_verbs() -> None:
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    registered = {wire for wire in _REGISTRY if wire.startswith("projects.") and "decision" in wire}
    assert registered == DECISION_WIRES | {
        "projects.project_decision_backlinks",
        "projects.action_decision_metadata_update",
        "projects.action_decision_outcome_prepare",
        "projects.action_decision_outcome_receipt",
        "projects.action_decisions_get",
    }


def test_get_decision_by_id_returns_current_answer_without_writes(events: list) -> None:
    wire = "projects.action_decision_get"
    _create()
    target = _create()
    assert _dispatch(wire, {"id": target.id}) == target
    answered = _answer(target.id, 1, "change", text="Ship it").decision
    events.clear()
    assert _dispatch(wire, {"id": target.id}) == answered
    with pytest.raises(RuntimeError, match="action decision not found"):
        _dispatch(wire, {"id": "missing"})
    with pytest.raises(pydantic.ValidationError):
        _dispatch(wire, {"id": target.id, "project_id": "other"})
    with pytest.raises(pydantic.ValidationError):
        _dispatch(wire, {"id": 1})
    assert events == []


def test_no_function_of_the_module_takes_authority_fields() -> None:
    """No callable import or agent constructor: nothing accepts origin,
    origin_ref, asked_by, by or source, so only the local user can be stamped."""
    import lens.domains.projects.action_decisions as mod

    forbidden = {"origin", "origin_ref", "asked_by", "by", "source", "actor"}
    for name, fn in inspect.getmembers(mod, inspect.isfunction):
        if fn.__module__ != mod.__name__:
            continue
        assert not forbidden & set(inspect.signature(fn).parameters), name


# ---------------------------------------------------------------------------
# Create: insert-only, host-stamped
# ---------------------------------------------------------------------------

def test_create_assigns_id_alias_keys_actor_and_origin(tmp_path, events):
    project = _project()
    first = _create(
        project_id=project.id,
        title="  Ship the importer?  ",
        context="Two paths:\n\t- now\n\t- later",
        area="  roadmap ",
        options=[{"label": " Now ", "description": "costs a day"}, {"label": "Later"}, {"label": "Never"}],
        recommended_key="b",
        recommendation="Later is safer.\nWe learn more.",
    )

    assert len(first.id) == 32 and first.id != first.ref
    assert first.ref == "D-1"
    assert (first.project_id, first.track_id) == (project.id, None)
    assert (first.title, first.area) == ("Ship the importer?", "roadmap")
    assert first.context == "Two paths:\n\t- now\n\t- later"
    assert [o.model_dump() for o in first.options] == [
        {"key": "a", "label": "Now", "description": "costs a day"},
        {"key": "b", "label": "Later", "description": ""},
        {"key": "c", "label": "Never", "description": ""},
    ]
    assert (first.recommended_key, first.recommendation) == ("b", "Later is safer.\nWe learn more.")
    assert (first.state, first.revision, first.origin) == ("open", 1, "local_user")
    assert first.asked_by.model_dump() == USER
    assert first.answer is None and first.decided_at is None
    assert first.created_at == first.updated_at > 0

    second = _create(title="Loose")
    assert second.ref == "D-2" and second.project_id is None and second.options == []
    assert second.recommended_key is None and second.recommendation == ""
    conn = _db(tmp_path)
    try:
        assert conn.execute(
            "SELECT origin, origin_ref, asked_by_json FROM action_decisions ORDER BY ref_number"
        ).fetchall() == [("local_user", None, json.dumps(USER, sort_keys=True, separators=(",", ":")))] * 2
        assert conn.execute("SELECT value FROM ref_counters WHERE name = 'decision'").fetchone() == (2,)
    finally:
        conn.close()


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        ({"title": ""}, "decision title cannot be empty"),
        ({"title": "   "}, "decision title cannot be empty"),
        ({"title": "x" * 201}, "decision title exceeds 200 characters"),
        ({"title": "two\nlines"}, "decision title contains control characters"),
        ({"context": "c" * 8001}, "decision context exceeds 8000 characters"),
        ({"context": "bad\x00byte"}, "decision context contains control characters"),
        ({"area": "a" * 61}, "decision area exceeds 60 characters"),
        ({"area": "a\tb"}, "decision area contains control characters"),
        ({"options": _options(*"abcdefghi")}, "decision options exceed 8"),
        ({"options": _options(" ")}, "decision option label cannot be empty"),
        ({"options": _options("l" * 301)}, "decision option label exceeds 300 characters"),
        ({"options": _options("two\nlines")}, "decision option label contains control characters"),
        ({"options": [{"label": "x", "description": "d" * 2001}]}, "decision option description exceeds 2000 characters"),
        ({"options": _options("Same", " Same ")}, "decision option labels must be unique"),
        ({"recommendation": "r" * 2001}, "decision recommendation exceeds 2000 characters"),
        ({"options": _options("A", "B"), "recommended_key": "c"}, "recommended_key must be one of the option keys"),
        ({"recommended_key": "a"}, "recommended_key must be one of the option keys"),
        ({"project_id": "../x"}, "invalid project id"),
        ({"track_id": "track-1"}, "a decision needs a project to have a track"),
    ],
)
def test_create_refuses_out_of_bounds_input_without_writing(tmp_path, events, fields, message):
    _create(title="baseline")
    before = _store(tmp_path)
    emitted = len(events)
    with pytest.raises(RuntimeError, match=f"^{message}$"):
        _create(**{"title": "ok", **fields})
    assert _store(tmp_path) == before
    assert len(events) == emitted


def test_create_accepts_boundary_text(tmp_path, events):
    decision = _create(
        title="t" * 200,
        context="c" * 8000,
        area="a" * 60,
        options=[{"label": f"{i}" + "l" * 299, "description": "d" * 2000} for i in range(8)],
        recommended_key="h",
        recommendation="r" * 2000,
    )
    assert [option.key for option in decision.options] == list("abcdefgh")
    assert decision.recommended_key == "h"


def test_option_keys_are_server_assigned(tmp_path, events):
    with pytest.raises(pydantic.ValidationError):
        _create(options=[{"key": "z", "label": "Mine"}])
    with pytest.raises(pydantic.ValidationError):
        _dispatch("projects.action_decision_create", {"title": "t", "options": [{"key": "a", "label": "x"}]})
    decision = _create(options=_options("first", "second"))
    assert [(o.key, o.label) for o in decision.options] == [("a", "first"), ("b", "second")]


def test_create_checks_project_and_track_membership(tmp_path, events):
    project, other = _project("A"), _project("B")
    track, foreign = _track(project.id), _track(other.id)
    before = _store(tmp_path)

    with pytest.raises(RuntimeError, match="^project not found: nope$"):
        _create(project_id="nope")
    with pytest.raises(RuntimeError, match="^action track not found: missing$"):
        _create(project_id=project.id, track_id="missing")
    with pytest.raises(RuntimeError, match=f"^action track {foreign.id} belongs to another project$"):
        _create(project_id=project.id, track_id=foreign.id)
    assert _store(tmp_path) == before

    in_track = _create(project_id=project.id, track_id=track.id)
    assert (in_track.project_id, in_track.track_id) == (project.id, track.id)
    # Archived tracks stay eligible, as for tasks (C37).
    _archive(track.id)
    assert _create(project_id=project.id, track_id=track.id).track_id == track.id


@pytest.mark.parametrize(
    "field",
    ["id", "ref", "state", "revision", "origin", "origin_ref", "asked_by", "answer",
     "current_answer_id", "created_at", "updated_at", "decided_at"],
)
def test_the_caller_cannot_set_host_fields(tmp_path, events, field):
    _create(title="baseline")
    before = _store(tmp_path)
    emitted = len(events)
    values = {"id": "mine", "ref": "D-99", "state": "decided", "revision": 7, "origin": "agent_door",
              "origin_ref": "nexus-board:Q-08", "asked_by": {"type": "agent", "id": "triager", "label": "triager"},
              "answer": {"option_key": "a"}, "current_answer_id": "e", "created_at": 1,
              "updated_at": 1, "decided_at": 1}
    with pytest.raises(pydantic.ValidationError):
        _create(title="t", **{field: values[field]})
    with pytest.raises(pydantic.ValidationError):
        _dispatch("projects.action_decision_create", {"title": "t", field: values[field]})
    assert _store(tmp_path) == before
    assert len(events) == emitted


def test_create_is_insert_only(tmp_path, events, monkeypatch):
    import lens.domains.projects.action_decisions as mod

    a = _create(title="Same question")
    b = _create(title="Same question")
    assert a.id != b.id and (a.ref, b.ref) == ("D-1", "D-2")

    before = _store(tmp_path)
    emitted = len(events)
    monkeypatch.setattr(mod, "_new_id", lambda: a.id)
    with pytest.raises(sqlite3.IntegrityError):
        _create(title="Overwrite?", options=_options("x"))
    # The same id twice is refused: the first row keeps every byte, no counter
    # or event is spent on the refused insert.
    assert _store(tmp_path) == before
    assert len(events) == emitted


def test_d_numbers_use_their_own_counter_and_are_never_reused(tmp_path, events):
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    project = _project()
    assert _create(title="one").ref == "D-1"
    now = int(time.time() * 1000)
    task = _run(action_item_create_impl(
        ActionItemCreateArgs(item=ActionItem(id="", title="T", createdAt=now, updatedAt=now)), _FakeHandle()
    ))
    assert (task.ref, _track(project.id).ref) == ("T-1", "TR-1")
    second = _create(title="two")
    assert second.ref == "D-2"
    with pytest.raises(RuntimeError):
        _create(title="")
    conn = _db(tmp_path)
    try:
        # There is no delete route; even if a row vanished, the counter only
        # grows (never COUNT/MAX), so its number is not handed out again.
        conn.execute("DELETE FROM action_decisions WHERE id = ?", (second.id,))
        conn.commit()
    finally:
        conn.close()
    assert _create(title="three").ref == "D-3"


# ---------------------------------------------------------------------------
# Answer
# ---------------------------------------------------------------------------

def test_approve_selects_the_stored_recommendation(tmp_path, events):
    decision = _create(options=_options("Now", "Later"), recommended_key="b")
    result = _answer(decision.id, 1, "approve", note="  fine by me ")

    assert result.status == "ok"
    answered = result.decision
    assert (answered.state, answered.revision) == ("decided", 2)
    assert answered.decided_at is not None and answered.decided_at >= answered.created_at
    answer = answered.answer
    assert (answer.action, answer.option_key, answer.option_label, answer.text) == ("approve", "b", "Later", None)
    assert answer.note == "  fine by me "  # notes are stored verbatim
    assert (answer.number, answer.decision_revision, answer.source) == (1, 2, "local_user")
    assert answer.by.model_dump() == USER
    assert answer.decision_id == decision.id
    # Frozen question: nothing but the lifecycle columns changed.
    for field in ("title", "context", "area", "options", "recommended_key", "recommendation", "asked_by", "created_at"):
        assert getattr(answered, field) == getattr(decision, field), field


@pytest.mark.parametrize("extra", [{"option_key": "a"}, {"option_key": "b"}, {"text": "my own"}])
def test_approve_refuses_a_caller_option_or_text(tmp_path, events, extra):
    decision = _create(options=_options("Now", "Later"), recommended_key="b")
    before = _store(tmp_path)
    emitted = len(events)
    with pytest.raises(RuntimeError, match="^approve takes no option_key or text; it selects the stored recommendation$"):
        _answer(decision.id, 1, "approve", **extra)
    assert _store(tmp_path) == before and len(events) == emitted


def test_approve_without_a_recommendation_is_refused(tmp_path, events):
    no_key = _create(options=_options("Now", "Later"), recommendation="Prose only; no key.")
    no_options = _create()
    before = _store(tmp_path)
    emitted = len(events)
    with pytest.raises(RuntimeError, match="^D-1 has no recommended option to approve$"):
        _answer(no_key.id, 1, "approve")
    with pytest.raises(RuntimeError, match="^D-2 has no recommended option to approve$"):
        _answer(no_options.id, 1, "approve")
    assert _store(tmp_path) == before and len(events) == emitted


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        ({}, "change takes exactly one of option_key or text"),
        ({"option_key": "a", "text": "and words"}, "change takes exactly one of option_key or text"),
        ({"option_key": "z"}, "D-1 has no option z"),
        ({"option_key": "ab\n"}, "invalid option_key"),
        ({"text": "   \n"}, "answer text cannot be empty"),
        ({"text": "t" * 4001}, "answer text exceeds 4000 characters"),
        ({"text": "bad\x07bell"}, "answer text contains control characters"),
        ({"text": "ok", "note": "n" * 4001}, "decision note exceeds 4000 characters"),
        ({"text": "ok", "note": "bad\x1b"}, "decision note contains control characters"),
    ],
)
def test_change_input_is_refused_without_writing(tmp_path, events, fields, message):
    decision = _create(options=_options("Now", "Later"))
    before = _store(tmp_path)
    emitted = len(events)
    with pytest.raises(RuntimeError, match=f"^{message}$"):
        _answer(decision.id, 1, "change", **fields)
    assert _store(tmp_path) == before and len(events) == emitted


def test_change_with_an_option_or_text(tmp_path, events):
    picked = _create(options=_options("Now", "Later"), recommended_key="b")
    result = _answer(picked.id, 1, "change", option_key="a", note="faster")
    answer = result.decision.answer
    assert (answer.action, answer.option_key, answer.option_label, answer.text, answer.note) == (
        "change", "a", "Now", None, "faster",
    )

    written = _create(options=_options("Now"))
    result = _answer(written.id, 1, "change", text="Neither:\n\tdo the spike first")
    answer = result.decision.answer
    assert (answer.action, answer.option_key, answer.option_label, answer.text) == (
        "change", None, None, "Neither:\n\tdo the spike first",
    )
    # A decision without options takes a written answer.
    bare = _create()
    assert _answer(bare.id, 1, "change", text="yes").decision.state == "decided"


def test_via_must_be_approve_or_change(tmp_path, events):
    decision = _create(options=_options("A"), recommended_key="a")
    for via in ("choose", "", "APPROVE", "reopen"):
        with pytest.raises(RuntimeError, match="^via must be approve or change$"):
            _answer(decision.id, 1, via)


@pytest.mark.parametrize("value", [0, -1, 2**53])
def test_expected_revision_is_bounded(tmp_path, events, value):
    decision = _create(options=_options("A"), recommended_key="a")
    for call in (
        lambda: _answer(decision.id, value, "approve"),
        lambda: _reopen(decision.id, value),
        lambda: _withdraw(decision.id, value),
    ):
        with pytest.raises(RuntimeError, match="^invalid expected_revision$"):
            call()


@pytest.mark.parametrize("value", ["1", True, 1.0, None])
def test_expected_revision_must_be_an_integer(tmp_path, events, value):
    decision = _create(options=_options("A"), recommended_key="a")
    with pytest.raises(pydantic.ValidationError):
        _answer(decision.id, value, "approve")
    with pytest.raises(pydantic.ValidationError):
        _dispatch("projects.action_decision_reopen", {"id": decision.id, "expected_revision": value})


@pytest.mark.parametrize("field", ["by", "source", "option_label", "state", "revision", "decided_at"])
def test_the_caller_cannot_set_answer_evidence(tmp_path, events, field):
    decision = _create(options=_options("A"), recommended_key="a")
    with pytest.raises(pydantic.ValidationError):
        _dispatch(
            "projects.action_decision_answer",
            {"id": decision.id, "expected_revision": 1, "via": "approve", field: "x"},
        )
    with pytest.raises(pydantic.ValidationError):
        _dispatch("projects.action_decision_withdraw", {"id": decision.id, "expected_revision": 1, field: "x"})
    assert _list().decisions[0].revision == 1


# ---------------------------------------------------------------------------
# Transitions
# ---------------------------------------------------------------------------

def test_every_legal_transition(tmp_path, events):
    decision = _create(options=_options("A", "B"), recommended_key="a")

    decided = _answer(decision.id, 1, "approve").decision
    assert (decided.state, decided.revision, decided.answer.action) == ("decided", 2, "approve")

    reopened = _reopen(decision.id, 2, note="new facts").decision
    assert (reopened.state, reopened.revision, reopened.answer, reopened.decided_at) == ("open", 3, None, None)

    withdrawn = _withdraw(decision.id, 3, note="moot").decision
    assert (withdrawn.state, withdrawn.revision, withdrawn.answer, withdrawn.decided_at) == ("withdrawn", 4, None, None)

    reopened_again = _reopen(decision.id, 4).decision
    assert (reopened_again.state, reopened_again.revision) == ("open", 5)

    changed = _answer(decision.id, 5, "change", text="B, but later").decision
    assert (changed.state, changed.revision, changed.answer.text) == ("decided", 6, "B, but later")

    history = _events(decision.id)
    assert [(e.number, e.action, e.decision_revision, e.note) for e in history.events] == [
        (1, "approve", 2, ""),
        (2, "reopen", 3, "new facts"),
        (3, "withdraw", 4, "moot"),
        (4, "reopen", 5, ""),
        (5, "change", 6, ""),
    ]
    assert changed.answer.id == history.events[-1].id
    assert history.total == 5 and history.has_more is False and history.next_cursor is None


def _to_state(decision_id: str, state: str) -> int:
    """Drive a fresh decision (revision 1, open) to ``state``; returns its revision."""
    if state == "open":
        return 1
    if state == "decided":
        return _answer(decision_id, 1, "approve").decision.revision
    return _withdraw(decision_id, 1).decision.revision


@pytest.mark.parametrize(
    ("state", "action", "message"),
    [
        ("open", "reopen", "D-1 is already open"),
        ("decided", "approve", "D-1 is decided; reopen it before answering again"),
        ("decided", "change", "D-1 is decided; reopen it before answering again"),
        ("decided", "withdraw", "D-1 is decided; reopen it before withdrawing"),
        ("withdrawn", "approve", "D-1 is withdrawn; reopen it before answering"),
        ("withdrawn", "change", "D-1 is withdrawn; reopen it before answering"),
        ("withdrawn", "withdraw", "D-1 is already withdrawn"),
    ],
)
def test_every_illegal_transition_is_refused_without_writing(tmp_path, events, state, action, message):
    decision = _create(options=_options("A", "B"), recommended_key="a")
    revision = _to_state(decision.id, state)
    before = _store(tmp_path)
    emitted = len(events)
    calls = {
        "reopen": lambda: _reopen(decision.id, revision),
        "approve": lambda: _answer(decision.id, revision, "approve"),
        "change": lambda: _answer(decision.id, revision, "change", option_key="b"),
        "withdraw": lambda: _withdraw(decision.id, revision),
    }
    with pytest.raises(RuntimeError, match=f"^{message}$"):
        calls[action]()
    assert _store(tmp_path) == before
    assert len(events) == emitted


def test_a_missing_record_has_its_own_refusal(tmp_path, events):
    _create()
    before = _store(tmp_path)
    for call in (
        lambda: _answer("nope", 1, "change", text="x"),
        lambda: _reopen("nope", 1),
        lambda: _withdraw("nope", 1),
        lambda: _events("nope"),
    ):
        with pytest.raises(RuntimeError, match="^action decision not found: nope$"):
            call()
    for call in (lambda: _reopen("  ", 1), lambda: _events("")):
        with pytest.raises(RuntimeError, match="^decision id cannot be empty$"):
            call()
    assert _store(tmp_path) == before
    assert len(events) == 1


def test_a_stale_revision_returns_the_current_row_without_writing(tmp_path, events):
    decision = _create(options=_options("A", "B"), recommended_key="a")
    current = _answer(decision.id, 1, "change", option_key="b").decision
    before = _store(tmp_path)
    emitted = len(events)

    for result in (
        _answer(decision.id, 1, "approve"),
        _answer(decision.id, 1, "change", text="mine"),
        _reopen(decision.id, 1),
        # The revision is compared before the state: a stale withdraw of a
        # decided decision is a conflict, not a transition refusal.
        _withdraw(decision.id, 1),
        _answer(decision.id, 3, "approve"),
    ):
        assert result.status == "conflict"
        assert result.decision == current
    assert _store(tmp_path) == before
    assert len(events) == emitted


def test_reopen_clears_the_answer_and_keeps_the_history(tmp_path, events):
    decision = _create(options=_options("A", "B"), recommended_key="a")
    first = _answer(decision.id, 1, "approve").decision.answer
    reopened = _reopen(decision.id, 2).decision
    assert reopened.answer is None and reopened.decided_at is None
    second = _answer(decision.id, 3, "change", option_key="b").decision
    assert second.answer.option_key == "b" and second.answer.id != first.id
    history = _events(decision.id).events
    assert [e.id for e in history] == [first.id, history[1].id, second.answer.id]
    assert history[0] == first  # the earlier answer is kept byte for byte


def test_history_cannot_be_updated_or_deleted(tmp_path, events):
    decision = _create(options=_options("A"), recommended_key="a")
    _answer(decision.id, 1, "approve")
    _reopen(decision.id, 2)
    before = _rows(tmp_path, "action_decision_events")
    conn = _db(tmp_path)
    try:
        for statement in (
            "UPDATE action_decision_events SET note = 'rewritten'",
            "UPDATE action_decision_events SET option_key = 'z', option_label = 'Z' WHERE number = 1",
            "DELETE FROM action_decision_events WHERE number = 1",
            "DELETE FROM action_decision_events",
        ):
            with pytest.raises(sqlite3.IntegrityError, match="action decision history is append-only"):
                conn.execute(statement)
        conn.rollback()
    finally:
        conn.close()
    assert _rows(tmp_path, "action_decision_events") == before


def test_question_options_and_recommendation_are_frozen(tmp_path, events):
    decision = _create(
        title="Q", context="ctx", area="ar", options=_options("A", "B"), recommended_key="a", recommendation="why"
    )
    conn = _db(tmp_path)
    frozen_sql = (
        "SELECT id, ref_number, project_id, track_id, title, context, area, options_json, recommended_key,"
        " recommendation, origin, origin_ref, asked_by_json, created_at FROM action_decisions"
    )
    try:
        frozen = conn.execute(frozen_sql).fetchall()
    finally:
        conn.close()
    _answer(decision.id, 1, "approve")
    _reopen(decision.id, 2)
    _withdraw(decision.id, 3)
    _reopen(decision.id, 4)
    _answer(decision.id, 5, "change", text="t")
    conn = _db(tmp_path)
    try:
        assert conn.execute(frozen_sql).fetchall() == frozen
    finally:
        conn.close()


def test_answering_sends_nothing_and_creates_no_comment(tmp_path, events, monkeypatch):
    emitted_elsewhere: list[Any] = []
    monkeypatch.setattr("lens.domains.comments.threads.emit_change", lambda *a, **k: emitted_elsewhere.append(a))
    project = _project()
    decision = _create(project_id=project.id, options=_options("A"), recommended_key="a")
    _answer(decision.id, 1, "approve", note="go")
    _reopen(decision.id, 2)
    _withdraw(decision.id, 3)
    conn = _db(tmp_path)
    try:
        for table in ("comment_threads", "comment_entries", "comment_entry_recipients"):
            assert conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (0,), table
    finally:
        conn.close()
    assert emitted_elsewhere == []
    assert {key for key, _payload, _seen in events} == {f"decision:{decision.id}"}


# ---------------------------------------------------------------------------
# Events: after commit, never on a refusal or conflict
# ---------------------------------------------------------------------------

def test_writes_go_on_the_board_lane_after_commit(tmp_path, events):
    project = _project()
    decision = _create(project_id=project.id, options=_options("A"), recommended_key="a")
    key, payload, counts = events[-1]
    assert key == f"decision:{decision.id}" and counts == (1, 0, 1)
    assert {k: payload[k] for k in ("kind", "change", "decisionId", "ref", "projectId", "revision")} == {
        "kind": "decision", "change": "created", "decisionId": decision.id, "ref": decision.ref,
        "projectId": project.id, "revision": 1,
    }
    assert payload["decision"]["id"] == decision.id and payload["decision"]["revision"] == 1
    _answer(decision.id, 1, "approve")
    key, payload, counts = events[-1]
    assert key == f"decision:{decision.id}" and counts == (1, 1, 2)
    assert {k: payload[k] for k in ("kind", "change", "decisionId", "ref", "projectId", "revision")} == {
        "kind": "decision", "change": "answered", "decisionId": decision.id, "ref": decision.ref,
        "projectId": project.id, "revision": 2,
    }
    assert payload["decision"]["state"] == "decided" and payload["decision"]["revision"] == 2
    _reopen(decision.id, 2)
    assert events[-1][1]["change"] == "reopened" and events[-1][2] == (1, 2, 3)
    _withdraw(decision.id, 3)
    assert events[-1][1]["change"] == "withdrawn" and events[-1][2] == (1, 3, 4)
    loose = _create(title="loose")
    assert {k: events[-1][1][k] for k in ("kind", "change", "decisionId", "ref", "projectId", "revision")} == {
        "kind": "decision", "change": "created", "decisionId": loose.id, "ref": loose.ref,
        "projectId": None, "revision": 1,
    }
    assert events[-1][1]["decision"]["id"] == loose.id

    emitted = len(events)
    with pytest.raises(RuntimeError):
        _withdraw(decision.id, 4)
    assert _reopen(decision.id, 1).status == "conflict"
    with pytest.raises(RuntimeError):
        _create(title="")
    with pytest.raises(RuntimeError):
        _answer("nope", 1, "approve")
    assert len(events) == emitted


# ---------------------------------------------------------------------------
# Reads: bounded, paginated, stable, true totals
# ---------------------------------------------------------------------------

def test_list_orders_by_alias_and_filters(tmp_path, events):
    a, b = _project("A"), _project("B")
    d1 = _create(project_id=a.id, options=_options("x"), recommended_key="a")
    d2 = _create(project_id=b.id)
    d3 = _create(project_id=a.id)
    d4 = _create()
    _answer(d1.id, 1, "approve")
    _withdraw(d3.id, 1)

    assert [d.ref for d in _list().decisions] == ["D-1", "D-2", "D-3", "D-4"]
    assert [d.ref for d in _list(project_id=a.id).decisions] == ["D-1", "D-3"]
    assert [d.ref for d in _list(state="open").decisions] == ["D-2", "D-4"]
    assert [d.ref for d in _list(project_id=a.id, state="decided").decisions] == ["D-1"]
    assert _list(project_id=a.id, state="decided").decisions[0].answer.option_key == "a"
    assert _list(project_id="unknown-project").decisions == []
    assert d4.project_id is None and d2.id


def test_list_counts_are_true_totals_not_page_sizes(tmp_path, events):
    a, b = _project("A"), _project("B")
    made = [_create(project_id=a.id) for _ in range(7)] + [_create(project_id=b.id) for _ in range(2)]
    for decision in made[:2]:
        _answer(decision.id, 1, "change", text="x")
    for decision in made[2:4]:
        _withdraw(decision.id, 1)

    page = _list(project_id=a.id, limit=1)
    assert len(page.decisions) == 1 and page.has_more is True
    assert page.counts.model_dump() == {"open": 3, "decided": 2, "withdrawn": 2}
    # The state filter narrows the rows, never the counts of the scope.
    filtered = _list(project_id=a.id, state="open", limit=2)
    assert [d.state for d in filtered.decisions] == ["open", "open"]
    assert filtered.counts.model_dump() == {"open": 3, "decided": 2, "withdrawn": 2}
    assert _list().counts.model_dump() == {"open": 5, "decided": 2, "withdrawn": 2}


def _page_through(cursor: str | None = None, **fields: Any) -> list[str]:
    seen: list[str] = []
    while True:
        page = _list(**fields, **({"cursor": cursor} if cursor else {}))
        seen.extend(d.ref for d in page.decisions)
        if not page.has_more:
            assert page.next_cursor is None
            return seen
        assert page.next_cursor
        cursor = page.next_cursor


def test_pagination_is_stable_when_decisions_are_added_between_pages(tmp_path, events):
    for i in range(5):
        _create(title=f"d{i}")
    first = _list(limit=2)
    assert [d.ref for d in first.decisions] == ["D-1", "D-2"]
    assert (first.has_more, first.counts.open) == (True, 5)
    for i in range(3):
        _create(title=f"late{i}")
    second = _list(limit=2, cursor=first.next_cursor)
    assert [d.ref for d in second.decisions] == ["D-3", "D-4"]
    assert second.counts.open == 8
    assert _page_through(limit=2, cursor=second.next_cursor) == ["D-5", "D-6", "D-7", "D-8"]


def test_pagination_is_stable_under_concurrent_inserts(tmp_path, events):
    for i in range(10):
        _create(title=f"d{i}")
    done = threading.Event()
    errors: list[BaseException] = []

    def writer() -> None:
        try:
            for i in range(15):
                _create(title=f"w{i}")
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)
        finally:
            done.set()

    thread = threading.Thread(target=writer)
    thread.start()
    seen = _page_through(limit=3)
    thread.join(timeout=60)
    assert errors == []
    numbers = [int(ref[2:]) for ref in seen]
    assert numbers == sorted(set(numbers)), "no duplicate and no reordering"
    assert numbers[:10] == list(range(1, 11)), "nothing that existed before the read is skipped"
    assert numbers == list(range(1, numbers[-1] + 1)), "no gap before the last row seen"
    assert _page_through(limit=4) == [f"D-{n}" for n in range(1, 26)]


def test_a_state_change_between_pages_never_duplicates_or_skips_others(tmp_path, events):
    made = [_create(title=f"d{i}") for i in range(6)]
    first = _list(state="open", limit=2)
    _answer(made[2].id, 1, "change", text="x")
    rest = _page_through(state="open", limit=2, cursor=first.next_cursor)
    assert [d.ref for d in first.decisions] + rest == ["D-1", "D-2", "D-4", "D-5", "D-6"]


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        ({"limit": 0}, "limit must be 1-100"),
        ({"limit": 101}, "limit must be 1-100"),
        ({"cursor": "abc"}, "invalid cursor"),
        ({"cursor": "0"}, "invalid cursor"),
        ({"cursor": "01"}, "invalid cursor"),
        ({"cursor": "-1"}, "invalid cursor"),
        ({"cursor": "9" * 17}, "invalid cursor"),
        ({"cursor": ""}, "invalid cursor"),
        ({"state": "closed"}, "invalid decision state: must be open, decided or withdrawn"),
        ({"project_id": "../x"}, "invalid project id"),
    ],
)
def test_list_input_is_bounded(tmp_path, events, fields, message):
    with pytest.raises(RuntimeError, match=f"^{message}$"):
        _list(**fields)


@pytest.mark.parametrize("value", ["5", True, 2.0])
def test_list_limit_must_be_an_integer(tmp_path, events, value):
    with pytest.raises(pydantic.ValidationError):
        _list(limit=value)


def test_list_defaults_to_fifty_rows(tmp_path, events):
    for i in range(51):
        _create(title=f"d{i}")
    page = _list()
    assert len(page.decisions) == 50 and page.has_more is True and page.next_cursor == "50"
    assert [d.ref for d in _list(cursor=page.next_cursor).decisions] == ["D-51"]


def _stored_bytes(decision: Any) -> int:
    from lens.domains.projects.action_decisions import decision_text_bytes

    return decision_text_bytes(decision)


def test_a_page_stops_at_its_byte_budget(tmp_path, events, monkeypatch):
    import lens.domains.projects.action_decisions as mod

    wide = "\U0001F600"  # four UTF-8 bytes
    made = [
        _create(
            title=wide * 200,
            context=wide * 8000,
            area=wide * 60,
            options=[{"label": f"{i}" + wide * 299, "description": wide * 2000} for i in range(8)],
            recommended_key="a",
            recommendation=wide * 2000,
        )
        for _ in range(10)
    ]
    sizes = [_stored_bytes(d) for d in made]
    assert all(100_000 < size <= mod.DECISION_TEXT_BYTES_MAX for size in sizes)
    page = _list(limit=100)
    assert 1 <= len(page.decisions) < 10 and page.has_more is True
    assert sum(_stored_bytes(d) for d in page.decisions) <= mod.PAGE_BYTES_MAX
    assert _page_through(limit=100) == [d.ref for d in made]

    # A single row larger than the budget is still served alone, never dropped.
    monkeypatch.setattr(mod, "PAGE_BYTES_MAX", 10)
    single = _list(limit=100)
    assert [d.ref for d in single.decisions] == ["D-1"] and single.has_more is True


def test_events_list_is_paginated_with_a_true_total(tmp_path, events):
    decision = _create(options=_options("A"), recommended_key="a")
    revision = 1
    for _ in range(5):
        revision = _answer(decision.id, revision, "approve").decision.revision
        revision = _reopen(decision.id, revision).decision.revision
    first = _events(decision.id, limit=3)
    assert [e.number for e in first.events] == [1, 2, 3]
    assert (first.total, first.has_more, first.next_cursor, first.decision_id) == (10, True, "3", decision.id)
    # Appends between pages land after the cursor; the total is re-counted.
    _answer(decision.id, revision, "change", text="last")
    second = _events(decision.id, limit=3, cursor=first.next_cursor)
    assert [e.number for e in second.events] == [4, 5, 6] and second.total == 11
    numbers = [e.number for e in first.events + second.events]
    cursor = second.next_cursor
    while cursor:
        page = _events(decision.id, limit=3, cursor=cursor)
        numbers.extend(e.number for e in page.events)
        cursor = page.next_cursor
    assert numbers == list(range(1, 12))
    assert _events(decision.id).events[-1].text == "last"


@pytest.mark.parametrize(
    ("fields", "message"),
    [
        ({"limit": 0}, "limit must be 1-100"),
        ({"limit": 101}, "limit must be 1-100"),
        ({"cursor": "x"}, "invalid cursor"),
        ({"cursor": "0"}, "invalid cursor"),
    ],
)
def test_events_list_input_is_bounded(tmp_path, events, fields, message):
    decision = _create()
    with pytest.raises(RuntimeError, match=f"^{message}$"):
        _events(decision.id, **fields)


def test_an_empty_history_reads_as_zero(tmp_path, events):
    decision = _create()
    page = _events(decision.id)
    assert (page.events, page.total, page.has_more, page.next_cursor) == ([], 0, False, None)


# ---------------------------------------------------------------------------
# Races between independent connections
# ---------------------------------------------------------------------------

def test_racing_answers_one_wins_the_others_conflict(tmp_path, events):
    decision = _create(options=_options("A", "B", "C", "D", "E", "F"))
    results: list[Any] = []
    lock = threading.Lock()

    def answer(index: int) -> None:
        result = _answer(decision.id, 1, "change", option_key="abcdef"[index])
        with lock:
            results.append(result)

    assert _race(6, answer) == []
    winners = [r for r in results if r.status == "ok"]
    losers = [r for r in results if r.status == "conflict"]
    assert len(winners) == 1 and len(losers) == 5
    for loser in losers:
        assert loser.decision == winners[0].decision
    assert len(_rows(tmp_path, "action_decision_events")) == 1
    assert [p["change"] for _n, p, _s in events].count("answered") == 1


def _held_first_writer(monkeypatch: pytest.MonkeyPatch) -> tuple[threading.Event, threading.Event]:
    """Hold the writer of thread "first" inside its transaction (write lock held)."""
    import lens.domains.projects.action_decisions as mod

    entered, release = threading.Event(), threading.Event()
    real = mod._read_row

    def held(conn: Any, decision_id: str) -> Any:
        row = real(conn, decision_id)
        if threading.current_thread().name == "first":
            entered.set()
            assert release.wait(timeout=10)
        return row

    monkeypatch.setattr(mod, "_read_row", held)
    return entered, release


def _ordered_race(monkeypatch: pytest.MonkeyPatch, first: Any, second: Any) -> tuple[Any, Any]:
    entered, release = _held_first_writer(monkeypatch)
    out: dict[str, Any] = {}

    def run(name: str, call: Any) -> None:
        try:
            out[name] = call()
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            out[name] = exc

    a = threading.Thread(target=run, args=("first", first), name="first")
    b = threading.Thread(target=run, args=("second", second), name="second")
    a.start()
    assert entered.wait(timeout=10)
    b.start()
    time.sleep(0.3)  # the second writer is now waiting for the write lock
    release.set()
    a.join(timeout=30)
    b.join(timeout=30)
    return out["first"], out["second"]


def test_answer_versus_answer_on_two_connections(tmp_path, events, monkeypatch):
    decision = _create(options=_options("A", "B"))
    first, second = _ordered_race(
        monkeypatch,
        lambda: _answer(decision.id, 1, "change", option_key="a"),
        lambda: _answer(decision.id, 1, "change", option_key="b"),
    )
    assert first.status == "ok" and second.status == "conflict"
    assert second.decision == first.decision and second.decision.answer.option_key == "a"
    assert len(_rows(tmp_path, "action_decision_events")) == 1


def test_answer_versus_reopen_on_two_connections(tmp_path, events, monkeypatch):
    # Both captured revision 1 (open): the answer commits first; the reopen
    # validated against a revision that is gone and gets the current row.
    decision = _create(options=_options("A", "B"), recommended_key="a")
    first, second = _ordered_race(
        monkeypatch,
        lambda: _answer(decision.id, 1, "approve"),
        lambda: _reopen(decision.id, 1),
    )
    assert first.status == "ok" and second.status == "conflict"
    assert second.decision == first.decision and second.decision.state == "decided"
    emitted = [p["change"] for _n, p, _s in events]
    assert emitted.count("answered") == 1 and "reopened" not in emitted


def test_reopen_versus_answer_on_two_connections(tmp_path, events, monkeypatch):
    # Both captured revision 2 (decided): the reopen commits first; the stale
    # answer gets the reopened row, not a write.
    decision = _create(options=_options("A", "B"), recommended_key="a")
    _answer(decision.id, 1, "approve")
    first, second = _ordered_race(
        monkeypatch,
        lambda: _reopen(decision.id, 2),
        lambda: _answer(decision.id, 2, "change", option_key="b"),
    )
    assert first.status == "ok" and second.status == "conflict"
    assert second.decision == first.decision
    assert (second.decision.state, second.decision.revision, second.decision.answer) == ("open", 3, None)
    assert [e.action for e in _events(decision.id).events] == ["approve", "reopen"]


def test_decisions_persist_across_store_reopen(tmp_path, events):
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    decision = _create(options=_options("A"), recommended_key="a")
    answered = _answer(decision.id, 1, "approve").decision
    _connect_ui_cache_db().close()
    assert _list().decisions == [answered]

# descriptive identity never impersonates the writer.
def test_asking_metadata_keeps_writer_provenance_and_frozen_answer(tmp_path, events):
    from lens.schemas import ActionDecisionMetadataUpdateArgs
    from lens.domains.projects.action_decisions import action_decision_metadata_update_impl
    decision = _create(asker={"kind": "agent", "id": "triager"})
    assert decision.asker.model_dump() == {"kind": "agent", "id": "triager"}
    assert decision.origin == "local_user" and decision.asked_by.type == "user"
    answered = _answer(decision.id, decision.revision, "change", text="Yes").decision
    args = ActionDecisionMetadataUpdateArgs(id=decision.id, expected_revision=answered.revision,
                                            asker={"kind": "system", "id": "scheduler"})
    result = _run(action_decision_metadata_update_impl(args, _FakeHandle()))
    assert result.status == "ok" and result.decision.revision == answered.revision + 1
    assert result.decision.answer == answered.answer and result.decision.state == "decided"
    assert len(_events(decision.id).events) == 1
    stale = _run(action_decision_metadata_update_impl(args, _FakeHandle()))
    assert stale.status == "conflict" and stale.decision == result.decision

@pytest.mark.parametrize("kind", ["person", "agent", "system"])
def test_kind_qualified_askers_round_trip(kind, tmp_path, events):
    decision = _create(asker={"kind": kind, "id": "alex"})
    assert _list().decisions[0].asker == decision.asker
    assert decision.asker.kind == kind

@pytest.mark.parametrize("identity", [{"kind": "user", "id": "alex"}, {"kind": "agent", "id": ""},
    {"kind": "agent", "id": "x\ny"}, {"kind": "agent", "id": "x" * 257}])
def test_invalid_asking_identity_refused(identity, tmp_path, events):
    with pytest.raises((ValueError, RuntimeError)):
        _create(asker=identity)
    assert _list().decisions == []

def test_linked_ticket_must_exist_in_the_decisions_project(tmp_path, events):
    from lens.domains.projects.action_items import action_item_create_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs
    p = _project(); other = _project("Other")
    ticket = _run(action_item_create_impl(ActionItemCreateArgs(item=ActionItem(
        id="metadata-ticket", title="Source", egregoreProjectId=p.id, createdAt=1, updatedAt=1)), _FakeHandle()))
    decision = _create(project_id=p.id, linked_ticket_id=ticket.id)
    assert decision.linked_ticket_id == ticket.id
    for project, link in [(other.id, ticket.id), (p.id, "missing")]:
        with pytest.raises(RuntimeError, match="ticket"):
            _create(project_id=project, linked_ticket_id=link)


def test_metadata_correction_cannot_edit_the_question_and_explicit_null_clears_only_the_asker(tmp_path, events):
    from lens.schemas import ActionDecisionMetadataUpdateArgs
    from lens.domains.projects.action_decisions import action_decision_metadata_update_impl
    d = _create(asker={"kind":"agent", "id":"triager"})
    with pytest.raises(ValueError):
        ActionDecisionMetadataUpdateArgs(id=d.id, expected_revision=1, title="Changed")
    args = ActionDecisionMetadataUpdateArgs(id=d.id, expected_revision=1, asker=None)
    result = _run(action_decision_metadata_update_impl(args, _FakeHandle()))
    assert result.decision.asker is None and result.decision.title == d.title
    assert result.decision.asked_by == d.asked_by and result.decision.origin == "local_user"
    assert result.decision.revision == 2 and _events(d.id).events == []


# ---------------------------------------------------------------------------
# B3: lens.action-board/items
# ---------------------------------------------------------------------------

@pytest.fixture
def lane(tmp_path, events):
    raw: list[Any] = []
    lane_support.subscribe(raw.append)
    return {"events": raw, "db": tmp_path / "ui-cache.sqlite3"}


def _metadata(decision_id: str, expected_revision: int, **fields: Any) -> Any:
    from lens.domains.projects.action_decisions import action_decision_metadata_update_impl
    from lens.schemas import ActionDecisionMetadataUpdateArgs

    body = ActionDecisionMetadataUpdateArgs(id=decision_id, expected_revision=expected_revision, **fields)
    return _run(action_decision_metadata_update_impl(body, _FakeHandle()))


def test_the_old_decision_notice_is_gone():
    import lens.domains.projects.action_decisions as decisions_mod

    assert "emit_change" not in vars(decisions_mod)


def test_every_decision_write_queues_one_board_event_and_sets_last_seq(tmp_path, lane):
    project = _project()
    decision = _create(project_id=project.id, options=_options("A"), recommended_key="a")
    steps = [
        ("created", lambda: None),
        ("answered", lambda: _answer(decision.id, 1, "approve")),
        ("reopened", lambda: _reopen(decision.id, 2)),
        ("withdrawn", lambda: _withdraw(decision.id, 3)),
        ("metadata", lambda: _metadata(decision.id, 4, asker=None)),
    ]
    for count, (change, write) in enumerate(steps, start=1):
        write()
        assert len(lane["events"]) == count, change
        event = lane["events"][-1]
        assert (event.type, event.key) == ("board.changed", f"decision:{decision.id}")
        assert event.payload["kind"] == "decision"
        assert event.payload["change"] == change
        assert event.payload["decisionId"] == decision.id
        assert event.payload["ref"] == decision.ref
        assert event.payload["projectId"] == project.id
        assert event.payload["revision"] == count
        assert isinstance(event.payload.get("decision"), dict)
        assert event.payload["decision"]["id"] == decision.id
        assert event.payload["decision"]["revision"] == count
        assert lane_support.last_seq(lane["db"], "action_decisions", decision.id) == event.seq


def test_a_refused_or_conflicting_decision_write_queues_nothing(tmp_path, lane, monkeypatch):
    decision = _create(options=_options("A"), recommended_key="a")
    seq, head = lane["events"][-1].seq, lane_support.head_seq(lane["db"])
    assert _reopen(decision.id, 9).status == "conflict"
    assert _metadata(decision.id, 9, asker=None).status == "conflict"
    with pytest.raises(RuntimeError):
        _reopen(decision.id, 1)          # an open decision cannot be reopened
    staged = lane_support.fail_after_stage(monkeypatch)
    for write in (lambda: _answer(decision.id, 1, "approve"), lambda: _metadata(decision.id, 1, asker=None),
                  lambda: _create(title="never")):
        with pytest.raises(lane_support.StagedThenFailed):
            write()
    assert len(staged) == 3 and all(isinstance(s, int) for s in staged)
    assert len(lane["events"]) == 1
    assert lane_support.head_seq(lane["db"]) == head
    assert lane_support.last_seq(lane["db"], "action_decisions", decision.id) == seq
    assert [row[0] for row in _rows(tmp_path, "action_decisions")] == [decision.id]

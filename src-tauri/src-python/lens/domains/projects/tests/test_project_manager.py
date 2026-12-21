"""Project manager designation: trusted verbs over the ``project_manager`` table.

Rules under test (contract C41): reads never select, promote or write;
``auto`` is a persisted initial selection of the FIRST link of the captured
eligible kinds in association order ``(created_at, id)``, only while
initialisable; every write
re-checks, inside one ``BEGIN IMMEDIATE`` transaction, the project, the
candidate's exact identity and source, the expected revision and the
expected link set, and refuses a stale capture with a structured conflict
carrying the current state; events go out once, after commit, and never on
a refusal.
"""
from __future__ import annotations

import asyncio
import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

from lens.runtime.command import _REGISTRY

_GW = "http://127.0.0.1:8765"
_OTHER_GW = "http://localhost:8765"
_AGENT = "example.agent"
_THREAD = "example.thread"
_OWNER = {"provider_id": "lens.example", "integration_id": "agents"}
_OBSERVED = 1_700_000_000_000


class _FakeHandle:
    pass


class _TickClock:
    """``time.time()`` that advances one second per call: distinct created_at."""

    def __init__(self, start: float = 1_000.0) -> None:
        self.now = start

    def time(self) -> float:
        self.now += 1.0
        return self.now


class _Events:
    """Records every emit with the designation rows a separate connection sees."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.calls: list[tuple[str, dict[str, Any], list[tuple[Any, ...]]]] = []
        self.lock = threading.Lock()

    def __call__(self, _handle: Any, name: str, payload: dict[str, Any] | None = None) -> None:
        rows = _pm_rows(self.db_path)
        with self.lock:
            self.calls.append((name, dict(payload or {}), rows))


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.domains.projects.crud as crud_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(sc_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(crud_mod, "time", _TickClock())
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.project_manager.emit_change", lambda *a, **k: None)
    return db_path


@pytest.fixture
def events(db: Path, monkeypatch: pytest.MonkeyPatch) -> _Events:
    recorder = _Events(db)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", recorder)
    monkeypatch.setattr("lens.domains.projects.project_manager.emit_change", recorder)
    return recorder


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------

def _raw(db_path: Path) -> sqlite3.Connection:
    return sqlite3.connect(db_path)


def _pm_rows(db_path: Path) -> list[tuple[Any, ...]]:
    conn = _raw(db_path)
    try:
        return conn.execute("SELECT * FROM project_manager ORDER BY project_id").fetchall()
    except sqlite3.OperationalError:
        return []
    finally:
        conn.close()


def _project(name: str) -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def _link(project_id: str, target_id: str, *, kind: str = _AGENT, source: str = _GW, **extra: Any) -> Any:
    """Trusted add; returns the stored link row for ``target_id``."""
    from lens.domains.projects.crud import add_project_runtime_link_impl
    from lens.schemas import AddProjectRuntimeLinkArgs

    body = AddProjectRuntimeLinkArgs(
        project_id=project_id, kind=kind, source=source, target_id=target_id, **extra
    )
    detail = _run(add_project_runtime_link_impl(body, _FakeHandle()))
    return next(
        l for l in detail.runtime_links
        if (l.kind, l.source, l.target_id) == (kind, source, target_id)
    )


def _scoped_link(project_id: str, target_id: str, **extra: Any) -> Any:
    from lens.domains.projects.crud import add_scoped_project_runtime_link_impl
    from lens.schemas import AddScopedProjectRuntimeLinkArgs

    body = AddScopedProjectRuntimeLinkArgs(
        project_id=project_id, kind=_AGENT, source=_GW, target_id=target_id, owner=_OWNER, **extra
    )
    return _run(add_scoped_project_runtime_link_impl(body, _FakeHandle()))


def _cand(link: Any, *, evidence_source: str | None = None, observed_at: int = _OBSERVED, **overrides: Any) -> dict[str, Any]:
    link_id = getattr(link, "id")
    kind = getattr(link, "kind")
    source = getattr(link, "source")
    target_id = getattr(link, "target_id", None) or getattr(link, "targetId")
    candidate: dict[str, Any] = {
        "link_row_id": link_id,
        "kind": kind,
        "source": source,
        "target_id": target_id,
        "evidence": {
            "observed_at": observed_at,
            "source": source if evidence_source is None else evidence_source,
        },
    }
    candidate.update(overrides)
    return candidate


def _expected(state: Any, **overrides: Any) -> dict[str, Any]:
    """The host capture: revision, the full link set and (fixture) eligible kinds.

    ``eligible_kinds`` is a trusted-host PM-eligibility assertion; these
    tests use fixtures. ``clear``/``reset_to_auto`` ignore it.
    """
    expected = {
        "designation_revision": state.revision,
        "link_set": list(state.link_set),
        "eligible_kinds": [_AGENT],
    }
    expected.update(overrides)
    return expected


def _get(project_id: str) -> Any:
    from lens.domains.projects.project_manager import project_manager_get_impl
    from lens.schemas import ProjectManagerGetArgs

    return _run(project_manager_get_impl(ProjectManagerGetArgs(project_id=project_id), _FakeHandle()))


def _initialise(project_id: str, expected: dict[str, Any], candidate: dict[str, Any] | None = None) -> Any:
    from lens.domains.projects.project_manager import project_manager_initialise_impl
    from lens.schemas import ProjectManagerSelectArgs

    body = ProjectManagerSelectArgs(project_id=project_id, expected=expected, candidate=candidate)
    return _run(project_manager_initialise_impl(body, _FakeHandle()))


def _set(project_id: str, expected: dict[str, Any], candidate: dict[str, Any] | None) -> Any:
    from lens.domains.projects.project_manager import project_manager_set_impl
    from lens.schemas import ProjectManagerSelectArgs

    body = ProjectManagerSelectArgs(project_id=project_id, expected=expected, candidate=candidate)
    return _run(project_manager_set_impl(body, _FakeHandle()))


def _clear(project_id: str, expected: dict[str, Any]) -> Any:
    from lens.domains.projects.project_manager import project_manager_clear_impl
    from lens.schemas import ProjectManagerChangeArgs

    body = ProjectManagerChangeArgs(project_id=project_id, expected=expected)
    return _run(project_manager_clear_impl(body, _FakeHandle()))


def _reset(project_id: str, expected: dict[str, Any]) -> Any:
    from lens.domains.projects.project_manager import project_manager_reset_to_auto_impl
    from lens.schemas import ProjectManagerChangeArgs

    body = ProjectManagerChangeArgs(project_id=project_id, expected=expected)
    return _run(project_manager_reset_to_auto_impl(body, _FakeHandle()))


def _data_version(conn: sqlite3.Connection) -> int:
    return int(conn.execute("PRAGMA data_version").fetchone()[0])


def _team(project_id: str) -> tuple[Any, Any, Any]:
    """An earlier thread link (another kind) and two agent links, A then B."""
    _link(project_id, "ops", kind=_THREAD)
    first = _link(project_id, "planner")
    second = _link(project_id, "triager")
    return first, second, _get(project_id)


# ---------------------------------------------------------------------------
# registration
# ---------------------------------------------------------------------------

def test_service_registers_the_trusted_project_manager_wires() -> None:
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert {
        "projects.project_manager_get",
        "projects.project_manager_initialise",
        "projects.project_manager_set",
        "projects.project_manager_clear",
        "projects.project_manager_reset_to_auto",
    } <= set(_REGISTRY)


# ---------------------------------------------------------------------------
# reads
# ---------------------------------------------------------------------------

def test_get_without_a_row_reads_auto_unset_revision_zero_and_writes_nothing(db: Path, events: _Events) -> None:
    project_id = _project("Fresh")
    a, _b, _ = _team(project_id)
    events.calls.clear()

    state = _get(project_id)

    assert state.model_dump() == {
        "project_id": project_id,
        "policy": "auto",
        "revision": 0,
        "status": "unset",
        "link": None,
        "evidence": None,
        "promoted_from_row_id": None,
        "promoted_at": None,
        "updated_at": None,
        "vacated_from_row_id": None,
        "vacated_at": None,
        "initialisable": True,
        "reset_required": False,
        "link_set": state.link_set,
    }
    assert a.id in state.link_set and len(state.link_set) == 3
    assert _pm_rows(db) == []
    assert events.calls == []


def test_link_set_lists_every_link_of_the_project_in_association_order(db: Path) -> None:
    project_id = _project("Order")
    other = _project("Other")
    thread = _link(project_id, "ops", kind=_THREAD)
    a = _link(project_id, "planner")
    _link(other, "planner")
    legacy_id = "legacy-z"
    conn = _raw(db)
    try:
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, target_id, created_at, updated_at)"
            " VALUES (?, ?, 'example.thread', 'ops', 0.5, 0.5)",
            (legacy_id, project_id),
        )
        conn.commit()
    finally:
        conn.close()

    assert _get(project_id).link_set == [legacy_id, thread.id, a.id]


def test_get_refuses_an_unknown_or_invalid_project(db: Path) -> None:
    with pytest.raises(RuntimeError, match="project not found: nosuchproject1"):
        _get("nosuchproject1")
    with pytest.raises(RuntimeError, match="invalid project id"):
        _get("../etc")
    assert _pm_rows(db) == []


def test_reads_never_select_promote_or_write(db: Path, events: _Events) -> None:
    project_id = _project("Reads")
    a, b, state = _team(project_id)
    assert _initialise(project_id, _expected(state), _cand(a)).status == "committed"
    rows = _pm_rows(db)
    events.calls.clear()

    watcher = _raw(db)
    try:
        before = _data_version(watcher)
        states = [_get(project_id) for _ in range(5)]
        assert _data_version(watcher) == before
    finally:
        watcher.close()

    assert {s.revision for s in states} == {1}
    assert {s.link.link_row_id for s in states} == {a.id}
    assert _pm_rows(db) == rows
    assert events.calls == []


def test_get_reports_dangling_without_repairing(db: Path, events: _Events) -> None:
    project_id = _project("Dangling")
    a, b, state = _team(project_id)
    _set(project_id, _expected(state), _cand(b))
    rows = _pm_rows(db)

    # The stored row's identity changes underneath (never done by Lens code).
    conn = _raw(db)
    try:
        conn.execute("UPDATE project_runtime_links SET target_id = 'triager-2' WHERE id = ?", (b.id,))
        conn.commit()
    finally:
        conn.close()
    events.calls.clear()
    changed = _get(project_id)
    assert (changed.status, changed.link.link_row_id, changed.link.target_id) == ("dangling", b.id, "triager")

    # The stored row disappears without the integration (never done by Lens code).
    conn = _raw(db)
    try:
        conn.execute("DELETE FROM project_runtime_links WHERE id = ?", (b.id,))
        conn.commit()
    finally:
        conn.close()
    missing = _get(project_id)
    assert (missing.status, missing.policy, missing.revision) == ("dangling", "explicit", 1)
    assert b.id not in missing.link_set

    # Re-adding the same identity creates a new row; the reference is not re-attached.
    again = _link(project_id, "triager")
    assert again.id != b.id
    readded = _get(project_id)
    assert (readded.status, readded.link.link_row_id) == ("dangling", b.id)
    assert _pm_rows(db) == rows
    assert [c for c in events.calls if "project_manager" in c[1]] == []


# ---------------------------------------------------------------------------
# initialise (auto)
# ---------------------------------------------------------------------------

def test_initialise_persists_the_first_link_of_the_candidate_kind(db: Path, events: _Events) -> None:
    project_id = _project("Initialise")
    a, _b, state = _team(project_id)
    events.calls.clear()

    result = _initialise(project_id, _expected(state), _cand(a, observed_at=_OBSERVED + 5))

    assert (result.status, result.code) == ("committed", None)
    pm = result.state
    assert (pm.policy, pm.status, pm.revision) == ("auto", "set", 1)
    assert pm.link.model_dump() == {
        "link_row_id": a.id, "kind": _AGENT, "source": _GW, "target_id": "planner",
    }
    assert pm.evidence.model_dump() == {"observed_at": _OBSERVED + 5, "source": _GW}
    assert (pm.promoted_from_row_id, pm.promoted_at) == (None, None)
    assert pm.updated_at is not None
    assert _get(project_id) == pm
    assert len(events.calls) == 1
    name, payload, committed = events.calls[0]
    assert (name, payload) == (
        "projects_changed",
        {"id": project_id, "project_manager": {"change": "initialised", "revision": 1}},
    )
    assert [row[:3] for row in committed] == [(project_id, "auto", a.id)]


def test_initialise_refuses_a_later_link_and_an_absent_candidate(db: Path, events: _Events) -> None:
    project_id = _project("Not first")
    _a, b, state = _team(project_id)
    events.calls.clear()

    later = _initialise(project_id, _expected(state), _cand(b))
    absent = _initialise(project_id, _expected(state))

    assert (later.status, later.code) == ("unavailable", "not_first_link")
    assert (absent.status, absent.code) == ("unavailable", "no_candidate")
    for result in (later, absent):
        assert (result.state.policy, result.state.status, result.state.revision) == ("auto", "unset", 0)
        assert result.state.link is None
    assert _pm_rows(db) == []
    assert events.calls == []


def test_initialise_orders_equal_created_at_by_row_id(db: Path) -> None:
    project_id = _project("Ties")
    conn = _raw(db)
    try:
        for link_id, target in (("bbbb", "zed"), ("aaaa", "amy")):
            conn.execute(
                "INSERT INTO project_runtime_links (id, project_id, kind, source, target_id, created_at, updated_at)"
                " VALUES (?, ?, ?, ?, ?, 5.0, 5.0)",
                (link_id, project_id, _AGENT, _GW, target),
            )
        conn.commit()
    finally:
        conn.close()
    state = _get(project_id)
    assert state.link_set == ["aaaa", "bbbb"]

    zed = {"link_row_id": "bbbb", "kind": _AGENT, "source": _GW, "target_id": "zed",
           "evidence": {"observed_at": _OBSERVED, "source": _GW}}
    assert _initialise(project_id, _expected(state), zed).code == "not_first_link"
    amy = dict(zed, link_row_id="aaaa", target_id="amy")
    assert _initialise(project_id, _expected(state), amy).state.link.link_row_id == "aaaa"


def test_initialise_is_a_persisted_selection_not_a_live_query(db: Path, events: _Events) -> None:
    project_id = _project("Persisted")
    a, b, state = _team(project_id)
    first = _initialise(project_id, _expected(state), _cand(a))
    events.calls.clear()

    again = _initialise(project_id, _expected(first.state), _cand(a))
    other = _initialise(project_id, _expected(first.state), _cand(b))

    for result in (again, other):
        assert (result.status, result.code) == ("unchanged", "not_initialisable")
        assert (result.state.revision, result.state.link.link_row_id) == (1, a.id)
    assert events.calls == []


# ---------------------------------------------------------------------------
# set (explicit), clear, reset to auto
# ---------------------------------------------------------------------------

def test_set_makes_an_explicit_designation(db: Path, events: _Events) -> None:
    project_id = _project("Explicit")
    a, b, state = _team(project_id)
    initialised = _initialise(project_id, _expected(state), _cand(a)).state
    events.calls.clear()

    chosen = _set(project_id, _expected(initialised), _cand(b))

    assert (chosen.status, chosen.state.policy, chosen.state.status) == ("committed", "explicit", "set")
    assert (chosen.state.link.link_row_id, chosen.state.revision) == (b.id, 2)
    assert [(c[0], c[1]) for c in events.calls] == [
        ("projects_changed", {"id": project_id, "project_manager": {"change": "set", "revision": 2}}),
    ]

    same = _set(project_id, _expected(chosen.state), _cand(b))
    assert (same.status, same.code, same.state.revision) == ("unchanged", "already_current", 2)
    assert len(events.calls) == 1

    # Choosing the auto selection explicitly changes the policy.
    reset = _reset(project_id, _expected(same.state)).state
    auto = _initialise(project_id, _expected(reset), _cand(a)).state
    explicit_a = _set(project_id, _expected(auto), _cand(a))
    assert (explicit_a.status, explicit_a.state.policy, explicit_a.state.link.link_row_id) == (
        "committed", "explicit", a.id,
    )


@pytest.mark.parametrize(
    "case",
    [
        "other project",
        "unknown row",
        "wrong kind",
        "wrong source",
        "wrong target",
        "target case",
        "evidence source",
        "legacy row",
    ],
)
def test_set_refuses_a_candidate_that_is_not_exactly_a_link_of_this_project(
    db: Path, events: _Events, case: str
) -> None:
    project_id = _project("Mismatch")
    other_project = _project("Elsewhere")
    a, b, state = _team(project_id)
    _set(project_id, _expected(state), _cand(a))
    foreign = _link(other_project, "triager")
    conn = _raw(db)
    try:
        conn.execute(
            "INSERT INTO project_runtime_links (id, project_id, kind, target_id, created_at, updated_at)"
            " VALUES ('legacy-1', ?, ?, 'triager', 9999, 9999)",
            (project_id, _AGENT),
        )
        conn.commit()
    finally:
        conn.close()
    current = _get(project_id)
    candidates = {
        "other project": _cand(foreign),
        "unknown row": _cand(b, link_row_id="0" * 32),
        "wrong kind": _cand(b, kind=_THREAD),
        "wrong source": _cand(b, source=_OTHER_GW, evidence_source=_OTHER_GW),
        "wrong target": _cand(b, target_id="planner"),
        "target case": _cand(b, target_id="Triager"),
        "evidence source": _cand(b, evidence_source=_OTHER_GW),
        "legacy row": {"link_row_id": "legacy-1", "kind": _AGENT, "source": _GW, "target_id": "triager",
                       "evidence": {"observed_at": _OBSERVED, "source": _GW}},
    }
    rows = _pm_rows(db)
    events.calls.clear()

    # A kind in the declared scope that is not the row's kind still mismatches.
    scope = [_AGENT, _THREAD] if case == "wrong kind" else [_AGENT]
    result = _set(project_id, _expected(current, eligible_kinds=scope), candidates[case])

    assert (result.status, result.code) == ("conflict", "candidate_mismatch")
    assert result.state == current
    assert (result.state.link.link_row_id, result.state.revision) == (a.id, 1)
    assert _pm_rows(db) == rows
    assert events.calls == []


def test_set_requires_a_candidate(db: Path) -> None:
    project_id = _project("No candidate")
    _team(project_id)
    with pytest.raises(RuntimeError, match="project manager set requires a candidate"):
        _set(project_id, _expected(_get(project_id)), None)
    assert _pm_rows(db) == []


def test_clear_stays_cleared_across_initialise_reads_and_restarts(db: Path, events: _Events) -> None:
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    project_id = _project("Cleared")
    a, _b, state = _team(project_id)
    initialised = _initialise(project_id, _expected(state), _cand(a)).state
    events.calls.clear()

    cleared = _clear(project_id, _expected(initialised))
    assert (cleared.status, cleared.state.policy, cleared.state.status) == ("committed", "cleared", "unset")
    assert (cleared.state.link, cleared.state.evidence, cleared.state.revision) == (None, None, 2)
    assert [(c[0], c[1]) for c in events.calls] == [
        ("projects_changed", {"id": project_id, "project_manager": {"change": "cleared", "revision": 2}}),
    ]
    events.calls.clear()

    refused = _initialise(project_id, _expected(cleared.state), _cand(a))
    assert (refused.status, refused.code) == ("unchanged", "not_initialisable")
    _connect_ui_cache_db().close()  # a restart re-runs store initialisation
    for _ in range(3):
        assert _get(project_id) == cleared.state
    again = _clear(project_id, _expected(cleared.state))
    assert (again.status, again.code, again.state.revision) == ("unchanged", "already_current", 2)
    assert events.calls == []


def test_reset_to_auto_drops_the_selection_until_initialised_again(db: Path, events: _Events) -> None:
    project_id = _project("Reset")
    a, b, state = _team(project_id)

    untouched = _reset(project_id, _expected(state))
    assert (untouched.status, untouched.code, untouched.state.revision) == ("unchanged", "already_current", 0)
    assert _pm_rows(db) == []

    explicit = _set(project_id, _expected(state), _cand(b)).state
    events.calls.clear()
    reset = _reset(project_id, _expected(explicit))
    assert (reset.status, reset.state.policy, reset.state.status, reset.state.revision) == (
        "committed", "auto", "unset", 2,
    )
    assert reset.state.link is None
    assert [(c[0], c[1]) for c in events.calls] == [
        ("projects_changed", {"id": project_id, "project_manager": {"change": "reset_to_auto", "revision": 2}}),
    ]
    assert _get(project_id) == reset.state

    assert _initialise(project_id, _expected(reset.state), _cand(b)).code == "not_first_link"
    chosen = _initialise(project_id, _expected(reset.state), _cand(a)).state
    assert (chosen.policy, chosen.link.link_row_id, chosen.revision) == ("auto", a.id, 3)

    cleared = _clear(project_id, _expected(chosen)).state
    back = _reset(project_id, _expected(cleared)).state
    assert (back.policy, back.status, back.revision) == ("auto", "unset", 5)


# ---------------------------------------------------------------------------
# stale captures
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("verb", ["initialise", "set", "clear", "reset_to_auto"])
def test_stale_revision_is_refused_with_the_current_state(db: Path, events: _Events, verb: str) -> None:
    project_id = _project(f"Stale {verb}")
    a, b, captured = _team(project_id)
    winner = _set(project_id, _expected(captured), _cand(b)).state  # a concurrent writer
    rows = _pm_rows(db)
    events.calls.clear()

    stale = _expected(captured)
    result = {
        "initialise": lambda: _initialise(project_id, stale, _cand(a)),
        "set": lambda: _set(project_id, stale, _cand(a)),
        "clear": lambda: _clear(project_id, stale),
        "reset_to_auto": lambda: _reset(project_id, stale),
    }[verb]()

    assert (result.status, result.code) == ("conflict", "stale_revision")
    assert result.state == winner
    assert (result.state.revision, result.state.link.link_row_id) == (1, b.id)
    assert result.message
    assert _pm_rows(db) == rows
    assert events.calls == []


@pytest.mark.parametrize("change", ["added", "removed"])
def test_stale_link_set_is_refused_with_the_current_state(db: Path, events: _Events, change: str) -> None:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    project_id = _project(f"Stale set {change}")
    a, b, captured = _team(project_id)
    if change == "added":
        _link(project_id, "builder")
    else:
        thread_id = captured.link_set[0]
        _run(remove_project_runtime_link_impl(
            RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=thread_id), _FakeHandle()
        ))
    current = _get(project_id)
    events.calls.clear()

    for result in (
        _initialise(project_id, _expected(captured), _cand(a)),
        _set(project_id, _expected(captured), _cand(b)),
        _clear(project_id, _expected(captured)),
        _reset(project_id, _expected(captured)),
    ):
        assert (result.status, result.code) == ("conflict", "stale_link_set")
        assert result.state == current
    assert _pm_rows(db) == []
    assert events.calls == []


def test_link_set_is_compared_as_a_set(db: Path) -> None:
    project_id = _project("Set compare")
    a, _b, state = _team(project_id)

    result = _initialise(
        project_id, _expected(state, link_set=list(reversed(state.link_set))), _cand(a)
    )

    assert result.status == "committed"


# ---------------------------------------------------------------------------
# input bounds
# ---------------------------------------------------------------------------

_BAD_INPUTS: list[tuple[str, dict[str, Any], dict[str, Any], str]] = [
    ("negative revision", {"designation_revision": -1}, {}, "designation_revision"),
    ("duplicate link ids", {"link_set": "dup"}, {}, "link_set contains duplicate"),
    ("blank link id", {"link_set": [" "]}, {}, "invalid link_set entry"),
    ("padded link id", {"link_set": ["pad "]}, {}, "invalid link_set entry"),
    ("control link id", {"link_set": ["a\u0007"]}, {}, "invalid link_set entry"),
    ("long link id", {"link_set": ["x" * 129]}, {}, "invalid link_set entry"),
    ("too many link ids", {"link_set": [f"id-{i}" for i in range(4097)]}, {}, "link_set exceeds"),
    ("padded candidate id", {}, {"link_row_id": "pad "}, "invalid candidate link_row_id"),
    ("candidate kind", {}, {"kind": "Bad Kind"}, "invalid candidate kind"),
    ("blank candidate source", {}, {"source": " "}, "candidate source cannot be empty"),
    ("long candidate source", {}, {"source": "s" * 513}, "candidate source exceeds"),
    ("control candidate target", {}, {"target_id": "a\nb"}, "candidate target_id contains control"),
    ("negative observed_at", {}, {"evidence": {"observed_at": -1, "source": _GW}}, "evidence observed_at"),
    ("huge observed_at", {}, {"evidence": {"observed_at": 2**53, "source": _GW}}, "evidence observed_at"),
    ("blank evidence source", {}, {"evidence": {"observed_at": 1, "source": ""}}, "evidence source cannot be empty"),
]


@pytest.mark.parametrize(("label", "expected_overrides", "candidate_overrides", "message"), _BAD_INPUTS)
def test_malformed_input_is_refused_before_any_write(
    db: Path, events: _Events, label: str, expected_overrides: dict[str, Any],
    candidate_overrides: dict[str, Any], message: str,
) -> None:
    project_id = _project(f"Bounds {label}")
    a, _b, state = _team(project_id)
    expected = _expected(state, **expected_overrides)
    if expected.get("link_set") == "dup":
        expected["link_set"] = [state.link_set[0], *state.link_set]
    events.calls.clear()

    with pytest.raises(RuntimeError, match=message):
        _initialise(project_id, expected, _cand(a, **candidate_overrides))
    if not candidate_overrides:
        with pytest.raises(RuntimeError, match=message):
            _clear(project_id, expected)
    assert _pm_rows(db) == []
    assert events.calls == []


@pytest.mark.parametrize("value", [True, "1", 1.0])
def test_revision_and_observed_at_are_strict_integers(value: Any) -> None:
    from pydantic import ValidationError

    from lens.schemas import ProjectManagerCandidate, ProjectManagerExpected

    with pytest.raises(ValidationError):
        ProjectManagerExpected(designation_revision=value, link_set=[])
    with pytest.raises(ValidationError):
        ProjectManagerCandidate(
            link_row_id="l", kind=_AGENT, source=_GW, target_id="t",
            evidence={"observed_at": value, "source": _GW},
        )


# ---------------------------------------------------------------------------
# concurrency, revision, link edits
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("round_index", range(4))
def test_concurrent_set_and_clear_have_one_winner_and_one_conflict(
    db: Path, events: _Events, round_index: int
) -> None:
    project_id = _project(f"Race {round_index}")
    a, b, state = _team(project_id)
    captured = _initialise(project_id, _expected(state), _cand(a)).state
    events.calls.clear()
    barrier = threading.Barrier(2)
    results: dict[str, Any] = {}
    errors: list[BaseException] = []

    def run(name: str, call: Any) -> None:
        try:
            barrier.wait(timeout=10)
            results[name] = call()
        except BaseException as exc:  # noqa: BLE001 - collected for the assertion
            errors.append(exc)

    threads = [
        threading.Thread(target=run, args=("set", lambda: _set(project_id, _expected(captured), _cand(b)))),
        threading.Thread(target=run, args=("clear", lambda: _clear(project_id, _expected(captured)))),
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert errors == []
    assert sorted(r.status for r in results.values()) == ["committed", "conflict"]
    winner = next(name for name, r in results.items() if r.status == "committed")
    loser = results["clear" if winner == "set" else "set"]
    assert loser.code == "stale_revision"
    final = _get(project_id)
    assert final == results[winner].state == loser.state
    assert final.revision == 2
    assert final.policy == ("explicit" if winner == "set" else "cleared")
    assert len(events.calls) == 1


def test_revision_is_monotonic_and_bumps_only_on_change(db: Path) -> None:
    project_id = _project("Revisions")
    a, b, state = _team(project_id)
    seen = [state.revision]

    def step(result: Any) -> Any:
        seen.append(result.state.revision)
        return result.state

    state = step(_initialise(project_id, _expected(state), _cand(b)))   # refused
    state = step(_initialise(project_id, _expected(state), _cand(a)))   # 1
    state = step(_set(project_id, _expected(state), _cand(b)))          # 2
    state = step(_set(project_id, _expected(state), _cand(b)))          # unchanged
    state = step(_clear(project_id, _expected(state)))                  # 3
    state = step(_clear(project_id, _expected(state)))                  # unchanged
    state = step(_reset(project_id, _expected(state)))                  # 4
    step(_set(project_id, _expected(state, designation_revision=1), _cand(a)))  # stale
    state = _get(project_id)
    state = step(_set(project_id, _expected(state), _cand(a)))          # 5

    assert seen == [0, 0, 1, 2, 2, 3, 3, 4, 4, 5]
    assert _pm_rows(db)[0][8] == 5


def test_metadata_edit_and_duplicate_upsert_keep_designation_and_order(db: Path, events: _Events) -> None:
    project_id = _project("Upserts")
    first = _scoped_link(project_id, "planner", metadata={"label": "Planner"})
    second = _link(project_id, "triager")
    state = _get(project_id)
    pm = _initialise(project_id, _expected(state), _cand(first)).state
    rows = _pm_rows(db)
    events.calls.clear()

    # The provider refreshes its own link, and the trusted path edits role and metadata.
    again = _scoped_link(project_id, "planner", metadata={"label": "Planner R."})
    edited = _link(project_id, "planner", role="primary", metadata={"label": "Lead"})
    assert again.id == edited.id == first.id
    assert (again.createdAt, edited.created_at) == (first.createdAt, first.createdAt)

    after = _get(project_id)
    assert after == pm
    assert after.link_set == state.link_set
    assert _pm_rows(db) == rows
    assert len(events.calls) == 2
    assert all("project_manager" not in payload for _name, payload, _rows in events.calls)

    # The order is unchanged too: the edited link is still the first.
    reset = _reset(project_id, _expected(after)).state
    assert _initialise(project_id, _expected(reset), _cand(second)).code == "not_first_link"
    assert _initialise(project_id, _expected(reset), _cand(first)).status == "committed"


# ---------------------------------------------------------------------------
# link removal (crud._delete_runtime_link, both paths)
# ---------------------------------------------------------------------------

def _remove(project_id: str, link_id: str, promotion: dict[str, Any] | None = None) -> Any:
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    body = RemoveProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id, promotion=promotion)
    return _run(remove_project_runtime_link_impl(body, _FakeHandle()))


def _remove_scoped(project_id: str, link_id: str, **extra: Any) -> Any:
    from lens.domains.projects.crud import remove_scoped_project_runtime_link_impl
    from lens.schemas import RemoveScopedProjectRuntimeLinkArgs

    body = RemoveScopedProjectRuntimeLinkArgs(project_id=project_id, link_id=link_id, owner=_OWNER, **extra)
    return _run(remove_scoped_project_runtime_link_impl(body, _FakeHandle()))


def _promotion(state: Any, link: Any, **candidate_overrides: Any) -> dict[str, Any]:
    return {"expected": _expected(state), "candidate": _cand(link, **candidate_overrides)}


def _crew(project_id: str) -> tuple[Any, Any, Any, Any]:
    """A thread link first, then agent links A, B and C."""
    _link(project_id, "ops", kind=_THREAD)
    a = _link(project_id, "planner")
    b = _link(project_id, "triager")
    c = _link(project_id, "builder")
    return a, b, c, _get(project_id)


def _link_ids(project_id: str) -> list[str]:
    return list(_get(project_id).link_set)


def test_removing_the_pm_link_with_evidence_for_the_next_link_promotes_it(db: Path, events: _Events) -> None:
    project_id = _project("Promote")
    a, b, _c, state = _crew(project_id)
    pm = _initialise(project_id, _expected(state), _cand(a, observed_at=1)).state
    events.calls.clear()

    detail = _remove(project_id, a.id, _promotion(pm, b, observed_at=_OBSERVED + 9))

    assert a.id not in {link.id for link in detail.runtime_links}
    after = _get(project_id)
    assert (after.policy, after.status, after.revision) == ("auto", "set", 2)
    assert after.link.link_row_id == b.id
    assert after.evidence.model_dump() == {"observed_at": _OBSERVED + 9, "source": _GW}
    assert after.promoted_from_row_id == a.id
    assert after.promoted_at is not None
    assert len(events.calls) == 1
    name, payload, committed = events.calls[0]
    assert (name, payload) == (
        "projects_changed",
        {"id": project_id, "runtime_link_removed": a.id,
         "project_manager": {"change": "promoted", "revision": 2}},
    )
    assert [(row[2], row[9]) for row in committed] == [(b.id, a.id)]


def test_promotion_takes_the_first_remaining_eligible_link_even_an_earlier_one(db: Path, events: _Events) -> None:
    project_id = _project("Promote explicit")
    a, b, c, state = _crew(project_id)
    pm = _set(project_id, _expected(state), _cand(b)).state

    _remove(project_id, b.id, _promotion(pm, a))

    after = _get(project_id)
    assert (after.policy, after.link.link_row_id, after.promoted_from_row_id, after.revision) == (
        "explicit", a.id, b.id, 2,
    )
    assert (after.vacated_from_row_id, after.vacated_at) == (None, None)
    # A later explicit choice clears the promotion record.
    chosen = _set(project_id, _expected(after), _cand(c)).state
    assert (chosen.promoted_from_row_id, chosen.promoted_at) == (None, None)


@pytest.mark.parametrize(
    "case",
    [
        "valid",  # control: the same setup promotes A, the first remaining eligible link
        "absent",
        "the next link",
        "a later link",
        "the removed link",
        "stale revision",
        "stale link set",
        "wrong target",
        "evidence source",
        "other project",
    ],
)
def test_removing_the_pm_link_without_valid_evidence_leaves_it_unset(
    db: Path, events: _Events, case: str
) -> None:
    project_id = _project(f"Unset {case}")
    other_project = _project(f"Unset other {case}")
    foreign = _link(other_project, "builder")
    a, b, c, state = _crew(project_id)
    _set(project_id, _expected(state), _cand(b))
    # A later eligible link and a later link of a kind outside the scope.
    zoe = _link(project_id, "zoe")
    _link(project_id, "later-thread", kind=_THREAD)
    pm = _get(project_id)  # the capture every case below shares
    promotions: dict[str, dict[str, Any] | None] = {
        "valid": _promotion(pm, a),
        "absent": None,
        "the next link": _promotion(pm, c),
        "a later link": _promotion(pm, zoe),
        "the removed link": _promotion(pm, b),
        "stale revision": {"expected": _expected(pm, designation_revision=0), "candidate": _cand(a)},
        "stale link set": {"expected": _expected(pm, link_set=pm.link_set[:-1]), "candidate": _cand(a)},
        "wrong target": _promotion(pm, a, target_id="triager"),
        "evidence source": _promotion(pm, a, evidence_source=_OTHER_GW),
        "other project": _promotion(pm, foreign),
    }
    assert _get(project_id) == pm  # building the cases changed nothing
    events.calls.clear()

    _remove(project_id, b.id, promotions[case])

    after = _get(project_id)
    assert after.revision == 2
    assert b.id not in after.link_set
    if case == "valid":
        assert (after.policy, after.status, after.link.link_row_id, after.promoted_from_row_id) == (
            "explicit", "set", a.id, b.id,
        )
        assert after.vacated_from_row_id is None
        change = "promoted"
    else:
        # Failed or stale evidence: the delete commits, unset and vacated, no fallback.
        assert (after.policy, after.status, after.link, after.evidence) == ("explicit", "unset", None, None)
        assert (after.promoted_from_row_id, after.promoted_at) == (None, None)
        assert after.vacated_from_row_id == b.id and after.vacated_at is not None
        assert after.initialisable is False
        change = "unset"
    assert [(c_[0], c_[1]) for c_ in events.calls] == [
        ("projects_changed", {"id": project_id, "runtime_link_removed": b.id,
                              "project_manager": {"change": change, "revision": 2}}),
    ]


def test_removing_the_last_pm_link_promotes_an_earlier_remaining_link(db: Path) -> None:
    project_id = _project("Earlier remaining")
    a, b, c, state = _crew(project_id)
    pm = _set(project_id, _expected(state), _cand(c)).state

    _remove(project_id, c.id, _promotion(pm, a))

    after = _get(project_id)
    assert (after.policy, after.status, after.link.link_row_id, after.revision) == ("explicit", "set", a.id, 2)

    # Any other remaining link is not R[0]: unset and vacated, never a guess.
    other = _project("Earlier remaining refused")
    a2, b2, c2, state2 = _crew(other)
    pm2 = _set(other, _expected(state2), _cand(c2)).state
    _remove(other, c2.id, _promotion(pm2, b2))
    refused = _get(other)
    assert (refused.status, refused.link, refused.vacated_from_row_id) == ("unset", None, c2.id)


def test_scoped_delete_of_the_pm_link_always_unsets(db: Path, events: _Events) -> None:
    from lens.schemas import RemoveScopedProjectRuntimeLinkArgs

    assert "promotion" not in RemoveScopedProjectRuntimeLinkArgs.model_fields
    project_id = _project("Scoped unset")
    first = _scoped_link(project_id, "planner")
    second = _scoped_link(project_id, "triager")
    state = _get(project_id)
    pm = _initialise(project_id, _expected(state), _cand(first)).state
    events.calls.clear()

    # Even a valid-looking promotion in the arguments never reaches storage.
    receipt = _remove_scoped(project_id, first.id, promotion=_promotion(pm, second))

    assert receipt.id == first.id
    after = _get(project_id)
    assert (after.policy, after.status, after.link, after.revision) == ("auto", "unset", None, 2)
    assert (after.vacated_from_row_id, after.initialisable) == (first.id, False)
    assert [(c[0], c[1]) for c in events.calls] == [
        ("projects_changed", {"id": project_id, "runtime_link_removed": first.id,
                              "project_manager": {"change": "unset", "revision": 2}}),
    ]


def test_the_scoped_path_cannot_be_handed_promotion_evidence(db: Path) -> None:
    from lens.domains.projects.crud import _delete_runtime_link
    from lens.schemas import ProjectManagerPromotion, RemoveScopedProjectRuntimeLinkArgs

    project_id = _project("Scoped guard")
    first = _scoped_link(project_id, "planner")
    second = _scoped_link(project_id, "triager")
    pm = _initialise(project_id, _expected(_get(project_id)), _cand(first)).state
    body = RemoveScopedProjectRuntimeLinkArgs(project_id=project_id, link_id=first.id, owner=_OWNER)

    with pytest.raises(RuntimeError, match="scoped runtime link path cannot carry"):
        _delete_runtime_link(
            body,
            owner=("lens.example", "agents"),
            promotion=ProjectManagerPromotion(**_promotion(pm, second)),
        )
    assert first.id in _link_ids(project_id)
    assert _get(project_id) == pm


def test_removing_another_link_never_changes_the_designation(db: Path, events: _Events) -> None:
    project_id = _project("Other link")
    a, b, c, state = _crew(project_id)
    pm = _initialise(project_id, _expected(state), _cand(a)).state
    rows = _pm_rows(db)
    events.calls.clear()

    _remove(project_id, c.id, _promotion(pm, b))
    _remove(project_id, state.link_set[0])  # the thread link
    _remove_scoped_target = _scoped_link(project_id, "scoped")
    events.calls.pop()
    _remove_scoped(project_id, _remove_scoped_target.id)

    assert _pm_rows(db) == rows
    after = _get(project_id)
    assert (after.revision, after.link.link_row_id, after.status) == (1, a.id, "set")
    assert after.vacated_from_row_id is None
    assert [payload for _n, payload, _r in events.calls] == [
        {"id": project_id, "runtime_link_removed": c.id},
        {"id": project_id, "runtime_link_removed": state.link_set[0]},
        {"id": project_id, "runtime_link_removed": _remove_scoped_target.id},
    ]


@pytest.mark.parametrize("policy", ["cleared", "unset auto", "no row", "vacated"])
def test_link_removals_change_nothing_without_a_stored_reference(db: Path, events: _Events, policy: str) -> None:
    project_id = _project(f"Nothing {policy}")
    a, b, c, state = _crew(project_id)
    if policy == "cleared":
        state = _clear(project_id, _expected(state)).state
    elif policy == "unset auto":
        state = _set(project_id, _expected(state), _cand(a)).state
        state = _reset(project_id, _expected(state)).state
    elif policy == "vacated":
        state = _set(project_id, _expected(state), _cand(c)).state
        _remove(project_id, c.id)
        state = _get(project_id)
        assert state.vacated_from_row_id == c.id
    rows = _pm_rows(db)
    events.calls.clear()

    _remove(project_id, a.id, _promotion(state, b))

    assert _pm_rows(db) == rows
    assert [payload for _n, payload, _r in events.calls] == [
        {"id": project_id, "runtime_link_removed": a.id},
    ]


def test_delete_then_readd_does_not_resurrect_the_designation(db: Path, events: _Events) -> None:
    project_id = _project("Readd")
    a = _link(project_id, "planner")
    b = _link(project_id, "triager")
    pm = _initialise(project_id, _expected(_get(project_id)), _cand(a)).state

    _remove(project_id, a.id)
    unset = _get(project_id)
    events.calls.clear()
    again = _link(project_id, "planner")

    assert again.id != a.id
    after = _get(project_id)
    assert after == unset.model_copy(update={"link_set": [b.id, again.id]})
    assert (after.status, after.link, after.revision) == ("unset", None, pm.revision + 1)
    assert (after.vacated_from_row_id, after.initialisable) == (a.id, False)
    assert all("project_manager" not in payload for _n, payload, _r in events.calls)
    # No reconnect-time recovery: the vacated designation does not initialise.
    assert _initialise(project_id, _expected(after), _cand(b)).code == "not_initialisable"
    # After an explicit reset, the re-added link is the newest, so it is not first.
    reset = _reset(project_id, _expected(after)).state
    assert _initialise(project_id, _expected(reset), _cand(again)).code == "not_first_link"
    assert _initialise(project_id, _expected(reset), _cand(b)).state.link.link_row_id == b.id


def test_delete_refusals_keep_the_existing_rules_and_change_nothing(db: Path, events: _Events) -> None:
    project_id = _project("Refusals")
    other_project = _project("Refusals other")
    a, b, _c, state = _crew(project_id)
    pm = _initialise(project_id, _expected(state), _cand(a)).state
    rows = _pm_rows(db)
    links = _link_ids(project_id)
    promotion = _promotion(pm, b)
    events.calls.clear()

    with pytest.raises(RuntimeError, match=f"project runtime link not found: {'0' * 32}"):
        _remove(project_id, "0" * 32, promotion)
    with pytest.raises(RuntimeError, match=f"project runtime link not found: {a.id}"):
        _remove(other_project, a.id, promotion)
    with pytest.raises(RuntimeError, match="project not found"):
        _remove("nosuchproject1", a.id, promotion)
    with pytest.raises(RuntimeError, match=f"project runtime link not found: {a.id}"):
        _remove_scoped(project_id, a.id)  # unstamped: not this owner's row
    with pytest.raises(RuntimeError, match="invalid candidate kind"):
        _remove(project_id, a.id, _promotion(pm, b, kind="Bad Kind"))

    assert _pm_rows(db) == rows
    assert _link_ids(project_id) == links
    assert events.calls == []


def test_link_delete_and_designation_change_commit_together(db: Path, events: _Events) -> None:
    project_id = _project("Atomic")
    a, b, _c, state = _crew(project_id)
    pm = _initialise(project_id, _expected(state), _cand(a)).state
    rows = _pm_rows(db)
    conn = _raw(db)
    try:
        conn.execute(
            "CREATE TRIGGER fail_link_delete BEFORE DELETE ON project_runtime_links"
            " BEGIN SELECT RAISE(ABORT, 'delete failed'); END"
        )
        conn.commit()
    finally:
        conn.close()
    events.calls.clear()

    with pytest.raises(sqlite3.IntegrityError, match="delete failed"):
        _remove(project_id, a.id, _promotion(pm, b))

    assert _pm_rows(db) == rows
    assert a.id in _link_ids(project_id)
    assert events.calls == []


# ---------------------------------------------------------------------------
# automatic promotion preserves the designation's source
# ---------------------------------------------------------------------------

_GW_B = "http://127.0.0.1:8766"  # a second Gateway: same kind, different source


def test_promotion_target_refuses_a_successor_from_another_source() -> None:
    """Ported review witness: a PM on gateway-a, the next same-kind link on
    gateway-b and evidence that matches gateway-b must not promote."""
    from lens.domains.projects.project_manager import (
        _Candidate,
        _Expected,
        _Link,
        _Promotion,
        _promotion_target,
        _Row,
    )

    a = _Link("a", "example.agent", "gateway-a", "agent-a", 1.0)
    b = _Link("b", "example.agent", "gateway-b", "agent-b", 2.0)
    c = _Link("c", "example.agent", "gateway-a", "agent-c", 3.0)
    row = _Row("auto", "a", "example.agent", "gateway-a", "agent-a", 1000, "gateway-a", 1, None, None, 1.0)
    links = [a, b, c]
    expected = _Expected(1, frozenset({"a", "b", "c"}), frozenset({"example.agent"}))
    other_source = _Candidate("b", "example.agent", "gateway-b", "agent-b", 2000, "gateway-b")

    assert _promotion_target(row, links, a, _Promotion(expected, other_source)) is None

    # Control: the next link of the same kind on the SAME source is accepted.
    same_source = _Candidate("c", "example.agent", "gateway-a", "agent-c", 2000, "gateway-a")
    assert _promotion_target(row, links, a, _Promotion(expected, same_source)) is same_source
    # Controls: a stale revision and evidence from another source still refuse.
    stale = _Expected(0, expected.link_set, expected.eligible_kinds)
    assert _promotion_target(row, links, a, _Promotion(stale, same_source)) is None
    mismatched = _Candidate("c", "example.agent", "gateway-a", "agent-c", 2000, "gateway-b")
    assert _promotion_target(row, links, a, _Promotion(expected, mismatched)) is None


@pytest.mark.parametrize(
    "case",
    [
        "other source next",
        "same source next",
        "same source after another source",
        "the other-source link in between",
        "stale revision",
        "evidence mismatch",
    ],
)
def test_removing_the_pm_link_never_promotes_across_sources(
    db: Path, events: _Events, case: str
) -> None:
    project_id = _project(f"Sources {case}")
    pm_link = _link(project_id, "planner")  # on _GW
    if case == "same source next" or case in {"stale revision", "evidence mismatch"}:
        successor = _link(project_id, "triager")
        between = None
    elif case == "other source next":
        successor = _link(project_id, "triager", source=_GW_B)
        between = None
    else:
        between = _link(project_id, "zoe", source=_GW_B)
        successor = _link(project_id, "triager")
    state = _get(project_id)
    pm = _initialise(project_id, _expected(state), _cand(pm_link)).state
    promotions = {
        "other source next": _promotion(pm, successor),
        "same source next": _promotion(pm, successor),
        "same source after another source": _promotion(pm, successor),
        "the other-source link in between": _promotion(pm, between) if between else None,
        "stale revision": {"expected": _expected(pm, designation_revision=0), "candidate": _cand(successor)},
        "evidence mismatch": _promotion(pm, successor, evidence_source=_GW_B),
    }
    events.calls.clear()

    _remove(project_id, pm_link.id, promotions[case])

    after = _get(project_id)
    assert (after.policy, after.revision) == ("auto", 2)
    promoted = case in {"same source next", "same source after another source"}
    if promoted:
        assert (after.status, after.link.link_row_id, after.link.source) == ("set", successor.id, _GW)
        assert after.promoted_from_row_id == pm_link.id
    else:
        assert (after.status, after.link, after.promoted_from_row_id) == ("unset", None, None)
    assert [payload.get("project_manager") for _n, payload, _r in events.calls] == [
        {"change": "promoted" if promoted else "unset", "revision": 2},
    ]


# ---------------------------------------------------------------------------
# eligible scope (trusted per-call assertion) and the initialisation lifecycle
# ---------------------------------------------------------------------------

_OTHER_AGENT = "example.other-agent"  # a second fixture kind the host declares eligible


def _vacate(db_path: Path, project_id: str, *, policy: str = "auto", revision: int = 2) -> None:
    """A row as a link removal without valid promotion leaves it (raw fixture)."""
    conn = _raw(db_path)
    try:
        conn.execute(
            "INSERT INTO project_manager (project_id, policy, revision, updated_at,"
            " vacated_from_row_id, vacated_at) VALUES (?, ?, ?, 5.0, 'gone-link', 4.0)",
            (project_id, policy, revision),
        )
        conn.commit()
    finally:
        conn.close()


@pytest.mark.parametrize("scope", [[_AGENT, _OTHER_AGENT], [_OTHER_AGENT, _AGENT]])
def test_initialise_takes_the_first_link_across_the_declared_eligible_kinds(
    db: Path, scope: list[str]
) -> None:
    project_id = _project(f"Across {'-'.join(scope)}")
    _link(project_id, "ops", kind=_THREAD)  # not declared eligible: never counts
    other = _link(project_id, "zoe", kind=_OTHER_AGENT)
    agent = _link(project_id, "planner")
    state = _get(project_id)

    later = _initialise(project_id, _expected(state, eligible_kinds=scope), _cand(agent))
    first = _initialise(project_id, _expected(state, eligible_kinds=scope), _cand(other))

    assert (later.status, later.code) == ("unavailable", "not_first_link")
    assert (first.status, first.state.link.link_row_id) == ("committed", other.id)

    # With only the agent kind declared, the agent link is the first.
    narrow = _project(f"Narrow {'-'.join(scope)}")
    _link(narrow, "zoe", kind=_OTHER_AGENT)
    only = _link(narrow, "planner")
    result = _initialise(narrow, _expected(_get(narrow), eligible_kinds=[_AGENT]), _cand(only))
    assert (result.status, result.state.link.link_row_id) == ("committed", only.id)


def test_initialise_cannot_skip_a_first_eligible_link_on_another_source(db: Path) -> None:
    project_id = _project("First elsewhere")
    _link(project_id, "planner", source=_GW_B)
    here = _link(project_id, "triager")
    state = _get(project_id)

    result = _initialise(project_id, _expected(state), _cand(here))

    assert (result.status, result.code) == ("unavailable", "not_first_link")
    assert _pm_rows(db) == []


def test_failed_initialise_attempts_do_not_consume_the_opportunity(db: Path, events: _Events) -> None:
    project_id = _project("Opportunity")
    a, b, state = _team(project_id)
    events.calls.clear()

    attempts = [
        _initialise(project_id, _expected(state)),
        _initialise(project_id, _expected(state), _cand(b)),
        _initialise(project_id, _expected(state), _cand(a, target_id="nobody")),
        _initialise(project_id, _expected(state, designation_revision=3), _cand(a)),
    ]

    assert [(r.status, r.code) for r in attempts] == [
        ("unavailable", "no_candidate"),
        ("unavailable", "not_first_link"),
        ("conflict", "candidate_mismatch"),
        ("conflict", "stale_revision"),
    ]
    assert all(r.state.initialisable for r in attempts)
    assert _pm_rows(db) == [] and events.calls == []
    chosen = _initialise(project_id, _expected(state), _cand(a))
    assert (chosen.status, chosen.state.initialisable) == ("committed", False)


def test_initialisable_is_derived_for_every_state(db: Path) -> None:
    project_id = _project("Derived")
    a, b, state = _team(project_id)
    assert state.initialisable is True
    auto = _initialise(project_id, _expected(state), _cand(a)).state
    explicit = _set(project_id, _expected(auto), _cand(b)).state
    cleared = _clear(project_id, _expected(explicit)).state
    reset = _reset(project_id, _expected(cleared)).state

    assert [s.initialisable for s in (auto, explicit, cleared, reset)] == [False, False, False, True]
    assert _get(project_id).initialisable is True


def test_a_vacated_designation_cannot_initialise_until_reset(db: Path, events: _Events) -> None:
    project_id = _project("Vacated")
    a, _b, _ = _team(project_id)
    _vacate(db, project_id)
    vacated = _get(project_id)
    assert (vacated.policy, vacated.status, vacated.initialisable) == ("auto", "unset", False)
    assert (vacated.vacated_from_row_id, vacated.vacated_at) == ("gone-link", 4000)
    rows = _pm_rows(db)
    events.calls.clear()

    refused = _initialise(project_id, _expected(vacated), _cand(a))
    assert (refused.status, refused.code) == ("unchanged", "not_initialisable")
    assert "removal" in refused.message
    assert _pm_rows(db) == rows and events.calls == []

    # reset_to_auto from auto + unset + vacated is a real commit.
    reset = _reset(project_id, _expected(vacated))
    assert (reset.status, reset.state.revision, reset.state.initialisable) == ("committed", 3, True)
    assert (reset.state.vacated_from_row_id, reset.state.vacated_at) == (None, None)
    assert [(c[1]["project_manager"]) for c in events.calls] == [{"change": "reset_to_auto", "revision": 3}]
    chosen = _initialise(project_id, _expected(reset.state), _cand(a))
    assert (chosen.status, chosen.state.link.link_row_id) == ("committed", a.id)


@pytest.mark.parametrize("policy", ["auto", "explicit"])
def test_explicit_set_and_clear_are_never_forbidden_by_a_vacated_record(db: Path, policy: str) -> None:
    project_id = _project(f"Vacated set {policy}")
    _a, b, _ = _team(project_id)
    _vacate(db, project_id, policy=policy)
    vacated = _get(project_id)

    chosen = _set(project_id, _expected(vacated), _cand(b))
    assert (chosen.status, chosen.state.policy, chosen.state.link.link_row_id) == ("committed", "explicit", b.id)
    assert chosen.state.vacated_from_row_id is None

    other = _project(f"Vacated clear {policy}")
    _team(other)
    _vacate(db, other, policy=policy)
    cleared = _clear(other, _expected(_get(other)))
    assert (cleared.status, cleared.state.policy, cleared.state.vacated_from_row_id) == ("committed", "cleared", None)


@pytest.mark.parametrize(
    ("label", "scope", "candidate_kind", "message"),
    [
        ("missing", None, None, "eligible_kinds is required"),
        ("empty", [], None, "eligible_kinds must list 1-16 kinds"),
        ("too many", [f"kind-{i}" for i in range(17)], None, "eligible_kinds must list 1-16 kinds"),
        ("duplicate", [_AGENT, _AGENT], None, "eligible_kinds contains duplicate kinds"),
        ("bad token", ["Bad Kind"], None, "invalid eligible_kinds entry"),
        ("outside", [_OTHER_AGENT], None, "candidate kind is not in expected eligible_kinds"),
    ],
)
def test_the_scope_is_required_and_bounded_for_initialise_and_set(
    db: Path, events: _Events, label: str, scope: list[str] | None, candidate_kind: str | None, message: str
) -> None:
    project_id = _project(f"Scope {label}")
    a, _b, state = _team(project_id)
    expected = _expected(state)
    if scope is None:
        del expected["eligible_kinds"]
    else:
        expected["eligible_kinds"] = scope
    events.calls.clear()

    with pytest.raises(RuntimeError, match=message):
        _initialise(project_id, expected, _cand(a))
    with pytest.raises(RuntimeError, match=message):
        _set(project_id, expected, _cand(a))
    assert _pm_rows(db) == [] and events.calls == []


def test_clear_and_reset_do_not_take_a_scope(db: Path) -> None:
    project_id = _project("No scope")
    a, _b, state = _team(project_id)
    chosen = _initialise(project_id, _expected(state), _cand(a)).state
    bare = {"designation_revision": chosen.revision, "link_set": list(chosen.link_set)}

    assert _clear(project_id, bare).status == "committed"
    bare["designation_revision"] += 1
    assert _reset(project_id, bare).status == "committed"


def test_the_scope_is_never_persisted_or_used_to_recompute_a_designation(db: Path, events: _Events) -> None:
    project_id = _project("Assertion")
    other = _link(project_id, "zoe", kind=_OTHER_AGENT)
    agent = _link(project_id, "planner")
    state = _get(project_id)
    chosen = _initialise(
        project_id, _expected(state, eligible_kinds=[_AGENT, _OTHER_AGENT]), _cand(other)
    ).state
    rows = _pm_rows(db)
    events.calls.clear()

    # A later, narrower declaration changes nothing on read or on initialise.
    again = _initialise(project_id, _expected(chosen, eligible_kinds=[_AGENT]), _cand(agent))
    assert (again.status, again.code) == ("unchanged", "not_initialisable")
    assert _get(project_id) == chosen
    assert _pm_rows(db) == rows and events.calls == []
    conn = _raw(db)
    try:
        columns = {str(row[1]) for row in conn.execute("PRAGMA table_info(project_manager)")}
    finally:
        conn.close()
    assert not any("kind" in column and column != "link_kind" for column in columns)


# ---------------------------------------------------------------------------
# promotion over the captured eligible scope, and the vacated record
# ---------------------------------------------------------------------------

def test_promotion_target_requires_a_scope_that_covers_the_designation() -> None:
    from lens.domains.projects.project_manager import (
        _Candidate,
        _Expected,
        _Link,
        _Promotion,
        _promotion_target,
        _Row,
    )

    a = _Link("a", "example.agent", "gw", "agent-a", 1.0)
    b = _Link("b", "example.agent", "gw", "agent-b", 2.0)
    row = _Row("auto", "a", "example.agent", "gw", "agent-a", 1000, "gw", 1, None, None, 1.0)
    candidate = _Candidate("b", "example.agent", "gw", "agent-b", 2000, "gw")
    ids = frozenset({"a", "b"})

    assert _promotion_target(row, [a, b], a, _Promotion(_Expected(1, ids), candidate)) is None
    outside = _Expected(1, ids, frozenset({"example.other"}))
    assert _promotion_target(row, [a, b], a, _Promotion(outside, candidate)) is None
    covering = _Expected(1, ids, frozenset({"example.agent"}))
    assert _promotion_target(row, [a, b], a, _Promotion(covering, candidate)) is candidate


@pytest.mark.parametrize("scope", [[_AGENT, _OTHER_AGENT], [_OTHER_AGENT, _AGENT]])
def test_promotion_takes_the_first_remaining_link_across_the_declared_kinds(
    db: Path, events: _Events, scope: list[str]
) -> None:
    def crew(name: str) -> tuple[str, Any, Any, Any, Any]:
        project_id = _project(name)
        _link(project_id, "ops", kind=_THREAD)            # outside the scope: never counts
        other = _link(project_id, "zoe", kind=_OTHER_AGENT)  # earliest eligible
        a = _link(project_id, "planner")
        b = _link(project_id, "triager")
        pm = _set(project_id, _expected(_get(project_id), eligible_kinds=scope), _cand(a)).state
        return project_id, other, a, b, pm

    project_id, other, a, b, pm = crew(f"Across promote {'-'.join(scope)}")
    _remove(project_id, a.id, {"expected": _expected(pm, eligible_kinds=scope), "candidate": _cand(other)})
    after = _get(project_id)
    assert (after.status, after.link.link_row_id, after.promoted_from_row_id) == ("set", other.id, a.id)

    project_id, other, a, b, pm = crew(f"Across refuse {'-'.join(scope)}")
    _remove(project_id, a.id, {"expected": _expected(pm, eligible_kinds=scope), "candidate": _cand(b)})
    after = _get(project_id)
    assert (after.status, after.link, after.vacated_from_row_id) == ("unset", None, a.id)

    # With only the agent kind declared, B is the first remaining eligible link.
    project_id, other, a, b, pm = crew(f"Across narrow {'-'.join(scope)}")
    _remove(project_id, a.id, {"expected": _expected(pm, eligible_kinds=[_AGENT]), "candidate": _cand(b)})
    assert _get(project_id).link.link_row_id == b.id


def test_promotion_needs_the_stored_kind_in_the_captured_scope(db: Path) -> None:
    project_id = _project("Stored kind")
    other = _link(project_id, "zoe", kind=_OTHER_AGENT)
    a = _link(project_id, "planner")
    pm = _set(project_id, _expected(_get(project_id)), _cand(a)).state

    _remove(project_id, a.id, {"expected": _expected(pm, eligible_kinds=[_OTHER_AGENT]), "candidate": _cand(other)})

    after = _get(project_id)
    assert (after.status, after.link, after.vacated_from_row_id) == ("unset", None, a.id)


@pytest.mark.parametrize(
    ("label", "message"),
    [
        ("candidate kind outside the scope", "candidate kind is not in expected eligible_kinds"),
        ("no scope", "eligible_kinds is required"),
    ],
)
def test_a_promotion_inconsistent_with_its_own_scope_refuses_the_delete(
    db: Path, events: _Events, label: str, message: str
) -> None:
    project_id = _project(f"Inconsistent {label}")
    a, b, _c, state = _crew(project_id)
    pm = _initialise(project_id, _expected(state), _cand(a)).state
    thread = _get_links(project_id)[0]
    if label == "no scope":
        promotion = _promotion(pm, b)
        del promotion["expected"]["eligible_kinds"]
    else:
        promotion = _promotion(pm, thread)
    rows = _pm_rows(db)
    links = _link_ids(project_id)
    events.calls.clear()

    with pytest.raises(RuntimeError, match=message):
        _remove(project_id, a.id, promotion)

    assert _pm_rows(db) == rows and _link_ids(project_id) == links and events.calls == []


def _get_links(project_id: str) -> list[Any]:
    from lens.domains.projects.crud import _read_project_runtime_links

    return sorted(_read_project_runtime_links(project_id), key=lambda link: (link.created_at, link.id))


def test_a_vacating_removal_ends_initialisation_until_an_explicit_reset(db: Path, events: _Events) -> None:
    project_id = _project("Vacating removal")
    a, b, _c, state = _crew(project_id)
    pm = _initialise(project_id, _expected(state), _cand(a)).state

    _remove(project_id, a.id)  # no evidence

    vacated = _get(project_id)
    assert (vacated.policy, vacated.status, vacated.revision) == ("auto", "unset", 2)
    assert (vacated.vacated_from_row_id, vacated.initialisable) == (a.id, False)
    assert vacated.vacated_at is not None
    events.calls.clear()
    # Reconnect or a later read never re-selects: initialise stays refused.
    for _ in range(2):
        refused = _initialise(project_id, _expected(vacated), _cand(b))
        assert (refused.status, refused.code) == ("unchanged", "not_initialisable")
    assert events.calls == []
    reset = _reset(project_id, _expected(vacated))
    assert (reset.status, reset.state.revision, reset.state.initialisable) == ("committed", 3, True)
    assert _initialise(project_id, _expected(reset.state), _cand(b)).state.link.link_row_id == b.id


# ---------------------------------------------------------------------------
# upgrade: a designation that predates removal tracking is reset-required
# ---------------------------------------------------------------------------

def _legacy_removal_unset(db_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[str, Any]:
    """Port of the review witness: a store at the slice-one schema where the
    predecessor's removal integration left an auto PM unset (revision 2,
    every reference, evidence and promotion field NULL, the link deleted)."""
    import lens.stores.project_manager_schema as pms_mod

    with monkeypatch.context() as patch:
        patch.setattr(pms_mod, "_PROJECT_MANAGER_OBJECTS", pms_mod._PROJECT_MANAGER_OBJECTS[:1])
        project_id = _project("Legacy unset")
        removed = _link(project_id, "planner")
        remaining = _link(project_id, "triager")
        conn = _raw(db_path)
        try:
            assert "vacated_from_row_id" not in {
                str(row[1]) for row in conn.execute("PRAGMA table_info(project_manager)")
            }
            # The predecessor's initialise, then its removal without promotion.
            conn.execute(
                "INSERT INTO project_manager (project_id, policy, link_row_id, link_kind, link_source,"
                " link_target_id, evidence_observed_at, evidence_source, revision, promoted_from_row_id,"
                " promoted_at, updated_at) VALUES (?, 'auto', ?, ?, ?, 'planner', 1000, ?, 1, NULL, NULL, 1.0)",
                (project_id, removed.id, _AGENT, _GW, _GW),
            )
            conn.execute(
                "UPDATE project_manager SET link_row_id = NULL, link_kind = NULL, link_source = NULL,"
                " link_target_id = NULL, evidence_observed_at = NULL, evidence_source = NULL,"
                " revision = 2, updated_at = 2.0 WHERE project_id = ?",
                (project_id,),
            )
            conn.execute("DELETE FROM project_runtime_links WHERE id = ?", (removed.id,))
            conn.commit()
        finally:
            conn.close()
    return project_id, remaining


def test_an_upgraded_legacy_unset_designation_does_not_initialise(
    db: Path, events: _Events, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_id, remaining = _legacy_removal_unset(db, monkeypatch)
    events.calls.clear()

    state = _get(project_id)  # the first connection after the upgrade migrates

    assert (state.policy, state.status, state.revision, state.link) == ("auto", "unset", 2, None)
    # The removed link and its time are unknown: nothing is invented.
    assert (state.vacated_from_row_id, state.vacated_at) == (None, None)
    assert state.initialisable is False  # the finding: it read True after the upgrade
    assert state.reset_required is True
    rows = _pm_rows(db)

    refused = _initialise(project_id, _expected(state), _cand(remaining))

    assert (refused.status, refused.code) == ("unchanged", "not_initialisable")
    assert "reset" in refused.message and "removal" in refused.message
    assert refused.state == state
    assert _pm_rows(db) == rows and events.calls == []


def test_an_explicit_reset_makes_an_upgraded_designation_initialisable_and_stays_so(
    db: Path, events: _Events, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    project_id, remaining = _legacy_removal_unset(db, monkeypatch)
    legacy = _get(project_id)

    reset = _reset(project_id, _expected(legacy))

    assert (reset.status, reset.state.revision) == ("committed", 3)
    assert (reset.state.initialisable, reset.state.reset_required) == (True, False)
    # Reopening the store never marks the row again.
    _connect_ui_cache_db().close()
    _connect_ui_cache_db().close()
    assert _get(project_id) == reset.state
    chosen = _initialise(project_id, _expected(reset.state), _cand(remaining))
    assert (chosen.status, chosen.state.link.link_row_id) == ("committed", remaining.id)


@pytest.mark.parametrize("verb", ["set", "clear"])
def test_explicit_set_and_clear_leave_the_reset_required_state(
    db: Path, monkeypatch: pytest.MonkeyPatch, verb: str
) -> None:
    project_id, remaining = _legacy_removal_unset(db, monkeypatch)
    legacy = _get(project_id)

    result = (
        _set(project_id, _expected(legacy), _cand(remaining))
        if verb == "set"
        else _clear(project_id, _expected(legacy))
    )

    assert (result.status, result.state.revision, result.state.reset_required) == ("committed", 3, False)
    assert result.state.policy == ("explicit" if verb == "set" else "cleared")


def test_rows_written_after_the_upgrade_keep_their_semantics(db: Path) -> None:
    from lens.stores.scaffold_cache import _connect_ui_cache_db

    project_id = _project("Post upgrade")
    a, _b, state = _team(project_id)
    assert (state.initialisable, state.reset_required) == (True, False)  # no row yet
    auto = _initialise(project_id, _expected(state), _cand(a)).state
    reset = _reset(project_id, _expected(auto)).state

    _connect_ui_cache_db().close()

    after = _get(project_id)
    assert after == reset
    assert (after.initialisable, after.reset_required) == (True, False)

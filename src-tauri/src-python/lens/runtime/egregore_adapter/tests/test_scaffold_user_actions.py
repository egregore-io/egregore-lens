from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from lens.json_safety import transport_truncation_marker
from lens.runtime.egregore_adapter.scaffolds import Scaffolds


class _Result:
    def __init__(self, *, success: bool, message: str = "ok") -> None:
        self.success = success
        self.message = message

    def model_dump(self, *, mode: str) -> dict[str, object]:
        assert mode == "json"
        return {"success": self.success, "message": self.message}


class _Session:
    def __init__(self, *, execute: bool = True) -> None:
        self.actions: list[dict[str, str]] = []
        self.failed = False
        self.execute = execute

    @asynccontextmanager
    async def filesystem_action(self, operation_id: str, **metadata):
        self.actions.append({"operation_id": operation_id, **metadata})
        try:
            yield SimpleNamespace(execute=self.execute)
        except BaseException:
            self.failed = True
            raise


class _Agent:
    def __init__(self, session: _Session) -> None:
        self._session = session

    def session(self) -> _Session:
        return self._session


class _Scaffold:
    type = "file_manager"

    def __init__(self, result: _Result) -> None:
        self.state = SimpleNamespace(value="before")
        self._result = result

    def _serialize_state_for_persistence(self, state) -> dict[str, object]:
        return {"value": state.value}

    def _restore_state_from_persistence(self, payload) -> None:
        self.state = SimpleNamespace(value=payload["value"])

    def write(self, **_params) -> _Result:
        self.state.value = "after"
        return self._result


@pytest.mark.asyncio
async def test_user_file_write_runs_inside_the_session_capture() -> None:
    session = _Session()
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(
        agent_id="agent-1",
        _agent=_Agent(session),
        runtime={"scaffolds": [scaffold]},
    )

    result = await Scaffolds(lens).invoke(
        "file_manager",
        "write",
        {"path": "/repo/app.ts", "content": "changed"},
    )

    assert result["result"]["success"] is True
    assert session.actions[0]["scaffold_key"] == "file_manager"
    assert session.actions[0]["operation_id"]
    assert scaffold.state.value == "after"


@pytest.mark.asyncio
async def test_failed_file_write_rejects_and_aborts_the_session_capture() -> None:
    session = _Session()
    scaffold = _Scaffold(_Result(success=False, message="write denied"))
    lens = SimpleNamespace(
        agent_id="agent-1",
        _agent=_Agent(session),
        runtime={"scaffolds": [scaffold]},
    )

    with pytest.raises(RuntimeError, match="write denied"):
        await Scaffolds(lens).invoke(
            "file_manager",
            "write",
            {"path": "/repo/app.ts", "content": "changed"},
        )
    assert session.failed is True
    assert scaffold.state.value == "before"


@pytest.mark.asyncio
async def test_user_file_write_reuses_the_frontend_action_id() -> None:
    session = _Session()
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(
        agent_id="agent-1",
        _agent=_Agent(session),
        runtime={"scaffolds": [scaffold]},
    )

    await Scaffolds(lens).invoke(
        "file_manager",
        "write",
        {"path": "/repo/app.ts", "content": "changed"},
        action_id="action-1",
    )

    assert session.actions == [
        {"operation_id": "action-1", "scaffold_key": "file_manager"}
    ]


@pytest.mark.asyncio
async def test_committed_replay_skips_the_mutation_body() -> None:
    session = _Session(execute=False)
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(
        agent_id="agent-1",
        _agent=_Agent(session),
        runtime={"scaffolds": [scaffold]},
    )

    result = await Scaffolds(lens).invoke(
        "file_manager",
        "write",
        {"path": "/repo/app.ts", "content": "changed"},
        action_id="action-1",
    )

    assert scaffold.state.value == "before"
    assert result["result"] == {"replayed": True, "action_id": "action-1"}


@pytest.mark.asyncio
async def test_file_mutation_fails_closed_without_the_session_action_seam() -> None:
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(
        agent_id="agent-1",
        _agent=_Agent(SimpleNamespace()),
        runtime={"scaffolds": [scaffold]},
    )

    with pytest.raises(RuntimeError, match="requires the session PACT action seam"):
        await Scaffolds(lens).invoke(
            "file_manager",
            "write",
            {"path": "/repo/app.ts", "content": "changed"},
        )
    assert scaffold.state.value == "before"


# --- T-517: a UI write carrying the bridge's truncation note -----------------
# (Bravo's holds of 68a604e9: the guard must open nothing, and must not run before
# the session's filesystem seam admits the action or on a committed replay.)


def _recording_open(monkeypatch, path):
    import builtins

    opened: list[str] = []
    original_open = builtins.open

    def record_open(requested, *args, **kwargs):
        if str(requested) == str(path):
            opened.append(str(requested))
        return original_open(requested, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", record_open)
    return opened


@pytest.mark.asyncio
async def test_marked_refusal_never_reads_a_raw_path_without_session_authority(tmp_path, monkeypatch) -> None:
    path = tmp_path / "illustrative-outside-root.md"
    path.write_text("fixture", encoding="utf-8")
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(_agent=_Agent(SimpleNamespace()), runtime={"scaffolds": [scaffold]})
    opened = _recording_open(monkeypatch, path)

    with pytest.raises(RuntimeError, match="PACT action seam"):
        await Scaffolds(lens).invoke("file_manager", "write", {
            "path": str(path), "content": "short" + transport_truncation_marker(1),
        })
    assert opened == []
    assert scaffold.state.value == "before"
    assert path.read_text(encoding="utf-8") == "fixture"


@pytest.mark.asyncio
async def test_committed_replay_of_literal_marker_needs_no_current_file(tmp_path) -> None:
    session = _Session(execute=False)
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(_agent=_Agent(session), runtime={"scaffolds": [scaffold]})
    response = await Scaffolds(lens).invoke("file_manager", "write", {
        "path": str(tmp_path / "file-no-longer-present.md"),
        "content": "literal example" + transport_truncation_marker(1),
    }, action_id="already-committed")
    assert response["result"] == {"replayed": True, "action_id": "already-committed"}
    assert session.failed is False
    assert scaffold.state.value == "before"


@pytest.mark.asyncio
async def test_an_executing_shortened_write_is_refused_inside_the_seam_and_opens_nothing(tmp_path, monkeypatch) -> None:
    path = tmp_path / "plan.md"
    path.write_text("whole plan\n", encoding="utf-8")
    session = _Session()
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(_agent=_Agent(session), runtime={"scaffolds": [scaffold]})
    opened = _recording_open(monkeypatch, path)

    with pytest.raises(RuntimeError, match="shortened preview"):
        await Scaffolds(lens).invoke("file_manager", "write", {
            "path": str(path), "content": "whole" + transport_truncation_marker(5),
        }, action_id="shortened")
    assert [action["operation_id"] for action in session.actions] == ["shortened"]
    assert session.failed is True  # the seam saw the refusal; nothing was written
    assert scaffold.state.value == "before"
    assert opened == []
    assert path.read_text(encoding="utf-8") == "whole plan\n"


@pytest.mark.asyncio
async def test_an_ordinary_write_still_executes() -> None:
    session = _Session()
    scaffold = _Scaffold(_Result(success=True))
    lens = SimpleNamespace(_agent=_Agent(session), runtime={"scaffolds": [scaffold]})
    result = await Scaffolds(lens).invoke("file_manager", "write", {"path": "/repo/plan.md", "content": "# whole plan\n"})
    assert result["result"]["success"] is True
    assert scaffold.state.value == "after"

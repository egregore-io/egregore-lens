from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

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

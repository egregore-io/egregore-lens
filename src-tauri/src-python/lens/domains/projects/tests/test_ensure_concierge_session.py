"""Guard test for projects.ensure_project_concierge_session.

The concierge is the project's OWN durable, per-project session — separate from
its chat sessions and excluded from the status digest. This test drives the
ensure path against a tmp SQLite DB + tmp sessions root with a faked runtime and
an in-memory ProfileStore; it asserts the session is minted, tagged as
concierge, and that a second call is idempotent (no second session minted).
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from lens.runtime.command import _REGISTRY


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _MemProfileStore:
    """In-memory ProfileStore — no profiles-root I/O."""

    _profiles: dict[str, dict[str, Any]] = {}

    def read_profile(self, pid: str) -> dict[str, Any] | None:
        return self._profiles.get(pid)

    def read_scaffold_profile(self, pid: str) -> dict[str, Any] | None:
        return None

    def write_profile(self, pid: str, data: dict[str, Any], *, sync_to_egregore: bool | None = None) -> None:
        self._profiles[pid] = dict(data)


def _wire(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.stores.scaffold_cache as sc_mod
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)

    sessions_root = tmp_path / "sessions"
    sessions_root.mkdir(parents=True, exist_ok=True)
    import lens.appspace as appspace_mod
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(appspace_mod, "SESSIONS_ROOT", sessions_root)
    # session_admin binds SESSIONS_ROOT at import; repoint it too.
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", sessions_root)

    import lens.domains.projects._helpers as helpers_mod
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)

    for mod in ("crud", "concierge"):
        monkeypatch.setattr(
            f"lens.domains.projects.{mod}.install_frontend_log_handler",
            lambda *a, **k: None,
        )
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)

    # No live runtime for any session.
    class _FakeRegistry:
        @staticmethod
        def active_task(session_id: str | None) -> None:
            return None

        @staticmethod
        def agent_for(session_id: str | None) -> None:
            return None

    import lens.runtime.egregore_adapter as adapter_mod
    monkeypatch.setattr(adapter_mod, "runtime_registry", _FakeRegistry, raising=False)

    # In-memory profiles — no profiles-root writes.
    _MemProfileStore._profiles = {}
    monkeypatch.setattr("lens.domains.profiles.store.ProfileStore", _MemProfileStore)
    monkeypatch.setattr(
        "lens.domains.profiles.normalize.normalise_profile_bundle",
        lambda pid, data, reader: data,
    )

    return sessions_root


def test_registers_wire_name() -> None:
    from lens.domains.projects.service import ProjectsService
    ProjectsService()
    assert "projects.ensure_project_concierge_session" in _REGISTRY


def test_ensure_missing_project_raises(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _wire(tmp_path, monkeypatch)
    from lens.domains.projects.concierge import ensure_project_concierge_session_impl
    from lens.schemas import ProjectConciergeSessionArgs

    with pytest.raises(RuntimeError, match="project not found"):
        _run(ensure_project_concierge_session_impl(
            ProjectConciergeSessionArgs(project_id="ghost"), _FakeHandle()
        ))


def test_ensure_mints_then_is_idempotent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    handle = _FakeHandle()
    sessions_root = _wire(tmp_path, monkeypatch)

    from lens.domains.projects.crud import create_project_impl
    from lens.domains.projects.concierge import (
        _find_project_concierge_session,
        ensure_project_concierge_session_impl,
    )
    from lens.schemas import CreateProjectArgs, ProjectConciergeSessionArgs

    project = _run(create_project_impl(CreateProjectArgs(name="Concierge Project"), handle))

    first = _run(ensure_project_concierge_session_impl(
        ProjectConciergeSessionArgs(project_id=project.id), handle
    ))
    # The minted session is tagged as the durable concierge.
    assert first.terminal_chat_kind == "concierge"
    assert (first.profile_id or "").startswith("project-concierge:")
    # Meta on disk carries the concierge terminal-chat-state + profile binding.
    meta = json.loads((sessions_root / first.id / "meta.json").read_text())
    assert meta["terminal_chat_state"]["kind"] == "concierge"
    assert meta["profile_id"] == f"project-concierge:{project.id}"

    # The finder locates the durable concierge regardless of the provider gate.
    found = _find_project_concierge_session(project.id)
    assert found is not None and found.id == first.id

    # Count concierge session dirs directly (the finder's own scope).
    def _concierge_dir_count() -> int:
        return sum(
            1
            for child in sessions_root.iterdir()
            if child.is_dir()
            and (child / "meta.json").exists()
            and json.loads((child / "meta.json").read_text()).get("profile_id", "").startswith(
                "project-concierge:"
            )
        )

    assert _concierge_dir_count() == 1

    # Second call returns the SAME session — no new mint.
    second = _run(ensure_project_concierge_session_impl(
        ProjectConciergeSessionArgs(project_id=project.id), handle
    ))
    assert second.id == first.id
    assert _concierge_dir_count() == 1

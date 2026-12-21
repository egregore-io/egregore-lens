"""regression tests: versioned per-member extra instructions with author, time, and history."""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from lens_nexus_plugin.agent_config import (
    MAX_INSTRUCTIONS_HISTORY,
    AgentConfigStore,
)
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import (
    NexusAgentConfigReadArgs,
    NexusAgentConfigSetScopeArgs,
)


class _MemStorage:
    def __init__(self, initial: dict[str, Any] | None = None) -> None:
        self._data: dict[str, Any] = dict(initial or {})

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


class _FakeHost:
    def __init__(self, storage_dir: Path, initial: dict[str, Any] | None = None) -> None:
        self.storage_dir = storage_dir
        self.storage = _MemStorage(initial)
        self.commands: dict[str, Any] = {}

    def command(self, fn: Any, name: str | None = None) -> Any:
        self.commands[name or fn.__name__] = fn
        return fn


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_member_instructions_versioning_author_time_history_clear_and_restore(tmp_path: Path) -> None:
    store = AgentConfigStore(_MemStorage())
    scope = "project:proj-nexus/agent:a_auditor"

    # Initial read: no instructions, no meta, empty history
    eff0 = store.resolve_effective_view(harness="claude", project="proj-nexus", agent_id="a_auditor")
    assert eff0["memberInstructions"] is None
    assert eff0["memberInstructionsMeta"] is None
    assert eff0["memberInstructionsHistory"] == []

    # Save revision 1
    store.set_scope(
        scope,
        instructions="Always run offline cargo tests first.",
        instructions_author="Overseer",
        now=1_700_000_000.0,
    )
    eff1 = store.resolve_effective_view(harness="claude", project="proj-nexus", agent_id="a_auditor")
    assert eff1["memberInstructions"] == "Always run offline cargo tests first."
    meta1 = eff1["memberInstructionsMeta"]
    assert meta1 is not None
    assert meta1["seq"] == 1
    assert meta1["by"] == "Overseer"
    assert meta1["at"] == 1_700_000_000_000
    assert meta1["versionCount"] == 1
    assert meta1["versionId"].startswith("v1-")
    assert len(eff1["memberInstructionsHistory"]) == 1
    assert eff1["memberInstructionsHistory"][0]["body"] == "Always run offline cargo tests first."

    # Idempotent save of identical text does NOT create a duplicate version
    store.set_scope(
        scope,
        instructions="Always run offline cargo tests first.",
        instructions_author="Overseer",
        now=1_700_000_050.0,
    )
    eff1b = store.resolve_effective_view(harness="claude", project="proj-nexus", agent_id="a_auditor")
    assert eff1b["memberInstructionsMeta"]["seq"] == 1
    assert len(eff1b["memberInstructionsHistory"]) == 1

    # Save revision 2 with optimistic concurrency guard (expected_instructions_version)
    with pytest.raises(ValueError, match="changed since you opened them"):
        store.set_scope(
            scope,
            instructions="Stale edit",
            expected_instructions_version="v0-stale",
            now=1_700_000_100.0,
        )

    store.set_scope(
        scope,
        instructions="Always run offline cargo tests and tsc before review.",
        instructions_author="Coordinator",
        expected_instructions_version=meta1["versionId"],
        now=1_700_000_200.0,
    )
    eff2 = store.resolve_effective_view(harness="claude", project="proj-nexus", agent_id="a_auditor")
    assert eff2["memberInstructionsMeta"]["seq"] == 2
    assert eff2["memberInstructionsMeta"]["by"] == "Coordinator"
    assert eff2["memberInstructionsMeta"]["at"] == 1_700_000_200_000
    assert eff2["memberInstructionsMeta"]["versionCount"] == 2
    # Newest-first ordering (revision 2, then revision 1)
    assert [v["seq"] for v in eff2["memberInstructionsHistory"]] == [2, 1]
    assert eff2["memberInstructionsHistory"][1]["by"] == "Overseer"

    # Clearing instructions records revision 3 (empty body) and sets hasMemberOverrides=False while keeping history!
    store.set_scope(
        scope,
        clear_instructions=True,
        instructions_author="Overseer",
        now=1_700_000_300.0,
    )
    eff3 = store.resolve_effective_view(harness="claude", project="proj-nexus", agent_id="a_auditor")
    assert eff3["memberInstructions"] is None
    assert eff3["hasMemberOverrides"] is False
    assert eff3["provenance"]["instructions"]["hasMemberInstructions"] is False
    assert eff3["memberInstructionsMeta"]["seq"] == 3
    assert eff3["memberInstructionsMeta"]["size"] == 0
    assert [v["seq"] for v in eff3["memberInstructionsHistory"]] == [3, 2, 1]

    # Restoring revision 1 body creates revision 4 cleanly
    first_body = eff3["memberInstructionsHistory"][-1]["body"]
    store.set_scope(
        scope,
        instructions=first_body,
        instructions_author="Overseer",
        now=1_700_000_400.0,
    )
    eff4 = store.resolve_effective_view(harness="claude", project="proj-nexus", agent_id="a_auditor")
    assert eff4["memberInstructions"] == first_body
    assert eff4["memberInstructionsMeta"]["seq"] == 4
    assert eff4["hasMemberOverrides"] is True

    # Reset wipes scope including history
    store.set_scope(scope, reset=True)
    eff_reset = store.resolve_effective_view(harness="claude", project="proj-nexus", agent_id="a_auditor")
    assert eff_reset["memberInstructions"] is None
    assert eff_reset["memberInstructionsMeta"] is None
    assert eff_reset["memberInstructionsHistory"] == []


def test_member_instructions_history_bounded_and_backend_rpc_roundtrip(tmp_path: Path, monkeypatch) -> None:
    host = _FakeHost(tmp_path / "plugin-data")
    backend = NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", lambda: tmp_path / "lens-home")
    scope = "project:proj-lens/agent:a_designer"

    for i in range(1, MAX_INSTRUCTIONS_HISTORY + 6):
        _run(
            backend.agent_config_set_scope(
                NexusAgentConfigSetScopeArgs(
                    scope=scope,
                    instructions=f"Revision {i} guidance",
                    instructionsAuthor="Overseer",
                ),
                object(),
            )
        )

    read_res = _run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(harness="claude", project="proj-lens", agentId="a_designer"),
            object(),
        )
    )
    eff = read_res.effective
    assert eff["memberInstructions"] == f"Revision {MAX_INSTRUCTIONS_HISTORY + 5} guidance"
    assert eff["memberInstructionsMeta"]["seq"] == MAX_INSTRUCTIONS_HISTORY + 5
    assert eff["memberInstructionsMeta"]["versionCount"] == MAX_INSTRUCTIONS_HISTORY
    assert len(eff["memberInstructionsHistory"]) == MAX_INSTRUCTIONS_HISTORY
    assert eff["memberInstructionsHistory"][0]["seq"] == MAX_INSTRUCTIONS_HISTORY + 5
    assert eff["memberInstructionsHistory"][-1]["seq"] == 6

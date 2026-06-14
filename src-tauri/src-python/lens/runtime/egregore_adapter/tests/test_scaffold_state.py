"""Phase 6a: read_scaffold_state — consume the appspace state authority (PULL).

Mocks ``resolve_state_manager`` so the test runs without a live appspace; asserts
lens reads the authoritative state and does not re-derive.
"""
from types import SimpleNamespace

import egregore.core.appspace.state as state_mod

from lens.runtime.egregore_adapter import scaffolds as sc


def test_read_scaffold_state_consumes_state_manager(monkeypatch):
    class _Mgr:
        def get_scaffold_state(self, sid, key):
            return {"history": ["ls"]} if (sid, key) == ("s1", "shell") else None

    monkeypatch.setattr(state_mod, "resolve_state_manager", lambda name: _Mgr())
    assert sc.read_scaffold_state("s1", "shell") == {"history": ["ls"]}
    assert sc.read_scaffold_state("s1", "nope") is None


def test_read_scaffold_state_serializes_pydantic(monkeypatch):
    live = SimpleNamespace(model_dump=lambda mode="json": {"x": 1})
    monkeypatch.setattr(
        state_mod,
        "resolve_state_manager",
        lambda name: SimpleNamespace(get_scaffold_state=lambda sid, key: live),
    )
    assert sc.read_scaffold_state("s1", "shell") == {"x": 1}

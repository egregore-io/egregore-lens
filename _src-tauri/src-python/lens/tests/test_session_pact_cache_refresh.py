from types import SimpleNamespace

from lens import appspace
from lens.bridge_parts import sessions


def test_refresh_cached_agent_reopens_session_pact(monkeypatch, tmp_path):
    session_id = "session-a"
    pact_path = tmp_path / session_id / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pact_path.write_bytes(b"PACT")
    seen: list[str] = []

    class History:
        def load_history(self, path: str) -> bool:
            seen.append(path)
            return True

    cached = SimpleNamespace(
        _agent=SimpleNamespace(
            history=History(),
            context=SimpleNamespace(),
        )
    )

    monkeypatch.setattr(appspace, "SESSIONS_ROOT", tmp_path)

    assert sessions._refresh_cached_agent_from_session_pact(cached, session_id) is True
    assert seen == [str(pact_path)]

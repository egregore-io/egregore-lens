from pathlib import Path
from types import SimpleNamespace

from lens.context_artifact_reader import pact_projection as pp


def _make_session_pact(root: Path, session_id: str) -> None:
    pact_dir = root / session_id / "pact"
    pact_dir.mkdir(parents=True)
    (pact_dir / "session.pact").write_bytes(b"PACT-FAKE-BYTES")


def test_stream_uses_read_handle_instead_of_native_ext_for_current_surface(
    tmp_path,
    monkeypatch,
):
    session_id = "sess-current"
    _make_session_pact(tmp_path, session_id)
    stream_calls: list[dict] = []

    class Handle:
        def stream(self, **kwargs):
            stream_calls.append(kwargs)
            return {
                "schema": "pact.stream.v1",
                "mode": "current_surface",
                "source": "held_tree",
                "rows": [{"row_id": "row-1", "seq": 0}],
                "head": {"pact_path": str(tmp_path / session_id / "pact" / "session.pact")},
                "position": {"total_rows": 1},
            }

    open_calls: list[tuple[Path | str, str | None]] = []

    def fake_open(path: Path | str, branch_id: str | None = None):
        open_calls.append((path, branch_id))
        return Handle()

    monkeypatch.setattr(pp, "_open_pact_read_handle", fake_open)

    stream = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        mode="current_surface",
        anchor_row_id="row-0",
        anchor_seq=0,
        direction="after",
        limit=42,
    )

    assert stream["schema"] == "pact.stream.v1"
    assert stream["session_id"] == session_id
    assert stream["source"] == "held_tree"
    assert stream["rows"][0]["row_id"] == "row-1"
    assert open_calls == [(tmp_path / session_id / "pact" / "session.pact", None)]
    assert stream_calls == [
        {
            "mode": "current_surface",
            "anchor_row_id": "row-0",
            "anchor_seq": 0,
            "direction": "after",
            "limit": 42,
        }
    ]


def test_stream_scopes_read_handle_to_agent_branch(tmp_path, monkeypatch):
    session_id = "sess-current"
    _make_session_pact(tmp_path, session_id)
    stream_calls: list[dict] = []
    project_calls: list[dict] = []

    open_calls: list[tuple[Path | str, str | None]] = []

    class Handle:
        def __init__(self, branch_id: str | None):
            self._branch_id = branch_id

        def stream(self, **kwargs):
            stream_calls.append(kwargs)
            return {
                "schema": "pact.stream.v1",
                "mode": "current_surface",
                "source": "held_tree",
                "branch_id": self._branch_id,
                "rows": [{"row_id": "row-1", "seq": 0}],
                "head": {"pact_path": str(tmp_path / session_id / "pact" / "session.pact")},
                "position": {"total_rows": 1},
            }

        def project(self, **kwargs):
            project_calls.append(kwargs)
            return {
                "schema": "pact.projection.v1",
                "branch_id": self._branch_id,
                "branch": {"tree": {"componentType": "root", "children": []}},
            }

    def fake_open(path: Path | str, branch_id: str | None = None):
        open_calls.append((path, branch_id))
        return Handle(branch_id)

    monkeypatch.setattr(pp, "_open_pact_read_handle", fake_open)

    stream = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        mode="current_surface",
        agent_id="sub-1234",
        direction="before",
        limit=80,
    )

    assert open_calls == [(tmp_path / session_id / "pact" / "session.pact", "sub-1234")]
    assert stream["branch_id"] == "sub-1234"
    assert stream_calls == [
        {
            "mode": "current_surface",
            "anchor_row_id": None,
            "anchor_seq": None,
            "direction": "before",
            "limit": 80,
        }
    ]


def test_activity_surface_stream_returns_lens_ui_rows_not_engine_rows(
    tmp_path,
    monkeypatch,
):
    """Chat consumers need kind=message/tool_call rows; the raw engine stream
    only carries node/activity rows, so activity_surface must window the
    projection row-builder output (regression: lens 963f6f8 hydrated 0 rows)."""

    session_id = "sess-activity"
    _make_session_pact(tmp_path, session_id)

    def fake_projection(sid, *, sessions_root, agent_id=None, row_source="pact"):
        assert sid == session_id
        assert agent_id is None
        return {
            "session_id": sid,
            "cycle": 3,
            "revision": 7,
            "chat_rows": [
                {"id": "m1", "role": "user", "content": "hi", "timestamp": 1},
                {"id": "m2", "role": "assistant", "content": "hello", "timestamp": 2},
            ],
            "tool_rows": [],
        }

    monkeypatch.setattr(pp, "lens_ui_projection_from_artifacts", fake_projection)

    def fail_open(_path, _branch_id=None):
        raise AssertionError("activity_surface must not hit the raw engine stream")

    monkeypatch.setattr(pp, "_open_pact_read_handle", fail_open)

    stream = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        mode="activity_surface",
        direction="before",
        limit=80,
    )

    assert stream["session_id"] == session_id
    rows = stream["rows"]
    assert [row["kind"] for row in rows] == ["message", "message"]
    assert rows[0]["payload"]["message"]["content"] == "hi"
    assert rows[1]["payload"]["message"]["role"] == "assistant"
    assert stream["position"]["total_rows"] == 2
    assert rows[0]["cursor"]["revision"] == 7


def test_trace_probe_without_query_is_silent(monkeypatch):
    import pactree

    debug_calls = []
    monkeypatch.setattr(pactree, "file", SimpleNamespace(), raising=False)
    monkeypatch.setattr(pp.logger, "debug", lambda *args, **kwargs: debug_calls.append(args))

    assert pp._trace_rows_from_pact_file("/tmp/missing-query.pact") == []
    assert debug_calls == []


def test_pact_stream_without_canonical_pact_path_returns_empty_window(tmp_path):
    session_id = "legacy-restored"
    session_dir = tmp_path / session_id
    session_dir.mkdir()
    (session_dir / "head.json").write_text("{}", encoding="utf-8")

    stream = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        mode="activity_surface",
        direction="before",
        limit=80,
    )

    assert stream["schema"] == "pact.stream.v1"
    assert stream["rows"] == []
    assert stream["position"]["total_rows"] == 0
    assert stream["head"]["pact_path"].endswith("legacy-restored/pact/session.pact")

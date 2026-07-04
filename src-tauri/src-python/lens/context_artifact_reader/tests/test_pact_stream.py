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

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda _path: Handle())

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
    assert stream_calls == [
        {
            "mode": "current_surface",
            "anchor_row_id": "row-0",
            "anchor_seq": 0,
            "direction": "after",
            "limit": 42,
        }
    ]


def test_activity_surface_stream_uses_read_handle_not_native_transaction_stream(
    tmp_path,
    monkeypatch,
):
    session_id = "sess-activity"
    _make_session_pact(tmp_path, session_id)

    class Handle:
        def stream(self, **_kwargs):
            return {
                "schema": "pact.stream.v1",
                "mode": "activity_surface",
                "source": "held_tree",
                "rows": [{"row_id": "message:m1", "seq": 0}],
                "position": {"total_rows": 1},
            }

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda _path: Handle())

    stream = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        mode="activity_surface",
        direction="before",
        limit=80,
    )

    assert stream["session_id"] == session_id
    assert stream["rows"][0]["row_id"] == "message:m1"
    assert stream["position"]["total_rows"] == 1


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

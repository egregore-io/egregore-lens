from pathlib import Path
from types import SimpleNamespace

from lens.context_artifact_reader import pact_projection as pp


def _make_session_pact(root: Path, session_id: str) -> None:
    pact_dir = root / session_id / "pact"
    pact_dir.mkdir(parents=True)
    (pact_dir / "session.pact").write_bytes(b"PACT-FAKE-BYTES")


def test_activity_surface_stream_skips_native_transaction_stream(tmp_path, monkeypatch):
    session_id = "sess-activity"
    _make_session_pact(tmp_path, session_id)
    native_calls: list[str] = []

    class NativeExt:
        def pact_stream_from_file(self, *_args, **_kwargs):
            native_calls.append("pact_stream_from_file")
            return "{}"

    monkeypatch.setattr(pp, "_load_ext_mod", lambda: NativeExt())
    monkeypatch.setattr(
        pp,
        "lens_ui_projection_from_artifacts",
        lambda *_args, **_kwargs: {
            "cycle": 1,
            "revision": 2,
            "chat_rows": [{"id": "m1", "role": "user", "text": "hello"}],
            "tool_rows": [],
        },
    )
    monkeypatch.setattr(
        pp,
        "project_chat_rows_from_projection",
        lambda **_kwargs: [
            {
                "row_id": "message:m1",
                "kind": "message",
                "payload": {"id": "m1", "role": "user", "content": "hello"},
            }
        ],
    )

    stream = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        mode="activity_surface",
        direction="before",
        limit=80,
    )

    assert native_calls == []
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

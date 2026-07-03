from pathlib import Path

from lens.context_artifact_reader import context_explorer as ce


def _make_session_pact(root: Path, session_id: str) -> Path:
    pact_dir = root / session_id / "pact"
    pact_dir.mkdir(parents=True)
    pact_file = pact_dir / "session.pact"
    pact_file.write_bytes(b"PACT-FAKE-BYTES")  # presence is what the resolver checks
    return pact_file


def test_session_pact_only_session_is_not_missing_artifact(tmp_path, monkeypatch):
    """egregore-v2 session: session.pact exists, no trace head. The snapshot must
    resolve via source='session_pact' and surface messages, not 'missing_artifact'."""
    session_id = "sess-v2"
    _make_session_pact(tmp_path, session_id)

    # Stub the pactree readers — this test exercises the RESOLVER + branch wiring,
    # not the Rust projection. Patch the names AS BOUND IN context_explorer.
    monkeypatch.setattr(
        ce,
        "lens_ui_projection_from_artifacts",
        lambda session_id, *, sessions_root, **_k: {
            "chat_rows": [{"role": "user", "text": "hi"}],
            "tool_rows": [],
            "surfaces": [],
            "context": {"message_turn_first_seen": {}},
        },
    )
    monkeypatch.setattr(ce, "_read_pact_projection_artifact", lambda path, head: {"components": []})
    monkeypatch.setattr(ce, "_read_pact_artifact", lambda path: {"id": "root", "children": []})

    snap = ce.context_explorer_snapshot_from_artifacts(session_id, "current", sessions_root=tmp_path)

    assert snap["context_debug"]["source"] == "session_pact"
    assert snap["messages"] == [{"role": "user", "text": "hi"}]
    assert snap["context_debug"]["pact"] == {"id": "root", "children": []}


def test_session_pact_snapshot_estimates_loaded_tokens_from_projection(tmp_path, monkeypatch):
    """The usage.loaded field must not stay hardcoded to zero for real rows."""
    session_id = "sess-usage"
    _make_session_pact(tmp_path, session_id)

    monkeypatch.setattr(
        ce,
        "lens_ui_projection_from_artifacts",
        lambda session_id, *, sessions_root, **_k: {
            "chat_rows": [
                {
                    "role": "user",
                    "content": "Summarize this token footer issue in detail.",
                },
                {
                    "role": "assistant",
                    "content": "The footer needs an estimated context token count.",
                },
            ],
            "tool_rows": [],
            "surfaces": [],
            "context": {"message_turn_first_seen": {}},
        },
    )
    monkeypatch.setattr(ce, "_read_pact_projection_artifact", lambda path, head: {"components": []})
    monkeypatch.setattr(ce, "_read_pact_artifact", lambda path: {"id": "root", "children": []})

    snap = ce.context_explorer_snapshot_from_artifacts(session_id, "current", sessions_root=tmp_path)

    assert snap["usage"]["loaded"] > 0
    assert snap["usage"]["loaded_estimated"] is True
    assert snap["usage"]["source"] == "projection_estimate"


def test_no_artifact_at_all_is_still_missing_artifact(tmp_path):
    """A session with neither a trace head NOR a session.pact still reports missing."""
    snap = ce.context_explorer_snapshot_from_artifacts("ghost", "current", sessions_root=tmp_path)
    assert snap["context_debug"]["source"] == "missing_artifact"

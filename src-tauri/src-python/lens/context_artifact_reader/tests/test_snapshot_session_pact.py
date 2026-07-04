from pathlib import Path

from lens.context_artifact_reader import context_explorer as ce


class _FakeRewindHandle:
    def project(self):
        return {
            "schema": "pact.projection.v1",
            "root_id": "root-1",
            "branch_id": "main",
            "revision": 3,
            "branch": {
                "message_order": [
                    "msg-user-1",
                    "msg-assistant-1",
                    "msg-pending-1",
                ],
            },
        }

    def traces(self):
        return [
            {
                "transaction_id": "tx_main_1",
                "boundary": "Preflight",
                "replay_trace": {
                    "from_rev": 0,
                    "to_rev": 1,
                    "ops": [
                        {
                            "op": "insert_component",
                            "component": {
                                "id": "msg-user-1",
                                "componentType": "message_turn",
                            },
                        }
                    ],
                },
                "aux": {
                    "events": [
                        {
                            "produced_refs": [
                                {"component_id": "msg-user-1"},
                            ],
                        }
                    ],
                },
            },
            {
                "transaction_id": "tx_main_2",
                "boundary": "PostResponse",
                "replay_trace": {
                    "from_rev": 1,
                    "to_rev": 2,
                    "ops": [
                        {
                            "op": "insert_component",
                            "component": {
                                "id": "msg-assistant-1",
                                "componentType": "message_turn",
                            },
                        }
                    ],
                },
            },
        ]

    def close(self):
        pass


class _FakeRh4RewindHandle:
    def rewind_targets(self):
        return {
            "schema": "pact.rewind_targets.v1",
            "branch_id": "main",
            "head_revision": 3,
            "targets": [
                {
                    "message_id": "msg-rh4-user",
                    "role": "user",
                    "order": 0,
                    "transaction_id": "tx_main_1",
                    "from_revision": 0,
                    "to_revision": 1,
                    "before_ref": {"revision": 0},
                    "at_ref": {"revision": 1},
                },
                {
                    "message_id": "msg-rh4-active",
                    "role": "user",
                    "order": 1,
                    "transaction_id": None,
                    "from_revision": None,
                    "to_revision": None,
                    "before_ref": None,
                    "at_ref": None,
                },
            ],
        }

    def project(self):  # pragma: no cover - proves RH4 is preferred over traces.
        raise AssertionError("project() should not be called when rewind_targets is available")

    def traces(self):  # pragma: no cover - proves RH4 is preferred over traces.
        raise AssertionError("traces() should not be called when rewind_targets is available")

    def close(self):
        pass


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


def test_resolve_rewind_target_for_session_pact_message_at_revision(tmp_path, monkeypatch):
    session_id = "sess-rewind-at"
    _make_session_pact(tmp_path, session_id)
    monkeypatch.setattr(
        ce,
        "_open_read_handle",
        lambda _path, **_kwargs: _FakeRewindHandle(),
        raising=False,
    )

    result = ce.resolve_rewind_target_for_message_from_artifacts(
        session_id,
        "msg-user-1",
        mode="at",
        sessions_root=tmp_path,
    )

    assert result["target"] == 1
    assert result["target_index"] == 0
    assert result["mode"] == "at"
    assert result["reason"] is None


def test_resolve_rewind_target_for_trace_head_session_uses_current_pact(
    tmp_path,
    monkeypatch,
):
    session_id = "sess-rewind-trace-head"
    pact_file = _make_session_pact(tmp_path, session_id)
    session_dir = tmp_path / session_id
    (session_dir / "head.json").write_text(
        f'{{"current_pact_path": "{pact_file}"}}',
        encoding="utf-8",
    )
    monkeypatch.setattr(
        ce,
        "_open_read_handle",
        lambda _path, **_kwargs: _FakeRh4RewindHandle(),
        raising=False,
    )

    result = ce.resolve_rewind_target_for_message_from_artifacts(
        session_id,
        "msg-rh4-user",
        mode="at",
        sessions_root=tmp_path,
    )

    assert result["target"] == 1
    assert result["target_index"] == 0
    assert result["reason"] is None


def test_resolve_rewind_target_prefers_read_handle_rewind_targets_api(tmp_path, monkeypatch):
    session_id = "sess-rewind-rh4"
    _make_session_pact(tmp_path, session_id)
    monkeypatch.setattr(
        ce,
        "_open_read_handle",
        lambda _path, **_kwargs: _FakeRh4RewindHandle(),
        raising=False,
    )

    result = ce.resolve_rewind_target_for_message_from_artifacts(
        session_id,
        "msg-rh4-user",
        mode="at",
        sessions_root=tmp_path,
    )

    assert result["target"] == 1
    assert result["target_index"] == 0
    assert result["reason"] is None


def test_resolve_rewind_target_for_session_pact_message_before_revision(tmp_path, monkeypatch):
    session_id = "sess-rewind-before"
    _make_session_pact(tmp_path, session_id)
    monkeypatch.setattr(
        ce,
        "_open_read_handle",
        lambda _path, **_kwargs: _FakeRewindHandle(),
        raising=False,
    )

    result = ce.resolve_rewind_target_for_message_from_artifacts(
        session_id,
        "msg-assistant-1",
        mode="before",
        sessions_root=tmp_path,
    )

    assert result["target"] == 1
    assert result["target_index"] == 1
    assert result["mode"] == "before"
    assert result["reason"] is None


def test_resolve_rewind_target_for_untraced_session_pact_message_is_loud_null(
    tmp_path,
    monkeypatch,
):
    session_id = "sess-rewind-pending"
    _make_session_pact(tmp_path, session_id)
    monkeypatch.setattr(
        ce,
        "_open_read_handle",
        lambda _path, **_kwargs: _FakeRewindHandle(),
        raising=False,
    )

    result = ce.resolve_rewind_target_for_message_from_artifacts(
        session_id,
        "msg-pending-1",
        mode="at",
        sessions_root=tmp_path,
    )

    assert result["target"] is None
    assert result["reason"] == "message_turn_has_no_rewind_revision"
    assert result["message_turn_ids"] == [
        "msg-user-1",
        "msg-assistant-1",
        "msg-pending-1",
    ]

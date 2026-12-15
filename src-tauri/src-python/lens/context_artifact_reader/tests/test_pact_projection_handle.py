from __future__ import annotations

from pathlib import Path

from lens.context_artifact_reader import pact_projection as pp


def _write_fake_pact(root: Path, session_id: str) -> Path:
    pact_path = root / session_id / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pact_path.write_bytes(b"PACT-FAKE-BYTES")
    return pact_path


def test_trace_component_and_content_reads_use_read_handle(monkeypatch):
    calls: list[tuple[str, str | None]] = []

    class Handle:
        def traces(self):
            calls.append(("traces", None))
            return [{"trace_id": "trace-1"}]

        def component(self, component_id: str):
            calls.append(("component", component_id))
            return {
                "id": component_id,
                "componentType": "tool_result",
                "content_ref": {"id": "content-1", "preview": "preview"},
            }

        def content_payload(self, content_id: str):
            calls.append(("content_payload", content_id))
            return {"text": "payload text"}

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda _path, _branch_id=None: Handle())

    assert pp._trace_rows_from_pact_file("/tmp/session.pact") == [{"trace_id": "trace-1"}]
    node = pp._pact_node_by_id("/tmp/session.pact", "node-1")
    assert node and node["id"] == "node-1"
    assert pp._content_from_pact_node("/tmp/session.pact", node or {}) == "payload text"
    assert calls == [
        ("traces", None),
        ("component", "node-1"),
        ("content_payload", "content-1"),
    ]


def test_trace_produced_ids_accept_component_id_refs():
    rows = [
        {
            "aux": {
                "events": [
                    {
                        "produced_refs": [
                            {"component_id": "component-1"},
                            {"node_id": "node-2"},
                            {"component_id": "component-1"},
                        ]
                    }
                ]
            }
        }
    ]

    assert pp._trace_produced_node_ids(rows) == ["component-1", "node-2"]


def test_trace_tool_rows_follow_component_id_refs(monkeypatch):
    class Handle:
        def traces(self):
            return [
                {
                    "aux": {
                        "events": [
                            {
                                "produced_refs": [
                                    {"component_id": "call-1"},
                                    {"component_id": "result-1"},
                                ]
                            }
                        ]
                    }
                }
            ]

        def component(self, component_id: str):
            return {
                "call-1": {
                    "id": "call-1",
                    "componentType": "tool_call",
                    "tool_call_id": "tc-1",
                    "tool_name": "shell_execute",
                    "parameters": {"command": "pwd"},
                    "created_at_ns": 1_000_000,
                },
                "result-1": {
                    "id": "result-1",
                    "componentType": "tool_result",
                    "tool_call_id": "tc-1",
                    "content_ref": {"id": "payload-1"},
                    "created_at_ns": 2_000_000,
                },
            }.get(component_id)

        def content_payload(self, content_id: str):
            assert content_id == "payload-1"
            return {"text": "ok"}

        def close(self):
            pass

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda _path, _branch_id=None: Handle())

    rows = pp.trace_tool_rows_from_pact_file("/tmp/session.pact")

    assert len(rows) == 1
    assert rows[0]["toolCallId"] == "tc-1"
    assert rows[0]["params"] == {"command": "pwd"}
    assert rows[0]["result"] == "ok"


def test_projection_artifact_reads_current_view_from_handle(monkeypatch):
    class Handle:
        def project(self):
            return {"schema": "pact.projection.v1", "branch_id": "main"}

        def close(self):
            pass

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda _path, _branch_id=None: Handle())

    assert pp._read_pact_projection_artifact(Path("/tmp/session.pact"), {}) == {
        "schema": "pact.projection.v1",
        "branch_id": "main",
    }


def test_python_projection_uses_handle_project_for_non_empty_surfaces(
    tmp_path: Path,
    monkeypatch,
):
    session_id = "sess-surfaces"
    pact_path = _write_fake_pact(tmp_path, session_id)

    pact_tree = {
        "id": "root",
        "componentType": "root",
        "children": [
            {
                "id": "turn-1",
                "componentType": "message_turn",
                "role": "user",
                "pact_depth": 0,
                "children": [
                    {
                        "id": "text-1",
                        "componentType": "text_content",
                        "content": "hello",
                    }
                ],
            }
        ],
    }

    class Handle:
        def project(self):
            return {
                "schema": "pact.projection.v1",
                "branch_id": session_id,
                "revision": 7,
                "branch": {
                    "tree": pact_tree,
                    "first_seen": {"turn-1": 7, "scaffold-1": 7},
                    "components": {
                        "scaffold-1": {
                            "id": "scaffold-1",
                            "componentType": "system_control",
                            "tags": ["scaffold:shell:body"],
                            "aux": {"scaffold": "true"},
                            "projection": {"content": "Shell output\nsecond line"},
                            "state": {"cwd": "/tmp"},
                            "revision": 7,
                        }
                    },
                },
            }

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda path, branch_id=None: Handle())
    monkeypatch.setattr(pp, "trace_tool_rows_from_pact_file", lambda *_args, **_kwargs: [])
    monkeypatch.setattr(pp, "_attach_pact_media_refs_to_projection", lambda loaded, _path: loaded)

    projection = pp._python_lens_ui_projection_from_file(
        pact_path,
        session_id=session_id,
        row_source="pact",
        trace_head={},
    )

    assert projection["chat_rows"][0]["id"] == "turn-1"
    assert projection["surfaces"] == [
        {
            "id": "scaffold-1",
            "kind": "scaffold:shell",
            "title": "Shell output",
            "state": {"cwd": "/tmp"},
            "component": {
                "kind": "scaffold:shell",
                "revision": 7,
                "lifecycle": None,
                "sizes": None,
                "current_state_ref": None,
                "current_projection_ref": None,
            },
            "projection": {},
        }
    ]
    assert projection["context"]["message_turn_first_seen"]["turn-1"]["first_seen_revision"] == 7

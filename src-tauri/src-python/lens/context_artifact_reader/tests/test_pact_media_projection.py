from __future__ import annotations

import json
from pathlib import Path

from lens.chat_event_projection import project_chat_rows_from_projection
from lens.context_artifact_reader import pact_projection as pp
from lens.context_artifact_reader.trace_and_snapshots import _messages_from_pact


def _media_pact_tree() -> dict:
    return {
        "id": "root",
        "componentType": "root",
        "children": [
            {
                "id": "msg-user-1",
                "componentType": "message_turn",
                "role": "user",
                "pact_depth": 1,
                "created_at_ns": 1_000_000_000,
                "children": [
                    {
                        "id": "text-1",
                        "componentType": "text_content",
                        "parent_id": "msg-user-1",
                        "content": "Describe the attached image.",
                        "created_at_ns": 1_000_000_000,
                    },
                    {
                        "id": "media-1",
                        "componentType": "media_content",
                        "parent_id": "msg-user-1",
                        "offset": 1,
                        "media_kind": "image",
                        "mime_type": "image/png",
                        "label": "diagram.png",
                        "url": "file:///tmp/session/media/blobs/abc123",
                        "external_refs": [
                            {
                                "kind": "egregore.appspace.media",
                                "uri": "egregore-media://egregore-lens/sess/sha256%3Aabc123",
                                "role": "media_source",
                                "data": {
                                    "stored_path": "/tmp/session/media/blobs/abc123",
                                    "path": "/tmp/diagram.png",
                                    "bytes": 42,
                                    "sha256": "abc123",
                                    "id": "sha256:abc123",
                                    "mime_type": "image/png",
                                },
                            }
                        ],
                    },
                ],
            }
        ],
    }


def test_pact_message_projection_preserves_user_image_refs() -> None:
    messages = _messages_from_pact(_media_pact_tree())

    assert len(messages) == 1
    message = messages[0]
    assert message["id"] == "msg-user-1"
    assert message["content"] == "Describe the attached image."

    metadata = message["metadata"]
    assert metadata["attachments"] == [
        {
            "id": "media-1",
            "component_id": "media-1",
            "media_kind": "image",
            "mime_type": "image/png",
            "label": "diagram.png",
            "url": "file:///tmp/session/media/blobs/abc123",
            "uri": "egregore-media://egregore-lens/sess/sha256%3Aabc123",
            "path": "/tmp/session/media/blobs/abc123",
            "stored_path": "/tmp/session/media/blobs/abc123",
            "source_path": "/tmp/diagram.png",
            "bytes": 42,
            "sha256": "abc123",
            "source": "pact",
        }
    ]
    assert metadata["media_refs"] == metadata["attachments"]

    rows = project_chat_rows_from_projection(session_id="sess", messages=messages)
    projected_message = rows[0]["payload"]["message"]
    assert projected_message["metadata"]["attachments"][0]["path"] == (
        "/tmp/session/media/blobs/abc123"
    )


def test_native_lens_projection_is_augmented_with_pact_media_refs(
    tmp_path: Path,
    monkeypatch,
) -> None:
    session_id = "sess"
    pact_path = tmp_path / session_id / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pact_path.write_bytes(b"PACT-FAKE-BYTES")

    class NativeExt:
        def lens_ui_projection_from_file(self, *_args):
            return json.dumps(
                {
                    "schema": "lens.ui_projection.v1",
                    "session_id": session_id,
                    "branch_id": session_id,
                    "cycle": 1,
                    "revision": 1,
                    "base": None,
                    "head": {"pact_path": str(pact_path), "created_at_ms": None},
                    "chat_rows": [
                        {
                            "id": "msg-user-1",
                            "role": "user",
                            "content": "Describe the attached image.",
                            "timestamp": 1_000,
                            "metadata": {"stream_refs": ["text-1"]},
                        }
                    ],
                    "tool_rows": [],
                    "surfaces": [],
                    "context": {
                        "message_turn_first_seen": {},
                        "indexes": {},
                        "warnings": [],
                    },
                    "related_branches": [],
                }
            )

    monkeypatch.setattr(pp, "_load_ext_mod", lambda: NativeExt())
    monkeypatch.setattr(pp, "_read_pact_artifact", lambda _path: _media_pact_tree())
    monkeypatch.setattr(pp, "trace_tool_rows_from_pact_file", lambda *_args, **_kw: [])

    projection = pp.lens_ui_projection_from_artifacts(session_id, sessions_root=tmp_path)

    metadata = projection["chat_rows"][0]["metadata"]
    assert metadata["stream_refs"] == ["text-1"]
    assert metadata["attachments"][0]["id"] == "media-1"
    assert metadata["media_refs"][0]["url"] == "file:///tmp/session/media/blobs/abc123"

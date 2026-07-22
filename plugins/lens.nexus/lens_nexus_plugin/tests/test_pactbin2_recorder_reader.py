"""Recorder-to-reader cutover gates for canonical PACTBIN2 sessions."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from lens_nexus_plugin.pact import pact_recorder as pact_recorder_module
from lens_nexus_plugin.pact.artifacts import session_artifact_groups
from lens_nexus_plugin.pact.pact_recorder import PactRecorder
from lens_nexus_plugin.pact.session_projection import session_transcript_rows


class _ForbiddenContextTree:
    @classmethod
    def from_file(cls, _path: Path):
        raise AssertionError("PACTBIN2 must not hydrate through ContextTree.from_file")


def _indexed_reader_engine():
    engine = pact_recorder_module._default_engine()
    return SimpleNamespace(
        open_handle=engine.open_handle,
        context=SimpleNamespace(
            base=SimpleNamespace(ContextTree=_ForbiddenContextTree),
        ),
    )


def test_recorder_pactbin2_roundtrips_through_indexed_readers(tmp_path: Path) -> None:
    recorder = PactRecorder(sessions_root=tmp_path)
    try:
        recorder.record_batch(
            "s_v2",
            [
                {
                    "id": "message-1",
                    "messageId": "message-1",
                    "role": "operator",
                    "when": 1_700_000_000_000,
                    "text": "inspect the proof",
                },
                {
                    "id": "tool:call-1",
                    "role": "tool",
                    "when": 1_700_000_000_500,
                    "text": "",
                    "tool": {
                        "id": "call-1",
                        "name": "Edit",
                        "status": "done",
                        "args": json.dumps({"file_path": "/work/proof.ts"}),
                        "result": "ok",
                    },
                },
            ],
            cursor="turn-1",
        )
        recorder.flush()

        path = tmp_path / "s_v2" / "pact" / "session.pact"
        assert path.read_bytes()[:8] == b"PACTBIN2"
        engine = _indexed_reader_engine()

        transcript = session_transcript_rows(engine, tmp_path, "s_v2")
        assert transcript["total"] == 2
        assert [row["role"] for row in transcript["events"]] == [
            "operator",
            "tool",
        ]

        artifacts = session_artifact_groups(engine, tmp_path, "s_v2")
        assert artifacts["total"] == 1
        assert artifacts["groups"][0]["artifacts"][0]["path"] == "/work/proof.ts"
    finally:
        recorder.stop()

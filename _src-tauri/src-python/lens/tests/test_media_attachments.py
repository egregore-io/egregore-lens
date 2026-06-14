from __future__ import annotations

from pathlib import Path

from egregore import appspace
from lens.bridge_parts.session_runner import _compose_send_content_with_attachments
from lens.schemas import MediaAttachment
from pactree.components import Component as PactComponent


def test_lens_attachment_composes_image_as_native_pact_media(tmp_path: Path) -> None:
    source = tmp_path / "screen.png"
    source.write_bytes(b"\x89PNG\r\n")

    with appspace.use("lens-media-test", root=tmp_path / "space"):
        content = _compose_send_content_with_attachments(
            "Describe this.",
            [MediaAttachment(path=str(source), media_kind="image", mime_type="image/png")],
            session_id="s1",
        )

    assert isinstance(content, list)
    assert content[0] == "Describe this."
    assert isinstance(content[1], PactComponent)
    dumped = content[1].model_dump()
    assert dumped["media_kind"] == "image"
    assert dumped["url"].startswith("file://")
    assert "bytes" not in dumped


def test_lens_attachment_composes_audio_as_native_pact_media(tmp_path: Path) -> None:
    source = tmp_path / "clip.wav"
    source.write_bytes(b"RIFF")

    with appspace.use("lens-media-audio-test", root=tmp_path / "space"):
        content = _compose_send_content_with_attachments(
            "Transcribe this.",
            [MediaAttachment(path=str(source), media_kind="audio", mime_type="audio/wav")],
            session_id="s1",
        )

    assert isinstance(content, list)
    assert isinstance(content[1], PactComponent)
    dumped = content[1].model_dump()
    assert dumped["media_kind"] == "audio"
    assert dumped["mime_type"] == "audio/wav"
    assert dumped["url"].startswith("file://")

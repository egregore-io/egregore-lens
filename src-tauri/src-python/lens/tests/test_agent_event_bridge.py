from dataclasses import dataclass, field

from lens.agent_wrapper_parts.helpers import (
    _absorb_agent_event,
    _extract_provider_reasoning_opaque_count,
    _extract_provider_reasoning_text,
    _normalise_lens_send_mode,
)


@dataclass
class ContentChunk:
    text: str
    sequence: int = 0
    metadata: dict = field(default_factory=dict)


@dataclass
class ResponseSegment:
    text: str
    response_id: str = "response-1"
    segment_id: str = "response-1:content"
    channel: str = "content"
    metadata: dict = field(default_factory=dict)


@dataclass
class ReasoningBlock:
    content: str
    visibility: str = "displayable"
    type: str = "reasoning_content"


@dataclass
class ProviderResponse:
    content: list[object]
    metadata: dict = field(default_factory=dict)


def test_reasoning_chunks_do_not_become_final_reply_text():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ContentChunk("private reasoning", metadata={"channel": "reasoning"}),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == []
    assert tokens == [{"delta": "private reasoning", "channel": "reasoning"}]


def test_internal_thought_chunks_remain_internal_thoughts():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ContentChunk("worker-facing thought", metadata={"channel": "internal_thought"}),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == []
    assert tokens == [{"delta": "worker-facing thought", "channel": "internal_thought"}]


def test_content_chunks_still_accumulate_final_reply_text():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ContentChunk("visible answer"),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == ["visible answer"]
    assert tokens == ["visible answer"]


def test_canonical_reasoning_content_is_used_for_lens_reasoning_stream():
    for provider_surface in ("opencodego:deepseek-v4-flash", "openai-oauth:gpt-5.5"):
        response = ProviderResponse(
            content=[
                ReasoningBlock(f"{provider_surface} displayable reasoning"),
                ReasoningBlock(
                    "encrypted payload",
                    visibility="opaque",
                ),
            ],
            metadata={
                "provider_surface": provider_surface,
                "surface": {
                    "reasoning_content": f"{provider_surface} legacy duplicate",
                },
            },
        )

        assert _extract_provider_reasoning_text(response) == (
            f"{provider_surface} displayable reasoning"
        )
        assert _extract_provider_reasoning_opaque_count(response) == 1


def test_opaque_reasoning_visibility_is_preserved_for_lens_stream():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ContentChunk(
            "opaque",
            metadata={"channel": "reasoning", "visibility": "opaque"},
        ),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == []
    assert tokens == [
        {"delta": "opaque", "channel": "reasoning", "visibility": "opaque"}
    ]


def test_stream_metadata_preserves_display_ref_for_ui_reconciliation():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ContentChunk(
            "hello",
            metadata={
                "channel": "content",
                "display_ref": "egregore:provider-response:r1:content",
                "pending_ref": "egregore:provider-response:r1:content",
            },
        ),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == ["hello"]
    assert tokens == [
        {
            "delta": "hello",
            "channel": "content",
            "display_ref": "egregore:provider-response:r1:content",
            "pending_ref": "egregore:provider-response:r1:content",
        }
    ]


def test_provider_response_chunks_do_not_duplicate_final_reply_accumulator():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ContentChunk(
            "pre-tool text",
            metadata={
                "source": "provider_response",
                "channel": "content",
                "display_ref": "egregore:provider-response:r1:content",
                "pending_ref": "egregore:provider-response:r1:content",
            },
        ),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == []
    assert tokens == [
        {
            "delta": "pre-tool text",
            "channel": "content",
            "display_ref": "egregore:provider-response:r1:content",
            "pending_ref": "egregore:provider-response:r1:content",
        }
    ]


def test_legacy_response_segments_normalize_to_assistant_delta_payloads():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ResponseSegment(
            "legacy pre-tool text",
            metadata={
                "display_ref": "egregore:provider-response:r1:content",
                "pending_ref": "egregore:provider-response:r1:content",
            },
        ),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == []
    assert tokens == [
        {
            "delta": "legacy pre-tool text",
            "channel": "content",
            "metadata": {
                "display_ref": "egregore:provider-response:r1:content",
                "pending_ref": "egregore:provider-response:r1:content",
            },
            "display_ref": "egregore:provider-response:r1:content",
            "pending_ref": "egregore:provider-response:r1:content",
        }
    ]


def test_stream_metadata_preserves_chunk_msg_id_for_ui_reconciliation():
    parts: list[str] = []
    tokens: list[object] = []

    _absorb_agent_event(
        ContentChunk(
            "hello",
            metadata={
                "channel": "content",
                "chunk_msg_id": "egregore:assistant:turn-1:content",
            },
        ),
        parts,
        on_token=tokens.append,
        on_tool_event=None,
    )

    assert parts == ["hello"]
    assert tokens == [
        {
            "delta": "hello",
            "channel": "content",
            "chunk_msg_id": "egregore:assistant:turn-1:content",
        }
    ]


def test_lens_stream_mode_maps_to_egregore_stream_driver():
    assert _normalise_lens_send_mode("call") == "acall"
    assert _normalise_lens_send_mode("events") == "acall"
    assert _normalise_lens_send_mode("stream") == "astream"
    assert _normalise_lens_send_mode("astream") == "astream"

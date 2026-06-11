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


@dataclass
class StreamChunk:
    """Fake of egregore.providers.core.delta.StreamChunk (module tail must
    be "delta" for the absorber's type routing)."""

    component_id: str | None = None
    delta: str = ""
    channel: str = "text"
    done: bool = False
    tool_call_id: str | None = None
    function_name: str | None = None
    arguments_delta: str | None = None


StreamChunk.__module__ = "egregore.providers.core.delta"


def test_stream_chunks_forward_verbatim_and_accumulate_text():
    parts: list[str] = []
    chunks: list[dict] = []

    _absorb_agent_event(
        StreamChunk(component_id="c1", delta="hel", channel="text"),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )
    _absorb_agent_event(
        StreamChunk(component_id="c1", delta="lo", channel="text"),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )

    assert parts == ["hel", "lo"]
    assert chunks == [
        {"component_id": "c1", "delta": "hel", "channel": "text", "done": False},
        {"component_id": "c1", "delta": "lo", "channel": "text", "done": False},
    ]


def test_reasoning_chunks_forward_but_do_not_accumulate_reply_text():
    parts: list[str] = []
    chunks: list[dict] = []

    _absorb_agent_event(
        StreamChunk(component_id="r1", delta="thinking", channel="reasoning"),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )

    assert parts == []
    assert chunks == [
        {"component_id": "r1", "delta": "thinking", "channel": "reasoning", "done": False}
    ]


def test_done_and_tool_args_chunks_forward_with_fields_verbatim():
    parts: list[str] = []
    chunks: list[dict] = []

    _absorb_agent_event(
        StreamChunk(component_id="c1", channel="done", done=True),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )
    _absorb_agent_event(
        StreamChunk(
            component_id="t1",
            channel="tool_args",
            tool_call_id="call-1",
            function_name="shell",
            arguments_delta='{"cmd":',
        ),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )

    assert parts == []
    assert chunks[0] == {
        "component_id": "c1",
        "delta": "",
        "channel": "done",
        "done": True,
    }
    assert chunks[1]["tool_call_id"] == "call-1"
    assert chunks[1]["function_name"] == "shell"
    assert chunks[1]["arguments_delta"] == '{"cmd":'


def test_boundary_content_chunks_feed_final_reply_only():
    parts: list[str] = []
    chunks: list[dict] = []

    _absorb_agent_event(
        ContentChunk("visible answer"),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )

    assert parts == ["visible answer"]
    assert chunks == []


def test_provider_response_chunks_do_not_duplicate_final_reply_accumulator():
    parts: list[str] = []
    chunks: list[dict] = []

    _absorb_agent_event(
        ContentChunk(
            "pre-tool text",
            metadata={"source": "provider_response", "channel": "content"},
        ),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )

    assert parts == []
    assert chunks == []


def test_response_segment_species_is_extinct():
    parts: list[str] = []
    chunks: list[dict] = []

    _absorb_agent_event(
        ResponseSegment("legacy pre-tool text"),
        parts,
        on_chunk=chunks.append,
        on_tool_event=None,
    )

    assert parts == []
    assert chunks == []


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


def test_lens_stream_mode_maps_to_egregore_stream_driver():
    assert _normalise_lens_send_mode("call") == "acall"
    assert _normalise_lens_send_mode("events") == "astream"
    assert _normalise_lens_send_mode("stream") == "astream"
    assert _normalise_lens_send_mode("astream") == "astream"

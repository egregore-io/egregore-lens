from dataclasses import dataclass, field

from lens.agent_wrapper_parts.helpers import (
    _absorb_agent_event,
    _extract_provider_reasoning_text,
)


@dataclass
class ContentChunk:
    text: str
    sequence: int = 0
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

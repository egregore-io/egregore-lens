from dataclasses import dataclass, field

from lens.agent_wrapper_parts.helpers import _absorb_agent_event


@dataclass
class ContentChunk:
    text: str
    sequence: int = 0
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

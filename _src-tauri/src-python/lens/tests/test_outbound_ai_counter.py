from lens.agent_wrapper_parts.helpers import _looks_like_ai_provider_request


def test_outbound_ai_counter_recognises_opencodego_gateway():
    assert _looks_like_ai_provider_request(
        "https://opencode.ai/zen/go/v1/chat/completions"
    )


def test_outbound_ai_counter_ignores_non_provider_hosts():
    assert not _looks_like_ai_provider_request(
        "https://example.com/zen/go/v1/chat/completions"
    )

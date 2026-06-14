"""Session-title generation — the ONE place lens calls egregore's ``@semantic``.

egregore owns provider auth: we pass the provider id and let egregore resolve
credentials, exactly like ``agent_factory.build_agent`` passes a bare provider
string to ``Agent``. There is deliberately NO OAuth-credential reading here —
that was the old ``_semantic_provider_settings`` compat skin. Title auth must
stay identical to agent auth; if an OAuth provider can't resolve, that's an
egregore/adapter concern the main agent shares, and the caller falls back to a
first-message title gracefully.
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)

# Pure string remap: route title-gen through a cheap model when the provider
# family has one. No credentials — egregore resolves auth from the id.
FAST_TITLE_MODELS: dict[str, str] = {
    "anthropic": "claude-haiku-4-5",
    "anthropic-oauth": "claude-haiku-4-5",
    "codex-oauth": "gpt-5.4-mini",
    "gemini": "gemini-2.5-flash-lite",
    "gemini-oauth": "gemini-3.1-flash-lite-preview",
    "google": "gemini-2.5-flash-lite",
    "opencode-go": "deepseek-v4-flash",
    "openai": "gpt-4o-mini",
}


def fast_title_provider(provider_id: str) -> str:
    """Map a provider id onto its cheap title-gen sibling, if one exists."""
    prefix, sep, model = provider_id.partition(":")
    if not sep:
        return provider_id
    fast = FAST_TITLE_MODELS.get(prefix)
    if not fast or model == fast:
        return provider_id
    logger.info("[session-title] routing title gen through fast model %s -> %s:%s", provider_id, prefix, fast)
    return f"{prefix}:{fast}"


def generate_title_text(provider_id: str, transcript: str) -> str:
    """Title a transcript via egregore's ``@semantic``. Returns ``""`` on failure.

    Synchronous (a blocking provider call); the caller runs it in a worker
    thread under a timeout.
    """
    from egregore.core.semantic_function import semantic

    provider = fast_title_provider(provider_id)

    @semantic(
        provider=provider,
        temperature=0.2,
        max_tokens=32,
        max_retries=1,
        use_schema_override=False,
    )
    def generate_title(chat_transcript: str) -> str:
        """Generate a concise title for this chat transcript.

        Rules:
        - 3 to 7 words.
        - Name the actual topic or task.
        - Do not use "New session".
        - Do not include quotes or trailing punctuation.
        - Return only the title.

        Transcript:
        {{chat_transcript}}"""
        ...

    return generate_title(transcript) or ""

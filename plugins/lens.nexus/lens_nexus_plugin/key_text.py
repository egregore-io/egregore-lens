"""Keys that a provider repeats in its answer never reach the screen, a log or a cache."""

import re

# A provider may answer with the key it did not like, whole or shortened. The same
# patterns and words as ui/keyText.ts.
_KEY_TEXT = re.compile(
    r"\b(?:sk|pk|rk|gsk|xai|hf|ghp|gho|ghu|glpat|nvapi)[-_][\w*.\u2026-]{4,}"
    r"|\bAIza[\w*.\u2026-]{6,}"
    r"|\beyJ[\w-]{8,}\.[\w.-]+"
    # After a word like "token:" only what looks like a key counts: "authentication_failed" does not.
    r"|(\b(?:bearer|basic)\s+)(?=[\w+/=.-]*[\d*\u2026])[\w*.\u2026+/=-]{8,}"
    r"|(\b(?:(?:api[ _-]?)?key|authorization|token|secret|password)\b[^\n:=]{0,24}[:=]\s*\\?[\"']?)"
    r"(?=[\w+/=.-]*[\d*\u2026])[\w*.\u2026+/=-]{8,}",
    re.IGNORECASE,
)


def without_keys(text: str) -> str:
    return _KEY_TEXT.sub(lambda found: (found[1] or found[2] or "") + "[key removed]", text)

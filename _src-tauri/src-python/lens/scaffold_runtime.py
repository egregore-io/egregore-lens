"""Runtime scaffold helpers shared by Lens agent construction paths."""

from __future__ import annotations

from collections.abc import Iterable

# "egregore_control" is the Lens registry/profile id; "system_control" is the
# scaffold's self-reported type after egregore-v2 renamed the class. Both mean
# the same hidden runtime dependency and must stay out of public scaffold lists.
INTERNAL_SCAFFOLD_IDS = frozenset({"egregore_control", "system_control"})


def is_internal_scaffold(scaffold_id: str | None) -> bool:
    return str(scaffold_id or "") in INTERNAL_SCAFFOLD_IDS


def public_scaffold_ids(scaffold_ids: Iterable[str]) -> list[str]:
    return [sid for sid in scaffold_ids if not is_internal_scaffold(sid)]


def expand_runtime_scaffold_ids(scaffold_ids: Iterable[str]) -> list[str]:
    """Return mounted scaffold ids, including internal runtime dependencies."""

    out: list[str] = []
    seen: set[str] = set()
    for raw in scaffold_ids:
        sid = str(raw)
        if sid in seen:
            continue
        seen.add(sid)
        out.append(sid)

    if "shell" in seen and "egregore_control" not in seen:
        out.append("egregore_control")

    return out

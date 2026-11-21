"""Display aliases (``T-12``, ``TR-3``) and their lookup.

Every record keeps an immutable opaque primary ``id``. Its readable alias is
for people and agents to type: unique within this Lens data root only,
allocated from a dedicated counter in the insert's transaction
(``lens.stores.ref_counters``), never changed and never recycled after a
delete. Aliases are case-sensitive and matched exactly (no trimming).
"""
from __future__ import annotations

import re
from typing import TYPE_CHECKING

from lens.domains.projects.action_items import _action_item_from_row, _read_connection
from lens.domains.projects.action_tracks import _TRACK_COLUMNS, _track_from_row
from lens.schemas import RefLookupArgs, RefLookupResult

if TYPE_CHECKING:
    from pytauri import AppHandle

_REF_MAX = 64
_NUMBER = r"([1-9][0-9]{0,15})"
_REF = re.compile(rf"(TR|T)-{_NUMBER}")


def _not_found(ref: str) -> RuntimeError:
    return RuntimeError(f"reference not found: {ref}")


async def ref_lookup_impl(body: RefLookupArgs, app_handle: "AppHandle") -> RefLookupResult:
    """Resolve ``T-<n>`` or ``TR-<n>`` to its record; refuse anything else."""
    ref = body.ref if isinstance(body.ref, str) else ""
    match = _REF.fullmatch(ref) if len(ref) <= _REF_MAX else None
    if match is None:
        raise RuntimeError("invalid reference: expected T-<n> or TR-<n>")
    prefix, number = match.group(1), int(match.group(2))
    with _read_connection() as conn:
        if prefix == "TR":
            row = conn.execute(
                f"SELECT {_TRACK_COLUMNS} FROM action_tracks WHERE ref_number = ?",
                (number,),
            ).fetchone()
            if row is None:
                raise _not_found(ref)
            return RefLookupResult(ref=ref, kind="track", track=_track_from_row(row))
        row = conn.execute(
            "SELECT item_json, ref_number FROM action_items WHERE ref_number = ?",
            (number,),
        ).fetchone()
        if row is None:
            raise _not_found(ref)
        return RefLookupResult(ref=ref, kind="task", task=_action_item_from_row(row))

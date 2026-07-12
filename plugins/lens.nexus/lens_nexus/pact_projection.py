"""Single format-selector seam for Nexus PACT projections."""

from __future__ import annotations

import os
from pathlib import Path
from types import ModuleType
from typing import Literal, cast

from lens_nexus import pact_stream_projection, pactbin2_projection

PactProjectionMode = Literal["auto", "pactbin1", "pactbin2"]
PACT_PROJECTION_ENV = "LENS_NEXUS_PACT_PROJECTION"
_MAGIC_TO_MODE = {
    b"PACTBIN1": "pactbin1",
    b"PACTBIN2": "pactbin2",
}


def _session_magic(sessions_root: Path, session_key: str) -> bytes | None:
    path = Path(sessions_root) / session_key / "pact" / "session.pact"
    if not path.is_file():
        return None
    try:
        with path.open("rb") as handle:
            return handle.read(8)
    except OSError:
        return None


def projection_mode(
    sessions_root: Path,
    session_key: str,
    requested: str | None = None,
) -> PactProjectionMode:
    raw = (requested or os.environ.get(PACT_PROJECTION_ENV) or "auto").strip().lower()
    if raw not in {"auto", "pactbin1", "pactbin2"}:
        raise RuntimeError(
            f"{PACT_PROJECTION_ENV} must be auto, pactbin1, or pactbin2"
        )
    magic = _session_magic(sessions_root, session_key)
    detected = _MAGIC_TO_MODE.get(magic)
    if raw == "auto":
        return detected or "pactbin1"
    if detected is not None and raw != detected:
        raise RuntimeError(
            f"requested {raw} projection for a {detected} session: {session_key}"
        )
    return cast(PactProjectionMode, raw)


def projection_adapter(
    sessions_root: Path,
    session_key: str,
    requested: str | None = None,
) -> ModuleType:
    mode = projection_mode(sessions_root, session_key, requested)
    return pactbin2_projection if mode == "pactbin2" else pact_stream_projection


def session_transcript_page(
    engine,
    sessions_root: Path,
    session_key: str,
    **kwargs,
):
    adapter = projection_adapter(sessions_root, session_key)
    return adapter.session_transcript_page(
        engine, sessions_root, session_key, **kwargs
    )


def session_artifact_groups_paged(
    engine,
    sessions_root: Path,
    session_key: str,
    **kwargs,
):
    adapter = projection_adapter(sessions_root, session_key)
    return adapter.session_artifact_groups_paged(
        engine, sessions_root, session_key, **kwargs
    )

"""PACTBIN2-only projection seam for Nexus sessions.

PACTBIN1 files are preserved as offline legacy artifacts. They are never
selected, hydrated, or promoted into a live Lens session.
"""

from __future__ import annotations

import os
from pathlib import Path
from types import ModuleType
from typing import Literal

from lens_nexus import pactbin2_projection

PactProjectionMode = Literal["pactbin2"]
PACT_PROJECTION_ENV = "LENS_NEXUS_PACT_PROJECTION"


def projection_mode(
    sessions_root: Path,
    session_key: str,
    requested: str | None = None,
) -> PactProjectionMode:
    del sessions_root, session_key
    raw = (requested or os.environ.get(PACT_PROJECTION_ENV) or "auto").strip().lower()
    if raw == "pactbin1":
        raise RuntimeError(
            "PACTBIN1 is an offline legacy artifact and cannot be projected in Lens"
        )
    if raw not in {"auto", "pactbin2"}:
        raise RuntimeError(
            f"{PACT_PROJECTION_ENV} must be auto or pactbin2"
        )
    return "pactbin2"


def projection_adapter(
    sessions_root: Path,
    session_key: str,
    requested: str | None = None,
) -> ModuleType:
    projection_mode(sessions_root, session_key, requested)
    return pactbin2_projection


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

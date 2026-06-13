"""Artifact-only Context Explorer reads.

This module deliberately does not import or construct LensAgent. Context
Explorer is allowed to read persisted context artifacts; it is not allowed to
restore an agent runtime just to inspect PACT/debug state.
"""

from __future__ import annotations

import html
import importlib
import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any

from lens.appspace import egregore_session_roots
from lens.chat_event_projection import project_chat_rows_from_projection

logger = logging.getLogger(__name__)
_TOOL_CALL_PLACEHOLDER_RE = re.compile(r"^\[Tool Call:\s*[^\]]+\]\s*$")
_INTERNAL_THOUGHT_XML_RE = re.compile(r"<internal_thoughts?(?:\s[^>]*)?>", re.I)
_NOTIFICATION_XML_RE = re.compile(r"<notification(?:\s[^>]*)?>", re.I)
_RUST_TOOL_PROJECTION_AVAILABLE: bool | None = None




# --- Source sections (composed into this module's namespace) ---------------
def _load_context_artifact_reader_section(name: str) -> None:
    path = Path(__file__).with_name("context_artifact_reader_parts") / f"{name}.py"
    exec(compile(path.read_text(), str(path), "exec"), globals(), globals())

_load_context_artifact_reader_section("pact_projection")
_load_context_artifact_reader_section("trace_and_snapshots")
_load_context_artifact_reader_section("context_explorer")

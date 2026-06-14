"""Sessions bridge module.

Loaded by lens.bridge into the bridge global namespace during the
transition from the original monolith to domain service modules.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import subprocess
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from lens.context_artifact_reader import (
    _messages_from_pact as _artifact_messages_from_pact,
    context_explorer_snapshot_from_artifacts,
    lens_ui_projection_from_artifacts,
    lens_ui_projection_window_from_artifacts,
    read_transaction_trace_rows,
    tool_calls_from_pact,
)
from lens.protocol import CHAT_TOOL_EVENT_KINDS
from lens.rendering import project_auxiliary_message

logger = logging.getLogger(__name__)

CHAT_CACHE_SCHEMA_VERSION = 3



# --- Source sections (composed into this module's namespace) ---------------
def _load_sessions_section(name: str) -> None:
    path = Path(__file__).with_name("sessions_parts") / f"{name}.py"
    exec(compile(path.read_text(), str(path), "exec"), globals(), globals())

_load_sessions_section("auxiliary_branches")
_load_sessions_section("project_resources")
_load_sessions_section("session_commands")
_load_sessions_section("session_admin")
_load_sessions_section("project_workspace")

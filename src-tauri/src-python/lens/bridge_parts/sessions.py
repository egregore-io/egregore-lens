"""Sessions bridge shard.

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



# --- Compatibility shards -------------------------------------------------
def _load_sessions_shard(name: str) -> None:
    shard_path = Path(__file__).with_name("sessions_parts") / f"{name}.py"
    code = compile(shard_path.read_text(), str(shard_path), "exec")
    exec(code, globals(), globals())

_load_sessions_shard("part_01")
_load_sessions_shard("part_02")
_load_sessions_shard("part_03")
_load_sessions_shard("part_04")
_load_sessions_shard("part_05")

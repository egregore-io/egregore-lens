"""Session Runner bridge shard.

Loaded by lens.bridge with an explicit shared namespace during the transition
from the original monolith to domain service modules.
"""

from __future__ import annotations

import asyncio
import inspect
import time
from pathlib import Path
from typing import Any

from lens.event_store import is_persistable_event_kind
from lens.schemas import MediaAttachment
from pactree.components import Component as PactComponent

from lens.protocol import CHAT_TOOL_EVENT_KINDS




# --- Compatibility shards -------------------------------------------------
def _load_session_runner_shard(name: str) -> None:
    shard_path = Path(__file__).with_name("session_runner_parts") / f"{name}.py"
    code = compile(shard_path.read_text(), str(shard_path), "exec")
    exec(code, globals(), globals())

_load_session_runner_shard("agent_mount")    # init_agent + profile mount/PACT bind helpers
_load_session_runner_shard("turn_pipeline")  # send_message/_run_turn + continue_session
_load_session_runner_shard("session_ops")    # stop/inject/rewind + ui event log + ui state

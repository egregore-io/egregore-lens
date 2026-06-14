"""Artifact-only Context Explorer reads.

This package deliberately does not import or construct LensAgent. Context
Explorer is allowed to read persisted context artifacts; it is not allowed to
restore an agent runtime just to inspect PACT/debug state.
"""

from __future__ import annotations

import sys
from types import ModuleType

from . import context_explorer as _context_explorer
from . import pact_projection as _pact_projection
from . import trace_and_snapshots as _trace_and_snapshots
from .context_explorer import (
    context_explorer_snapshot_from_artifacts,
    resolve_rewind_target_for_message_from_artifacts,
)
from .pact_projection import (
    _load_ext_mod,
    _overseer_from_component_projection,
    _pact_node_by_id,
    _python_lens_ui_projection_from_file,
    _scaffolds_from_component_projection,
    _trace_rows_from_pact_file,
    is_pact_integrity_error,
    latest_assistant_message_from_artifacts,
    latest_assistant_text_from_artifacts,
    lens_ui_projection_from_artifacts,
    lens_ui_projection_window_from_artifacts,
    pact_stream_from_artifacts,
    rust_tool_rows_from_pact_file,
    trace_tool_rows_from_pact_file,
)
from .trace_and_snapshots import (
    _merge_outbound_request_metrics,
    _messages_from_pact,
    _message_turns_from_pact,
    list_rewind_snapshots_from_artifacts,
    read_transaction_trace_rows,
    tool_calls_from_pact,
)

__all__ = [
    "_messages_from_pact",
    "_message_turns_from_pact",
    "_load_ext_mod",
    "_merge_outbound_request_metrics",
    "_overseer_from_component_projection",
    "_pact_node_by_id",
    "_python_lens_ui_projection_from_file",
    "_scaffolds_from_component_projection",
    "_trace_rows_from_pact_file",
    "context_explorer_snapshot_from_artifacts",
    "is_pact_integrity_error",
    "latest_assistant_message_from_artifacts",
    "latest_assistant_text_from_artifacts",
    "lens_ui_projection_from_artifacts",
    "lens_ui_projection_window_from_artifacts",
    "list_rewind_snapshots_from_artifacts",
    "pact_stream_from_artifacts",
    "read_transaction_trace_rows",
    "resolve_rewind_target_for_message_from_artifacts",
    "rust_tool_rows_from_pact_file",
    "tool_calls_from_pact",
    "trace_tool_rows_from_pact_file",
]


class _ArtifactReaderModule(ModuleType):
    """Preserve legacy package-level monkeypatches for moved helpers."""

    def __setattr__(self, name: str, value: object) -> None:
        super().__setattr__(name, value)
        for module in (_context_explorer, _pact_projection, _trace_and_snapshots):
            if hasattr(module, name):
                setattr(module, name, value)


sys.modules[__name__].__class__ = _ArtifactReaderModule

"""Action Board column rules (C37 "Columns"): see ``lens.stores.action_column_rules``.

The rules are stdlib-only and live beside the store so the agent thread
script (``python3 -I``, no third-party imports) reads a ticket's column kind
exactly as Lens does. This module keeps the domain import path.
"""
from __future__ import annotations

from lens.stores.action_column_rules import (  # noqa: F401
    BUILT_IN_COLUMNS,
    COLUMN_COLOURS,
    COLUMN_KINDS,
    COLUMN_NAME_MAX,
    DEFAULT_FALLBACK,
    LEGACY_ALIASES,
    MAX_COLUMNS_PER_SCOPE,
    Column,
    ColumnsCache,
    ScopeColumns,
    _built_ins,
    completion_after,
    item_scope,
    read_scope_columns,
)

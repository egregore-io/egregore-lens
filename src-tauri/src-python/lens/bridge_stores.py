"""Shared SQLite-backed stores used by Lens bridge commands."""

from __future__ import annotations

from .appspace import CACHE_ROOT
from .display_shape_store import DisplayShapeStore
from .event_store import SessionEventStore
from .ui_cache import SessionUiCache

UI_CACHE_DB_PATH = CACHE_ROOT / "ui-cache.sqlite3"
SESSION_EVENT_DB_PATH = CACHE_ROOT / "session-events.sqlite3"
DISPLAY_SHAPE_DB_PATH = CACHE_ROOT / "display-shape.sqlite3"

SESSION_EVENT_STORE = SessionEventStore(SESSION_EVENT_DB_PATH)
SESSION_UI_CACHE = SessionUiCache(UI_CACHE_DB_PATH)
DISPLAY_SHAPE_STORE = DisplayShapeStore(DISPLAY_SHAPE_DB_PATH)

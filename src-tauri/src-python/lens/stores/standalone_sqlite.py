"""Stdlib-only SQLite openers for Lens's agent-facing standalone CLIs.

``lens_thread.py`` and ``lens_links.py`` are run by agents
with a bare system ``python3 -I``: no virtualenv, no site-packages, so no
pydantic. They must not import ``lens.plugin.data``, whose package import
pulls in the generated plugin schema (pydantic) and which would register the
store in the kernel registry of the *default* Lens home rather than the
``--home`` the agent named. These openers are the one sanctioned exception to
the rule that every connection flows through the Data Layer engine
(lines carry the ``standalone-companion-only`` marker the repo-wide guard
honours). Keep this module stdlib-only.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path


def open_existing(path: Path, *, writes: bool, timeout: float = 10.0) -> sqlite3.Connection:
    """Open an existing Lens store read-only or read-write; never create it."""
    uri = path.absolute().as_uri() + ("?mode=rw" if writes else "?mode=ro")
    return sqlite3.connect(uri, uri=True, timeout=timeout)  # standalone-companion-only


def open_memory() -> sqlite3.Connection:
    """A scratch in-memory database (schema references, no Lens data)."""
    return sqlite3.connect(":memory:")  # standalone-companion-only
